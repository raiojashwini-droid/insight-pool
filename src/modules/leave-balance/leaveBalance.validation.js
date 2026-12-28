const { z } = require('zod');

const dateString = (label) =>
    z.string().min(1, `${label} is required`).refine((v) => !Number.isNaN(Date.parse(v)), `${label} must be a valid date`);

const setQuotaSchema = z.object({
    employeeId: z.string().min(1).optional().nullable(),
    leaveType: z.string().trim().min(1, 'Leave type is required').max(60, 'Leave type too long'),
    daysPerYear: z.number({ invalid_type_error: 'Days per year must be a number' }).min(0, 'Days cannot be negative').max(366, 'Days per year is too high'),
    carryForward: z.boolean().optional().default(true),
});

// Annual total and how it is divided (whole days; the three must add up to the total - checked in the service)
const policySchema = z.object({
    employeeId: z.string().min(1).optional().nullable(),
    annualTotal: z.number({ invalid_type_error: 'Annual total must be a number' }).int('Annual total must be whole days').min(0).max(366),
    splits: z.object({
        'Paid Leave': z.number().int('Paid Leave must be whole days').min(0),
        'Casual Leave': z.number().int('Casual Leave must be whole days').min(0),
        'Sick Leave': z.number().int('Sick Leave must be whole days').min(0),
    }),
    carryForward: z.boolean().optional().default(true),
});

const previewSchema = z.object({
    splits: z.object({
        'Paid Leave': z.number().int().min(0),
        'Casual Leave': z.number().int().min(0),
        'Sick Leave': z.number().int().min(0),
    }),
});

const checkSchema = z.object({
    employeeId: z.string().min(1).optional(),
    timeOffType: z.string().min(1, 'Leave type is required'),
    startDate: dateString('Start date'),
    endDate: dateString('End date'),
    halfDay: z.boolean().optional().default(false),
    excludeId: z.string().min(1).optional(),
});

module.exports = { setQuotaSchema, policySchema, previewSchema, checkSchema };
