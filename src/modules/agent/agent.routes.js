const express = require('express');
const router = express.Router();
const agentController = require('./agent.controller');
const authenticate = require('../../middlewares/auth');
const roleMiddleware = require('../../middlewares/role.middleware');
const { verifyToken } = require('../../utils/jwt');
const { errorResponse } = require('../../utils/response');

const prisma = require('../../config/db');

// Custom middleware to handle both JWT (Manager/Admin) and Agent-specific Base64 tokens
const combinedAuth = async (req, res, next) => {
    try {
        const authHeader = req.headers.authorization || req.headers.Authorization || req.headers['x-agent-auth'];
        if (!authHeader) return errorResponse(res, 'Authentication required', 401);

        const token = authHeader.startsWith('Bearer ') ? authHeader.split(' ')[1] : authHeader;

        // 1. Try Agent Token (Base64)
        try {
            const decoded = Buffer.from(token, 'base64').toString('ascii');
            if (decoded.includes('INSIGHTFUL')) {
                const [empId, devId] = decoded.split(':');

                // Verify employee exists, is not deactivated, and resolve organizationId
                const emp = await prisma.employee.findUnique({
                    where: { id: empId },
                    select: { status: true, organizationId: true, teamId: true }
                });
                if (!emp) {
                    return errorResponse(res, 'Agent employee not found', 401);
                }
                if (emp.status === 'DEACTIVATED') {
                    return res.status(403).json({
                        success: false,
                        code: 'ACCOUNT_DEACTIVATED',
                        message: 'This employee account has been deactivated. Tracking stopped.'
                    });
                }

                req.user = {
                    employeeId: empId,
                    deviceId: devId,
                    role: 'AGENT',
                    organizationId: emp.organizationId,
                    teamId: emp.teamId || null
                };
                return next();
            }
        } catch (e) {
            // Not a base64 agent token, continue to JWT
        }

        // 2. Try JWT Token
        const user = verifyToken(token);
        if (user) {
            let targetEmployeeId = user.employeeId;
            if (!targetEmployeeId && user.userId) {
                const dbUser = await prisma.user.findUnique({
                    where: { id: user.userId },
                    select: { employeeId: true }
                });
                targetEmployeeId = dbUser?.employeeId;
            }

            if (targetEmployeeId) {
                const emp = await prisma.employee.findUnique({
                    where: { id: targetEmployeeId },
                    select: { status: true }
                });
                if (emp && emp.status === 'DEACTIVATED') {
                    return res.status(403).json({
                        success: false,
                        code: 'ACCOUNT_DEACTIVATED',
                        message: 'Your account has been deactivated. Please contact your administrator.'
                    });
                }
            }

            req.user = user;
            return next();
        }

        return errorResponse(res, 'Invalid or expired token', 401);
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
router.get('/check-device/:deviceId', agentController.checkDevice);

// Agent ingestion routes - require authentication (agent token or JWT)
router.post('/heartbeat', combinedAuth, agentController.heartbeat);
router.post('/activity', combinedAuth, agentController.logActivity);
router.post('/idle-activity', combinedAuth, agentController.handleIdleActivity);
router.post('/idle-response', combinedAuth, agentController.handleIdleResponse);
router.get('/idle-sessions/:employeeId', combinedAuth, agentController.getIdleSessions);
router.get('/activity-summary/:employeeId', combinedAuth, agentController.getActivitySummary);
router.post('/stop-tracking', combinedAuth, agentController.stopTracking);

// Authenticated status and management
router.get('/status', combinedAuth, agentController.getStatus);
router.get('/status/:employeeId', combinedAuth, agentController.getStatus);
router.get('/projects', combinedAuth, agentController.getAgentProjects);
router.get('/list', authenticate, roleMiddleware(['ADMIN', 'MANAGER']), agentController.listAgents);

// Admin/Manager only management routes
router.patch('/status/:id', authenticate, roleMiddleware(['ADMIN', 'MANAGER']), agentController.updateStatus);
router.patch('/:id', authenticate, roleMiddleware(['ADMIN', 'MANAGER']), agentController.update);
router.delete('/:id', authenticate, roleMiddleware(['ADMIN', 'MANAGER']), agentController.remove);

module.exports = router;
