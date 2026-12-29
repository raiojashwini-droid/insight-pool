const { getOrganizationId } = require('../../utils/orgId');
const projectsService = require('./projects.service');
const prisma = require('../../config/db');
const { successResponse, errorResponse } = require('../../utils/response');
const { outsideTeam, assertOwnTeam } = require('../../utils/managerTeam');

const OWN_TEAM_ONLY = 'You can only add people of your own team to a project. Ask an administrator to add others.';

// The bill rate, the budget and the cost of a project are for admins only: nobody else receives them or can set them
const MONEY_FIELDS = ['billRate', 'billableRate', 'budget', 'totalCosts', 'labourCost', 'budgetUsed', 'costMissing'];
const seesMoney = (req) => String(req.user?.role).toUpperCase() === 'ADMIN';
const withoutMoney = (data) => Object.fromEntries(Object.entries(data || {}).filter(([key]) => !MONEY_FIELDS.includes(key)));

/**
 * The people a manager may save on an existing project: they add and remove their own team only,
 * people of other teams who are already on the project stay.
 */
const peopleForManager = async (user, projectId, employeeIds) => {
    if (user.role !== 'MANAGER' || !Array.isArray(employeeIds)) return employeeIds;
    const [assignments, tasks] = await Promise.all([
        prisma.projectAssignment.findMany({ where: { projectId }, select: { employeeId: true } }),
        prisma.task.findMany({ where: { projectId, employeeId: { not: null } }, select: { employeeId: true } })
    ]);
    const assigned = assignments.map(a => a.employeeId);
    const others = await outsideTeam(user.employeeId, [...employeeIds, ...assigned]);
    // The form also sends back people who only have a task on the project
    const known = new Set([...assigned, ...tasks.map(t => t.employeeId)]);
    if (others.some(id => !known.has(id))) throw Object.assign(new Error(OWN_TEAM_ONLY), { statusCode: 403 });
    return [...new Set([...employeeIds, ...assigned.filter(id => others.includes(id))])];
};

class ProjectsController {
    async createProject(req, res, next) {
        try {
            const organizationId = await getOrganizationId(req);

            if (!organizationId) {
                return errorResponse(res, 'Organization ID is required', 400);
            }

            await assertOwnTeam(req.user, req.body.employeeIds, OWN_TEAM_ONLY);
            const project = await projectsService.createProject(seesMoney(req) ? req.body : withoutMoney(req.body), organizationId);
            return successResponse(res, seesMoney(req) ? project : withoutMoney(project), 'Project created successfully', 201);
        } catch (error) {
            next(error);
        }
    }

    async getProjects(req, res, next) {
        try {
            const organizationId = await getOrganizationId(req);
            let { role, employeeId, userId, email } = req.user || {};
            const queryEmployeeId = req.query.employeeId;

            let effectiveEmployeeId = (queryEmployeeId && queryEmployeeId !== 'null' && queryEmployeeId !== 'undefined')
                ? queryEmployeeId
                : employeeId;

            const isEmployeeRole = String(role).toUpperCase() === 'EMPLOYEE';

            if (!effectiveEmployeeId && isEmployeeRole) {
                if (userId) {
                    const u = await prisma.user.findUnique({
                        where: { id: userId },
                        select: { employeeId: true }
                    });
                    effectiveEmployeeId = u?.employeeId;
                }
                if (!effectiveEmployeeId && email) {
                    const emp = await prisma.employee.findFirst({
                        where: { email },
                        select: { id: true }
                    });
                    effectiveEmployeeId = emp?.id;
                }
            }

            let filter = {};
            if (isEmployeeRole || (queryEmployeeId && queryEmployeeId !== 'null')) {
                filter.employeeId = effectiveEmployeeId;
            }


            // Employees get only their own tasks and time
            if (isEmployeeRole) {
                if (!effectiveEmployeeId) return successResponse(res, [], 'Projects fetched successfully');
                filter.viewerEmployeeId = effectiveEmployeeId;
            }

            const projects = await projectsService.getProjects(organizationId, filter);
            return successResponse(res, seesMoney(req) ? projects : projects.map(withoutMoney), 'Projects fetched successfully');
        } catch (error) {
            next(error);
        }
    }

    async assignEmployees(req, res, next) {
        try {
            const { projectId, employeeIds } = req.body;
            await assertOwnTeam(req.user, employeeIds, OWN_TEAM_ONLY);
            const result = await projectsService.assignEmployees(projectId, employeeIds);
            return successResponse(res, result, 'Employees assigned successfully');
        } catch (error) {
            next(error);
        }
    }

    async updateProject(req, res, next) {
        try {
            const { id } = req.params;
            // Without the money fields the service keeps the saved rate and budget
            const employeeIds = await peopleForManager(req.user, id, req.body.employeeIds);
            const project = await projectsService.updateProject(id, { ...(seesMoney(req) ? req.body : withoutMoney(req.body)), employeeIds });
            return successResponse(res, seesMoney(req) ? project : withoutMoney(project), 'Project updated successfully');
        } catch (error) {
            next(error);
        }
    }

    async deleteProject(req, res, next) {
        try {
            const { id } = req.params;
            await projectsService.deleteProject(id);
            return successResponse(res, null, 'Project deleted successfully');
        } catch (error) {
            next(error);
        }
    }
}

module.exports = new ProjectsController();
