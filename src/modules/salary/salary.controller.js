const salaryService = require('./salary.service');
const prisma = require('../../config/db');
const { successResponse, errorResponse } = require('../../utils/response');
const { getOrganizationId } = require('../../utils/orgId');
const { structureSchema, modeSchema, rulesSchema, monthSchema, finalizeSchema, formatZodError } = require('./salary.validation');

const adminOf = async (req) => {
    const id = req.user.employeeId || req.user.id || null;
    let name = null;
    try {
        if (req.user.employeeId) {
            const emp = await prisma.employee.findUnique({ where: { id: req.user.employeeId }, select: { fullName: true } });
            name = emp ? emp.fullName : null;
        }
    } catch { /* the name is only for the log */ }
    return { id, name };
};

const run = (handler) => async (req, res) => {
    try {
        const organizationId = await getOrganizationId(req);
        return await handler(req, res, organizationId);
    } catch (error) {
        return errorResponse(res, error.message, error.statusCode || 400);
    }
};

module.exports = {
    getRules: run(async (req, res, organizationId) => successResponse(res, await salaryService.getRules(organizationId), 'Payroll rules fetched')),

    saveRules: run(async (req, res, organizationId) => {
        const parsed = rulesSchema.safeParse(req.body);
        if (!parsed.success) return errorResponse(res, formatZodError(parsed.error), 400);
        return successResponse(res, await salaryService.saveRules(organizationId, parsed.data, await adminOf(req)), 'Payroll rules saved');
    }),

    getEmployeeSalary: run(async (req, res, organizationId) =>
        successResponse(res, await salaryService.getEmployeeSalary(organizationId, req.params.employeeId), 'Salary fetched')),

    saveStructure: run(async (req, res, organizationId) => {
        const parsed = structureSchema.safeParse(req.body);
        if (!parsed.success) return errorResponse(res, formatZodError(parsed.error), 400);
        return successResponse(res, await salaryService.saveStructure(organizationId, req.params.employeeId, parsed.data, await adminOf(req)), 'Salary saved');
    }),

    setMode: run(async (req, res, organizationId) => {
        const parsed = modeSchema.safeParse(req.body);
        if (!parsed.success) return errorResponse(res, formatZodError(parsed.error), 400);
        return successResponse(res, await salaryService.setMode(organizationId, req.params.employeeId, parsed.data.payRateType, await adminOf(req)), 'Pay type saved');
    }),

    finalizePayslip: run(async (req, res, organizationId) => {
        const parsed = finalizeSchema.safeParse(req.body);
        if (!parsed.success) return errorResponse(res, formatZodError(parsed.error), 400);
        return successResponse(res, await salaryService.finalizePayslip(organizationId, parsed.data.employeeId, parsed.data.month, await adminOf(req)), 'Payslip finalized');
    }),

    finalizeAll: run(async (req, res, organizationId) => {
        const month = monthSchema.safeParse(req.body && req.body.month);
        if (!month.success) return errorResponse(res, formatZodError(month.error), 400);
        return successResponse(res, await salaryService.finalizeAll(organizationId, month.data, await adminOf(req)), 'Payslips finalized');
    }),

    reopenPayslip: run(async (req, res, organizationId) => {
        const parsed = finalizeSchema.safeParse(req.body);
        if (!parsed.success) return errorResponse(res, formatZodError(parsed.error), 400);
        return successResponse(res, await salaryService.reopenPayslip(organizationId, parsed.data.employeeId, parsed.data.month, await adminOf(req), parsed.data.reason), 'Payslip reopened');
    }),

    listPayslips: run(async (req, res, organizationId) => {
        const month = monthSchema.safeParse(req.query.month);
        if (!month.success) return errorResponse(res, formatZodError(month.error), 400);
        return successResponse(res, await salaryService.listPayslips(organizationId, month.data, req.user), 'Payslips fetched');
    }),

    getPayslip: run(async (req, res, organizationId) => {
        const month = monthSchema.safeParse(req.params.month);
        if (!month.success) return errorResponse(res, formatZodError(month.error), 400);
        return successResponse(res, await salaryService.getPayslip(organizationId, req.params.employeeId, month.data, req.user), 'Payslip fetched');
    }),

    // The logged-in person's own payslips: the id comes from the token, never from the request
    myPayslips: run(async (req, res, organizationId) =>
        successResponse(res, await salaryService.listMyPayslips(organizationId, req.user.employeeId), 'Payslips fetched')),

    myPayslip: run(async (req, res, organizationId) => {
        const month = monthSchema.safeParse(req.params.month);
        if (!month.success) return errorResponse(res, formatZodError(month.error), 400);
        return successResponse(res, await salaryService.getPayslip(organizationId, req.user.employeeId, month.data, req.user), 'Payslip fetched');
    }),

    previewPayslip: run(async (req, res, organizationId) => {
        const month = monthSchema.safeParse(req.query.month);
        if (!month.success) return errorResponse(res, formatZodError(month.error), 400);
        return successResponse(res, await salaryService.previewPayslip(organizationId, req.params.employeeId, month.data), 'Payslip preview');
    })
};
