const prisma = require('../config/db');
const { emitToManagers, getIO } = require('../socket/server');

/**
 * Save a notification and push it live. Never throws: a failed notification must not break the action that caused it.
 *  - targetUserId set  -> the employee sees it (admin sees all, team manager sees the team's); pushed to that employee only
 *  - targetUserId null -> organisation level; managers/admins see it (a manager only if metadata.employeeId is on their team)
 */
const notify = async (organizationId, { title, description, type = 'info', link, targetUserId, metadata } = {}) => {
    if (!organizationId || !title) return null;
    try {
        const row = await prisma.notification.create({
            data: {
                organizationId,
                title,
                description: description || null,
                type,
                link: link || null,
                targetUserId: targetUserId || null,
                metadata: metadata ? JSON.stringify(metadata) : null
            }
        });
        if (targetUserId) {
            const io = getIO();
            if (io) io.to(`employee_${targetUserId}`).emit('notification:new', row);
        } else {
            emitToManagers(organizationId, 'notification:new', row);
        }
        return row;
    } catch (e) {
        console.error('[notify] failed:', e.message);
        return null;
    }
};

module.exports = { notify };
