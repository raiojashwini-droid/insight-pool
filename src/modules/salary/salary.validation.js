const { z } = require('zod');

const amount = z.number({ invalid_type_error: 'Enter a number' }).min(0, 'Cannot be negative').max(1000000000, 'Too large');

const customList = z.array(z.object({
    name: z.string().trim().min(1, 'Enter a name').max(60, 'Name is too long'),
    amount
})).max(20, 'At most 20 items').default([]);

const dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD').refine((v) => !Number.isNaN(Date.parse(v)), 'Date is not valid');

// One salary structure (per month amounts). It must earn something.
const structureSchema = z.object({
    effectiveFrom: dateKey,
    basic: amount.default(0),
    hra: amount.default(0),
    conveyance: amount.default(0),
    medical: amount.default(0),
    specialAllowance: amount.default(0),
    customEarnings: customList,
    pfAuto: z.boolean().default(true),
    pfEmployee: amount.default(0),
    esicAuto: z.boolean().default(true),
    esicEmployee: amount.default(0),
    professionalTax: amount.default(0),
    tds: amount.default(0),
    customDeductions: customList
}).superRefine((data, ctx) => {
    const gross = data.basic + data.hra + data.conveyance + data.medical + data.specialAllowance
        + data.customEarnings.reduce((sum, item) => sum + item.amount, 0);
    if (!(gross > 0)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['basic'], message: 'Enter the basic salary or at least one earning' });
    }
});

const modeSchema = z.object({ payRateType: z.enum(['DAILY', 'MONTHLY']) });

const percent = z.number().min(0, 'Cannot be negative').max(100, 'At most 100');
const rulesSchema = z.object({
    pfEmployeeRate: percent,
    pfEmployerRate: percent,
    pfWageCeiling: amount,
    pfCeilingOn: z.boolean(),
    esicEmployeeRate: percent,
    esicEmployerRate: percent,
    esicGrossLimit: amount,
    overtimeEnabled: z.boolean(),
    overtimeMultiplier: z.number().min(1, 'At least 1').max(5, 'At most 5'),
    fullDayMinutes: z.number().int().min(60, 'At least 1 hour').max(960, 'At most 16 hours'),
    halfDayMinutes: z.number().int().min(30, 'At least 30 minutes').max(960, 'At most 16 hours')
}).partial().refine((r) => r.fullDayMinutes === undefined || r.halfDayMinutes === undefined || r.halfDayMinutes <= r.fullDayMinutes, { message: 'Half day cannot be longer than a full day', path: ['halfDayMinutes'] });

const finalizeSchema = z.object({ employeeId: z.string().min(1), month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Month must be YYYY-MM'), reason: z.string().trim().max(300).optional() });

const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Month must be YYYY-MM');

const formatZodError = (error) => {
    if (error?.errors && Array.isArray(error.errors)) {
        return error.errors.map((e) => `${e.path.join('.') || 'field'}: ${e.message}`).join(', ');
    }
    return error?.message || 'Validation failed';
};

module.exports = { structureSchema, modeSchema, rulesSchema, monthSchema, finalizeSchema, formatZodError };
