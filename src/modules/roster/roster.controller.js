const rosterService = require('./roster.service');
const {
    createTemplateSchema,
    updateTemplateSchema,
    setCellSchema,
    copyWeekSchema,
    fillWeekSchema,
} = require('./roster.validation');
const { successResponse, errorResponse } = require('../../utils/response');

const handleErr = (res, error, fallback) => {
    const status = error?.statusCode || 500;
    return errorResponse(res, error?.message || fallback, status);
};

const parseBody = (schema, body) => {
    const result = schema.safeParse(body);
    if (!result.success) {
        const msg = result.error.errors?.[0]?.message || 'Validation failed';
        const err = new Error(msg);
        err.statusCode = 400;
        throw err;
    }
    return result.data;
};

const rosterController = {
    listTemplates: async (req, res) => {
        try {
            const data = await rosterService.listTemplates(req.user.organizationId);
            return successResponse(res, data, 'Shift templates retrieved', 200);
        } catch (error) {
            return handleErr(res, error, 'Failed to load shift templates');
        }
    },

    createTemplate: async (req, res) => {
        try {
            const body = parseBody(createTemplateSchema, req.body);
            const data = await rosterService.createTemplate(req.user.organizationId, body, req.user, req.ip);
            return successResponse(res, data, 'Shift template created', 201);
        } catch (error) {
            return handleErr(res, error, 'Failed to create shift template');
        }
    },

    updateTemplate: async (req, res) => {
        try {
            const body = parseBody(updateTemplateSchema, req.body);
            const data = await rosterService.updateTemplate(req.user.organizationId, req.params.id, body, req.user, req.ip);
            return successResponse(res, data, 'Shift template updated', 200);
        } catch (error) {
            return handleErr(res, error, 'Failed to update shift template');
        }
    },

    deleteTemplate: async (req, res) => {
        try {
            const data = await rosterService.deleteTemplate(req.user.organizationId, req.params.id, req.user, req.ip);
            return successResponse(res, data, 'Shift template deleted', 200);
        } catch (error) {
            return handleErr(res, error, 'Failed to delete shift template');
        }
    },

    getWeek: async (req, res) => {
        try {
            const data = await rosterService.getWeek(req.user.organizationId, req.user, {
                weekStart: req.query?.weekStart,
            });
            return successResponse(res, data, 'Shift roster retrieved', 200);
        } catch (error) {
            return handleErr(res, error, 'Failed to load shift roster');
        }
    },

    setCell: async (req, res) => {
        try {
            const body = parseBody(setCellSchema, req.body);
            const data = await rosterService.setCell(req.user.organizationId, req.user, body);
            return successResponse(res, data, body.templateId === null ? 'Shift cleared' : 'Shift assigned', 200);
        } catch (error) {
            return handleErr(res, error, 'Failed to update shift');
        }
    },

    fillWeek: async (req, res) => {
        try {
            const body = parseBody(fillWeekSchema, req.body);
            const data = await rosterService.fillWeek(req.user.organizationId, req.user, body);
            return successResponse(res, data, body.templateId === null ? 'Week cleared' : 'Week filled', 200);
        } catch (error) {
            return handleErr(res, error, 'Failed to fill week');
        }
    },

    copyWeek: async (req, res) => {
        try {
            const body = parseBody(copyWeekSchema, req.body);
            const data = await rosterService.copyWeek(req.user.organizationId, req.user, body);
            return successResponse(res, data, 'Week copied', 200);
        } catch (error) {
            return handleErr(res, error, 'Failed to copy week');
        }
    },
};

module.exports = rosterController;
