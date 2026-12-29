const service = require('./phases.service');
const { getOrganizationId } = require('../../utils/orgId');
const { successResponse, errorResponse } = require('../../utils/response');

// Runs one action and answers in the usual shape
const handle = (fallback, okMessage, status, action) => async (req, res) => {
    try {
        const organizationId = await getOrganizationId(req);
        const data = await action(organizationId, req);
        return successResponse(res, data, okMessage, status);
    } catch (error) {
        if (!error.statusCode) console.error(`${fallback}:`, error);
        return errorResponse(res, error.message || fallback, error.statusCode || 500);
    }
};

const body = (req) => req.body || {};

module.exports = {
    list: handle('Failed to load phases', 'Phases fetched successfully', 200,
        (org, req) => service.listPhases(org, req.query.projectId, { role: req.user.role, employeeId: req.user.employeeId })),
    create: handle('Failed to create the phase', 'Phase created', 201, (org, req) => service.createPhase(org, body(req))),
    update: handle('Failed to update the phase', 'Phase updated', 200, (org, req) => service.updatePhase(org, req.params.id, body(req))),
    remove: handle('Failed to delete the phase', 'Phase deleted', 200, (org, req) => service.deletePhase(org, req.params.id)),
    reorder: handle('Failed to reorder the phases', 'Phases reordered', 200, (org, req) => service.reorderPhases(org, body(req))),

    listTemplates: handle('Failed to load templates', 'Templates fetched successfully', 200, (org) => service.listTemplates(org)),
    createTemplate: handle('Failed to create the template', 'Template created', 201, (org, req) => service.createTemplate(org, body(req))),
    updateTemplate: handle('Failed to update the template', 'Template updated', 200, (org, req) => service.updateTemplate(org, req.params.id, body(req))),
    deleteTemplate: handle('Failed to delete the template', 'Template deleted', 200, (org, req) => service.deleteTemplate(org, req.params.id)),
    applyTemplate: handle('Failed to apply the template', 'Template applied', 201, (org, req) => service.applyTemplate(org, body(req))),
};
