const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { JWT_SECRET } = require('../config/env');
const prisma = require('../config/db');

// Separate signing key, so an agent token is never accepted as a user login token (or vice versa).
const AGENT_KEY = crypto.createHmac('sha256', JWT_SECRET).update('agent-token').digest('hex');

/**
 * renews: the agent program renews its token by itself (POST /agent/renew-token), so it gets a short one.
 * Programs installed before that keep a long token, otherwise they would stop working after 30 days.
 */
const signAgentToken = (employeeId, deviceId, { renews = true } = {}) =>
    jwt.sign({ employeeId, deviceId }, AGENT_KEY, { expiresIn: renews ? '30d' : '365d' });

/**
 * Returns null when the token is not a valid agent token for a registered device,
 * { deactivated: true } for a deactivated employee, otherwise { user }.
 */
const resolveAgentToken = async (token) => {
    let decoded;
    try {
        decoded = jwt.verify(token, AGENT_KEY, { algorithms: ['HS256'] });
    } catch (e) {
        return null;
    }

    const emp = await prisma.employee.findUnique({
        where: { id: decoded.employeeId },
        select: { status: true, organizationId: true, teamId: true }
    });
    if (!emp) return null;
    if (emp.status === 'DEACTIVATED') return { deactivated: true };

    // Deleting, rejecting or re-assigning the agent record revokes the token
    const agent = await prisma.agent.findUnique({ where: { employeeId: decoded.employeeId } });
    if (!agent || agent.deviceId !== decoded.deviceId || agent.status === 'rejected') return null;

    return {
        user: {
            employeeId: decoded.employeeId,
            deviceId: decoded.deviceId,
            role: 'AGENT',
            organizationId: emp.organizationId,
            teamId: emp.teamId || null
        }
    };
};

module.exports = { signAgentToken, resolveAgentToken };
