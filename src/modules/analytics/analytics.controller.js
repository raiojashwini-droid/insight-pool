const analyticsService = require('./analytics.service');
const { successResponse, errorResponse } = require('../../utils/response');
const { getOrganizationId } = require('../../utils/orgId');

const analyticsController = {
    getDashboard: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            const { startDate, endDate } = req.query;
            if (!organizationId) return successResponse(res, null, 'No organization found');
            const metrics = await analyticsService.getDashboardMetrics(organizationId, startDate, endDate);
            return successResponse(res, metrics, 'Dashboard metrics fetched');
        } catch (error) {
            console.error('[Analytics] getDashboard error:', error);
            return errorResponse(res, error.message);
        }
    },

    getTimeline: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            const { startDate, endDate } = req.query;
            if (!organizationId) return successResponse(res, [], 'No organization found');
            const timeline = await analyticsService.getTimeline(organizationId, startDate, endDate);
            return successResponse(res, timeline, 'Timeline fetched');
        } catch (error) {
            return errorResponse(res, error.message);
        }
    },

    getTopEmployees: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            const { startDate, endDate } = req.query;
            if (!organizationId) return successResponse(res, { topProductiveEmployees: [], topUnproductiveEmployees: [] }, 'No organization');
            const data = await analyticsService.getTopEmployees(organizationId, startDate, endDate);
            return successResponse(res, data, 'Top employees fetched');
        } catch (error) {
            return errorResponse(res, error.message);
        }
    },

    getTopTeams: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            const { startDate, endDate } = req.query;
            if (!organizationId) return successResponse(res, { topProductiveTeams: [], topUnproductiveTeams: [] }, 'No organization');
            const data = await analyticsService.getTopTeams(organizationId, startDate, endDate);
            return successResponse(res, data, 'Top teams fetched');
        } catch (error) {
            return errorResponse(res, error.message);
        }
    },

    getCategoryBreakdown: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            const { startDate, endDate } = req.query;
            if (!organizationId) return successResponse(res, [], 'No organization');
            const data = await analyticsService.getCategoryBreakdown(organizationId, startDate, endDate);
            return successResponse(res, data, 'Category breakdown fetched');
        } catch (error) {
            return errorResponse(res, error.message);
        }
    },

    getTimeChampInsights: async (req, res) => {
        try {
            const organizationId = await getOrganizationId(req);
            if (!organizationId) return successResponse(res, null, 'No organization');

            const userRole = (req.user?.role || '').toUpperCase();
            let { startDate, endDate, employeeId, teamId, role } = req.query;
            let isEmployeeView = false;

            if (userRole === 'EMPLOYEE') {
                isEmployeeView = true;
                teamId = null;
                role = null;
                employeeId = req.user.employeeId || null;

                if (!employeeId && (req.user.userId || req.user.id)) {
                    const prisma = require('../../config/db');
                    const u = await prisma.user.findUnique({
                        where: { id: req.user.userId || req.user.id },
                        select: { employeeId: true }
                    });
                    if (u?.employeeId) employeeId = u.employeeId;
                }
                if (!employeeId) {
                    return errorResponse(res, 'Employee profile not found', 404);
                }
            } else if (userRole === 'MANAGER') {
                teamId = req.user.teamId || teamId || null;
            }

            const data = await analyticsService.getTimeChampInsights(organizationId, {
                startDate,
                endDate,
                employeeId: employeeId || null,
                teamId: teamId || null,
                role: role || null,
                isEmployeeView
            });
            return successResponse(res, data, 'TimeChamp insights fetched');
        } catch (error) {
            console.error('[Analytics] getTimeChampInsights error:', error);
            return errorResponse(res, error.message);
        }
    },
};

module.exports = analyticsController;
