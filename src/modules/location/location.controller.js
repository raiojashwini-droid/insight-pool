const locationService = require('./location.service');
const { successResponse, errorResponse } = require('../../utils/response');
const { getOrganizationId } = require('../../utils/orgId');

const track = async (req, res) => {
    try {
        const { latitude, longitude, accuracy, source } = req.body;
        const employeeId = req.user.employeeId;

        if (!employeeId) {
            return errorResponse(res, 'Employee profile not found for this user', 400);
        }

        const organizationId = await getOrganizationId(req);

        const result = await locationService.trackLocation({
            employeeId,
            organizationId,
            latitude,
            longitude,
            accuracy,
            source
        });

        return successResponse(res, result, 'Location tracked successfully');
    } catch (error) {
        console.error('Error tracking location:', error);
        return errorResponse(res, error.message);
    }
};

const getHistory = async (req, res) => {
    try {
        const targetEmployeeId = req.params.id || req.params.employeeId;
        const organizationId = await getOrganizationId(req);
        const scope = {
            role: req.user.role,
            teamId: req.user.teamId,
            employeeId: req.user.employeeId,
        };
        const history = await locationService.getLocationHistory(targetEmployeeId, organizationId, scope);
        return successResponse(res, history, 'Location history retrieved');
    } catch (error) {
        return errorResponse(res, error.message, error.statusCode || 400);
    }
};

const getLive = async (req, res) => {
    try {
        const organizationId = await getOrganizationId(req);
        const scope = req.user.role === 'MANAGER'
            ? { role: 'MANAGER', teamId: req.user.teamId }
            : {};
        const liveLocations = await locationService.getLiveLocations(organizationId, scope);
        return successResponse(res, liveLocations, 'Live locations retrieved successfully');
    } catch (error) {
        return errorResponse(res, error.message, error.statusCode || 400);
    }
};

module.exports = {
    track,
    getHistory,
    getLive
};
