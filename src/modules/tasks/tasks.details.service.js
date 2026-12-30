const prisma = require('../../config/db');
const { getIO } = require('../../socket/server');
const tasksService = require('./tasks.service');
const { notify: pushNotification } = require('../../utils/notify');

const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const isLead = (user) => ['ADMIN', 'MANAGER'].includes(user.role);

/** Returns the task only if this user is allowed to see it */
async function findVisibleTask(taskId, user) {
    const where = { id: taskId };
    if (user.role === 'MANAGER') {
        where.OR = await tasksService.managerScope(user.employeeId);
    } else if (user.role !== 'ADMIN') {
        if (!user.employeeId) throw fail(404, 'Task not found');
        where.employeeId = user.employeeId;
    }
    const task = await prisma.task.findFirst({
        where,
        select: { id: true, name: true, status: true, organizationId: true, employeeId: true, completedAt: true }
    });
    if (!task) throw fail(404, 'Task not found');
    return task;
}

function notify(task) {
    const io = getIO();
    if (io) {
        io.to(`org_${task.organizationId}`).emit('task:update', { taskId: task.id, type: 'update' });
    }
}

function cleanText(value, maxLength, label) {
    const text = String(value || '').trim();
    if (!text) throw fail(400, `${label} cannot be empty`);
    if (text.length > maxLength) throw fail(400, `${label} is too long`);
    return text;
}

/** Subtasks of a finalized task are locked */
async function findEditableTask(taskId, user) {
    const task = await findVisibleTask(taskId, user);
    if (task.status === 'FINALIZED') throw fail(400, 'This task is finalized');
    return task;
}

async function addCommentTo(task, user, message) {
    await prisma.taskComment.create({
        data: { taskId: task.id, authorId: user.userId || null, message: cleanText(message, 2000, 'Comment') }
    });
}

class TaskDetailsService {
    async getDetails(taskId, user) {
        await findVisibleTask(taskId, user);
        const task = await prisma.task.findUnique({
            where: { id: taskId },
            include: {
                project: { select: { name: true } },
                phase: { select: { name: true } },
                employee: { select: { fullName: true } },
                createdBy: { select: { fullName: true } },
                subtasks: { orderBy: { createdAt: 'asc' } },
                comments: {
                    orderBy: { createdAt: 'asc' },
                    include: { author: { select: { name: true, employee: { select: { fullName: true } } } } }
                }
            }
        });

        return {
            id: task.id,
            title: task.name,
            description: task.description || '',
            status: task.status,
            priority: task.priority,
            dueDate: task.dueDate,
            estimatedHours: task.estimatedHours,
            project: task.project?.name || null,
            phase: task.phase?.name || null,
            assignee: task.employee?.fullName || null,
            createdBy: task.createdBy?.fullName || null,
            subtasks: task.subtasks.map(({ id, title, isDone }) => ({ id, title, isDone })),
            comments: task.comments.map(c => ({
                id: c.id,
                message: c.message,
                createdAt: c.createdAt,
                author: c.author?.employee?.fullName || c.author?.name || 'Removed user'
            }))
        };
    }

    async addSubtask(taskId, user, title) {
        if (!isLead(user)) throw fail(403, 'Only admins and managers can add subtasks');
        const task = await findEditableTask(taskId, user);
        await prisma.taskSubtask.create({ data: { taskId, title: cleanText(title, 150, 'Subtask') } });
        notify(task);
    }

    async setSubtaskDone(taskId, subtaskId, user, isDone) {
        if (typeof isDone !== 'boolean') throw fail(400, 'isDone must be true or false');
        const task = await findEditableTask(taskId, user);
        const { count } = await prisma.taskSubtask.updateMany({ where: { id: subtaskId, taskId }, data: { isDone } });
        if (!count) throw fail(404, 'Subtask not found');
        notify(task);
    }

    async deleteSubtask(taskId, subtaskId, user) {
        if (!isLead(user)) throw fail(403, 'Only admins and managers can delete subtasks');
        const task = await findEditableTask(taskId, user);
        const { count } = await prisma.taskSubtask.deleteMany({ where: { id: subtaskId, taskId } });
        if (!count) throw fail(404, 'Subtask not found');
        notify(task);
    }

    async addComment(taskId, user, message) {
        const task = await findVisibleTask(taskId, user);
        await addCommentTo(task, user, message);
        notify(task);
    }

    /** The employee confirms the work is finished. The admin/manager is told, and the timer stops. */
    async markDone(taskId, user) {
        if (user.role !== 'EMPLOYEE') throw fail(403, 'Only the assigned employee can mark a task done');
        const task = await findVisibleTask(taskId, user);
        if (task.status !== 'QUALITY_ASSURANCE') throw fail(400, 'Move the task to Quality Assurance first');
        if (task.completedAt) throw fail(400, 'This task is already marked done');

        await prisma.task.update({ where: { id: taskId }, data: { completedAt: new Date(), completedById: user.employeeId } });
        await tasksService.stopTimersForTask(taskId);

        const who = await prisma.employee.findUnique({ where: { id: user.employeeId }, select: { fullName: true } });
        await pushNotification(task.organizationId, {
            title: 'Task completed',
            description: `${who?.fullName || 'An employee'} marked "${task.name}" as done. It is waiting for your review.`,
            type: 'success',
            link: '/tasks',
            metadata: { event: 'task-done', audience: 'staff', taskId, employeeId: task.employeeId }
        });
        notify(task);
    }

    /** Approve or send back a task that is waiting in Quality Assurance */
    async review(taskId, user, decision, message) {
        if (!isLead(user)) throw fail(403, 'Only admins and managers can review tasks');
        if (!['approve', 'reject'].includes(decision)) throw fail(400, 'Invalid decision');
        const task = await findVisibleTask(taskId, user);
        if (task.status !== 'QUALITY_ASSURANCE') throw fail(400, 'This task is not waiting for review');

        const note = String(message || '').trim();
        if (decision === 'reject' && !note) throw fail(400, 'Write a comment explaining what needs to change');
        if (note) await addCommentTo(task, user, note);

        await tasksService.updateTaskStatus(taskId, decision === 'approve' ? 'FINALIZED' : 'IN_OPERATIONS');

        if (task.employeeId) {
            const approved = decision === 'approve';
            await pushNotification(task.organizationId, {
                title: approved ? 'Task approved' : 'Task sent back',
                description: approved ? `"${task.name}" was approved and finalized.` : `"${task.name}" was sent back: ${note}`,
                type: approved ? 'success' : 'warning',
                link: '/tasks',
                targetUserId: task.employeeId,
                metadata: { event: approved ? 'task-approved' : 'task-rejected', taskId, employeeId: task.employeeId }
            });
        }
    }
}

module.exports = new TaskDetailsService();
