const prisma = require('../config/db');

/**
 * Time worked on tasks and projects, from project_time_entries (timer, agent and typed by hand; each minute is there once).
 * A running timer is saved only when it stops, so its time up to now is added here.
 * For approved, billable and phase figures see projectStats.js.
 */

/** Seconds of one timer record; a running timer counts up to now */
const timerSeconds = (log, now = Date.now()) => (log.isRunning && log.startTime
    ? Math.max(0, Math.floor((now - new Date(log.startTime).getTime()) / 1000))
    : log.duration || 0);

/** Map of taskId -> seconds. running: false leaves out timers that are still running. */
const secondsByTask = async (taskIds, { running = true } = {}) => {
    const totals = new Map();
    if (!taskIds.length) return totals;
    const add = (id, seconds) => totals.set(id, (totals.get(id) || 0) + seconds);
    const [saved, timers] = await Promise.all([
        prisma.projectTimeEntry.groupBy({ by: ['taskId'], where: { taskId: { in: taskIds } }, _sum: { duration: true } }),
        running
            ? prisma.taskTimeLog.findMany({ where: { taskId: { in: taskIds }, isRunning: true }, select: { taskId: true, startTime: true, isRunning: true } })
            : [],
    ]);
    saved.forEach((row) => add(row.taskId, row._sum.duration || 0));
    timers.forEach((timer) => add(timer.taskId, timerSeconds(timer)));
    return totals;
};

/**
 * Totals of projects: Map of projectId -> { totalSeconds, clockedSeconds, manualSeconds }.
 * Each project needs its tasks with their timeLogs (for running timers). `employeeId` keeps only the time of one person.
 * Inside a transaction, pass it as `client`.
 */
const projectTotals = async (projects, { employeeId, client = prisma } = {}) => {
    if (!projects.length) return new Map();
    const saved = await client.projectTimeEntry.groupBy({
        by: ['projectId', 'source'],
        where: { projectId: { in: projects.map((p) => p.id) }, ...(employeeId ? { employeeId } : {}) },
        _sum: { duration: true },
    });
    const now = Date.now();
    return new Map(projects.map((project) => {
        const sum = (manual) => saved
            .filter((row) => row.projectId === project.id && (row.source === 'MANUAL') === manual)
            .reduce((total, row) => total + (row._sum.duration || 0), 0);
        const running = (project.tasks || []).flatMap((t) => t.timeLogs || [])
            .filter((log) => log.isRunning && (!employeeId || log.employeeId === employeeId))
            .reduce((total, log) => total + timerSeconds(log, now), 0);
        const manualSeconds = sum(true);
        const clockedSeconds = sum(false) + running;
        return [project.id, { totalSeconds: clockedSeconds + manualSeconds, clockedSeconds, manualSeconds }];
    }));
};

module.exports = { timerSeconds, secondsByTask, projectTotals };
