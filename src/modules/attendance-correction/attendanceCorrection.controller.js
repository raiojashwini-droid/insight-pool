const service = require('./attendanceCorrection.service');
const { requestSchema, adminEditSchema, editSchema, reviewSchema, listSchema } = require('./attendanceCorrection.validation');
const { successResponse, errorResponse } = require('../../utils/response');
const prisma = require('../../config/db');

const handleErr = (res, error, fallback) => errorResponse(res, error?.message || fallback, error?.statusCode || 500);

const parseBody = (schema, body) => {
    const result = schema.safeParse(body);
    if (!result.success) {
        const err = new Error(result.error.errors?.[0]?.message || 'Validation failed');
        err.statusCode = 400;
        throw err;
    }
    return result.data;
};

// The reviewer's name, saved with the decision
const nameOf = async (employeeId) => {
    if (!employeeId) return null;
    try {
        const emp = await prisma.employee.findUnique({ where: { id: employeeId }, select: { fullName: true } });
        return emp ? emp.fullName : null;
    } catch {
        return null;
    }
};

module.exports = {
    create: async (req, res) => {
        try {
            const body = parseBody(requestSchema, req.body);
            const data = await service.create(req.user.organizationId, req.user, body);
            return successResponse(res, data, 'Correction request sent for approval', 201);
        } catch (error) {
            return handleErr(res, error, 'Failed to send the correction request');
        }
    },

    list: async (req, res) => {
        try {
            const filters = parseBody(listSchema, req.query || {});
            const data = await service.list(req.user.organizationId, req.user, filters);
            return successResponse(res, data, 'Corrections retrieved');
        } catch (error) {
            return handleErr(res, error, 'Failed to load corrections');
        }
    },

    review: async (req, res) => {
        try {
            const body = parseBody(reviewSchema, req.body);
            const reviewer = { ...req.user, name: await nameOf(req.user.employeeId) };
            const data = await service.review(req.user.organizationId, reviewer, req.params.id, body.decision, body.note);
            return successResponse(res, data, body.decision === 'APPROVED' ? 'Correction approved' : 'Correction rejected');
        } catch (error) {
            return handleErr(res, error, 'Failed to review the correction');
        }
    },

    cancel: async (req, res) => {
        try {
            const data = await service.cancel(req.user.organizationId, req.user, req.params.id);
            return successResponse(res, data, 'Correction request cancelled');
        } catch (error) {
            return handleErr(res, error, 'Failed to cancel the request');
        }
    },

    edit: async (req, res) => {
        try {
            const body = parseBody(editSchema, req.body);
            const admin = { ...req.user, name: await nameOf(req.user.employeeId) };
            const data = await service.edit(req.user.organizationId, admin, req.params.id, body, req.ip);
            return successResponse(res, data, 'Correction updated');
        } catch (error) {
            return handleErr(res, error, 'Failed to update the correction');
        }
    },

    adminEdit: async (req, res) => {
        try {
            const body = parseBody(adminEditSchema, req.body);
            const admin = { ...req.user, name: await nameOf(req.user.employeeId) };
            const data = await service.adminEdit(req.user.organizationId, admin, body, req.ip);
            return successResponse(res, data, 'Attendance updated', 201);
        } catch (error) {
            return handleErr(res, error, 'Failed to edit the attendance');
        }
    },
};
