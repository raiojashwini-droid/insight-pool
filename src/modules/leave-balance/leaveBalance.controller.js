const leaveBalanceService = require('./leaveBalance.service');
const { setQuotaSchema, policySchema, previewSchema, checkSchema } = require('./leaveBalance.validation');
const { successResponse, errorResponse } = require('../../utils/response');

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

const yearOf = (value) => {
    const y = Number.parseInt(value, 10);
    return Number.isInteger(y) && y >= 2000 && y <= 2100 ? y : undefined;
};

const leaveBalanceController = {
    getBalances: async (req, res) => {
        try {
            const data = await leaveBalanceService.getBalances(req.user.organizationId, req.user, {
                employeeId: req.query?.employeeId,
                year: yearOf(req.query?.year),
            });
            return successResponse(res, data, 'Leave balance retrieved', 200);
        } catch (error) {
            return handleErr(res, error, 'Failed to load leave balance');
        }
    },

    getTeamBalances: async (req, res) => {
        try {
            const data = await leaveBalanceService.getTeamBalances(req.user.organizationId, req.user, {
                year: yearOf(req.query?.year),
            });
            return successResponse(res, data, 'Leave balances retrieved', 200);
        } catch (error) {
            return handleErr(res, error, 'Failed to load leave balances');
        }
    },

    check: async (req, res) => {
        try {
            const body = parseBody(checkSchema, req.body);
            const targetId = body.employeeId || req.user.employeeId;
            if (!targetId) return errorResponse(res, 'employeeId is required', 400);
            // Same visibility rule as the balance itself
            await leaveBalanceService.getBalances(req.user.organizationId, req.user, { employeeId: targetId });
            const data = await leaveBalanceService.checkBalance(req.user.organizationId, targetId, body);
            return successResponse(res, data, 'Leave balance checked', 200);
        } catch (error) {
            return handleErr(res, error, 'Failed to check leave balance');
        }
    },

    listQuotas: async (req, res) => {
        try {
            const data = await leaveBalanceService.listQuotas(req.user.organizationId);
            return successResponse(res, data, 'Leave quotas retrieved', 200);
        } catch (error) {
            return handleErr(res, error, 'Failed to load leave quotas');
        }
    },

    setQuota: async (req, res) => {
        try {
            const body = parseBody(setQuotaSchema, req.body);
            const data = await leaveBalanceService.setQuota(req.user.organizationId, body, req.user, req.ip);
            return successResponse(res, data, 'Leave quota saved', 200);
        } catch (error) {
            return handleErr(res, error, 'Failed to save leave quota');
        }
    },

    setPolicy: async (req, res) => {
        try {
            const body = parseBody(policySchema, req.body);
            const data = await leaveBalanceService.setPolicy(req.user.organizationId, body, req.user, req.ip);
            return successResponse(res, data, 'Leave policy saved', 200);
        } catch (error) {
            return handleErr(res, error, 'Failed to save leave policy');
        }
    },

    deletePolicy: async (req, res) => {
        try {
            const data = await leaveBalanceService.deletePolicy(req.user.organizationId, req.query?.employeeId, req.user, req.ip);
            return successResponse(res, data, 'Leave policy removed', 200);
        } catch (error) {
            return handleErr(res, error, 'Failed to remove leave policy');
        }
    },

    preview: async (req, res) => {
        try {
            const body = parseBody(previewSchema, req.body);
            return successResponse(res, leaveBalanceService.preview(body.splits), 'Monthly credit preview', 200);
        } catch (error) {
            return handleErr(res, error, 'Failed to build the preview');
        }
    },

    deleteQuota: async (req, res) => {
        try {
            const data = await leaveBalanceService.deleteQuota(req.user.organizationId, req.params.id, req.user, req.ip);
            return successResponse(res, data, 'Leave quota removed', 200);
        } catch (error) {
            return handleErr(res, error, 'Failed to remove leave quota');
        }
    },
};

module.exports = leaveBalanceController;
