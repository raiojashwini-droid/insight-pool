const processMiningService = require('./processMining.service');
const { successResponse, errorResponse } = require('../../utils/response');
const { getOrganizationId } = require('../../utils/orgId');

class ProcessMiningController {
    /**
     * GET /api/process-mining/discovery
     * Returns discovered process graph, PCE, variants, and bottlenecks
     */
    async getProcessDiscovery(req, res) {
        try {
            const orgId = await getOrganizationId(req);
            const data = await processMiningService.discoverProcess(orgId, req.query);
            return successResponse(res, data, 'Process model discovered successfully', 200);
        } catch (error) {
            console.error('Process Mining Error:', error);
            return errorResponse(res, error.message || 'Failed to discover process model', error.statusCode || 500);
        }
    }

    /**
     * GET /api/process-mining/export
     * Returns complete export of mined process data
     */
    async exportProcessReport(req, res) {
        try {
            const orgId = await getOrganizationId(req);
            const report = await processMiningService.exportProcessReport(orgId, req.query);
            return successResponse(res, report, 'Process report exported successfully', 200);
        } catch (error) {
            console.error('Process Mining Export Error:', error);
            return errorResponse(res, error.message || 'Failed to export process report', error.statusCode || 500);
        }
    }
}

module.exports = new ProcessMiningController();
