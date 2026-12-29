/**
 * Deadline reminders: tasks, phases and projects that are due tomorrow, due today or overdue.
 * Reminders are saved as in-app notifications (type "reminder"). Each one carries a reminderKey in its metadata,
 * so running the sweep again never makes the same reminder twice (no extra table needed).
 *
 * Who gets what:
 *  - the person a task is assigned to: due tomorrow, due today, overdue (every day until the task is FINALIZED)
 *  - the project manager of a project or phase: due tomorrow, due today, overdue (the admin sees all notifications of the company)
 *  - the admin: one summary a day of all overdue tasks of the company
 *  - a manager: one summary a day of the overdue tasks of their team
 */
const prisma = require('../../config/db');
const notificationsService = require('../notifications/notifications.service');
const { tzOffsetMinutes } = require('../../utils/orgTime');

const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_MS = 3 * DAY_MS; // only deadlines up to 3 days ahead matter (tomorrow needs 2)

const keyOfDate = (date) => date.toISOString().slice(0, 10);
const dayNumber = (key) => Math.floor(Date.parse(`${key}T00:00:00Z`) / DAY_MS);

// Today in the organization's time zone, as YYYY-MM-DD
const todayKeyFor = (timeZone, now) => keyOfDate(new Date(now.getTime() + tzOffsetMinutes(timeZone, now) * 60000));

// A deadline saved as a plain date (midnight UTC) is that calendar day; any other time is read in the organization's zone
const dueKeyOf = (due, offsetMinutes) => {
    const d = new Date(due);
    const midnight = d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0;
    return keyOfDate(midnight ? d : new Date(d.getTime() + offsetMinutes * 60000));
};

// Days from today to the deadline: 1 tomorrow, 0 today, negative overdue
const daysLeft = (dueKey, todayKey) => dayNumber(dueKey) - dayNumber(todayKey);

const stateOf = (left) => (left === 1 ? 'tomorrow' : left === 0 ? 'today' : left < 0 ? 'overdue' : null);

const whenText = (state, left) => (state === 'tomorrow' ? 'is due tomorrow' : state === 'today' ? 'is due today' : `is overdue by ${-left} day${left === -1 ? '' : 's'}`);

/**
 * Sweep one organization. Returns how many reminders were created.
 */
const sweepOrganization = async (org, now = new Date()) => {
    const offset = tzOffsetMinutes(org.timeZone, now);
    const todayKey = todayKeyFor(org.timeZone, now);
    const until = new Date(now.getTime() + WINDOW_MS);

    const [people, tasks, projects, phases, recent] = await Promise.all([
        prisma.employee.findMany({
            where: { organizationId: org.id },
            select: { id: true, fullName: true, role: true, status: true, teamId: true }
        }),
        prisma.task.findMany({
            where: { organizationId: org.id, status: { not: 'FINALIZED' }, employeeId: { not: null }, dueDate: { not: null, lte: until } },
            select: { id: true, name: true, dueDate: true, employeeId: true }
        }),
        prisma.project.findMany({
            where: { organizationId: org.id, status: { not: 'COMPLETED' }, dueDate: { not: null, lte: until } },
            select: { id: true, name: true, dueDate: true, managerId: true }
        }),
        prisma.phase.findMany({
            where: { organizationId: org.id, status: { not: 'COMPLETED' }, dueDate: { not: null, lte: until } },
            select: { id: true, name: true, dueDate: true, project: { select: { name: true, managerId: true, status: true } } }
        }),
        // Reminders of the last two days: their keys tell what was already sent
        prisma.notification.findMany({
            where: { organizationId: org.id, type: 'reminder', createdAt: { gte: new Date(now.getTime() - 2 * DAY_MS) } },
            select: { metadata: true }
        })
    ]);

    const sent = new Set();
    for (const row of recent) {
        try { sent.add(JSON.parse(row.metadata).reminderKey); } catch { /* an older notification without a key */ }
    }
    const byId = new Map(people.map(p => [p.id, p]));
    const isActive = (id) => !!id && byId.has(id) && byId.get(id).status !== 'DEACTIVATED';

    let created = 0;
    const send = async (key, targetUserId, title, description, link) => {
        if (sent.has(key)) return;
        sent.add(key);
        const row = await notificationsService.createNotification(org.id, {
            title, description, type: 'reminder', targetUserId: targetUserId || null, link,
            metadata: { reminderKey: key }
        });
        if (row) created += 1;
    };

    // Tasks: the assignee
    const overdueTasks = [];
    for (const task of tasks) {
        const left = daysLeft(dueKeyOf(task.dueDate, offset), todayKey);
        const state = stateOf(left);
        if (!state || !isActive(task.employeeId)) continue;
        if (state === 'overdue') overdueTasks.push(task);
        await send(`task:${task.id}:${state}:${todayKey}`, task.employeeId,
            state === 'overdue' ? 'Task overdue' : 'Task deadline',
            `Task "${task.name}" ${whenText(state, left)}.`, '/tasks');
    }

    // Projects and phases: the project manager (no manager: the admin, who sees every notification of the company)
    const managerOf = (id) => (isActive(id) ? id : null);
    for (const project of projects) {
        const left = daysLeft(dueKeyOf(project.dueDate, offset), todayKey);
        const state = stateOf(left);
        if (!state) continue;
        await send(`project:${project.id}:${state}:${todayKey}`, managerOf(project.managerId),
            state === 'overdue' ? 'Project overdue' : 'Project deadline',
            `Project "${project.name}" ${whenText(state, left)}.`, '/projects');
    }
    for (const phase of phases) {
        if (!phase.project || phase.project.status === 'COMPLETED') continue;
        const left = daysLeft(keyOfDate(new Date(phase.dueDate)), todayKey); // a phase deadline is a plain date
        const state = stateOf(left);
        if (!state) continue;
        await send(`phase:${phase.id}:${state}:${todayKey}`, managerOf(phase.project.managerId),
            state === 'overdue' ? 'Phase overdue' : 'Phase deadline',
            `Phase "${phase.name}" of project "${phase.project.name}" ${whenText(state, left)}.`, '/projects');
    }

    // Daily summaries of overdue tasks: admin (whole company) and each manager (their team)
    if (overdueTasks.length) {
        const plural = (n) => `${n} task${n === 1 ? ' is' : 's are'}`;
        await send(`summary:admin:${org.id}:${todayKey}`, null, 'Overdue tasks',
            `${plural(overdueTasks.length)} overdue in the company.`, '/tasks');
        for (const manager of people.filter(p => p.role === 'MANAGER' && p.status !== 'DEACTIVATED' && p.teamId)) {
            const mine = overdueTasks.filter(t => {
                const owner = byId.get(t.employeeId);
                return owner && owner.teamId === manager.teamId && owner.role === 'EMPLOYEE';
            });
            if (mine.length) {
                await send(`summary:manager:${manager.id}:${todayKey}`, manager.id, 'Overdue tasks in your team',
                    `${plural(mine.length)} overdue in your team.`, '/tasks');
            }
        }
    }
    return created;
};

/**
 * Sweep every organization. One organization failing does not stop the others.
 */
const runSweep = async (now = new Date()) => {
    const orgs = await prisma.organization.findMany({ select: { id: true, timeZone: true } });
    let created = 0;
    for (const org of orgs) {
        try {
            created += await sweepOrganization(org, now);
        } catch (err) {
            console.error(`[Reminders] Sweep failed for organization ${org.id}:`, err.message);
        }
    }
    return created;
};

module.exports = { runSweep, sweepOrganization, dueKeyOf, daysLeft, todayKeyFor };
