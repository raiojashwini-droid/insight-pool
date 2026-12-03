const attendanceService = require('./attendance.service');
const prisma = require('../../config/db');
const { successResponse, errorResponse } = require('../../utils/response');
const { getOrganizationId } = require('../../utils/orgId');
const {
    addManualTimeSchema,
    createShiftSchema,
    createTimeOffSchema,
    formatZodError,
} = require('./attendance.validation');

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

            const targetEmployeeId = parsed.data.employeeId || (role === 'EMPLOYEE' ? currentEmployeeId : undefined);
            if (!targetEmployeeId) {
                return errorResponse(res, 'employeeId is required', 400);
            }

            if (role === 'EMPLOYEE' && targetEmployeeId !== currentEmployeeId) {
                return errorResponse(res, 'Access denied: You can only request time off for yourself', 403);
            }

            if (role === 'MANAGER') {
                const scope = await assertManagerTeamScope(req, targetEmployeeId, organizationId);
                if (!scope.allowed) {
                    return errorResponse(res, scope.message, scope.status);
                }
            }

            const data = { ...parsed.data, employeeId: targetEmployeeId, organizationId };
            const timeOff = await attendanceService.createTimeOff(data);
            return successResponse(res, timeOff, 'Time off added successfully');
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
                    return successResponse(res, [], 'Time offs fetched successfully');
                }
                filters.teamId = teamId;
            }

            const timeOffs = await attendanceService.getTimeOffs(organizationId, filters);
            return successResponse(res, timeOffs, 'Time offs fetched successfully');
        } catch (error) {
            const status = error.statusCode || 400;
            return errorResponse(res, error.message, status);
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
