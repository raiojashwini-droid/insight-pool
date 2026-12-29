const prisma = require('../config/db');

/**
 * What a manager may touch: the employees of their own team, and themselves.
 * A manager without a team has nobody.
 */

const denied = (message) => Object.assign(new Error(message), { statusCode: 403 });

/** The team of a manager, or null */
const managerTeamId = async (managerId) => {
    if (!managerId) return null;
    const manager = await prisma.employee.findUnique({ where: { id: managerId }, select: { teamId: true } });
    return manager?.teamId || null;
};

/** Of these people, the ones a manager may not touch */
const outsideTeam = async (managerId, employeeIds = []) => {
    const ids = [...new Set(employeeIds)].filter((id) => id && id !== managerId);
    if (!ids.length) return [];
    const teamId = await managerTeamId(managerId);
    if (!teamId) return ids;
    const own = await prisma.employee.findMany({ where: { id: { in: ids }, teamId, role: 'EMPLOYEE' }, select: { id: true } });
    const allowed = new Set(own.map((e) => e.id));
    return ids.filter((id) => !allowed.has(id));
};

/** Refuses a manager who asks for somebody outside their team; everybody else passes */
const assertOwnTeam = async (user, employeeIds, message = 'Access denied: You can only access employees of your own team') => {
    if (user?.role !== 'MANAGER') return;
    if ((await outsideTeam(user.employeeId, employeeIds)).length) throw denied(message);
};

module.exports = { managerTeamId, outsideTeam, assertOwnTeam };
