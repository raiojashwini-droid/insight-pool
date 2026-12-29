const { verifyToken } = require('../utils/jwt');
const { errorResponse } = require('../utils/response');
const prisma = require('../config/db');
const tokenRevocation = require('../utils/tokenRevocation');

const NO_COMPANY = 'Your account is not linked to a company. Please contact your administrator.';

const authenticate = ({ needsCompany = true } = {}) => async (req, res, next) => {
    try {
        const authHeader = req.headers.authorization;

        if (!authHeader || !authHeader.startsWith('Bearer ')) {
            return errorResponse(res, 'Authentication required! Please log in.', 401);
        }

        const token = authHeader.split(' ')[1];
        const decoded = verifyToken(token);

        if (!decoded) {
            return errorResponse(res, 'Invalid or expired token!', 401);
        }

        // Logged out, or the password was changed after this token was made
        if (await tokenRevocation.isRevoked(decoded)) {
            return errorResponse(res, 'Your session has ended. Please log in again.', 401);
        }

        // Check if employee account is deactivated
        let targetEmployeeId = decoded.employeeId;
        if (!targetEmployeeId && decoded.userId) {
            const user = await prisma.user.findUnique({
                where: { id: decoded.userId },
                select: { employeeId: true }
            });
            targetEmployeeId = user?.employeeId;
        }

        if (targetEmployeeId) {
            const employee = await prisma.employee.findUnique({
                where: { id: targetEmployeeId },
                select: { status: true, role: true }
            });

            if (employee && employee.status === 'DEACTIVATED') {
                return res.status(403).json({
                    success: false,
                    code: 'ACCOUNT_DEACTIVATED',
                    message: 'Your account has been deactivated. Please contact your administrator.'
                });
            }
        }

        req.user = decoded;

        // Ensure fresh employee & organization mapping so cached/stale tokens don't desync
        try {
            // Build lookup conditions — always search by userId too so users with
            // null employeeId in the token are still resolved correctly.
            const orConditions = [];
            if (decoded.employeeId) orConditions.push({ id: decoded.employeeId });
            if (decoded.email)      orConditions.push({ email: decoded.email });

            // Fallback: look up the linked employee via the User record
            if (orConditions.length === 0 && decoded.userId) {
                const userRecord = await prisma.user.findUnique({
                    where: { id: decoded.userId },
                    select: { employeeId: true, email: true }
                });
                if (userRecord?.employeeId) orConditions.push({ id: userRecord.employeeId });
                else if (userRecord?.email)  orConditions.push({ email: userRecord.email });
            }

            const emp = orConditions.length > 0
                ? await prisma.employee.findFirst({
                    where: { OR: orConditions },
                    select: { id: true, organizationId: true, role: true, teamId: true }
                })
                : null;

            if (emp) {
                req.user.employeeId   = emp.id;
                req.user.organizationId = emp.organizationId;
                req.user.teamId       = emp.teamId || null;
                // Always use the DB role so stale tokens can't bypass role-based filters
                req.user.role = emp.role;
            } else {
                // No employee, so no company: an old token does not give one either
                req.user.organizationId = null;
            }
        } catch (e) {
            // Fallback to decoded token values; without a company in the token it is a server error, not a 403
            if (!req.user.organizationId && needsCompany) throw e;
        }

        if (!req.user.organizationId && needsCompany) {
            return res.status(403).json({ success: false, code: 'NO_COMPANY', message: NO_COMPANY });
        }

        next();
    } catch (err) {
        console.error('[AuthMiddleware] Error verifying user status:', err);
        return errorResponse(res, 'Authentication check failed', 500);
    }
};

module.exports = authenticate();
// Only for signing out: works for an account without a company too
module.exports.withoutCompany = authenticate({ needsCompany: false });
