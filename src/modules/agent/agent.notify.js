const prisma = require('../../config/db');
const { emitToManagers, getIO } = require('../../socket/server');

// Saves a notification row and pushes it live. Never throws: a failed
// notification must not break the agent request that triggered it.

/** Admin/manager bell: a new agent is waiting for approval. */
const notifyAgentPending = async ({ organizationId, agentId, employeeId, employeeName }) => {
    try {
        const key = `agent-pending:${agentId}`;
        // Agent re-registers often; keep only one unread row per agent
        const existing = await prisma.notification.findFirst({
            where: { organizationId, unread: true, metadata: { contains: key } },
            select: { id: true }
        });
        if (existing) return null;

        // targetUserId stays null so the employee does not see this; managers
        // of the team still match through the employeeId inside metadata.
        const notification = await prisma.notification.create({
            data: {
                organizationId,
                title: 'New agent waiting for approval',
                description: `${employeeName || 'An employee'} installed the desktop agent. Approve or reject it from the Agents page.`,
                type: 'info',
                link: '/admin/agents',
                metadata: JSON.stringify({ event: 'agent-pending', audience: 'staff', key, agentId, employeeId })
            }
        });
        emitToManagers(organizationId, 'notification:new', notification);
        return notification;
    } catch (e) {
        console.error('[AgentNotify] pending failed:', e.message);
        return null;
    }
};

/** Employee bell: admin approved or rejected the device. */
const notifyAgentDecision = async ({ organizationId, employeeId, status }) => {
    try {
        if (!['active', 'rejected'].includes(status)) return null;
        const approved = status === 'active';
        const notification = await prisma.notification.create({
            data: {
                organizationId,
                title: approved ? 'Device approved' : 'Device rejected',
                description: approved
                    ? 'Your desktop agent was approved. You can log in and start work.'
                    : 'Your desktop agent was rejected by the admin. Please contact your admin.',
                type: approved ? 'success' : 'warning',
                targetUserId: employeeId,
                metadata: JSON.stringify({ event: approved ? 'agent-approved' : 'agent-rejected', employeeId })
            }
        });
        const io = getIO();
        if (io) io.to(`employee_${employeeId}`).emit('notification:new', notification);
        return notification;
    } catch (e) {
        console.error('[AgentNotify] decision failed:', e.message);
        return null;
    }
};

/** Employee bell only: the employee who went idle. Rows marked event:idle are hidden from admin/manager. */
const notifyIdleAlert = async ({ organizationId, employeeId, message, alertId }) => {
    try {
        const notification = await prisma.notification.create({
            data: {
                organizationId,
                title: 'Inactivity detected',
                description: message,
                type: 'warning',
                targetUserId: employeeId,
                metadata: JSON.stringify({ event: 'idle', alertId: alertId || null, employeeId })
            }
        });
        const io = getIO();
        if (io) io.to(`employee_${employeeId}`).emit('notification:new', notification);
        return notification;
    } catch (e) {
        console.error('[AgentNotify] idle failed:', e.message);
        return null;
    }
};

module.exports = { notifyAgentPending, notifyAgentDecision, notifyIdleAlert };
