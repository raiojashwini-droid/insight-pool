
const prisma = require('../../config/db');
const bcrypt = require('bcrypt');
const { getRange, loadWorkedTime, sumTimes } = require('../../utils/workedTime');

async function resolveEmployeeWorkLocation(data, organizationId) {
    const requestedMode = data.workMode;
    const requestedZoneId = data.workZoneId;

    if (requestedMode === 'Remote') {
        return {
            workMode: 'Remote',
            location: 'Remote',
            workZoneId: null,
        };
    }

    if (requestedZoneId) {
        const zone = await prisma.workZone.findUnique({ where: { id: requestedZoneId } });
        if (!zone || zone.organizationId !== organizationId) {
            const err = new Error('Selected office/branch does not belong to your organization');
            err.statusCode = 400;
            throw err;
        }
        return {
            workMode: requestedMode || zone.type || 'Office',
            location: zone.name,
            workZoneId: zone.id,
        };
    }

    if (requestedMode === 'Office' || requestedMode === 'Branch') {
        return {
            workMode: requestedMode,
            location: data.location || requestedMode,
            workZoneId: null,
        };
    }

    const fallbackLoc = data.location || 'Remote';
    const lower = fallbackLoc.toLowerCase();
    const inferredMode = lower.includes('office') ? 'Office' : lower.includes('branch') ? 'Branch' : lower.includes('hybrid') ? 'Hybrid' : 'Remote';
    return {
        workMode: inferredMode,
        location: fallbackLoc,
        workZoneId: null,
    };
}

/**
 * Get all employees for an organization with optional filtering
 */
const getEmployees = async (organizationId, filter = {}) => {
    // Today by the organization's clock, the same as the dashboard
    const range = await getRange(organizationId);
    const todayStart = new Date(range.start);
    const todayEnd = new Date(range.end - 1);

    const employees = await prisma.employee.findMany({
        where: {
            organizationId,
            ...filter
        },
        include: {
            team: true,
            workZone: true,
            user: {
                select: {
                    id: true,
                    email: true,
                    role: true
                }
            },
            agent: true,
            tracking: {
                orderBy: { timestamp: 'desc' },
                take: 1
            },
            liveActivities: {
                orderBy: { createdAt: 'desc' },
                take: 1
            },
            attendance: {
                where: {
                    OR: [
                        { clockIn: { gte: todayStart, lte: todayEnd } },
                        { clockOut: null }
                    ]
                },
                orderBy: { clockIn: 'desc' }
            },
            activityLogs: {
                orderBy: { timestamp: 'desc' },
                take: 50
            },
            tasks: {
                where: {
                    status: { in: ['IN_OPERATIONS', 'QUALITY_ASSURANCE'] }
                },
                include: { project: { select: { id: true, name: true } } },
                take: 1
            },
            shifts: {
                orderBy: [{ date: 'desc' }, { updatedAt: 'desc' }],
                take: 1
            }
        },
        orderBy: {
            fullName: 'asc'
        }
    });

    const worked = await loadWorkedTime({
        organizationId,
        employeeId: { in: employees.map(emp => emp.id) },
        range
    });
    const toHours = (sec) => Number((sec / 3600).toFixed(2));

    return employees.map(emp => {
        const today = worked.get(emp.id)?.total || sumTimes([]);

        // Accurate attendance & live presence determination
        const openAttendance = (emp.attendance || []).find(a => a.clockIn && !a.clockOut);
        const hasTodayAttendance = (emp.attendance || []).some(a => {
            const d = a.clockIn ? new Date(a.clockIn) : (a.date ? new Date(a.date) : null);
            return d && d >= todayStart && d <= todayEnd;
        });
        const isClockedIn = !!openAttendance;
        const isPresentToday = hasTodayAttendance || isClockedIn;
        const hasOpenBreakLog = (emp.activityLogs || []).some(
            l => l.activityType === 'BREAK' && (l.duration === 0 || l.duration === null)
        );
        const isOnBreak = openAttendance ? (openAttendance.isOnBreak === true || emp.status === 'BREAK' || hasOpenBreakLog) : false;
        const isIdle = openAttendance ? (emp.status === 'IDLE' || emp.status === 'AFK') : false;
        const isOnline = isClockedIn && !isOnBreak && !isIdle;

        let liveStatus = 'offline';
        if (emp.status === 'DEACTIVATED') {
            liveStatus = 'deactivated';
        } else if (emp.status === 'PENDING' || emp.status === 'INVITED') {
            liveStatus = emp.status.toLowerCase();
        } else if (isClockedIn) {
            if (isOnBreak) liveStatus = 'break';
            else if (isIdle) liveStatus = 'idle';
            else liveStatus = 'online';
        } else {
            liveStatus = 'offline';
        }

        const liveAct = emp.liveActivities?.[0];
        const activeTask = emp.tasks?.[0];
        let activeApp = liveAct?.appName;
        let activeWindow = liveAct?.windowTitle;

        if (!activeApp) {
            if (activeTask) {
                activeApp = activeTask.project?.name || 'Project Work';
                activeWindow = activeTask.name;
            } else if (isOnline) {
                activeApp = 'Active Session';
                activeWindow = 'Waiting for activity...';
            } else {
                activeApp = 'Offline';
                activeWindow = 'No recent activity';
            }
        }

        const rawLoc = emp.location && emp.location !== '-' ? emp.location : (emp.workMode ? emp.workMode : 'Remote');
        const cleanLoc = rawLoc.replace(/^-\s*/, '').replace(/[()]/g, '').trim();

        return {
            ...emp,
            status: liveStatus,
            accountStatus: (emp.status || 'active').toLowerCase(),
            isClockedIn,
            isPresentToday,
            isOnline,
            isOnBreak,
            isIdle,
            productivityScore: today.productivity || 0,
            // null: no computer data today, shown as "-"
            utilizationScore: today.utilization,
            // The day these hours belong to
            hoursDate: range.today,
            totalWorkHours: toHours(today.workTime),
            manualHours: toHours(today.manualTime),
            computerActivityHours: toHours(today.activeTime),
            idleHours: toHours(today.idleTime),
            breakHours: toHours(today.breakTime),
            productiveHours: toHours(today.productiveTime),
            unproductiveHours: toHours(today.unproductiveTime),
            activeApp,
            activeWindow: activeWindow || (isOnline ? 'Active Session' : 'No recent activity'),
            location: cleanLoc || 'Remote',
            workMode: emp.workMode || 'Remote',
            workZoneId: emp.workZoneId || null,
            workZone: emp.workZone || null,
            shiftStartTime: emp.shifts?.[0]?.startTime || '',
            shiftEndTime: emp.shifts?.[0]?.endTime || '',
            shiftDate: emp.shifts?.[0]?.date ? new Date(emp.shifts[0].date).toISOString().split('T')[0] : ''
        };
    });
};

/**
 * Get a single employee by ID
 */
const getEmployeeById = async (id) => {
    return await prisma.employee.findUnique({
        where: { id },
        include: {
            team: true,
            workZone: true,
            shifts: {
                orderBy: [{ date: 'desc' }, { updatedAt: 'desc' }],
                take: 1
            },
            user: {
                select: {
                    id: true,
                    email: true,
                    role: true
                }
            }
        }
    });
};

const upsertEmployeeShift = async (employeeId, organizationId, shiftStartTime, shiftEndTime) => {
    if (!shiftStartTime || !shiftEndTime) return;

    const existingShift = await prisma.shift.findFirst({
        where: { employeeId },
        orderBy: [{ date: 'desc' }, { updatedAt: 'desc' }]
    });

    if (existingShift) {
        await prisma.shift.update({
            where: { id: existingShift.id },
            data: { startTime: shiftStartTime, endTime: shiftEndTime }
        });
    } else {
        const now = new Date();
        await prisma.shift.create({
            data: {
                employeeId,
                organizationId,
                startTime: shiftStartTime,
                endTime: shiftEndTime,
                date: new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12, 0, 0)
            }
        });
    }
};

/**
 * Invite a new employee (creates employee record with INVITED status)
 */
const inviteEmployee = async (data) => {
    // 1. Check if employee already exists with this email
    const existing = await prisma.employee.findUnique({
        where: { email: data.email }
    });
    if (existing) {
        const error = new Error(`Employee with email "${data.email}" already exists.`);
        error.statusCode = 409;
        throw error;
    }

    // 2. Resolve teamId - if not provided or invalid, fallback to first team of org
    let teamId = data.teamId;
    if (teamId) {
        const teamExists = await prisma.team.findUnique({ where: { id: teamId } });
        if (!teamExists) teamId = null;
    }
    if (!teamId) {
        const defaultTeam = await prisma.team.findFirst({
            where: { organizationId: data.organizationId }
        });
        teamId = defaultTeam ? defaultTeam.id : null;
    }

    // 3. Resolve default tracking setting
    const computerType = (data.computerType || 'PERSONAL').toLowerCase();
    let trackingSetting = await prisma.trackingSetting.findFirst({
        where: {
            organizationId: data.organizationId,
            computerType,
            isDefault: true
        }
    });

    if (!trackingSetting) {
        trackingSetting = await prisma.trackingSetting.findFirst({
            where: {
                organizationId: data.organizationId
            }
        });
    }

    const resolvedLoc = await resolveEmployeeWorkLocation(data, data.organizationId);
    const status = data.status || (data.password ? 'ACTIVE' : 'INVITED');

    const employee = await prisma.employee.create({
        data: {
            fullName: data.fullName,
            email: data.email,
            organizationId: data.organizationId,
            teamId,
            workMode: resolvedLoc.workMode,
            location: resolvedLoc.location,
            workZoneId: resolvedLoc.workZoneId,
            computerType: data.computerType || 'PERSONAL',
            trackingSettingId: trackingSetting?.id,
            role: data.role || 'EMPLOYEE',
            speciality: data.speciality ? String(data.speciality).trim() : null,
            gender: data.gender || null,
            status,
            hourlyRate: (data.hourlyRate !== undefined && data.hourlyRate !== null) ? Number(data.hourlyRate) : 0,
            dailyRate: (data.dailyRate !== undefined && data.dailyRate !== null) ? Number(data.dailyRate) : 0,
            avatar: `https://ui-avatars.com/api/?name=${encodeURIComponent(data.fullName)}&background=random`
        },
        include: {
            team: true,
            workZone: true,
            user: { select: { id: true, email: true, role: true } }
        }
    });

    // 4. If password is provided, create linked User login account
    if (data.password) {
        const hashedPassword = await bcrypt.hash(data.password, 10);
        await prisma.user.upsert({
            where: { email: employee.email },
            update: {
                password: hashedPassword,
                role: employee.role,
                name: employee.fullName,
                employeeId: employee.id
            },
            create: {
                email: employee.email,
                password: hashedPassword,
                role: employee.role,
                name: employee.fullName,
                employeeId: employee.id
            }
        });
    }

    if (data.shiftStartTime && data.shiftEndTime) {
        await upsertEmployeeShift(employee.id, employee.organizationId, data.shiftStartTime, data.shiftEndTime);
    }

    return employee;
};

/**
 * Update an existing employee and their linked user record
 */
const updateEmployee = async (id, data) => {
    const { password, ...employeeData } = data;

    // Filter and prepare employee update data
    const updateData = {};
    if (employeeData.fullName !== undefined) updateData.fullName = employeeData.fullName;

    if (employeeData.email !== undefined && employeeData.email.trim() !== '') {
        const normalizedEmail = employeeData.email.trim().toLowerCase();
        const existingEmail = await prisma.employee.findFirst({
            where: { email: normalizedEmail, id: { not: id } }
        });
        if (existingEmail) {
            const error = new Error(`Employee with email "${normalizedEmail}" already exists.`);
            error.statusCode = 409;
            throw error;
        }
        updateData.email = normalizedEmail;
    }
    
    // Sanitize teamId: if empty string, none, or invalid, set to null to avoid foreign key failure
    if (employeeData.teamId !== undefined) {
        if (!employeeData.teamId || employeeData.teamId === '' || employeeData.teamId === 'none') {
            updateData.teamId = null;
        } else {
            const teamExists = await prisma.team.findUnique({ where: { id: employeeData.teamId } });
            updateData.teamId = teamExists ? employeeData.teamId : null;
        }
    }

    if (employeeData.workMode !== undefined || employeeData.workZoneId !== undefined || employeeData.location !== undefined) {
        const existingEmp = await prisma.employee.findUnique({ where: { id }, select: { organizationId: true } });
        if (existingEmp) {
            const resolvedLoc = await resolveEmployeeWorkLocation(employeeData, existingEmp.organizationId);
            updateData.workMode = resolvedLoc.workMode;
            updateData.location = resolvedLoc.location;
            updateData.workZoneId = resolvedLoc.workZoneId;
        }
    }

    if (employeeData.status !== undefined) updateData.status = employeeData.status;
    if (employeeData.role !== undefined) updateData.role = employeeData.role;
    if (employeeData.speciality !== undefined) updateData.speciality = employeeData.speciality ? String(employeeData.speciality).trim() : null;
    if (employeeData.gender !== undefined) updateData.gender = employeeData.gender || null;
    if (employeeData.hourlyRate !== undefined) updateData.hourlyRate = employeeData.hourlyRate;
    if (employeeData.dailyRate !== undefined) updateData.dailyRate = employeeData.dailyRate;
    if (employeeData.avatar !== undefined) updateData.avatar = employeeData.avatar;

    // Update employee record
    const employee = await prisma.employee.update({
        where: { id },
        data: updateData,
        include: { user: { select: { id: true, email: true, role: true } }, workZone: true }
    });

    if (employeeData.shiftStartTime && employeeData.shiftEndTime) {
        await upsertEmployeeShift(employee.id, employee.organizationId, employeeData.shiftStartTime, employeeData.shiftEndTime);
    }

    // Keep linked User name, email and role in sync with Employee
    if ((employeeData.fullName || employeeData.role || updateData.email) && employee.user) {
        const userSyncData = {};
        if (employeeData.fullName) userSyncData.name = employeeData.fullName;
        if (employeeData.role) userSyncData.role = employeeData.role;
        if (updateData.email) userSyncData.email = updateData.email;
        await prisma.user.update({
            where: { id: employee.user.id },
            data: userSyncData
        }).catch(() => {});
    }

    // Lifecycle Hook: If employee is deactivated, close active sessions & deactivate agent
    if (updateData.status === 'DEACTIVATED') {
        const activeAtt = await prisma.attendance.findFirst({
            where: { employeeId: id, clockOut: null }
        });
        if (activeAtt) {
            const now = new Date();
            const duration = Math.max(0, Math.floor((now - activeAtt.clockIn) / 1000));
            await prisma.attendance.update({
                where: { id: activeAtt.id },
                data: { clockOut: now, duration }
            });
        }

        // Auto-stop any running task timer
        try {
            const tasksService = require('../tasks/tasks.service');
            await tasksService.stopActiveTimerForEmployee(id, new Date());
        } catch (e) {
            console.error('[EmployeeService] Auto-stopping task timer on deactivation failed:', e.message);
        }

        // Deactivate agent
        await prisma.agent.updateMany({
            where: { employeeId: id },
            data: { status: 'inactive' }
        });
    }

    // Handle password update or creation of User record
    if (password && password.trim() !== '') {
        const hashedPassword = await bcrypt.hash(password, 10);

        if (employee.user) {
            // Update existing user
            await prisma.user.update({
                where: { id: employee.user.id },
                data: {
                    password: hashedPassword,
                    email: employee.email,
                    name: employee.fullName
                }
            });
        } else {
            // Check if user already exists by email to prevent duplicate email unique constraint error
            const existingUser = await prisma.user.findUnique({ where: { email: employee.email } });
            if (existingUser) {
                await prisma.user.update({
                    where: { id: existingUser.id },
                    data: {
                        password: hashedPassword,
                        employeeId: employee.id,
                        name: employee.fullName,
                        role: employee.role
                    }
                });
            } else {
                await prisma.user.create({
                    data: {
                        email: employee.email,
                        password: hashedPassword,
                        role: employee.role,
                        name: employee.fullName,
                        employeeId: employee.id
                    }
                });
            }
        }
    }

    return await getEmployeeById(id);
};

/**
 * Permanently delete an employee and cascade-clean all associated records.
 */
const deleteEmployee = async (id) => {
    const employee = await prisma.employee.findUnique({
        where: { id },
        include: { user: true }
    });

    if (!employee) {
        throw new Error('Employee not found');
    }

    // Step-by-step cleanup of all related records to ensure zero foreign key constraint violations
    await prisma.activityLog.deleteMany({ where: { employeeId: id } }).catch(() => { });
    await prisma.appUsageLog.deleteMany({ where: { employeeId: id } }).catch(() => { });
    await prisma.attendance.deleteMany({ where: { employeeId: id } }).catch(() => { });
    await prisma.manualTime.deleteMany({ where: { employeeId: id } }).catch(() => { });
    await prisma.projectTimeLog.deleteMany({ where: { employeeId: id } }).catch(() => { });
    await prisma.taskTimeLog.deleteMany({ where: { employeeId: id } }).catch(() => { });
    await prisma.payrollRecord.deleteMany({ where: { employeeId: id } }).catch(() => { });
    await prisma.locationLog.deleteMany({ where: { employeeId: id } }).catch(() => { });
    await prisma.screenshot.deleteMany({ where: { employeeId: id } }).catch(() => { });
    await prisma.liveActivity.deleteMany({ where: { employeeId: id } }).catch(() => { });
    await prisma.shift.deleteMany({ where: { employeeId: id } }).catch(() => { });
    await prisma.projectAssignment.deleteMany({ where: { employeeId: id } }).catch(() => { });
    await prisma.timeOff.deleteMany({ where: { employeeId: id } }).catch(() => { });
    await prisma.auditLog.deleteMany({ where: { userId: id } }).catch(() => { });
    await prisma.goalStakeholder.deleteMany({ where: { employeeId: id } }).catch(() => { });
    await prisma.alertLog.deleteMany({ where: { employeeId: id } }).catch(() => { });
    await prisma.agent.deleteMany({ where: { employeeId: id } }).catch(() => { });
    await prisma.tracking.deleteMany({ where: { employeeId: id } }).catch(() => { });
    await prisma.videoRecording.deleteMany({ where: { employeeId: id } }).catch(() => { });
    try {
    await prisma.timesheet.deleteMany({ where: { employeeId: id } });
} catch (e) { }

// De-assign from tasks instead of deleting tasks
await prisma.task.updateMany({
    where: { employeeId: id },
    data: { employeeId: null }
    }).catch (() => { });

// Delete User record if exists
if (employee.user) {
    await prisma.user.delete({
        where: { id: employee.user.id }
}).catch (() => { });
    } else {
    await prisma.user.deleteMany({
        where: { employeeId: id }
    }).catch(() => { });
}

// Finally delete the employee record from database
return await prisma.employee.delete({
    where: { id }
});
};

module.exports = {
    getEmployees,
    getEmployeeById,
    inviteEmployee,
    updateEmployee,
    deleteEmployee
};
