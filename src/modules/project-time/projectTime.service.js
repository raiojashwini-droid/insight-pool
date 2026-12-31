/**
 * Project time: which project, phase and task the time was spent on (attendance only says how long a person was at work).
 * Timer, agent and hand-typed time are all rows of project_time_entries, told apart by `source`.
 *
 * Who sees what: an employee their own time, a manager their own and their team's, an admin everything.
 * Who changes what: everyone their own time; an admin also the time of others.
 * Approval: DRAFT -> SUBMITTED -> APPROVED or REJECTED -> SUBMITTED again. Only an admin approves. Submitted time is
 * closed for the person, approved time for everyone. Invoices use only approved, billable time.
 */
const prisma = require('../../config/db');
const { tzOffsetMinutes } = require('../../utils/orgTime');
const { createAuditLog } = require('../../utils/audit.util');
const { hourlyCostOf } = require('../../utils/hourlyCost');
const { getIO } = require('../../socket/server');
const { mondayOf, addDays } = require('../../utils/timesheetCalc');
const { daysOverLogin } = require('../../utils/projectTimeCheck');

const DAY_SECONDS = 24 * 3600;
const MAX_LIST_DAYS = 93;

const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const dayDate = (key) => new Date(`${key}T00:00:00Z`);
const keyOf = (value) => new Date(value).toISOString().slice(0, 10);

const timeZoneOf = async (organizationId) =>
    (await prisma.organization.findUnique({ where: { id: organizationId }, select: { timeZone: true } }))?.timeZone;

/** Today's date in the organization time zone */
const todayOf = async (organizationId) => keyOf(Date.now() + tzOffsetMinutes(await timeZoneOf(organizationId)) * 60000);

const include = {
    employee: { select: { id: true, fullName: true } },
    project: { select: { id: true, name: true } },
    phase: { select: { id: true, name: true } },
    task: { select: { id: true, name: true } },
};

/** May this person change this entry now? */
const isOpen = (user, row) => canChange(user, row.employeeId)
    && (['DRAFT', 'REJECTED'].includes(row.status) || (row.status === 'SUBMITTED' && user.role === 'ADMIN'));

const minutesOf = (row) => Math.round(row.duration / 60);
const sumMinutes = (rows) => rows.reduce((total, row) => total + minutesOf(row), 0);

/** Timer and agent time is a record of real work and stays; a row of 0 minutes is not work and may go */
const isRemovable = (row) => row.source === 'MANUAL' || minutesOf(row) === 0;

/** Minutes between start and end that are not in the time: idle time of a timer, short gaps of agent time */
const deductedMinutesOf = (row) => (row.startTime && row.endTime
    ? Math.max(0, Math.round(((new Date(row.endTime) - new Date(row.startTime)) / 1000 - row.duration) / 60))
    : 0);

/**
 * Start and end on the clock of the organization, and what was taken off, so that a person can check the time.
 * null for hand-typed time. The seconds are given only when the minutes alone would not add up.
 */
const clockOf = (row, timeZone) => {
    if (!row.startTime || !row.endTime) return null;
    const [start, end] = [row.startTime, row.endTime].map((value) => {
        const at = new Date(value);
        return new Date(at.getTime() + tzOffsetMinutes(timeZone, at) * 60000).toISOString().slice(11, 19);
    });
    const deductedMinutes = deductedMinutesOf(row);
    const minuteOfDay = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
    const shown = (minuteOfDay(end) - minuteOfDay(start) + 1440) % 1440;
    const length = shown === minutesOf(row) + deductedMinutes ? 5 : 8;
    return { start: start.slice(0, length), end: end.slice(0, length), deductedMinutes };
};

const present = (row, user, timeZone) => ({
    id: row.id,
    date: keyOf(row.date),
    minutes: minutesOf(row),
    startTime: row.startTime,
    endTime: row.endTime,
    clock: clockOf(row, timeZone),
    description: row.description || '',
    billable: row.billable,
    source: row.source,
    status: row.status,
    reviewNote: row.reviewNote || '',
    invoiced: Boolean(row.invoiceId),
    employee: row.employee,
    project: row.project,
    phase: row.phase,
    task: row.task,
    canEdit: isOpen(user, row),
    canDelete: isRemovable(row) && isOpen(user, row),
});

const canChange = (user, employeeId) => user.role === 'ADMIN' || (Boolean(user.employeeId) && user.employeeId === employeeId);

/** The projects a person may put time on: they are in the team of the project, have a task in it, or manage it */
const ownProjects = (employeeId = '') => ({
    OR: [
        { assignments: { some: { employeeId } } },
        { tasks: { some: { employeeId } } },
        { managerId: employeeId },
    ],
});

/** Whose time is being entered */
const resolvePerson = async (organizationId, user, requestedId) => {
    const employeeId = requestedId || user.employeeId;
    if (!employeeId) throw fail('Choose an employee');
    if (!canChange(user, employeeId)) throw fail('You can only enter your own time', 403);
    const person = await prisma.employee.findFirst({ where: { id: employeeId, organizationId }, select: { id: true } });
    if (!person) throw fail('Employee not found', 404);
    return employeeId;
};

const loadProject = async (organizationId, user, projectId) => {
    const project = await prisma.project.findFirst({
        where: { id: projectId, organizationId, ...(user.role === 'ADMIN' ? {} : ownProjects(user.employeeId)) },
        select: { id: true, name: true, phases: { select: { id: true } } },
    });
    if (!project) throw fail('Choose one of your own projects', 403);
    return project;
};

/** The phase must belong to the project, and is needed when the project has phases */
const checkPhase = (project, phaseId) => {
    if (phaseId && !project.phases.some((p) => p.id === phaseId)) throw fail('This phase belongs to another project');
    if (!phaseId && project.phases.length) throw fail('Choose a phase');
};

/** Checks the project, task and phase together. A task that is in a phase decides the phase. */
const resolvePlace = async (organizationId, user, { projectId, phaseId, taskId }) => {
    const project = await loadProject(organizationId, user, projectId);
    let phase = phaseId;
    if (taskId) {
        const task = await prisma.task.findFirst({
            where: { id: taskId, organizationId, projectId },
            select: { id: true, phaseId: true, employeeId: true },
        });
        if (!task) throw fail('This task belongs to another project');
        if (user.role === 'EMPLOYEE' && task.employeeId !== user.employeeId) throw fail('Choose one of your own tasks', 403);
        if (task.phaseId && phase && task.phaseId !== phase) throw fail('This task belongs to another phase');
        phase = task.phaseId || phase;
    }
    checkPhase(project, phase);
    return { projectId, phaseId: phase || null, taskId: taskId || null };
};

/** A date that has come, and no more than 24 hours of one person on one day */
const checkDay = async (organizationId, employeeId, date, seconds, exceptId) => {
    if (date > await todayOf(organizationId)) throw fail('You cannot enter time for a future date');
    const { _sum } = await prisma.projectTimeEntry.aggregate({
        where: { employeeId, date: dayDate(date), ...(exceptId ? { id: { not: exceptId } } : {}) },
        _sum: { duration: true },
    });
    const used = _sum.duration || 0;
    if (used + seconds > DAY_SECONDS) {
        const left = Math.max(0, Math.floor((DAY_SECONDS - used) / 60));
        throw fail(`A day has only 24 hours. ${Math.floor(left / 60)}h ${left % 60}m is left on this date`);
    }
};

const loadEntry = async (organizationId, user, id) => {
    const entry = await prisma.projectTimeEntry.findFirst({ where: { id, organizationId } });
    if (!entry) throw fail('Time entry not found', 404);
    if (!canChange(user, entry.employeeId)) throw fail('You can only change your own time', 403);
    if (!isOpen(user, entry)) throw fail(entry.status === 'APPROVED' ? 'Approved time is locked. An admin can reopen it.' : 'This time is waiting for approval');
    return entry;
};

/** Writes only if nobody submitted, approved or billed the entry in the meantime */
const whileUnchanged = async (entry, write) => {
    try {
        return await write({ id: entry.id, status: entry.status });
    } catch (error) {
        if (error.code === 'P2025') throw fail('This time was just changed by someone else. Please reload.', 409);
        throw error;
    }
};

/** A change an admin makes to the time of someone else is kept in the audit log */
const audit = async (organizationId, user, action, entry, ipAddress) => {
    if (entry.employeeId === user.employeeId) return;
    await createAuditLog({
        organizationId, userId: user.employeeId, action, status: 'Success', ipAddress,
        metadata: { entryId: entry.id, employeeId: entry.employeeId, projectId: entry.projectId, date: keyOf(entry.date), minutes: Math.round(entry.duration / 60) },
    });
};

/** What the form needs: today's date and the person's projects with phases and tasks */
const options = async (organizationId, user, requestedId) => {
    const employeeId = requestedId || user.employeeId;
    const projects = await prisma.project.findMany({
        where: { organizationId, ...(user.role === 'ADMIN' ? {} : ownProjects(user.employeeId)) },
        orderBy: { name: 'asc' },
        select: {
            id: true,
            name: true,
            phases: { orderBy: { sortOrder: 'asc' }, select: { id: true, name: true } },
            tasks: {
                where: user.role === 'EMPLOYEE' ? { employeeId } : {},
                orderBy: { name: 'asc' },
                select: { id: true, name: true, phaseId: true },
            },
        },
    });
    return { today: await todayOf(organizationId), projects };
};

const list = async (organizationId, user, { from, to, employeeId, projectId }) => {
    if (to < from) throw fail('The end date is before the start date');
    if ((dayDate(to) - dayDate(from)) / 86400000 >= MAX_LIST_DAYS) throw fail(`Choose at most ${MAX_LIST_DAYS} days`);

    const where = { organizationId, date: { gte: dayDate(from), lte: dayDate(to) } };
    if (projectId) where.projectId = projectId;
    if (employeeId) where.employeeId = employeeId;
    if (user.role !== 'ADMIN') {
        // Without an employee id nothing may match (an empty filter would match everything)
        const visible = [{ employeeId: user.employeeId || '' }];
        if (user.role === 'MANAGER' && user.teamId) visible.push({ employee: { teamId: user.teamId, role: { not: 'ADMIN' } } });
        where.OR = visible;
    }

    const rows = await prisma.projectTimeEntry.findMany({ where, include, orderBy: [{ date: 'desc' }, { createdAt: 'desc' }] });
    const timeZone = await timeZoneOf(organizationId);
    const entries = rows.map((row) => present(row, user, timeZone));
    // Days with more project time than login time (a warning only; it never blocks anything)
    let loginWarnings = [];
    try { loginWarnings = await daysOverLogin(organizationId, rows); } catch { loginWarnings = []; }
    return {
        entries,
        loginWarnings,
        totalMinutes: sumMinutes(rows),
        billableMinutes: sumMinutes(rows.filter((r) => r.billable)),
        approvedMinutes: sumMinutes(rows.filter((r) => r.status === 'APPROVED')),
    };
};

const create = async (organizationId, user, body, ipAddress) => {
    const employeeId = await resolvePerson(organizationId, user, body.employeeId);
    const place = await resolvePlace(organizationId, user, body);
    const duration = body.minutes * 60;
    await checkDay(organizationId, employeeId, body.date, duration);
    const entry = await prisma.projectTimeEntry.create({
        data: {
            organizationId, employeeId, ...place,
            date: dayDate(body.date),
            duration,
            description: body.description,
            billable: body.billable,
            source: 'MANUAL',
        },
        include,
    });
    await audit(organizationId, user, 'Project time added', entry, ipAddress);
    return present(entry, user);
};

/** `parse(isManual)` gives the checked request body: timer and agent time accept fewer fields */
const update = async (organizationId, user, id, parse, ipAddress) => {
    const existing = await loadEntry(organizationId, user, id);
    const isManual = existing.source === 'MANUAL';
    const body = parse(isManual);

    const data = { description: body.description, billable: body.billable };
    if (isManual) {
        const duration = body.minutes * 60;
        Object.assign(data, await resolvePlace(organizationId, user, body), { date: dayDate(body.date), duration });
        await checkDay(organizationId, existing.employeeId, body.date, duration, id);
    } else {
        if (body.phaseId) {
            const phase = await prisma.phase.findFirst({ where: { id: body.phaseId, organizationId }, select: { projectId: true } });
            if (!phase || phase.projectId !== existing.projectId) throw fail('This phase belongs to another project');
        }
        data.phaseId = body.phaseId;
    }

    const entry = await whileUnchanged(existing, (where) => prisma.projectTimeEntry.update({ where, data, include }));
    await audit(organizationId, user, 'Project time changed', entry, ipAddress);
    return present(entry, user, await timeZoneOf(organizationId));
};

const remove = async (organizationId, user, id, ipAddress) => {
    const entry = await loadEntry(organizationId, user, id);
    if (!isRemovable(entry)) throw fail('Timer and agent time cannot be deleted');
    await whileUnchanged(entry, (where) => prisma.projectTimeEntry.delete({ where: { ...where, duration: entry.duration } })); // agent time may have grown
    await audit(organizationId, user, 'Project time deleted', entry, ipAddress);
    return { id };
};

/** The entries of one person in the week that starts on this Monday */
const weekWhere = (organizationId, employeeId, weekStart) => {
    if (mondayOf(weekStart) !== weekStart) throw fail('The week must start on a Monday');
    return { organizationId, employeeId, date: { gte: dayDate(weekStart), lte: dayDate(addDays(weekStart, 6)) } };
};

const nameOf = async (employeeId) => (await prisma.employee.findUnique({ where: { id: employeeId }, select: { fullName: true } }))?.fullName || 'An employee';

const notify = async (organizationId, targetUserIds, title, description, type, metadata) => {
    try {
        for (const targetUserId of targetUserIds) {
            await prisma.notification.create({
                data: { organizationId, targetUserId, title, description, type, metadata: JSON.stringify({ event: 'project-time', ...metadata }), unread: true },
            });
        }
    } catch (e) {
        console.error('[ProjectTime] notification error:', e.message);
    }
};

const auditWeek = (organizationId, admin, action, ipAddress, metadata) => createAuditLog({
    organizationId, userId: admin.employeeId, action, status: 'Success', ipAddress, metadata,
});

/** Approved hours changed: open screens reload the projects */
const projectsChanged = (organizationId) => {
    const io = getIO();
    if (io) io.to(`org_${organizationId}`).emit('project:update', { type: 'time' });
};

/** Send the open time of a week for approval. Time added to the week later is sent the same way. */
const submitWeek = async (organizationId, user, { employeeId: requestedId, weekStart }) => {
    const employeeId = await resolvePerson(organizationId, user, requestedId);
    const { count } = await prisma.projectTimeEntry.updateMany({
        where: { ...weekWhere(organizationId, employeeId, weekStart), status: { in: ['DRAFT', 'REJECTED'] } },
        data: { status: 'SUBMITTED', reviewNote: null, reviewedById: null, reviewedAt: null },
    });
    if (!count) throw fail('There is no new time to submit in this week');
    const admins = await prisma.employee.findMany({ where: { organizationId, role: 'ADMIN' }, select: { id: true } });
    await notify(organizationId, admins.map((a) => a.id).filter((id) => id !== user.employeeId), 'Project time to approve',
        `${await nameOf(employeeId)} submitted project time for the week of ${weekStart}.`, 'info', { employeeId, weekStart });
    return { count };
};

/** Every week that waits for approval, oldest first */
const listApprovals = async (organizationId) => {
    const rows = await prisma.projectTimeEntry.findMany({
        where: { organizationId, status: 'SUBMITTED' },
        select: { employeeId: true, date: true, startTime: true, endTime: true, source: true, duration: true, billable: true, employee: { select: { id: true, fullName: true } } },
    });
    const weeks = new Map();
    for (const row of rows) {
        const weekStart = mondayOf(keyOf(row.date));
        const key = `${weekStart}|${row.employeeId}`;
        const week = weeks.get(key) || { key, weekStart, employee: row.employee, entries: 0, totalMinutes: 0, billableMinutes: 0, idleMinutes: 0 };
        week.entries += 1;
        week.totalMinutes += minutesOf(row);
        if (row.billable) week.billableMinutes += minutesOf(row);
        if (row.source === 'TIMER') week.idleMinutes += deductedMinutesOf(row);
        weeks.set(key, week);
    }
    return [...weeks.values()].sort((a, b) => a.key.localeCompare(b.key));
};

/** Approve (locks the time) or reject with a reason. `minutes` is the total the admin saw. */
const reviewWeek = async (organizationId, admin, { employeeId, weekStart, decision, reason, minutes }, ipAddress) => {
    const where = { ...weekWhere(organizationId, employeeId, weekStart), status: 'SUBMITTED' };
    const rows = await prisma.projectTimeEntry.findMany({ where, select: { id: true, duration: true } });
    if (!rows.length) throw fail('Nothing in this week is waiting for approval');
    if (sumMinutes(rows) !== minutes) throw fail('The time of this week has changed. Please check it again.', 409);

    const approved = decision === 'APPROVED';
    const costRate = approved ? await hourlyCostOf(organizationId, employeeId, addDays(weekStart, 6)) : null;
    await prisma.projectTimeEntry.updateMany({
        where: { id: { in: rows.map((r) => r.id) }, status: 'SUBMITTED' },
        data: { status: decision, costRate, reviewNote: approved ? null : reason, reviewedById: admin.employeeId || null, reviewedAt: new Date() },
    });
    projectsChanged(organizationId);
    await auditWeek(organizationId, admin, approved ? 'Project time approved' : 'Project time rejected', ipAddress, { employeeId, weekStart, minutes, ...(approved ? {} : { reason }) });
    if (employeeId !== admin.employeeId) {
        await notify(organizationId, [employeeId], approved ? 'Project time approved' : 'Project time rejected',
            `Your project time for the week of ${weekStart} was ${approved ? 'approved' : `rejected: ${reason}`}.`, approved ? 'success' : 'warning', { employeeId, weekStart });
    }
    return { count: rows.length };
};

/** Open approved time again, with a reason. Time that is on an invoice stays locked. */
const reopenWeek = async (organizationId, admin, { employeeId, weekStart, reason }, ipAddress) => {
    const { count } = await prisma.projectTimeEntry.updateMany({
        where: { ...weekWhere(organizationId, employeeId, weekStart), status: 'APPROVED', invoiceId: null },
        data: { status: 'DRAFT', costRate: null, reviewNote: reason, reviewedById: admin.employeeId || null, reviewedAt: new Date() },
    });
    if (!count) throw fail('This week has no approved time that can be reopened. Time on an invoice stays locked until the invoice is cancelled.');
    projectsChanged(organizationId);
    await auditWeek(organizationId, admin, 'Project time reopened', ipAddress, { employeeId, weekStart, reason });
    if (employeeId !== admin.employeeId) {
        await notify(organizationId, [employeeId], 'Project time reopened', `Your project time for the week of ${weekStart} was reopened: ${reason}. Please submit it again.`, 'warning', { employeeId, weekStart });
    }
    return { count };
};

module.exports = { options, list, create, update, remove, submitWeek, listApprovals, reviewWeek, reopenWeek, ownProjects };
