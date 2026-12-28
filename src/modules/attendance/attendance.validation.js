const { z } = require('zod');

const validDateString = (label) =>
    z
        .string()
        .min(1, `${label} is required`)
        .refine((v) => !Number.isNaN(Date.parse(v)), `${label} must be a valid date`);

const addManualTimeSchema = z.object({
    employeeId: z.string().min(1, 'Employee ID is required'),
    startDate: validDateString('Start date'),
    startTime: z.string().min(1, 'Start time is required'),
    endDate: validDateString('End date'),
    endTime: z.string().min(1, 'End time is required'),
    timezone: z.string().optional().nullable(),
    type: z.string().optional().default('Regular'),
    description: z.string().optional().nullable(),
    note: z.string().optional().nullable(),
}).passthrough();

const createShiftSchema = z.object({
    employeeId: z.string().min(1, 'Employee ID is required'),
    date: validDateString('Shift date'),
    startTime: z.string().min(1, 'Shift start time is required'),
    endTime: z.string().min(1, 'Shift end time is required'),
}).passthrough();

const createTimeOffSchema = z.object({
    employeeId: z.string().min(1).optional(),
    startDate: validDateString('Start date'),
    endDate: validDateString('End date'),
    type: z.string().optional().default('Days'),
    timeOffType: z.string().optional().nullable(),
    timezone: z.string().optional().nullable(),
    note: z.string().optional().nullable(),
    singleDay: z.boolean().optional().default(false),
    // Paid or unpaid leave. Left out: decided from the leave type name (unpaid / LOP), otherwise paid.
    isPaid: z.boolean().optional(),
    // A half day is for one date only, in the morning or the afternoon
    halfDay: z.boolean().optional().default(false),
    halfDayPeriod: z.enum(['AM', 'PM']).optional().nullable(),
    // Admin / manager may go over the leave balance on purpose (ignored for employees)
    allowOverBalance: z.boolean().optional(),
}).passthrough().superRefine((data, ctx) => {
    if (!data.halfDay) return;
    if (String(data.startDate).slice(0, 10) !== String(data.endDate).slice(0, 10)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['halfDay'], message: 'A half day leave must be for a single date' });
    }
    if (!data.halfDayPeriod) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['halfDayPeriod'], message: 'Choose the morning (AM) or the afternoon (PM) for a half day' });
    }
});

// Edit an existing leave (dates, type, full or half day). The reviewer may also change the status again.
const updateTimeOffSchema = z.object({
    startDate: validDateString('Start date'),
    endDate: validDateString('End date'),
    timeOffType: z.string().optional().nullable(),
    isPaid: z.boolean().optional(),
    halfDay: z.boolean().optional().default(false),
    halfDayPeriod: z.enum(['AM', 'PM']).optional().nullable(),
    allowOverBalance: z.boolean().optional(),
    status: z.enum(['PENDING', 'APPROVED', 'REJECTED']).optional(),
    reviewNote: z.string().max(500).optional().nullable(),
}).superRefine((data, ctx) => {
    if (!data.halfDay) return;
    if (String(data.startDate).slice(0, 10) !== String(data.endDate).slice(0, 10)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['halfDay'], message: 'A half day leave must be for a single date' });
    }
    if (!data.halfDayPeriod) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['halfDayPeriod'], message: 'Choose the morning (AM) or the afternoon (PM) for a half day' });
    }
});

const reviewTimeOffSchema = z.object({
    decision: z.enum(['APPROVED', 'REJECTED']),
    note: z.string().max(500).optional().nullable(),
    // The reviewer may correct paid or unpaid when approving
    isPaid: z.boolean().optional(),
});

const holidaySchema = z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD').refine((v) => !Number.isNaN(Date.parse(v)), 'Date is not valid'),
    name: z.string().trim().min(1, 'Holiday name is required').max(100, 'Holiday name is too long'),
    isPaid: z.boolean().optional().default(true),
});

const holidayUpdateSchema = holidaySchema.partial();

// Several dates with one name and one pay type (a range or dates picked one by one)
const holidayBulkSchema = z.object({
    dates: z.array(holidaySchema.shape.date).min(1, 'Choose at least one date').max(366, 'Too many dates at once (366 at most)'),
    name: holidaySchema.shape.name,
    isPaid: z.boolean().optional().default(true),
});

const formatZodError = (error) => {
    if (error?.errors && Array.isArray(error.errors)) {
        return error.errors.map((e) => `${e.path.join('.') || 'field'}: ${e.message}`).join(', ');
    }
    return error?.message || 'Validation failed';
};

module.exports = {
    addManualTimeSchema,
    createShiftSchema,
    createTimeOffSchema,
    updateTimeOffSchema,
    reviewTimeOffSchema,
    holidaySchema,
    holidayUpdateSchema,
    holidayBulkSchema,
    formatZodError,
};
