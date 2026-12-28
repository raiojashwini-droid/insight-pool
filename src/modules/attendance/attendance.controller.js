const attendanceService = require('./attendance.service');
const prisma = require('../../config/db');
const { successResponse, errorResponse } = require('../../utils/response');
const { getOrganizationId } = require('../../utils/orgId');
const {
    addManualTimeSchema,
    createShiftSchema,
    createTimeOffSchema,
    updateTimeOffSchema,
    reviewTimeOffSchema,
    holidaySchema,
    holidayUpdateSchema,
    holidayBulkSchema,
    formatZodError,
} = require('./attendance.validation');
const holidaysService = require('./holidays.service');
const { workingWeekdays } = require('../../utils/dayPay');
const { getMonthlyAttendance } = require('./monthlyAttendance.service');
const lockService = require('./attendanceLock.service');

// Who is doing an admin action (for the lock log)
const actorOf = async (req) => {
    const id = req.user.employeeId || req.user.id || null;
    let name = null;
    try {
        if (req.user.employeeId) {
            const emp = await prisma.employee.findUnique({ where: { id: req.user.employeeId }, select: { fullName: true } });
            name = emp ? emp.fullName : null;
        }
    } catch { /* the name is only for the log */ }
    return { id, name };
};

async function assertManagerTeamScope(req, targetEmployeeId, organizationId) {
    if (req.user.role !== 'MANAGER') return { allowed: true };
    if (!req.user.teamId) {
        return { allowed: false, status: 403, message: 'Access denied: Manager is not assigned to a team' };
    }
    if (!targetEmployeeId) {
        return { allowed: false, status: 400, message: 'Employee ID is required' };
    }
    const targetEmp = await prisma.employee.findUnique({
        where: { id: targetEmployeeId },
        select: { teamId: true, organizationId: true },
    });
    if (!targetEmp || targetEmp.organizationId !== organizationId || targetEmp.teamId !== req.user.teamId) {
        return { allowed: false, status: 403, message: 'Access denied: Employee is outside your team' };
    }
    return { allowed: true };
}

async function reviewerName(employeeId) {
    if (!employeeId) return null;
    try {
        const emp = await prisma.employee.findUnique({ where: { id: employeeId }, select: { fullName: true } });
        return emp?.fullName || null;
    } catch {
        return null;
    }
}

function hasValidGpsCoords(body = {}) {
    const lat = body?.latitude;
    const lng = body?.longitude;
    return (
        lat !== null &&
        lat !== undefined &&
        lng !== null &&
        lng !== undefined &&
        lat !== '' &&
        lng !== '' &&
        Number.isFinite(Number(lat)) &&
        Number.isFinite(Number(lng)) &&
        Math.abs(Number(lat)) <= 90 &&
        Math.abs(Number(lng)) <= 180
    );
}

const attendanceController = {
    clockIn: async (req, res) => {
        try {
            // Fix: Extract employeeId directly from token payload instead of aliasing user.id
            const { employeeId } = req.user;
            if (!employeeId) throw new Error('User is not linked to an employee profile');

            if (!hasValidGpsCoords(req.body)) {
                return errorResponse(res, 'GPS location is required to Clock In. Please enable Location permission and device GPS.', 400);
            }
            
            const organizationId = await getOrganizationId(req);
            const attendance = await attendanceService.clockIn(employeeId, organizationId, req.body || {});
            return successResponse(res, attendance, 'Clocked in successfully');
        } catch (error) {
            const status = error.statusCode || (error.message.includes('Already clocked in') ? 400 : 500);
            if (error.code || error.data) {
                return res.status(status).json({
                    success: false,
                    message: error.message,
                    ...(error.code ? { code: error.code } : {}),
                    ...(error.data ? { data: error.data } : {})
                });
            }
            return errorResponse(res, error.message, status);
        }
    },

    clockOut: async (req, res) => {
        try {
            const { employeeId } = req.user;
            if (!employeeId) throw new Error('User is not linked to an employee profile');

            if (!hasValidGpsCoords(req.body)) {
                return errorResponse(res, 'GPS location is required to Clock Out. Please enable Location permission and device GPS.', 400);
            }
            
            const attendance = await attendanceService.clockOut(employeeId, null, req.body || {});
            return successResponse(res, attendance, 'Clocked out successfully');
        } catch (error) {
            const status = error.message.includes('No active clock-in') ? 400 : 500;
            return errorResponse(res, error.message, status);
        }
    },

    getTimesheets: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            const { role, employeeId, teamId } = req.user;
            let filters = { ...req.query };

            if (role === 'EMPLOYEE') {
                filters.employeeId = employeeId;
            } else if (role === 'MANAGER') {
                if (filters.employeeId) {
                    const scope = await assertManagerTeamScope(req, filters.employeeId, organizationId);
                    if (!scope.allowed) {
                        return errorResponse(res, scope.message, scope.status);
                    }
                }
                if (!teamId) {
                    return successResponse(res, [], 'Timesheets fetched successfully');
                }
                filters.teamId = teamId;
            }

            const grouped = req.query.grouped !== 'false';
            const timesheets = grouped
                ? await attendanceService.getTimesheetsGrouped(organizationId, filters)
                : await attendanceService.getTimesheets(organizationId, filters);
            return successResponse(res, timesheets, 'Timesheets fetched successfully');
        } catch (error) {
            const status = error.statusCode || 400;
            return errorResponse(res, error.message, status);
        }
    },

    addManualTime: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            const { role } = req.user;

            if (role !== 'ADMIN' && role !== 'MANAGER') {
                return errorResponse(res, 'Access denied: Admin or Manager access required', 403);
            }

            const parsed = addManualTimeSchema.safeParse(req.body);
            if (!parsed.success) {
                return errorResponse(res, formatZodError(parsed.error), 400);
            }

            if (role === 'MANAGER') {
                const scope = await assertManagerTeamScope(req, parsed.data.employeeId, organizationId);
                if (!scope.allowed) {
                    return errorResponse(res, scope.message, scope.status);
                }
            }

            const data = { ...parsed.data, organizationId };
            const manualTime = await attendanceService.addManualTime(data);
            return successResponse(res, manualTime, 'Manual time added successfully');
        } catch (error) {
            const status = error.statusCode || 400;
            return errorResponse(res, error.message, status);
        }
    },

    getManualTimes: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            const { role, teamId } = req.user;
            
            if (role !== 'ADMIN' && role !== 'MANAGER') {
                return errorResponse(res, 'Access denied: Admin or Manager access required', 403);
            }

            let filters = { ...req.query, organizationId };
            if (role === 'MANAGER') {
                if (filters.employeeId) {
                    const scope = await assertManagerTeamScope(req, filters.employeeId, organizationId);
                    if (!scope.allowed) {
                        return errorResponse(res, scope.message, scope.status);
                    }
                }
                if (!teamId) {
                    return successResponse(res, [], 'Manual times fetched successfully');
                }
                filters.teamId = teamId;
            }

            const manualTimes = await attendanceService.getManualTimes(filters);
            return successResponse(res, manualTimes, 'Manual times fetched successfully');
        } catch (error) {
            const status = error.statusCode || 400;
            return errorResponse(res, error.message, status);
        }
    },

    getShifts: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            const { role, employeeId: currentEmployeeId, teamId } = req.user;

            const filters = { ...req.query };
            if (role === 'EMPLOYEE') {
                filters.employeeId = currentEmployeeId;
            } else if (role === 'MANAGER') {
                if (filters.employeeId) {
                    const scope = await assertManagerTeamScope(req, filters.employeeId, organizationId);
                    if (!scope.allowed) {
                        return errorResponse(res, scope.message, scope.status);
                    }
                }
                if (!teamId) {
                    return successResponse(res, [], 'Shifts fetched successfully');
                }
                filters.teamId = teamId;
            }

            const shifts = await attendanceService.getShifts(organizationId, filters);
            return successResponse(res, shifts, 'Shifts fetched successfully');
        } catch (error) {
            const status = error.statusCode || 400;
            return errorResponse(res, error.message, status);
        }
    },

    createShift: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            const { role } = req.user;

            if (role !== 'ADMIN' && role !== 'MANAGER') {
                return errorResponse(res, 'Access denied: Admin or Manager access required', 403);
            }

            const parsed = createShiftSchema.safeParse(req.body);
            if (!parsed.success) {
                return errorResponse(res, formatZodError(parsed.error), 400);
            }

            if (role === 'MANAGER') {
                const scope = await assertManagerTeamScope(req, parsed.data.employeeId, organizationId);
                if (!scope.allowed) {
                    return errorResponse(res, scope.message, scope.status);
                }
            }

            const data = { ...parsed.data, organizationId };
            const shift = await attendanceService.createShift(data);
            return successResponse(res, shift, 'Shift scheduled successfully');
        } catch (error) {
            const status = error.statusCode || 400;
            return errorResponse(res, error.message, status);
        }
    },

    createTimeOff: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            const { role, employeeId: currentEmployeeId } = req.user;

            const parsed = createTimeOffSchema.safeParse(req.body);
            if (!parsed.success) {
                return errorResponse(res, formatZodError(parsed.error), 400);
            }

            const targetEmployeeId = parsed.data.employeeId || (role === 'EMPLOYEE' || role === 'MANAGER' ? currentEmployeeId : undefined);
            if (!targetEmployeeId) {
                return errorResponse(res, 'employeeId is required', 400);
            }

            if (role === 'EMPLOYEE' && targetEmployeeId !== currentEmployeeId) {
                return errorResponse(res, 'Access denied: You can only request time off for yourself', 403);
            }

            // A manager's own leave needs no team; leave for someone else must be inside their team
            if (role === 'MANAGER' && targetEmployeeId !== currentEmployeeId) {
                const scope = await assertManagerTeamScope(req, targetEmployeeId, organizationId);
                if (!scope.allowed) {
                    return errorResponse(res, scope.message, scope.status);
                }
            }

            const target = await prisma.employee.findUnique({
                where: { id: targetEmployeeId },
                select: { role: true, fullName: true }
            });
            const isSelf = targetEmployeeId === currentEmployeeId;

            // An admin's entry, or a manager's entry for a team member, is approved at once.
            // Everything else (an employee, or a manager asking for their own leave) waits for a decision.
            let status = 'PENDING';
            if (role === 'ADMIN') {
                status = 'APPROVED';
            } else if (role === 'MANAGER' && !isSelf) {
                if (target && target.role === 'MANAGER') {
                    return errorResponse(res, "Only an admin can add a manager's leave", 403);
                }
                status = 'APPROVED';
            }

            // Admin / manager entering leave for someone else (e.g. from the roster) may ask to keep it pending
            if (status === 'APPROVED' && parsed.data.status === 'PENDING') {
                status = 'PENDING';
            }

            // Only an admin / manager may go over the leave balance; an employee never can
            const data = { ...parsed.data, employeeId: targetEmployeeId, organizationId, status, allowOverBalance: role !== 'EMPLOYEE' && parsed.data.allowOverBalance === true };
            if (status === 'APPROVED') {
                data.reviewedById = currentEmployeeId || null;
                data.reviewedByName = await reviewerName(currentEmployeeId);
            }
            const timeOff = await attendanceService.createTimeOff(data);
            return successResponse(
                res,
                timeOff,
                status === 'PENDING' ? 'Leave request sent for approval' : 'Time off added successfully'
            );
        } catch (error) {
            const status = error.statusCode || 400;
            return errorResponse(res, error.message, status);
        }
    },

    // Edit a leave (e.g. half day -> full day). Admin: any leave. Manager: only an employee of their own team, never their own.
    updateTimeOff: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            const { role, employeeId: currentEmployeeId, teamId } = req.user;

            const parsed = updateTimeOffSchema.safeParse(req.body);
            if (!parsed.success) {
                return errorResponse(res, formatZodError(parsed.error), 400);
            }

            const leave = await prisma.timeOff.findFirst({
                where: { id: req.params.id, organizationId },
                include: { employee: { select: { role: true, teamId: true } } }
            });
            if (!leave) {
                return errorResponse(res, 'Leave not found', 404);
            }

            if (role === 'MANAGER') {
                if (leave.employeeId === currentEmployeeId) {
                    return errorResponse(res, 'You cannot edit your own leave. Ask an admin.', 403);
                }
                if (leave.employee?.role !== 'EMPLOYEE') {
                    return errorResponse(res, "Only an admin can edit a manager's leave", 403);
                }
                if (!teamId || leave.employee?.teamId !== teamId) {
                    return errorResponse(res, 'Access denied: Employee is outside your team', 403);
                }
            } else if (role !== 'ADMIN') {
                return errorResponse(res, 'Access denied', 403);
            }

            const reviewer = { id: currentEmployeeId || null, name: await reviewerName(currentEmployeeId) };
            const updated = await attendanceService.updateTimeOff(organizationId, req.params.id, { ...parsed.data, allowOverBalance: parsed.data.allowOverBalance === true }, reviewer);
            return successResponse(res, updated, 'Leave updated');
        } catch (error) {
            const status = error.statusCode || 400;
            return errorResponse(res, error.message, status);
        }
    },

    // Approve or reject a leave. Admin: any leave. Manager: only an employee of their own team, never their own.
    reviewTimeOff: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            const { role, employeeId: currentEmployeeId, teamId } = req.user;

            const parsed = reviewTimeOffSchema.safeParse(req.body);
            if (!parsed.success) {
                return errorResponse(res, formatZodError(parsed.error), 400);
            }

            const leave = await prisma.timeOff.findFirst({
                where: { id: req.params.id, organizationId },
                include: { employee: { select: { role: true, teamId: true } } }
            });
            if (!leave) {
                return errorResponse(res, 'Leave request not found', 404);
            }
            if (leave.status !== 'PENDING') {
                return errorResponse(res, 'This leave request was already reviewed', 409);
            }

            if (role === 'MANAGER') {
                if (leave.employeeId === currentEmployeeId) {
                    return errorResponse(res, 'You cannot approve your own leave. Ask an admin.', 403);
                }
                if (leave.employee?.role !== 'EMPLOYEE') {
                    return errorResponse(res, "Only an admin can review a manager's leave", 403);
                }
                if (!teamId || leave.employee?.teamId !== teamId) {
                    return errorResponse(res, 'Access denied: Employee is outside your team', 403);
                }
            } else if (role !== 'ADMIN') {
                return errorResponse(res, 'Access denied', 403);
            }

            const updated = await attendanceService.reviewTimeOff(
                organizationId,
                req.params.id,
                { id: currentEmployeeId || null, name: await reviewerName(currentEmployeeId) },
                parsed.data.decision,
                parsed.data.note,
                parsed.data.isPaid
            );
            return successResponse(res, updated, parsed.data.decision === 'APPROVED' ? 'Leave approved' : 'Leave rejected');
        } catch (error) {
            const status = error.statusCode || 400;
            return errorResponse(res, error.message, status);
        }
    },

    // An employee takes back their own request while it is still pending
    cancelTimeOff: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            const { employeeId: currentEmployeeId } = req.user;
            if (!currentEmployeeId) {
                return errorResponse(res, 'Access denied', 403);
            }
            const result = await attendanceService.cancelTimeOff(organizationId, req.params.id, currentEmployeeId);
            return successResponse(res, result, 'Leave request cancelled');
        } catch (error) {
            const status = error.statusCode || 400;
            return errorResponse(res, error.message, status);
        }
    },

    getTimeOffs: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            const { role, employeeId: currentEmployeeId, teamId } = req.user;

            const filters = { ...req.query };
            if (role === 'EMPLOYEE') {
                filters.employeeId = currentEmployeeId;
            } else if (role === 'MANAGER') {
                if (filters.employeeId) {
                    const scope = await assertManagerTeamScope(req, filters.employeeId, organizationId);
                    if (!scope.allowed) {
                        return errorResponse(res, scope.message, scope.status);
                    }
                }
                if (!teamId) {
                    // A manager without a team still sees their own leave
                    filters.employeeId = currentEmployeeId;
                } else {
                    filters.teamId = teamId;
                }
            }

            const timeOffs = await attendanceService.getTimeOffs(organizationId, filters);
            return successResponse(res, timeOffs, 'Time offs fetched successfully');
        } catch (error) {
            const status = error.statusCode || 400;
            return errorResponse(res, error.message, status);
        }
    },

    // Monthly attendance for the people the requester may see (admin all, manager the team, employee self)
    getMonthlyAttendance: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            const { role, employeeId } = req.user;
            const data = await getMonthlyAttendance(
                organizationId,
                req.query.month,
                { employeeId: req.query.employeeId || undefined, teamId: req.query.teamId || undefined },
                { role, employeeId }
            );
            return successResponse(res, data, 'Monthly attendance fetched successfully');
        } catch (error) {
            return errorResponse(res, error.message, error.statusCode || 400);
        }
    },

    // Month lock: everybody may see which months are locked, only an admin checks, locks and unlocks
    getLocks: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            return successResponse(res, await lockService.list(organizationId), 'Locked months fetched successfully');
        } catch (error) {
            return errorResponse(res, error.message, error.statusCode || 400);
        }
    },
    getLockStatus: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            return successResponse(res, await lockService.status(organizationId, req.query.month), 'Lock status fetched successfully');
        } catch (error) {
            return errorResponse(res, error.message, error.statusCode || 400);
        }
    },
    lockMonth: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            return successResponse(res, await lockService.lock(organizationId, req.body && req.body.month, await actorOf(req)), 'Month locked');
        } catch (error) {
            return errorResponse(res, error.message, error.statusCode || 400);
        }
    },
    unlockMonth: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            const body = req.body || {};
            return successResponse(res, await lockService.unlock(organizationId, body.month, await actorOf(req), body.reason), 'Month unlocked');
        } catch (error) {
            return errorResponse(res, error.message, error.statusCode || 400);
        }
    },

    reopenPerson: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            const body = req.body || {};
            return successResponse(res, await lockService.reopenPerson(organizationId, body.month, body.employeeId, await actorOf(req), body.reason), 'Person reopened for correction');
        } catch (error) {
            return errorResponse(res, error.message, error.statusCode || 400);
        }
    },
    relockPerson: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            const body = req.body || {};
            return successResponse(res, await lockService.relockPerson(organizationId, body.month, body.employeeId, await actorOf(req)), 'Person locked again');
        } catch (error) {
            return errorResponse(res, error.message, error.statusCode || 400);
        }
    },

    // Holidays: everybody in the organization can read them, only an admin changes them
    getHolidays: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            const holidays = await holidaysService.list(organizationId, { year: req.query.year, month: req.query.month });
            // The working days of the week come with the list so the calendar can show the weekly offs
            const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { workDays: true } });
            const working = workingWeekdays(org && org.workDays);
            const workDays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].filter(d => working.has(d.toLowerCase()));
            return successResponse(res, { holidays, workDays }, 'Holidays fetched successfully');
        } catch (error) {
            return errorResponse(res, error.message, error.statusCode || 400);
        }
    },

    createHoliday: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            const parsed = holidaySchema.safeParse(req.body);
            if (!parsed.success) return errorResponse(res, formatZodError(parsed.error), 400);
            const holiday = await holidaysService.create(organizationId, parsed.data, {
                id: req.user.employeeId || null,
                name: await reviewerName(req.user.employeeId)
            });
            return successResponse(res, holiday, 'Holiday added');
        } catch (error) {
            return errorResponse(res, error.message, error.statusCode || 400);
        }
    },

    createHolidays: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            const parsed = holidayBulkSchema.safeParse(req.body);
            if (!parsed.success) return errorResponse(res, formatZodError(parsed.error), 400);
            const result = await holidaysService.createMany(organizationId, parsed.data, {
                id: req.user.employeeId || null,
                name: await reviewerName(req.user.employeeId)
            });
            return successResponse(res, result, result.created ? 'Holidays added' : 'These dates are already holidays');
        } catch (error) {
            return errorResponse(res, error.message, error.statusCode || 400);
        }
    },

    updateHoliday: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            const parsed = holidayUpdateSchema.safeParse(req.body);
            if (!parsed.success) return errorResponse(res, formatZodError(parsed.error), 400);
            const holiday = await holidaysService.update(organizationId, req.params.id, parsed.data);
            return successResponse(res, holiday, 'Holiday updated');
        } catch (error) {
            return errorResponse(res, error.message, error.statusCode || 400);
        }
    },

    deleteHoliday: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            const result = await holidaysService.remove(organizationId, req.params.id);
            return successResponse(res, result, 'Holiday removed');
        } catch (error) {
            return errorResponse(res, error.message, error.statusCode || 400);
        }
    },

    startBreak: async (req, res) => {
        try {
            const { employeeId } = req.user;
            if (!employeeId) {
                return errorResponse(res, 'Work session required: You must be linked to an employee profile to take a break', 400);
            }
            
            const organizationId = await getOrganizationId(req);
            const log = await attendanceService.startBreak(employeeId, organizationId);
            return successResponse(res, log, 'Break started successfully');
        } catch (error) {
            const status = error.statusCode || 400;
            return errorResponse(res, error.message, status);
        }
    },

    endBreak: async (req, res) => {
        try {
            const { employeeId } = req.user;
            if (!employeeId) {
                return errorResponse(res, 'Employee profile not found', 400);
            }
            
            const result = await attendanceService.endBreak(employeeId);
            return successResponse(res, result, 'Break ended successfully');
        } catch (error) {
            const status = error.statusCode || 400;
            return errorResponse(res, error.message, status);
        }
    }
};

module.exports = attendanceController;
