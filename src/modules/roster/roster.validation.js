const { z } = require('zod');

const TIME_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const HEX_COLOR_REGEX = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

const isValidDateKey = (v) => {
    if (!DATE_REGEX.test(v)) return false;
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};

const dateKeySchema = (label) =>
    z.string()
        .regex(DATE_REGEX, `${label} must be YYYY-MM-DD`)
        .refine(isValidDateKey, `${label} is not a valid calendar date`);

const timeSchema = (label) =>
    z.string().regex(TIME_REGEX, `${label} must be in HH:mm format (00:00 - 23:59)`);

const colorSchema = z
    .string()
    .regex(HEX_COLOR_REGEX, 'Color must be a valid hex code (e.g. #30382B)')
    .optional()
    .nullable();

const createTemplateSchema = z.object({
    name: z.string().trim().min(1, 'Template name is required').max(80, 'Template name too long'),
    startTime: timeSchema('Start time'),
    endTime: timeSchema('End time'),
    color: colorSchema,
});

const updateTemplateSchema = z.object({
    name: z.string().trim().min(1, 'Template name is required').max(80, 'Template name too long').optional(),
    startTime: timeSchema('Start time').optional(),
    endTime: timeSchema('End time').optional(),
    color: colorSchema,
});

const setCellSchema = z.object({
    employeeId: z.string().min(1, 'Employee ID is required'),
    date: dateKeySchema('Date'),
    templateId: z.string().min(1).nullable(),
});

const copyWeekSchema = z.object({
    fromWeekStart: dateKeySchema('fromWeekStart'),
    toWeekStart: dateKeySchema('toWeekStart'),
    teamId: z.string().min(1).optional().nullable(),
    overwrite: z.boolean().optional().default(false),
});

const fillWeekSchema = z.object({
    employeeId: z.string().min(1, 'Employee ID is required'),
    weekStart: dateKeySchema('weekStart'),
    templateId: z.string().min(1).nullable(),
    // Optional: dates (inside that week) to keep off. When sent, the company's fixed weekly off is not applied.
    offDays: z.array(dateKeySchema('offDays')).max(7, 'At most 7 off days').optional(),
});

module.exports = {
    fillWeekSchema,
    createTemplateSchema,
    updateTemplateSchema,
    setCellSchema,
    copyWeekSchema,
    isValidDateKey,
};
