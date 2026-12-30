const tasksService = require('./tasks.service');
const { successResponse, errorResponse } = require('../../utils/response');
const { getOrganizationId } = require('../../utils/orgId');
const { assertOwnTeam } = require('../../utils/managerTeam');

const OWN_TEAM_ONLY = 'You can only give tasks to people of your own team';

class TasksController {
    async createTask(req, res) {
        try {
            const organizationId = await getOrganizationId(req);
            let creatorId = req.user.employeeId;
            if (!creatorId && req.user.userId) {
                const user = await require('../../config/db').user.findUnique({
                    where: { id: req.user.userId },
                    select: { employeeId: true }
                });
                creatorId = user?.employeeId;
            }
            await assertOwnTeam(req.user, [req.body.employeeId], OWN_TEAM_ONLY);
            const task = await tasksService.createTask(req.body, organizationId, creatorId);
            return successResponse(res, task, 'Task created successfully', 201);
        } catch (error) {
            return errorResponse(res, error.message, error.statusCode || 500);
        }
    }

    async getTasks(req, res) {
        try {
            const organizationId = await getOrganizationId(req);
            let { role, employeeId, userId } = req.user;
            const queryEmployeeId = req.query.employeeId;
            
            // Priority 1: Query param override (requested by user)
            // Priority 2: Token employeeId
            // Priority 3: Database lookup via userId
            let effectiveEmployeeId = (queryEmployeeId && queryEmployeeId !== 'null' && queryEmployeeId !== 'undefined') ? queryEmployeeId : employeeId;

            if (!effectiveEmployeeId && role === 'EMPLOYEE') {
                const user = await require('../../config/db').user.findUnique({
                    where: { id: userId },
                    select: { employeeId: true }
                });
                effectiveEmployeeId = user?.employeeId;
            }


            let filter = {};
            if (role === 'EMPLOYEE' || (queryEmployeeId && queryEmployeeId !== 'null')) {
                filter.employeeId = effectiveEmployeeId;
            }

            const tasks = await tasksService.getTasks(organizationId, filter, req.user);
            return successResponse(res, tasks, 'Tasks retrieved successfully');
        } catch (error) {
            return errorResponse(res, error.message);
        }
    }

    async getBoardTasks(req, res) {
        try {
            const organizationId = await getOrganizationId(req);
            let { role, employeeId, userId } = req.user;
            const queryEmployeeId = req.query.employeeId;
            
            let effectiveEmployeeId = (queryEmployeeId && queryEmployeeId !== 'null' && queryEmployeeId !== 'undefined') ? queryEmployeeId : employeeId;

            if (!effectiveEmployeeId && role === 'EMPLOYEE') {
                const user = await require('../../config/db').user.findUnique({
                    where: { id: userId },
                    select: { employeeId: true }
                });
                effectiveEmployeeId = user?.employeeId;
            }
            
            let filter = {};
            if (role === 'EMPLOYEE' || (queryEmployeeId && queryEmployeeId !== 'null')) {
                filter.employeeId = effectiveEmployeeId;
            }

            const board = await tasksService.getBoardTasks(organizationId, filter, req.user);
            return successResponse(res, board, 'Board tasks retrieved successfully');
        } catch (error) {
            return errorResponse(res, error.message);
        }
    }

    async updateTask(req, res) {
        try {
            if (!['ADMIN', 'MANAGER'].includes(req.user.role)) {
                return res.status(403).json({ success: false, message: "Only admins and managers can edit tasks" });
            }
            const { id } = req.params;
            if (req.user.role === 'MANAGER') {
                const current = await tasksService.assertManagerCanChange(id, req.user.employeeId);
                if (req.body.employeeId && req.body.employeeId !== current.employeeId) await assertOwnTeam(req.user, [req.body.employeeId], OWN_TEAM_ONLY);
            }
            const task = await tasksService.updateTask(id, req.body);
            return successResponse(res, task, 'Task updated successfully');
        } catch (error) {
            return errorResponse(res, error.message, error.statusCode || 500);
        }
    }

    async updateTaskStatus(req, res) {
        try {
            const { id } = req.params;
            const { status } = req.body;
            if (!['BACKLOG', 'IN_OPERATIONS', 'QUALITY_ASSURANCE', 'FINALIZED'].includes(status)) {
                return errorResponse(res, 'Invalid task status', 400);
            }

            if (req.user.role === 'EMPLOYEE') {
                let effectiveEmployeeId = req.user.employeeId;
                if (!effectiveEmployeeId && req.user.userId) {
                    const user = await require('../../config/db').user.findUnique({
                        where: { id: req.user.userId },
                        select: { employeeId: true }
                    });
                    effectiveEmployeeId = user?.employeeId;
                }
                await tasksService.assertEmployeeStatusChange(id, effectiveEmployeeId, status);
            } else if (req.user.role === 'MANAGER') {
                await tasksService.assertManagerCanChange(id, req.user.employeeId);
            } else if (req.user.role !== 'ADMIN') {
                return errorResponse(res, 'You cannot update task status', 403);
            }

            const before = status === 'QUALITY_ASSURANCE' ? await require('../../config/db').task.findUnique({ where: { id }, select: { status: true } }) : null;
            const task = await tasksService.updateTaskStatus(id, status);
            if (status === 'QUALITY_ASSURANCE' && before && before.status !== 'QUALITY_ASSURANCE') {
                await tasksService.notifyTaskInReview(task);
            }
            return successResponse(res, task, 'Task status updated successfully');
        } catch (error) {
            return errorResponse(res, error.message, error.statusCode || 500);
        }
    }

    async deleteTask(req, res) {
        try {
            if (!['ADMIN', 'MANAGER'].includes(req.user.role)) {
                return res.status(403).json({ success: false, message: "Only admins and managers can delete tasks" });
            }
            const { id } = req.params;
            if (req.user.role === 'MANAGER') await tasksService.assertManagerCanChange(id, req.user.employeeId);
            await tasksService.deleteTask(id);
            return successResponse(res, null, 'Task deleted successfully');
        } catch (error) {
            return errorResponse(res, error.message, error.statusCode || 500);
        }
    }

    async startTimer(req, res) {
        try {
            const organizationId = await getOrganizationId(req);
            const taskId = req.params.id || req.body.taskId;
            if (!taskId) {
                return errorResponse(res, 'Task ID is required', 400);
            }

            let effectiveEmployeeId = req.user.employeeId;
            if (!effectiveEmployeeId && req.user.userId) {
                const user = await require('../../config/db').user.findUnique({
                    where: { id: req.user.userId },
                    select: { employeeId: true }
                });
                effectiveEmployeeId = user?.employeeId;
            }

            if (!effectiveEmployeeId) {
                return errorResponse(res, 'Employee profile required to start task timer', 400);
            }

            const source = req.body.source || 'WEB';
            const timer = await tasksService.startTimer(
                taskId,
                effectiveEmployeeId,
                organizationId,
                source,
                req.user.role
            );
            return successResponse(res, timer, 'Task timer started successfully', 201);
        } catch (error) {
            if (error.code === 'ACCOUNT_DEACTIVATED') {
                return res.status(403).json({
                    success: false,
                    code: 'ACCOUNT_DEACTIVATED',
                    message: error.message
                });
            }
            return errorResponse(res, error.message, error.statusCode || 500);
        }
    }

    async stopTimer(req, res) {
        try {
            const organizationId = await getOrganizationId(req);
            const taskId = req.params.id || req.body.taskId;

            let effectiveEmployeeId = req.user.employeeId;
            if (!effectiveEmployeeId && req.user.userId) {
                const user = await require('../../config/db').user.findUnique({
                    where: { id: req.user.userId },
                    select: { employeeId: true }
                });
                effectiveEmployeeId = user?.employeeId;
            }

            if (!effectiveEmployeeId) {
                return errorResponse(res, 'Employee profile required to stop task timer', 400);
            }

            const timer = await tasksService.stopTimer(taskId, effectiveEmployeeId, organizationId);
            return successResponse(res, timer, 'Task timer stopped successfully');
        } catch (error) {
            return errorResponse(res, error.message, error.statusCode || 500);
        }
    }

    async getActiveTimer(req, res) {
        try {
            const organizationId = await getOrganizationId(req);
            let effectiveEmployeeId = req.user.employeeId;
            if (!effectiveEmployeeId && req.user.userId) {
                const user = await require('../../config/db').user.findUnique({
                    where: { id: req.user.userId },
                    select: { employeeId: true }
                });
                effectiveEmployeeId = user?.employeeId;
            }

            // Allow manager/admin to view active timer of a specific employee via query
            if (req.query.employeeId && (req.user.role === 'ADMIN' || req.user.role === 'MANAGER')) {
                effectiveEmployeeId = req.query.employeeId;
            }

            if (!effectiveEmployeeId) {
                return errorResponse(res, 'Employee profile required to query task timer', 400);
            }

            const session = await tasksService.getActiveTimer(effectiveEmployeeId, organizationId);
            return successResponse(res, session, 'Active timer session retrieved');
        } catch (error) {
            return errorResponse(res, error.message, error.statusCode || 500);
        }
    }

    async getTaskTimeLogs(req, res) {
        try {
            const organizationId = await getOrganizationId(req);
            const { id } = req.params;
            const data = await tasksService.getTaskTimeLogs(id, organizationId);
            return successResponse(res, data, 'Task time logs retrieved successfully');
        } catch (error) {
            return errorResponse(res, error.message, error.statusCode || 500);
        }
    }

    async getCycleTimeAnalytics(req, res) {
        try {
            const organizationId = await getOrganizationId(req);
            let { role, employeeId: userEmployeeId, userId } = req.user;
            const { projectId, employeeId, status, startDate, endDate } = req.query;

            let effectiveEmployeeId = (employeeId && employeeId !== 'null' && employeeId !== 'undefined') ? employeeId : userEmployeeId;
            if (!effectiveEmployeeId && role === 'EMPLOYEE') {
                const user = await require('../../config/db').user.findUnique({
                    where: { id: userId },
                    select: { employeeId: true }
                });
                effectiveEmployeeId = user?.employeeId;
            }

            const filter = {};
            if (projectId) filter.projectId = projectId;
            if (role === 'EMPLOYEE') {
                filter.employeeId = effectiveEmployeeId;
            } else if (employeeId) {
                filter.employeeId = employeeId;
            }
            if (status) filter.status = status;
            if (startDate) filter.startDate = startDate;
            if (endDate) filter.endDate = endDate;

            const analytics = await tasksService.getCycleTimeAnalytics(organizationId, filter, req.user);
            return successResponse(res, analytics, 'Cycle time and bottleneck analytics retrieved successfully');
        } catch (error) {
            console.error('Cycle time analytics error:', error);
            return errorResponse(res, error.message);
        }
    }
}

module.exports = new TasksController();
