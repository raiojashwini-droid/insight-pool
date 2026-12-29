const express = require('express');
const router = express.Router();
const { access, protectAccounts } = require('../../middlewares/access.middleware');
const agentController = require('./agent.controller');
const authenticate = require('../../middlewares/auth');
const roleMiddleware = require('../../middlewares/role.middleware');
const { resolveAgentToken } = require('../../utils/agentToken');
const { errorResponse } = require('../../utils/response');

// Accepts a signed agent token or a normal user login token
const combinedAuth = async (req, res, next) => {
    try {
        const authHeader = req.headers.authorization || req.headers['x-agent-auth'];
        if (!authHeader) return errorResponse(res, 'Authentication required', 401);

        const token = authHeader.startsWith('Bearer ') ? authHeader.split(' ')[1] : authHeader;

        // 1. Agent token
        const agentAuth = await resolveAgentToken(token);
        if (agentAuth?.deactivated) {
            return res.status(403).json({
                success: false,
                code: 'ACCOUNT_DEACTIVATED',
                message: 'This employee account has been deactivated. Tracking stopped.'
            });
        }
        if (agentAuth) {
            req.user = agentAuth.user;
            return next();
        }

        // 2. User login token - same checks as the rest of the API
        req.headers.authorization = `Bearer ${token}`;
        return authenticate(req, res, next);
    } catch (err) {
        console.error('[CombinedAuth] Error checking agent auth:', err);
        return errorResponse(res, 'Authentication check failed', 500);
    }
};

// Public routes
router.get('/download', agentController.downloadAgent);
router.get('/version', agentController.getVersion);
router.get('/health', agentController.getHealth);
router.post('/register', agentController.register);
router.get('/check-device/:deviceId', combinedAuth, agentController.checkDevice);

router.post('/renew-token', combinedAuth, agentController.renewToken);

// Agent ingestion routes - require authentication (agent token or JWT)
router.post('/heartbeat', combinedAuth, access({ device: true }), agentController.heartbeat);
router.post('/activity', combinedAuth, access(), agentController.logActivity);
router.post('/idle-activity', combinedAuth, access(), agentController.handleIdleActivity);
router.post('/idle-response', combinedAuth, access(), agentController.handleIdleResponse);
router.get('/idle-sessions/:employeeId', combinedAuth, access(), agentController.getIdleSessions);
router.get('/activity-summary/:employeeId', combinedAuth, access(), agentController.getActivitySummary);
router.post('/stop-tracking', combinedAuth, access(), agentController.stopTracking);

// Authenticated status and management
router.get('/status', combinedAuth, access(), agentController.getStatus);
router.get('/status/:employeeId', combinedAuth, access(), agentController.getStatus);
router.get('/projects', combinedAuth, agentController.getAgentProjects);
router.get('/list', authenticate, roleMiddleware(['ADMIN', 'MANAGER']), agentController.listAgents);

// Admin/Manager only management routes
router.patch('/status/:id', authenticate, roleMiddleware(['ADMIN', 'MANAGER']), access({ id: 'agent' }), protectAccounts('agent'), agentController.updateStatus);
router.patch('/:id', authenticate, roleMiddleware(['ADMIN', 'MANAGER']), access({ id: 'agent' }), protectAccounts('agent'), agentController.update);
router.delete('/:id', authenticate, roleMiddleware(['ADMIN', 'MANAGER']), access({ id: 'agent' }), protectAccounts('agent'), agentController.remove);

module.exports = router;
