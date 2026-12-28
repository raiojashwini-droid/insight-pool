const { z } = require('zod');

const dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD');
const timeKey = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Time must be HH:mm (24 hour)');

// Employee asks for a correction. dayStatus empty = the hours decide the day status.
const requestSchema = z.object({
    date: dateKey,
    clockIn: timeKey,
    clockOut: timeKey,
    dayStatus: z.enum(['FULL', 'HALF', 'ABSENT']).optional().nullable(),
    reason: z.string().trim().min(3, 'Please write the reason (at least 3 characters)').max(500),
});

// Admin edits a day directly (no approval step, but it is recorded in the history)
const adminEditSchema = requestSchema.extend({
    employeeId: z.string().min(1, 'employeeId is required'),
});

// Admin edits a correction row again (time, day status, reason, and Approved <-> Rejected)
const editSchema = z.object({
    clockIn: timeKey,
    clockOut: timeKey,
    dayStatus: z.enum(['FULL', 'HALF', 'ABSENT']).optional().nullable(),
    reason: z.string().trim().min(3, 'Please write the reason (at least 3 characters)').max(500),
    status: z.enum(['APPROVED', 'REJECTED']).optional(),
});

const reviewSchema = z.object({
    decision: z.enum(['APPROVED', 'REJECTED']),
    note: z.string().trim().max(500).optional().nullable(),
});

const listSchema = z.object({
    status: z.enum(['PENDING', 'APPROVED', 'REJECTED']).optional(),
    employeeId: z.string().optional(),
    month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
});

module.exports = { requestSchema, adminEditSchema, editSchema, reviewSchema, listSchema };
