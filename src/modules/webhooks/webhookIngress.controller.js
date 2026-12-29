const webhookIngressEngine = require('./webhookIngress.service');
const { successResponse, errorResponse } = require('../../utils/response');

const webhookIngressController = {
    handleIngress: async (req, res) => {
        try {
            const { provider } = req.params;
            const organizationId = req.query?.orgId || req.headers['x-org-id'];
            const result = await webhookIngressEngine.processIngress(provider, req, organizationId);
            return successResponse(res, result, 'Webhook event received and processed');
        } catch (err) {
            console.error('[Webhook Ingress Error]:', err.message);
            return errorResponse(res, err.message, err.statusCode || 400);
        }
    },

    getLogs: async (req, res) => {
        try {
            const { provider } = req.query;
            const logs = webhookIngressEngine.getLogs(provider, req.user.organizationId);
            return successResponse(res, logs, 'Webhook ingress logs retrieved');
        } catch (err) {
            return errorResponse(res, err.message, 500);
        }
    },

    // Makes a new secret for the organization and shows it once. The sender puts it in the X-Webhook-Secret header
    // (GitLab: X-Gitlab-Token, GitHub: the signing secret). Making a new one stops the old one.
    createSecret: async (req, res) => {
        try {
            const secret = await webhookIngressEngine.createSecret(req.user.organizationId);
            return successResponse(res, { secret }, 'Webhook secret created. Copy it now: it is not shown again.', 201);
        } catch (err) {
            console.error('[Webhook secret error]:', err.message);
            return errorResponse(res, 'Could not create the webhook secret', 500);
        }
    },

    getConfig: async (req, res) => {
        try {
            const baseUrl = `${req.protocol}://${req.get('host')}`;
            const orgId = req.user.organizationId;
            const secretSet = await webhookIngressEngine.hasSecret(orgId);
            return successResponse(res, {
                secretSet,
                gitlabWebhookUrl: `${baseUrl}/api/webhooks/ingress/gitlab?orgId=${orgId}`,
                githubWebhookUrl: `${baseUrl}/api/webhooks/ingress/github?orgId=${orgId}`,
                genericWebhookUrl: `${baseUrl}/api/webhooks/ingress/generic?orgId=${orgId}`,
                supportedEvents: ['push', 'issues', 'merge_requests', 'pull_requests', 'task_updates', 'deployments']
            }, 'Webhook configuration generated');
        } catch (err) {
            return errorResponse(res, err.message, 500);
        }
    }
};

module.exports = webhookIngressController;
