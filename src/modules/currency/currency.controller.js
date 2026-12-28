const { z } = require('zod');
const prisma = require('../../config/db');
const currencyService = require('./currency.service');
const { successResponse, errorResponse } = require('../../utils/response');
const { getOrganizationId } = require('../../utils/orgId');

const switchSchema = z.object({
    to: z.string().min(3).max(3),
    expectedRate: z.number().positive().optional(),
    confirm: z.literal(true, { errorMap: () => ({ message: 'Confirmation is required' }) })
});

const handle = (fn) => async (req, res) => {
    try {
        const organizationId = await getOrganizationId(req);
        return await fn(req, res, organizationId);
    } catch (error) {
        return errorResponse(res, error.message || 'Something went wrong', error.statusCode || 500);
    }
};

// Any signed-in user: every screen formats money in this currency
const getSettings = handle(async (req, res, organizationId) => {
    const settings = await currencyService.getSettings(organizationId);
    // Only the admin sees the choices, the switch history and whether the rate service is ready
    if (req.user.role === 'ADMIN') {
        const choices = await currencyService.supportedFor(settings.currency);
        settings.supported = choices.list;
        settings.supportedFromService = choices.fromService;
        settings.history = await currencyService.getHistory(organizationId);
    } else {
        delete settings.rateApiConfigured;
    }
    return successResponse(res, settings, 'Currency fetched successfully');
});

const preview = handle(async (req, res, organizationId) => {
    const result = await currencyService.preview(organizationId, req.query.to);
    return successResponse(res, result, 'Currency switch preview');
});

const switchCurrency = handle(async (req, res, organizationId) => {
    const parsed = switchSchema.safeParse(req.body);
    if (!parsed.success) {
        const message = (parsed.error.issues || []).map(i => i.message).join(', ') || 'Invalid request';
        return errorResponse(res, message, 400);
    }
    let name = null;
    if (req.user.employeeId) {
        const me = await prisma.employee.findUnique({ where: { id: req.user.employeeId }, select: { fullName: true } });
        name = me && me.fullName;
    }
    const result = await currencyService.switchCurrency(organizationId, parsed.data.to, {
        expectedRate: parsed.data.expectedRate,
        admin: { id: req.user.employeeId || null, name }
    });
    return successResponse(res, result, `Currency changed from ${result.from} to ${result.to}`);
});

module.exports = { getSettings, preview, switchCurrency };
