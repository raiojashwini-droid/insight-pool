const service = require('./projectTime.service');
const { entrySchema, machineEntrySchema, listSchema, submitSchema, reviewSchema, reopenSchema } = require('./projectTime.validation');
const { getOrganizationId } = require('../../utils/orgId');
const { successResponse, errorResponse } = require('../../utils/response');

const parse = (schema, value) => {
    const result = schema.safeParse(value || {});
    if (result.success) return result.data;
    throw Object.assign(new Error(result.error.issues[0]?.message || 'Validation failed'), { statusCode: 400 });
};

// Runs one action and answers in the usual shape
const handle = (fallback, okMessage, status, action) => async (req, res) => {
    try {
        const organizationId = await getOrganizationId(req);
        return successResponse(res, await action(organizationId, req), okMessage, status);
    } catch (error) {
        if (error.statusCode) return errorResponse(res, error.message, error.statusCode);
        console.error(`${fallback}:`, error);
        return errorResponse(res, fallback, 500);
    }
};

module.exports = {
    options: handle('Failed to load your projects', 'Projects fetched successfully', 200,
        (org, req) => service.options(org, req.user, req.query.employeeId)),
    list: handle('Failed to load the project time', 'Project time fetched successfully', 200,
        (org, req) => service.list(org, req.user, parse(listSchema, req.query))),
    create: handle('Failed to save the time', 'Time saved', 201,
        (org, req) => service.create(org, req.user, parse(entrySchema, req.body), req.ip)),
    update: handle('Failed to update the time', 'Time updated', 200,
        (org, req) => service.update(org, req.user, req.params.id, (isManual) => parse(isManual ? entrySchema : machineEntrySchema, req.body), req.ip)),
    submitWeek: handle('Failed to submit the week', 'Time submitted for approval', 200,
        (org, req) => service.submitWeek(org, req.user, parse(submitSchema, req.body))),
    listApprovals: handle('Failed to load the approvals', 'Approvals fetched successfully', 200,
        (org) => service.listApprovals(org)),
    reviewWeek: handle('Failed to review the time', 'Time reviewed', 200,
        (org, req) => service.reviewWeek(org, req.user, parse(reviewSchema, req.body), req.ip)),
    reopenWeek: handle('Failed to reopen the week', 'Week reopened', 200,
        (org, req) => service.reopenWeek(org, req.user, parse(reopenSchema, req.body), req.ip)),
    remove: handle('Failed to delete the time', 'Time deleted', 200,
        (org, req) => service.remove(org, req.user, req.params.id, req.ip)),
};
