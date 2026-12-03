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
}).passthrough();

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
    formatZodError,
};
