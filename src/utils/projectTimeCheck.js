/**
 * Project time against the time a person was logged in.
 * Pay follows the login hours (clock in / out, minus breaks); project time only says where those hours went.
 * So a day with more project time than login time is suspicious: it is shown as a warning and nothing is blocked.
 */
const prisma = require('../config/db');
const { tzOffsetMinutes } = require('./orgTime');
const { dailyMinutesInRange } = require('./dayPay');

const TOLERANCE_MINUTES = 5; // a few minutes of difference (a late clock out) is not worth a warning
const DAY_MS = 86400000;
const keyOf = (value) => new Date(value).toISOString().slice(0, 10);

/**
 * @param rows  project time rows: { employeeId, date, duration (seconds), employee?: { fullName } }
 * @returns [{ employeeId, employeeName, date, projectMinutes, loginMinutes }] for the days with more project time than login time
 */
const daysOverLogin = async (organizationId, rows = []) => {
    if (!rows.length) return [];

    // Project minutes of every person on every day
    const projectMinutes = new Map();
    const names = new Map();
    let from = null, to = null;
    for (const row of rows) {
        const date = keyOf(row.date);
        const key = `${row.employeeId}|${date}`;
        projectMinutes.set(key, (projectMinutes.get(key) || 0) + Math.round((Number(row.duration) || 0) / 60));
        if (row.employee && row.employee.fullName) names.set(row.employeeId, row.employee.fullName);
        if (!from || date < from) from = date;
        if (!to || date > to) to = date;
    }
    const people = [...new Set(rows.map((r) => r.employeeId))];

    const start = new Date(`${from}T00:00:00Z`);
    const end = new Date(`${to}T00:00:00Z`);
    const bufferStart = new Date(start.getTime() - DAY_MS);
    const bufferEnd = new Date(end.getTime() + 2 * DAY_MS);

    const [org, attendance, manual, breaks] = await Promise.all([
        prisma.organization.findUnique({ where: { id: organizationId }, select: { timeZone: true } }),
        prisma.attendance.findMany({ where: { organizationId, employeeId: { in: people }, clockIn: { gte: bufferStart, lt: bufferEnd } }, orderBy: { clockIn: 'asc' } }),
        prisma.manualTime.findMany({ where: { organizationId, employeeId: { in: people }, startTime: { gte: bufferStart, lt: bufferEnd } }, orderBy: { startTime: 'asc' } }),
        prisma.activityLog.findMany({ where: { organizationId, employeeId: { in: people }, activityType: 'BREAK', timestamp: { gte: bufferStart, lt: bufferEnd } }, orderBy: { timestamp: 'asc' } }),
    ]);
    const offsetMinutes = tzOffsetMinutes(org && org.timeZone, start.getTime());
    const own = (list, id) => list.filter((item) => item.employeeId === id);

    const warnings = [];
    for (const employeeId of people) {
        const days = dailyMinutesInRange({
            attendance: own(attendance, employeeId), manual: own(manual, employeeId), breaks: own(breaks, employeeId),
            startKey: from, endKey: to, nowMs: Date.now(), offsetMinutes,
        });
        const login = new Map(days.map((d) => [d.date, d.minutes]));
        for (const [key, minutes] of projectMinutes) {
            const [id, date] = key.split('|');
            if (id !== employeeId) continue;
            const loginMinutes = login.get(date) || 0;
            if (minutes > loginMinutes + TOLERANCE_MINUTES) {
                warnings.push({ employeeId, employeeName: names.get(employeeId) || '', date, projectMinutes: minutes, loginMinutes });
            }
        }
    }
    return warnings.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
};

module.exports = { daysOverLogin, TOLERANCE_MINUTES };
