const { managerTeamId, assertOwnTeam } = require('../../utils/managerTeam');
const employeesService = require('./employees.service');
const invitationService = require('../auth/invitation.service');
const { inviteEmployeeSchema, updateEmployeeSchema } = require('./employees.validation');
const { getOrganizationId } = require('../../utils/orgId');
const prisma = require('../../config/db');

// Pay is for the admin and for the person themselves
const PAY_FIELDS = ['dailyRate', 'hourlyRate', 'payRateType'];
const forViewer = (user, employee) => (user.role === 'ADMIN' || employee.id === user.employeeId
    ? employee
    : Object.fromEntries(Object.entries(employee).filter(([key]) => !PAY_FIELDS.includes(key))));

const getEmployees = async (req, res, next) => {
    try {
        const orgId = await getOrganizationId(req);
        const { role, employeeId: currentEmployeeId } = req.user;

        let filter = {};
        if (role === 'EMPLOYEE') {
            // Employees see only themselves
            filter = { id: currentEmployeeId };
        } else if (role === 'MANAGER') {
            // A manager who is not in any team has nobody to manage yet: the list stays empty
            const teamId = await managerTeamId(currentEmployeeId);
            if (!teamId) {
                return res.status(200).json({ success: true, data: [] });
            }
            filter = { role: 'EMPLOYEE', teamId };
        }
        // ADMIN sees all members in the organization

        const employees = await employeesService.getEmployees(orgId, filter);

        // Map to industry/insightful format
        const formattedEmployees = employees.map(emp => {
            let agentStatus = 'inactive';
            let lastSeen = null;
            let currentActivity = 'Idle';
            let activeApp = '';
            let activeWindow = '';

            if (emp.liveActivities && emp.liveActivities.length > 0) {
                activeApp = emp.liveActivities[0].activeApp;
                activeWindow = emp.liveActivities[0].activeWindow;
            }

            if (emp.agent) {
                lastSeen = emp.agent.lastSeen;
                const isRecent = new Date() - new Date(lastSeen) < 5 * 60 * 1000;
                if (emp.agent.status === 'active' && isRecent) {
                    agentStatus = 'active';
                }
            }

            if (emp.tracking && emp.tracking.length > 0) {
                currentActivity = emp.tracking[0].activityStatus || 'Idle';
            }

            const WORK_MODES = ['Remote', 'Office', 'Hybrid'];
            const workMode = emp.workMode || (WORK_MODES.includes(emp.location) ? emp.location : 'Remote');
            const liveLocation = emp.location && !WORK_MODES.includes(emp.location)
                ? emp.location
                : (emp.tracking?.[0]?.location?.split(',')[0]?.trim() || null);
            const locationDisplay = `${liveLocation || '—'} (${workMode})`;

            return {
                id: emp.id,
                name: emp.fullName, // Map fullName to name for frontend compatibility
                email: emp.email,
                team: emp.team ? emp.team.name : 'Unassigned',
                location: locationDisplay,
                rawLocation: emp.location,
                liveLocation,
                workMode,
                status: emp.status.toLowerCase(),
                accountStatus: emp.accountStatus || emp.status.toLowerCase(),
                avatar: emp.avatar || `https://ui-avatars.com/api/?name=${encodeURIComponent(emp.fullName)}&background=random`,
                role: emp.role,
                speciality: emp.speciality || null,
                gender: emp.gender || null,
                organizationId: emp.organizationId,
                teamId: emp.teamId,
                computerType: emp.computerType,
                hourlyRate: emp.hourlyRate,
                payRateType: emp.payRateType,
                dailyRate: emp.dailyRate,
                shiftStartTime: emp.shiftStartTime || '',
                shiftEndTime: emp.shiftEndTime || '',
                shiftDate: emp.shiftDate || '',
                agentStatus,
                lastSeen,
                currentActivity,
                activeApp,
                activeWindow
            };
        });

        res.status(200).json({
            success: true,
            data: formattedEmployees.map(emp => forViewer(req.user, emp))
        });
    } catch (error) {
        next(error);
    }
};

const getEmployeeById = async (req, res, next) => {
    try {
        const { id } = req.params;
        const employee = await employeesService.getEmployeeById(id);

        if (!employee) {
            return res.status(404).json({
                success: false,
                message: "Employee not found"
            });
        }

        if (req.user.role === 'MANAGER' && employee.role === 'ADMIN') {
            return res.status(403).json({
                success: false,
                message: "Access denied: You cannot view admin profile"
            });
        }

        await assertOwnTeam(req.user, [employee.id]);

        const formattedEmployee = forViewer(req.user, {
            ...employee,
            name: employee.fullName,
            team: employee.team ? employee.team.name : 'Unassigned',
            status: employee.status.toLowerCase()
        });

        res.status(200).json({
            success: true,
            data: formattedEmployee
        });
    } catch (error) {
        next(error);
    }
};

const inviteEmployee = async (req, res, next) => {
    try {
        if (req.user.role !== 'ADMIN' && req.user.role !== 'MANAGER') {
            return res.status(403).json({ success: false, message: "Unauthorized" });
        }
        const orgId = await getOrganizationId(req); // never from the request body
        const validatedData = inviteEmployeeSchema.parse({
            ...req.body,
            organizationId: orgId
        });
        
        // A manager adds people to their own team only, and does not set pay
        if (req.user.role === 'MANAGER') {
            const teamId = await managerTeamId(req.user.employeeId);
            if (!teamId) return res.status(403).json({ success: false, message: 'You are not in a team yet. Ask an administrator to add you to one.' });
            validatedData.teamId = teamId;
            PAY_FIELDS.forEach(field => delete validatedData[field]);
        }

        const role = validatedData.role || 'EMPLOYEE';
        
        // 1. Create employee in DB (status: ACTIVE or INVITED)
        const employee = await employeesService.inviteEmployee(validatedData);
        
        let inviteResult = {};
        try {
            if (role === 'EMPLOYEE' && validatedData.computerType === 'PERSONAL') {
                inviteResult = await invitationService.sendEmployeeAgentInvitation({
                    email: validatedData.email,
                    fullName: validatedData.fullName,
                    organizationId: validatedData.organizationId,
                    workMode: validatedData.location || 'Remote',
                });
            } else {
                inviteResult = await invitationService.sendInvitation(
                    validatedData.email,
                    role,
                    validatedData.organizationId,
                    validatedData.fullName,
                    employee.id
                );
            }
        } catch (inviteErr) {
            console.warn('[InviteEmployee] Email delivery skipped/simulated:', inviteErr.message);
            inviteResult = { emailSent: false, emailSimulated: true, emailError: inviteErr.message };
        }

        return res.status(201).json({
            success: true,
            message: 'Employee created and saved to database successfully',
            data: forViewer(req.user, employee),
            ...inviteResult,
        });
    } catch (error) {
        console.error('[EmployeeController] Error creating employee:', error);
        return res.status(error.statusCode || 400).json({
            success: false,
            message: error.message || 'Failed to add employee'
        });
    }
};

const updateEmployee = async (req, res, next) => {
    try {
        if (req.user.role !== 'ADMIN' && req.user.role !== 'MANAGER') {
            return res.status(403).json({ success: false, message: "Only admins and managers can update employees" });
        }
        const { id } = req.params;
        const validatedData = updateEmployeeSchema.parse(req.body);
        if (req.user.role === 'MANAGER') {
            await assertOwnTeam(req.user, [id]);
            // The team and the pay of a person are changed by an admin only
            if (validatedData.teamId !== undefined && validatedData.teamId !== await managerTeamId(req.user.employeeId)) {
                return res.status(403).json({ success: false, message: 'Only an administrator can move an employee to another team' });
            }
            ['teamId', ...PAY_FIELDS].forEach(field => delete validatedData[field]);
        }
        const employee = await employeesService.updateEmployee(id, validatedData);
        
        // Map to industry/insightful format for frontend consistency
        const WORK_MODES = ['Remote', 'Office', 'Hybrid'];
        const workMode = employee.workMode || (WORK_MODES.includes(employee.location) ? employee.location : 'Remote');
        const liveLocation = employee.location && !WORK_MODES.includes(employee.location) ? employee.location : null;
        const locationDisplay = `${liveLocation || '—'} (${workMode})`;

        const formattedEmployee = {
            ...employee,
            name: employee.fullName,
            team: employee.team ? employee.team.name : 'Unassigned',
            location: locationDisplay,
            rawLocation: employee.location,
            workMode,
            status: employee.status.toLowerCase(),
            accountStatus: employee.status.toLowerCase(),
            shiftStartTime: employee.shifts?.[0]?.startTime || '',
            shiftEndTime: employee.shifts?.[0]?.endTime || '',
            avatar: employee.avatar || `https://ui-avatars.com/api/?name=${encodeURIComponent(employee.fullName)}&background=random`
        };

        res.status(200).json({
            success: true,
            message: "Employee updated successfully",
            data: forViewer(req.user, formattedEmployee)
        });
    } catch (error) {
        next(error);
    }
};

const deleteEmployee = async (req, res, next) => {
    try {
        if (req.user.role !== 'ADMIN' && req.user.role !== 'MANAGER') {
            return res.status(403).json({ success: false, message: "Only admins and managers can delete employees" });
        }
        const { id } = req.params;
        await employeesService.deleteEmployee(id);
        res.status(200).json({
            success: true,
            message: "Employee deleted successfully (deactivated)"
        });
    } catch (error) {
        next(error);
    }
};

module.exports = {
    getEmployees,
    getEmployeeById,
    inviteEmployee,
    updateEmployee,
    deleteEmployee
};
