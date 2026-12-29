const { Server } = require('socket.io');
const { verifyToken } = require('../utils/jwt');
const { resolveAgentToken } = require('../utils/agentToken');
const { signUploadUrls } = require('../utils/signedUploads');
const prisma = require('../config/db');
const logger = require('../utils/logger');
const tokenRevocation = require('../utils/tokenRevocation');
const activityService = require('../modules/activity/activity.service');
const { HEARTBEAT_SECONDS } = require('../utils/resolveAppActivity');
const { resolveAppActivityForOrg } = require('../utils/resolveAppActivityForOrg');
const { upsertAppUsageLog } = require('../utils/upsertAppUsageLog');
const { corsOriginValidator } = require('../config/cors');
const { restrictOrganizationBroadcasts, staffRoom } = require('./audience');

// In-memory cache for live employee sessions
// Map: employeeId -> { socketId, organizationId, status, lastActivity }
const liveSessions = new Map();

let ioInstance;

const initSocketServer = (server) => {
    const io = new Server(server, {
        cors: {
            origin: corsOriginValidator,
            credentials: true,
            methods: ['GET', 'POST']
        }
    });
    restrictOrganizationBroadcasts(io);
    ioInstance = io;

    // Middleware for Authentication (JWT or Agent Token)
    io.use(async (socket, next) => {
        const token = socket.handshake.auth?.token || socket.handshake.query?.token;

        if (!token) {
            return next(new Error('Authentication required'));
        }

        // 1. Try signed Agent Token
        try {
            const agentAuth = await resolveAgentToken(token);
            if (agentAuth?.deactivated) return next(new Error('Account deactivated'));
            if (agentAuth) {
                const agentId = `agent_${agentAuth.user.employeeId}`;
                socket.user = { ...agentAuth.user, id: agentId, userId: agentId };
                return next();
            }
        } catch (e) {
            logger.error('Agent socket authentication failed:', e.message);
            return next(new Error('Authentication failed'));
        }

        // 2. Try JWT Token
        try {
            const decoded = verifyToken(token);
            if (!decoded) {
                return next(new Error('Invalid token'));
            }

            // Logged out, or the password was changed after this token was made
            if (await tokenRevocation.isRevoked(decoded)) {
                return next(new Error('Session ended'));
            }

            const empId = decoded.employeeId;
            if (empId) {
                const emp = await prisma.employee.findUnique({
                    where: { id: empId },
                    select: { status: true, organizationId: true, teamId: true, role: true }
                });
                // Without an employee there is no company: the one in an old token does not count
                if (!emp) {
                    return next(new Error('Account not linked to a company'));
                }
                if (emp.status === 'DEACTIVATED') {
                    return next(new Error('Account deactivated'));
                }
                socket.user = {
                    ...decoded,
                    organizationId: emp.organizationId,
                    teamId: emp.teamId || decoded.teamId,
                    role: emp.role || decoded.role,
                };
                return next();
            }

            socket.user = decoded;
            next();
        } catch (err) {
            // A database error is not a reason to let someone in: the connection is refused
            logger.error('Socket authentication failed:', err.message);
            next(new Error('Authentication failed'));
        }
    });

    io.on('connection', (socket) => {
        const userId = socket.user.userId || socket.user.id;
        const { employeeId, organizationId, role } = socket.user;
        
        logger.info(`Socket connected: ${socket.id} (User: ${userId}, Role: ${role})`);

        // Handle Employee Connection
        if (employeeId) {
            // Fetch current status and team from DB instead of assuming ONLINE
            prisma.employee.findUnique({
                where: { id: employeeId },
                select: { status: true, teamId: true }
            }).then(emp => {
                const initialStatus = emp?.status || 'ONLINE';
                liveSessions.set(employeeId, {
                    socketId: socket.id,
                    organizationId,
                    teamId: emp?.teamId || socket.user?.teamId || null,
                    status: initialStatus,
                    lastActivity: new Date()
                });

                // Join employee-specific room
                socket.join(`employee_${employeeId}`);

                // Broadcast status update to admins/managers
                io.to(`org_${organizationId}`).emit('employee:status', {
                    employeeId,
                    status: initialStatus
                });
            });
        }

        // Join organization-specific room for broadcasting updates
        if (organizationId) {
            // Only admins and managers receive every organization update
            if (role === 'ADMIN' || role === 'MANAGER') {
                socket.join(`org_${organizationId}`);
                // Join manager-isolated room for sensitive alerts and violations
                socket.join(`org_${organizationId}_managers`);
            } else {
                socket.join(staffRoom(organizationId));
            }
        }

        const inMyOrganization = async (targetEmpId) => {
            if (typeof targetEmpId !== 'string' || !organizationId) return false;
            const emp = await prisma.employee.findFirst({
                where: { id: targetEmpId, organizationId },
                select: { id: true }
            }).catch(() => null);
            return !!emp;
        };

        // Handle Status Override (like 'ON_BREAK' or 'ONLINE')
        socket.on('employee:status_override', async ({ status }) => {
            if (!employeeId) return;
            const session = liveSessions.get(employeeId);
            if (session) {
                session.status = status;
                session.lastActivity = new Date(); // Reset timeout
            }
            if (organizationId) {
                io.to(`org_${organizationId}`).emit('employee:status', {
                    employeeId,
                    status
                });
            }
        });

        // Handle Live Activity
        socket.on('employee:activity', async (data) => {
            if (!employeeId) return;

            const { activeApp, activeWindow, keystrokes, mouseClicks, idleTime } = data;

            // Update session cache
            const session = liveSessions.get(employeeId);
            if (session) {
                session.lastActivity = new Date();
                
                if (session.status === 'DEACTIVATED') return;

                let newStatus = session.status === 'BREAK' ? 'BREAK' : (idleTime >= 180 ? 'IDLE' : 'ONLINE');
                
                if (session.status !== newStatus) {
                    session.status = newStatus;
                    io.to(`org_${organizationId}`).emit('employee:status', {
                        employeeId,
                        status: newStatus
                    });
                }
            }

            try {
                // Store in DB (Live heartbeat)
                await prisma.liveActivity.create({
                    data: {
                        employeeId,
                        organizationId,
                        activeApp: activeApp || 'Unknown',
                        activeWindow: activeWindow || 'Unknown',
                        keystrokes: keystrokes || 0,
                        mouseClicks: mouseClicks || 0,
                        idleTime: idleTime || 0
                    }
                });

                const activityType = idleTime >= 180 ? 'IDLE' : 'ACTIVE';
                const session = liveSessions.get(employeeId);
                const employeeTeamId = session?.teamId || socket.user?.teamId || null;
                const { cleanAppName, productivity, appCategory, appDomain } = await resolveAppActivityForOrg(
                    organizationId,
                    activeApp,
                    activeWindow,
                    employeeTeamId
                );

                await activityService.createActivityLog({
                    employeeId,
                    organizationId,
                    activityType,
                    productivity,
                    duration: HEARTBEAT_SECONDS,
                    appWebsite: cleanAppName,
                    timestamp: new Date()
                });

                if (activityType === 'ACTIVE') {
                    await upsertAppUsageLog({
                        employeeId,
                        organizationId,
                        appName: cleanAppName,
                        domain: appDomain,
                        category: appCategory,
                        productivity,
                    });
                }

                // Broadcast to admin dashboard with clean app name
                io.to(`org_${organizationId}`).emit('activity:update', {
                    employeeId,
                    ...data,
                    activeApp: cleanAppName,  // send clean name to frontend
                    timestamp: new Date()
                });

                // Developer 4: Alert Evaluation on Live Socket Activity (Non-blocking)
                try {
                    const alertsService = require('../modules/alerts/alerts.service');
                    alertsService.evaluateContinuousIdle({
                        employeeId,
                        organizationId,
                        idleTime,
                        timestamp: new Date()
                    }).catch(() => {});

                    alertsService.evaluateProhibitedApp({
                        employeeId,
                        organizationId,
                        activeApp,
                        activeWindow
                    }).catch(() => {});
                } catch (evalErr) {}
            } catch (err) {
                logger.error('Error saving live activity:', err);
            }
        });

        // Handle Screenshots
        socket.on('employee:screenshot', (data) => {
            if (!organizationId) return;
            // Broadcast event to listeners (ScreenshotMonitoring page)
            io.to(`org_${organizationId}`).emit('screenshot:new', data);
        });

        // ─── WebRTC Live Monitoring Events ───────────────────────────────────
        
        // 1. Admin requests to view live: Admin -> Employee (Broadcasting to all sessions of this employee)
        socket.on('live:request', async ({ employeeId: targetEmpId }) => {
            if (role !== 'ADMIN' && role !== 'MANAGER') return;
            if (!targetEmpId || !organizationId) return;
            const emp = await prisma.employee.findFirst({
                where: { id: targetEmpId, organizationId },
                select: { id: true }
            }).catch(() => null);
            if (!emp) return;

            // Emit to the entire employee room so that any active tracker session can respond
            io.to(`employee_${targetEmpId}`).emit('live:request', { requesterId: socket.id });
            logger.info(`Live request from ${socket.id} to employee room employee_${targetEmpId}`);
        });

        // 1b. Admin stops viewing live screen
        socket.on('live:stop', async ({ employeeId: targetEmpId }) => {
            if (role !== 'ADMIN' && role !== 'MANAGER') return;
            if (!targetEmpId || !organizationId) return;
            const emp = await prisma.employee.findFirst({
                where: { id: targetEmpId, organizationId },
                select: { id: true }
            }).catch(() => null);
            if (!emp) return;

            io.to(`employee_${targetEmpId}`).emit('live:stop', { requesterId: socket.id });
        });

        // 2. Employee sends offer: Employee -> Requester (Admin)
        socket.on('live:offer', ({ requesterId, offer }) => {
            if (!employeeId) return;
            // Include fromId so admin knows which specific socket to answer to
            io.to(requesterId).emit('live:offer', { employeeId, offer, fromId: socket.id });
        });

        // 3. Admin sends answer: Admin -> Employee
        socket.on('live:answer', ({ employeeId, answer, targetId }) => {
            if (role !== 'ADMIN' && role !== 'MANAGER') return;
            
            // If we have a specific target socket (from the offer), use it
            if (targetId) {
                io.to(targetId).emit('live:answer', { answer });
            } else {
                // Fallback to room or first session (less reliable)
                const session = liveSessions.get(employeeId);
                if (session && session.socketId) {
                    io.to(session.socketId).emit('live:answer', { answer });
                }
            }
        });

        // 4. ICE Candidates exchange: Bidirectional
        socket.on('live:candidate', async ({ targetId, candidate, forEmployeeId }) => {
            if (targetId) {
                // Point-to-point delivery
                io.to(targetId).emit('live:candidate', { candidate, employeeId: forEmployeeId });
            } else if (forEmployeeId && await inMyOrganization(forEmployeeId)) {
                // Fallback to rooms for employee-targeted candidates
                io.to(`employee_${forEmployeeId}`).emit('live:candidate', { candidate });
            }
        });

        socket.on('admin:notify_employee', async ({ employeeId, title, type }) => {
            if ((role === 'ADMIN' || role === 'MANAGER') && await inMyOrganization(employeeId)) {
                io.to(`employee_${employeeId}`).emit('employee:notification', { title, type });
            }
        });

        socket.on('disconnect', async () => {
            logger.info(`Socket disconnected: ${socket.id}`);
            
            if (employeeId) {
                const session = liveSessions.get(employeeId);
                if (session && session.socketId === socket.id) {
                    liveSessions.delete(employeeId);

                    // Do not mark OFFLINE if employee still has another active socket (e.g. desktop agent + browser tab)
                    // or has an open attendance session (clock-out / stale sweep handles offline transition cleanly).
                    try {
                        const remainingSockets = await io.in(`employee_${employeeId}`).fetchSockets();
                        if (remainingSockets.length > 0) {
                            return;
                        }
                        const openAttendance = await prisma.attendance.findFirst({
                            where: { employeeId, clockOut: null },
                            select: { id: true }
                        });
                        if (openAttendance) {
                            return;
                        }
                    } catch (e) {
                        // Fall through to status check
                    }
                    
                    // Guard: Don't emit OFFLINE if already DEACTIVATED
                    if (session.status !== 'DEACTIVATED') {
                        io.to(`org_${organizationId}`).emit('employee:status', {
                            employeeId,
                            status: 'OFFLINE'
                        });
                    }
                }
            }
        });
    });

    return io;
};

/**
 * Update a session status from outside (e.g., AttendanceService)
 */
const updateSessionStatus = (employeeId, status) => {
    const session = liveSessions.get(employeeId);
    if (session) {
        session.status = status;
        session.lastActivity = new Date();
        if (ioInstance) {
            ioInstance.to(`org_${session.organizationId}`).emit('employee:status', {
                employeeId,
                status
            });
        }
        return true;
    }
    return false;
};

const getLiveSessions = () => liveSessions;
const getIO = () => ioInstance;

/**
 * Emit an event strictly to managers/admins of an organization
 */
const emitToManagers = (organizationId, event, data) => {
    if (ioInstance && organizationId) {
        ioInstance.to(`org_${organizationId}_managers`).emit(event, signUploadUrls(data));
    }
};

module.exports = { initSocketServer, getLiveSessions, getIO, updateSessionStatus, emitToManagers };
