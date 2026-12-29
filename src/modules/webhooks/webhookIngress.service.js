const crypto = require('crypto');
const prisma = require('../../config/db');
const { safeEqual, hmacHex, headerSecret } = require('../../utils/webhookAuth');

/**
 * General-Purpose Webhook Ingress Engine
 * Secure Ingress for:
 * - GitLab (X-Gitlab-Token)
 * - GitHub (X-Hub-Signature-256)
 * - Jira / Atlassian (Shared Secret / JWT)
 * - ClickUp, Asana, Slack, Generic Webhooks
 */

class WebhookIngressEngine {
    constructor() {
        // In-memory circular buffer for fast delivery inspection
        this.deliveryLogs = [];
        this.maxLogs = 200;
    }

    /**
     * Verify incoming webhook authenticity across diverse providers
     */
    verifySignature(provider, req, configuredSecret) {
        // No secret set by the admin: nobody can prove who they are, so nothing is accepted
        if (!configuredSecret) return { verified: false, reason: 'No webhook secret is set for this organization' };

        const p = provider.toLowerCase();

        // 1. GitLab token check (header)
        if (p === 'gitlab') {
            const valid = safeEqual(req.headers['x-gitlab-token'], configuredSecret);
            return { verified: valid, reason: valid ? 'GitLab Token Verified' : 'Invalid X-Gitlab-Token' };
        }

        // 2. GitHub HMAC SHA-256 of the exact bytes GitHub sent
        if (p === 'github') {
            const signature = req.headers['x-hub-signature-256'];
            if (!signature) return { verified: false, reason: 'Missing X-Hub-Signature-256 header' };
            const valid = safeEqual(signature, 'sha256=' + hmacHex(configuredSecret, req));
            return { verified: valid, reason: valid ? 'GitHub HMAC Verified' : 'HMAC Digest Mismatch' };
        }

        // 3. Everything else: the secret in a header (X-Webhook-Secret or Bearer). Never in the URL.
        const valid = safeEqual(headerSecret(req), configuredSecret);
        return valid
            ? { verified: true, reason: 'Standard Secret Token Verified' }
            : { verified: false, reason: 'Secret authentication mismatch' };
    }

    /**
     * Process, Normalize, and Dispatch incoming Webhook payload
     */
    async processIngress(provider, req, organizationId) {
        // Which organization the event is for must be said by the sender; there is no default
        if (typeof organizationId !== 'string' || !organizationId.trim()) {
            throw Object.assign(new Error('orgId is required'), { statusCode: 400 });
        }
        const p = provider.toLowerCase();
        const headers = req.headers;
        const body = req.body || {};
        const timestamp = new Date().toISOString();
        const eventId = headers['x-request-id'] || headers['x-gitlab-event-uuid'] || headers['x-github-delivery'] || `EVT-${Date.now()}`;

        // Get configured secret from DB if available
        let secret = null;
        try {
            // Several rows may match (the connector itself, its webhook, the general one): use the first that has a secret
            const rows = await prisma.integration.findMany({
                where: {
                    organizationId,
                    integrationId: { in: [p, `${p}_webhook`, 'webhooks_ingress'] }
                }
            });
            const withSecret = rows.find((row) => row?.config?.webhookSecret || row?.config?.secret);
            secret = withSecret ? (withSecret.config.webhookSecret || withSecret.config.secret) : null;
        } catch (e) { secret = null; }

        // Verify Signature
        const verification = this.verifySignature(p, req, secret);
        if (!verification.verified) {
            this.recordLog({
                organizationId,
                id: eventId,
                provider: p,
                status: 'REJECTED',
                reason: verification.reason,
                timestamp,
                payloadSummary: 'Authentication Failed'
            });
            throw Object.assign(new Error(`Unauthorized Webhook: ${verification.reason}`), { statusCode: 401 });
        }

        // Normalize Event
        let eventType = headers['x-gitlab-event'] || headers['x-github-event'] || body.event || body.object_kind || 'custom.event';
        let action = body.action || body.object_attributes?.action || 'trigger';
        let summary = `${provider.toUpperCase()} [${eventType}] event received`;
        let dispatchedAction = null;

        // Dispatch based on normalized event
        if (eventType.includes('push') || eventType.includes('commit')) {
            const commits = body.commits || [];
            const author = body.user_name || body.pusher?.name || body.sender?.login || 'Developer';
            summary = `${commits.length} commit(s) pushed by ${author}`;
            dispatchedAction = 'LOG_DEVELOPER_ACTIVITY';
        } else if (eventType.includes('issue') || eventType.includes('task')) {
            const title = body.issue?.title || body.object_attributes?.title || body.task?.name || 'Task Event';
            summary = `Issue/Task updated: "${title}"`;
            dispatchedAction = 'SYNC_TASK_BOARD';
        } else if (eventType.includes('merge_request') || eventType.includes('pull_request')) {
            const mrTitle = body.pull_request?.title || body.object_attributes?.title || 'Merge Request';
            summary = `PR/MR: "${mrTitle}"`;
            dispatchedAction = 'UPDATE_QA_STATUS';
        }

        const logEntry = {
            organizationId,
            id: eventId,
            provider: p,
            eventType,
            action,
            summary,
            dispatchedAction,
            status: 'PROCESSED',
            verification: verification.reason,
            timestamp,
            payloadSize: JSON.stringify(body).length
        };

        this.recordLog(logEntry);

        return {
            success: true,
            eventId,
            provider: p,
            eventType,
            summary,
            dispatchedAction,
            timestamp
        };
    }

    async hasSecret(organizationId) {
        const found = await prisma.integration.findFirst({ where: { organizationId, integrationId: 'webhooks_ingress' } });
        return Boolean(found && found.config && found.config.webhookSecret);
    }

    async createSecret(organizationId) {
        const secret = crypto.randomBytes(32).toString('hex');
        await prisma.integration.upsert({
            where: { organizationId_integrationId: { organizationId, integrationId: 'webhooks_ingress' } },
            update: { connected: true, config: { webhookSecret: secret } },
            create: { organizationId, integrationId: 'webhooks_ingress', connected: true, config: { webhookSecret: secret } },
        });
        return secret;
    }

    recordLog(entry) {
        this.deliveryLogs.unshift(entry);
        if (this.deliveryLogs.length > this.maxLogs) {
            this.deliveryLogs.pop();
        }
    }

    getLogs(provider = null, organizationId = null) {
        return this.deliveryLogs.filter(l =>
            l.organizationId === organizationId &&
            (!provider || l.provider.toLowerCase() === provider.toLowerCase())
        );
    }
}

module.exports = new WebhookIngressEngine();
