/**
 * Saves timer and agent time in project_time_entries.
 *   Timer: one entry per day when the timer stops, without the idle time. Less than a minute of work is not saved.
 *   Agent: one growing entry while the same project stays open. Nothing is saved while a timer runs, so a minute counts once.
 */
const prisma = require('../../config/db');
const { tzOffsetMinutes } = require('../../utils/orgTime');
const { ownProjects } = require('./projectTime.service');

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const MIN_TIMER_SECONDS = 60; // a shorter timer was started by mistake
const MAX_GAP = 3 * MINUTE; // a longer pause starts a new agent entry

const timeZoneOf = async (organizationId, client) => (await client.organization.findUnique({
    where: { id: organizationId }, select: { timeZone: true },
}))?.timeZone;

/** The organization's day of a moment: { date, end } (`end` = the next midnight) */
const dayOf = (ms, timeZone) => {
    const offset = tzOffsetMinutes(timeZone, new Date(ms)) * MINUTE;
    const day = Math.floor((ms + offset) / DAY) * DAY;
    return { date: new Date(day), end: day + DAY - offset };
};

/** Idle periods inside a timer, in order and not overlapping */
const idlePeriods = async (employeeId, start, end, client) => {
    // Starting the timer is activity, so only an idle period that began after it counts
    const sessions = await client.idleSession.findMany({
        where: { employeeId, idleStartTime: { gte: new Date(start), lt: new Date(end) } },
        orderBy: { idleStartTime: 'asc' },
        select: { idleStartTime: true, idleEndTime: true, employeeResponse: true },
    });
    const periods = [];
    for (const session of sessions) {
        if (session.employeeResponse === 'WORKING') continue; // the person answered "I am working"
        const from = Math.max(new Date(session.idleStartTime).getTime(), periods.length ? periods[periods.length - 1].to : start);
        const to = Math.min(session.idleEndTime ? new Date(session.idleEndTime).getTime() : end, end); // still open = idle until the timer stopped
        if (to > from) periods.push({ from, to });
    }
    return periods;
};

/**
 * Call it in the transaction that stops the timer. `timer` is the task_time_logs row.
 * Returns the seconds that were saved: 0 when the work was shorter than a minute.
 */
const recordTimer = async (timer, endTime, client = prisma) => {
    const start = new Date(timer.startTime).getTime();
    const end = new Date(endTime).getTime();
    if (!(end > start)) return 0;
    const task = await client.task.findUnique({ where: { id: timer.taskId }, select: { projectId: true, phaseId: true } });
    if (!task) return 0;

    const timeZone = await timeZoneOf(timer.organizationId, client);
    const idle = await idlePeriods(timer.employeeId, start, end, client);
    const parts = [];
    for (let from = start; from < end;) {
        const day = dayOf(from, timeZone);
        const to = Math.min(day.end, end);
        const away = idle.reduce((sum, p) => sum + Math.max(0, Math.min(p.to, to) - Math.max(p.from, from)), 0);
        const duration = Math.floor((to - from - away) / 1000);
        // A few seconds before or after midnight would be a row of 0 minutes
        if (Math.round(duration / 60) > 0) parts.push({ date: day.date, startTime: new Date(from), endTime: new Date(to), duration });
        from = to;
    }
    const worked = parts.reduce((sum, part) => sum + part.duration, 0);
    if (worked < MIN_TIMER_SECONDS) return 0;
    for (const part of parts) {
        await client.projectTimeEntry.create({
            data: {
                organizationId: timer.organizationId, employeeId: timer.employeeId,
                projectId: task.projectId, phaseId: task.phaseId || null, taskId: timer.taskId,
                ...part, source: 'TIMER',
            },
        });
    }
    return worked;
};

/**
 * One active minute reported by the agent.
 * Where it goes, first match wins: taskId (a task chosen) -> selectedProjectId and selectedPhaseId (chosen in the agent)
 * -> projectId (guessed from the window title) -> nowhere.
 */
const recordAgentMinute = async ({ organizationId, employeeId, at, taskId, projectId, selectedProjectId, selectedPhaseId, isAdmin }) => {
    const reported = new Date(at || Date.now()).getTime();
    const now = Date.now();
    const end = reported > 0 && reported <= now ? reported : now;

    let place = { projectId, phaseId: null, taskId: null };
    if (taskId) {
        const task = await prisma.task.findFirst({ where: { id: taskId, organizationId }, select: { projectId: true, phaseId: true } });
        if (task) place = { projectId: task.projectId, phaseId: task.phaseId || null, taskId };
    }
    // A project and phase chosen in the agent: the project must be the person's own, the phase must belong to it
    let chosen = false;
    if (!place.taskId && selectedProjectId) {
        const picked = await prisma.project.findFirst({
            where: { id: selectedProjectId, organizationId, ...(isAdmin ? {} : ownProjects(employeeId)) }, select: { id: true },
        });
        if (picked) {
            const phase = selectedPhaseId
                ? await prisma.phase.findFirst({ where: { id: selectedPhaseId, projectId: picked.id, organizationId }, select: { id: true } })
                : null;
            place = { projectId: picked.id, phaseId: phase ? phase.id : null, taskId: null };
            chosen = true;
        }
    }
    if (!place.projectId) return;
    // The name of a project in a window title is only a guess: it counts for the person's own projects
    if (!chosen) {
        const project = await prisma.project.findFirst({ where: { id: place.projectId, organizationId, ...ownProjects(employeeId) }, select: { id: true } });
        if (!project) return;
    }

    const timer = await prisma.taskTimeLog.findFirst({
        where: { employeeId, startTime: { lte: new Date(end) }, OR: [{ isRunning: true }, { endTime: { gt: new Date(end - MINUTE) } }] },
        orderBy: { startTime: 'desc' },
        select: { isRunning: true, endTime: true },
    });
    if (timer?.isRunning) return;
    const last = await prisma.projectTimeEntry.findFirst({
        where: { employeeId, source: 'AGENT', startTime: { lte: new Date(end) } },
        orderBy: { startTime: 'desc' },
    });
    const day = dayOf(end, await timeZoneOf(organizationId, prisma));
    const lastEnd = last ? new Date(last.endTime).getTime() : 0;
    const start = Math.max(end - MINUTE, lastEnd, timer ? new Date(timer.endTime).getTime() : 0, day.end - DAY);
    const duration = Math.round((end - start) / 1000);
    if (duration <= 0) return; // this minute is already saved

    const continues = last && last.status === 'DRAFT' && start - lastEnd <= MAX_GAP && last.projectId === place.projectId
        && (last.phaseId || null) === (place.phaseId || null) && last.taskId === place.taskId && new Date(last.date).getTime() === day.date.getTime();
    if (continues) {
        // endTime in the filter: when two reports arrive together only one of them adds the minute
        await prisma.projectTimeEntry.updateMany({
            where: { id: last.id, status: 'DRAFT', endTime: last.endTime },
            data: { endTime: new Date(end), duration: last.duration + duration },
        });
        return;
    }
    await prisma.projectTimeEntry.create({
        data: { organizationId, employeeId, ...place, date: day.date, startTime: new Date(start), endTime: new Date(end), duration, source: 'AGENT' },
    });
};

module.exports = { recordTimer, recordAgentMinute };
