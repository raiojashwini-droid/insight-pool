 const prisma = require('../config/db');

/**
 * Resolves the organizationId for a request.
 * Tries: 
 * 1. req.user.organizationId (from JWT)
 * 2. req.user.employeeId (linked employee record)
 * There is no fallback to another organization: without one the request is refused (403).
 */
async function getOrganizationId(req) {
    // 1. Check JWT
    if (req.user?.organizationId) return req.user.organizationId;

    // 2. Check linked employee
    if (req.user?.employeeId) {
        const employee = await prisma.employee.findUnique({
            where: { id: req.user.employeeId },
            select: { organizationId: true }
        });
        if (employee?.organizationId) return employee.organizationId;
    }

    const err = new Error('Organization context is missing or unauthorized');
    err.statusCode = 403;
    throw err;
}

module.exports = { getOrganizationId };
