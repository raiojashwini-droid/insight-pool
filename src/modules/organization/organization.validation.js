const { z } = require('zod');

const organizationSchema = z.object({
    legalName: z.string().trim().min(2, "Company name must be at least 2 characters").max(150),
    companyEmail: z
        .string()
        .trim()
        .email("Invalid company email address")
        .optional()
        .nullable()
        .or(z.literal('')),
    companyFunction: z.string().trim().max(120).optional().nullable(),
    logoUrl: z.string().optional().nullable(),
    industry: z.string().optional().nullable(),
    organizationSize: z.string().optional().nullable(),
    timeZone: z.string().min(1, "Time zone is required"),
    workStartTime: z.string().regex(/^([01]\d|2[0-3]):?([0-5]\d)$/, "Invalid start time format"),
    workEndTime: z.string().regex(/^([01]\d|2[0-3]):?([0-5]\d)$/, "Invalid end time format"),
    workDays: z.array(z.string()).min(1, "At least one workday is required"),
});

const officeSchema = z.object({
    name: z.string().trim().min(2, "Office/Branch name must be at least 2 characters").max(120),
    type: z.enum(['Office', 'Branch']).optional().default('Office'),
    address: z.string().trim().max(255).optional().nullable(),
    latitude: z.coerce
        .number({ invalid_type_error: "Latitude must be a number" })
        .min(-90, "Latitude must be between -90 and 90")
        .max(90, "Latitude must be between -90 and 90"),
    longitude: z.coerce
        .number({ invalid_type_error: "Longitude must be a number" })
        .min(-180, "Longitude must be between -180 and 180")
        .max(180, "Longitude must be between -180 and 180"),
    radius: z.coerce
        .number({ invalid_type_error: "Geofence radius must be a number" })
        .min(10, "Geofence radius must be at least 10 meters")
        .max(50000, "Geofence radius cannot exceed 50,000 meters")
        .optional()
        .default(100),
});

module.exports = {
    organizationSchema,
    officeSchema,
};
