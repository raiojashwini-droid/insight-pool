const service = require('./timeCost.service');
const { getOrganizationId } = require('../../utils/orgId');
const { successResponse, errorResponse } = require('../../utils/response');

const run = (fallback, action) => async (req, res) => {
    try {
        const organizationId = await getOrganizationId(req);
        return await action(organizationId, req, res);
    } catch (error) {
        if (error.statusCode) return errorResponse(res, error.message, error.statusCode);
        console.error(`${fallback}:`, error);
        return errorResponse(res, fallback, 500);
    }
};

module.exports = {
    summary: run('Failed to load Time & Cost', async (org, req, res) =>
        successResponse(res, await service.summary(org, req.query), 'Time & Cost fetched')),
    project: run('Failed to load the project', async (org, req, res) =>
        successResponse(res, await service.project(org, req.query.projectId, req.query), 'Project fetched')),
    exportCsv: run('Failed to export', async (org, req, res) => {
        const file = await service.exportCsv(org, req.query);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${file.name}"`);
        return res.status(200).send(file.text);
    }),
};
