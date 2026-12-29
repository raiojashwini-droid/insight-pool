const bcrypt = require('bcrypt');
const prisma = require('../../config/db');
const { generateToken } = require('../../utils/jwt');
const tokenRevocation = require('../../utils/tokenRevocation');

/**
 * Register a new user and employee
 */
const register = async (userData) => {
    const { name, email, password, role, organizationId, teamId, hourlyRate } = userData;

    // Check if user already exists
    const existingUser = await prisma.user.findUnique({ where: { email } });
    if (existingUser) {
        throw new Error('User already exists with this email');
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);

    // Create Employee and User in a transaction
    return await prisma.$transaction(async (tx) => {
        // 1. Create Employee
        const employee = await tx.employee.create({
            data: {
                fullName: name, // Fixed: fullName instead of name
                email,
                role,
                organizationId,
                teamId,
                hourlyRate,
            },
        });

        // 2. Create User linked to Employee
        const user = await tx.user.create({
            data: {
                email,
                password: hashedPassword,
                role,
                employeeId: employee.id,
            },
        });

        // Generate Token
        const token = generateToken({ 
            userId: user.id, 
            role: user.role, 
            employeeId: employee.id, // Added: include employeeId in token
            organizationId: employee.organizationId 
        });
        return { token, user: { id: user.id, email: user.email, role: user.role, employeeId: employee.id, organizationId: employee.organizationId, teamId: employee.teamId } };
    });
};

/**
 * Login user
 */
const login = async (email, password) => {
    const normalizedEmail = (email || '').trim().toLowerCase();

    // Only the exact email signs in: no other address opens someone else's account
    const user = await prisma.user.findFirst({
        where: { email: normalizedEmail },
        include: { employee: true },
    });

    if (!user) {
        console.warn('[Auth] Sign-in refused: unknown email');
        const err = new Error('Invalid email or password');
        err.statusCode = 401;
        throw err;
    }

    // Check if account is deactivated
    if (user.employee && user.employee.status.toUpperCase() === 'DEACTIVATED') {
        const { createAuditLog } = require('../../utils/audit.util');
        await createAuditLog({
            organizationId: user.employee?.organizationId,
            userId: user.employeeId,
            action: 'User Login',
            status: 'Denied',
            metadata: { reason: 'Account de-activated' }
        });
        const err = new Error('Your account has been deactivated. Please contact your administrator.');
        err.statusCode = 403;
        throw err;
    }

    const isPasswordValid = await bcrypt.compare(password, user.password);
    if (!isPasswordValid) {
        // Log failed login (wrong password)
        const { createAuditLog } = require('../../utils/audit.util');
        await createAuditLog({
            organizationId: user.employee?.organizationId,
            userId: user.employeeId,
            action: 'User Login',
            status: 'Denied',
            metadata: { reason: 'Invalid password' }
        });
        console.warn('[Auth] Sign-in refused: wrong password');
        const err = new Error('Invalid email or password');
        err.statusCode = 401;
        throw err;
    }

    // Every account belongs to a company through its employee record
    if (!user.employee) {
        const employee = await prisma.employee.findFirst({ where: { email: normalizedEmail }, select: { id: true } });
        if (!employee) {
            const err = new Error('Your account is not linked to a company. Please contact your administrator.');
            err.statusCode = 403;
            throw err;
        }
    }

    const token = generateToken({
        userId: user.id,
        role: user.role,
        employeeId: user.employeeId, // Added: include employeeId in token
        organizationId: user.employee?.organizationId
    });

    // Log successful login
    const { createAuditLog } = require('../../utils/audit.util');
    await createAuditLog({
        organizationId: user.employee?.organizationId,
        userId: user.employeeId,
        action: 'User Login',
        status: 'Success'
    });

    // Update employee status to ACTIVE on login (preserve BREAK if currently on break)
    if (user.employeeId) {
        const nextStatus = user.employee?.status === 'BREAK' ? 'BREAK' : 'ACTIVE';
        if (user.employee?.status !== nextStatus) {
            await prisma.employee.update({
                where: { id: user.employeeId },
                data: { status: nextStatus },
            });
        }
        try {
            const { getIO } = require('../../socket/server');
            const io = getIO();
            if (io && user.employee?.organizationId) {
                io.to(`org_${user.employee.organizationId}`).emit('employee:status', {
                    employeeId: user.employeeId,
                    status: nextStatus
                });
            }
        } catch (socketErr) {
            // Non-blocking socket emit
        }
    }

    // Get agent status for employees
    let agentStatus = null;
    if (user.role === 'EMPLOYEE' && user.employeeId) {
        const { getAgentStatus } = require('../agent/agent.service');
        agentStatus = await getAgentStatus(user.employeeId);
    }

    if (user.employeeId) {
        // Fetch active attendance session (any open session for this employee)
        const activeAttendance = await prisma.attendance.findFirst({
            where: { employeeId: user.employeeId, clockOut: null },
            orderBy: { clockIn: 'desc' }
        });
        if (activeAttendance) {
            let openBreak = null;
            const empStatus = user.employee?.status || user.status;
            if (empStatus === 'BREAK') {
                const openBreakLog = await prisma.activityLog.findFirst({
                    where: {
                        employeeId: user.employeeId,
                        activityType: 'BREAK',
                        duration: 0
                    },
                    orderBy: { timestamp: 'desc' }
                });
                openBreak = openBreakLog ? openBreakLog.timestamp : null;
            }

            const completedBreaks = await prisma.activityLog.findMany({
                where: {
                    employeeId: user.employeeId,
                    activityType: 'BREAK',
                    duration: { gt: 0 },
                    timestamp: { gte: activeAttendance.clockIn }
                },
                select: { duration: true }
            });
            const totalBreakSeconds = completedBreaks.reduce((sum, b) => sum + (b.duration || 0), 0);

            user.activeAttendance = {
                ...activeAttendance,
                openBreak,
                totalBreakSeconds
            };
        } else {
            user.activeAttendance = null;
        }
    }

    return {
        token,
        user: {
            id: user.id,
            email: user.email,
            role: user.role,
            status: user.employee?.status || user.status,
            fullName: user.name || user.employee?.fullName || user.email.split('@')[0],
            name: user.name || user.employee?.fullName || user.email.split('@')[0], 
            avatar: user.avatar || user.employee?.avatar || null,
            employeeId: user.employeeId,
            organizationId: user.employee?.organizationId,
            teamId: user.employee?.teamId,
            agentStatus: agentStatus,
            activeAttendance: user.activeAttendance
        },
    };
};

/**
 * Get current user profile
 */
const getMe = async (userId) => {
    const user = await prisma.user.findUnique({
        where: { id: userId },
        select: {
            id: true,
            email: true,
            role: true,
            employeeId: true,
            createdAt: true,
            name: true,
            avatar: true,
            employee: {
                include: {
                    organization: true,
                    team: true,
                },
            },
        },
    });

    if (!user) {
        throw new Error('User not found');
    }

    // Flatten data if employee exists
    if (user.employee) {
        user.fullName = user.name || user.employee.fullName;
        user.name = user.name || user.employee.fullName; // For frontend compatibility
        user.avatar = user.avatar || user.employee.avatar;
        user.status = user.employee.status;
        
        if (user.employee.organization) {
            user.organization = user.employee.organization;
            user.organizationId = user.employee.organizationId;
        }
        user.teamId = user.employee.teamId;
        
        // Add agent status
        if (user.role === 'EMPLOYEE') {
            const { getAgentStatus } = require('../agent/agent.service');
            user.agentStatus = await getAgentStatus(user.employeeId);
        }
        
        // Add active attendance (any open session)
        if (user.employeeId) {
            const activeAttendance = await prisma.attendance.findFirst({
                where: { employeeId: user.employeeId, clockOut: null },
                orderBy: { clockIn: 'desc' }
            });

            if (activeAttendance) {
                let openBreak = null;
                if (user.employee.status === 'BREAK') {
                    const openBreakLog = await prisma.activityLog.findFirst({
                        where: {
                            employeeId: user.employeeId,
                            activityType: 'BREAK',
                            duration: 0
                        },
                        orderBy: { timestamp: 'desc' }
                    });
                    openBreak = openBreakLog ? openBreakLog.timestamp : null;
                }

                const completedBreaks = await prisma.activityLog.findMany({
                    where: {
                        employeeId: user.employeeId,
                        activityType: 'BREAK',
                        duration: { gt: 0 },
                        timestamp: { gte: activeAttendance.clockIn }
                    },
                    select: { duration: true }
                });
                const totalBreakSeconds = completedBreaks.reduce((sum, b) => sum + (b.duration || 0), 0);

                user.activeAttendance = {
                    ...activeAttendance,
                    openBreak,
                    totalBreakSeconds
                };
            } else {
                user.activeAttendance = null;
            }
        }
    } else {
        // Provide fallbacks for users without employee record (like seeded admins)
        user.fullName = user.name || user.email.split('@')[0];
        user.name = user.fullName;
        user.avatar = user.avatar || null;
    }

    return user;
};

/**
 * Update user/employee profile
 */
// A profile photo is a small picture (saved as a data URL, the screen shrinks it first) or an http(s) link.
// null or '' removes it.
const AVATAR_DATA_URL = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
const cleanAvatar = (avatar) => {
    if (avatar === undefined) return undefined;
    if (avatar === null || avatar === '') return null;
    const bad = (message) => Object.assign(new Error(message), { statusCode: 400 });
    if (typeof avatar !== 'string') throw bad('Invalid profile photo');
    if (avatar.startsWith('data:')) {
        if (avatar.length > 60000) throw bad('Profile photo is too large. Please choose a smaller picture.');
        if (!AVATAR_DATA_URL.test(avatar)) throw bad('Profile photo must be a PNG, JPG or WebP picture');
        return avatar;
    }
    if (/^https?:\/\//i.test(avatar) && avatar.length <= 1000) return avatar;
    throw bad('Invalid profile photo');
};

const updateProfile = async (userId, data) => {
    const { name, email } = data;
    const avatar = cleanAvatar(data.avatar);

    return await prisma.$transaction(async (tx) => {
        const user = await tx.user.findUnique({
            where: { id: userId },
            include: { employee: true }
        });

        if (!user) throw new Error('User not found');

        // Update user email, name, and avatar directly
        const updatedUser = await tx.user.update({
            where: { id: userId },
            data: { 
                email: email || user.email,
                name: name || user.name,
                avatar: avatar === undefined ? user.avatar : avatar
            }
        });

        // If employee exists, also sync their data to keep DB consistent
        if (user.employeeId) {
            await tx.employee.update({
                where: { id: user.employeeId },
                data: {
                    fullName: name || user.employee.fullName,
                    email: email || user.email,
                    avatar: avatar === undefined ? user.employee.avatar : avatar
                }
            });
        }

        // The password hash never goes back to the screen
        const { password, ...safeUser } = updatedUser;
        return safeUser;
    });
};

/**
 * Change user password
 */
const changePassword = async (userId, currentPassword, newPassword) => {
    const user = await prisma.user.findUnique({ where: { id: userId }, include: { employee: true } });
    if (!user) throw new Error('User not found');

    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) throw new Error('Invalid current password');

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    await prisma.user.update({
        where: { id: userId },
        data: { password: hashedPassword }
    });

    // Every token made before now stops working, on all devices. The person gets a new one for this device.
    const moment = new Date();
    await tokenRevocation.revokeAllBefore(userId, moment);
    return generateToken({
        userId: user.id,
        role: user.role,
        employeeId: user.employeeId,
        organizationId: user.employee?.organizationId
    });
};

/**
 * Forgot password (Mock)
 */
const forgotPassword = async (email) => {
    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) return; // Silent return for security

};

/**
 * Logout user - update status to OFFLINE
 */
const logout = async (employeeId) => {
    if (!employeeId) return;
    
    const updated = await prisma.employee.update({
        where: { id: employeeId },
        data: { status: 'OFFLINE' },
        select: { id: true, organizationId: true },
    });

    try {
        const { getIO } = require('../../socket/server');
        const io = getIO();
        if (io && updated?.organizationId) {
            io.to(`org_${updated.organizationId}`).emit('employee:status', {
                employeeId: updated.id,
                status: 'OFFLINE'
            });
        }
    } catch (socketErr) {
        // Non-blocking socket emit
    }
};

/**
 * Register a new Admin along with a new Organization and Employee
 */
const registerAdmin = async (adminData) => {
    const { companyName, name, email, password } = adminData;

    // Check if user already exists
    const existingUser = await prisma.user.findUnique({ where: { email } });
    if (existingUser) {
        throw new Error('User already exists with this email');
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);

    // Create Organization, Employee, and User in a transaction
    return await prisma.$transaction(async (tx) => {
        // 1. Create Organization
        const organization = await tx.organization.create({
            data: {
                legalName: companyName,
                timeZone: "UTC+5:30 (IST)", // Set default Indian Standard Time
                workStartTime: "09:00",
                workEndTime: "18:00",
                workDays: "Monday,Tuesday,Wednesday,Thursday,Friday"
            }
        });

        // 2. Create Employee with ADMIN role
        const employee = await tx.employee.create({
            data: {
                fullName: name,
                email,
                role: 'ADMIN',
                organizationId: organization.id,
                status: 'ACTIVE',
                hourlyRate: 0.0,
            },
        });

        // 3. Create User linked to Employee with ADMIN role
        const user = await tx.user.create({
            data: {
                email,
                password: hashedPassword,
                role: 'ADMIN',
                employeeId: employee.id,
                name: name,
            },
        });

        // Generate Token
        const token = generateToken({ 
            userId: user.id, 
            role: user.role, 
            employeeId: employee.id,
            organizationId: employee.organizationId 
        });

        return { 
            token, 
            user: { 
                id: user.id, 
                email: user.email, 
                role: user.role, 
                fullName: employee.fullName,
                name: employee.fullName,
                employeeId: employee.id, 
                organizationId: employee.organizationId 
            } 
        };
    });
};

module.exports = {
    register,
    login,
    getMe,
    logout,
    updateProfile,
    changePassword,
    forgotPassword,
    registerAdmin
};
