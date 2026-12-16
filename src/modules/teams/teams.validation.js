const { z } = require('zod');

const createTeamSchema = z.object({
    name: z.string().trim().min(2, 'Department / Team name must be at least 2 characters').max(80, 'Department / Team name must be 80 characters or less'),
    description: z.string().trim().optional().nullable(),
    color: z.string().optional().nullable(),
    organizationId: z.string().optional(),
});

const updateTeamSchema = z.object({
    name: z.string().trim().min(2, 'Department / Team name must be at least 2 characters').max(80, 'Department / Team name must be 80 characters or less').optional(),
    description: z.string().trim().optional().nullable(),
    color: z.string().optional().nullable(),
});

module.exports = {
    createTeamSchema,
    updateTeamSchema,
};
