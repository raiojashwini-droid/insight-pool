/**
 * The one formula for a person's hours. The dashboard, the employee list and the
 * activity summary all use it, so they always show the same numbers.
 *
 *   Active      = login time - break - idle
 *   Work        = Active + Idle + Manual   (break is shown separately, it is not work)
 *   Manual      = manual entries outside the login time (time inside it is already counted)
 *   Utilisation = Active / (Active + Idle), null when the computer sent no data
 *
 * Time counts only from clock in to clock out (and for manual entries). What the computer reports
 * while the person is not clocked in is not counted, the same as in payroll.
 *
 * A day is midnight to midnight in the organization's time zone. A session that
 * started yesterday counts only from midnight, an open one only up to now.
 */
const prisma = require('../config/db');
const { tzOffsetMinutes } = require('./orgTime');

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

// ---- Days in the organization's time zone ----

const dayOfInstant = (at, timeZone) =>
    new Date(at.getTime() + tzOffsetMinutes(timeZone, at) * MINUTE).toISOString().slice(0, 10);

const addDays = (ymd, count) => new Date(Date.parse(`${ymd}T00:00:00Z`) + count * DAY).toISOString().slice(0, 10);

const startOfDay = (ymd, timeZone) => {
    const utc = Date.parse(`${ymd}T00:00:00Z`);
    // The second pass is for days on which the clocks change
    const guess = utc - tzOffsetMinutes(timeZone, new Date(utc)) * MINUTE;
    return utc - tzOffsetMinutes(timeZone, new Date(guess)) * MINUTE;
};

const toDay = (value, timeZone) => {
    if (typeof value === 'string' && YMD.test(value)) return value;
    const at = new Date(value);
    if (Number.isNaN(at.getTime())) throw new Error('Invalid date');
    return dayOfInstant(at, timeZone);
};

/** Days from startDate to endDate, today when they are not given. */
const buildRange = (startDate, endDate, timeZone, now = Date.now()) => {
    const today = dayOfInstant(new Date(now), timeZone);
    const first = startDate && endDate ? toDay(startDate, timeZone) : today;
    const last = startDate && endDate ? toDay(endDate, timeZone) : today;
    const days = [];
    for (let ymd = first; ymd <= last; ymd = addDays(ymd, 1)) {
        days.push({ ymd, start: startOfDay(ymd, timeZone), end: startOfDay(addDays(ymd, 1), timeZone) });
    }
    const start = days.length ? days[0].start : 0;
    const end = days.length ? days[days.length - 1].end : 0;
    return { first, last, today, days, start, end };
};

const getRange = async (organizationId, startDate = null, endDate = null, now = Date.now()) => {
    const organization = await prisma.organization.findUnique({ where: { id: organizationId }, select: { timeZone: true } });
    return buildRange(startDate, endDate, organization?.timeZone, now);
};

// ---- Lists of [start, end] in milliseconds ----

const union = (list) => {
    const out = [];
    list.filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0]).forEach(([s, e]) => {
        const last = out[out.length - 1];
        if (last && s <= last[1]) last[1] = Math.max(last[1], e);
        else out.push([s, e]);
    });
    return out;
};

// intersect and subtract expect lists made by union
const intersect = (a, b) => {
    const out = [];
    for (let i = 0, j = 0; i < a.length && j < b.length;) {
        const s = Math.max(a[i][0], b[j][0]);
        const e = Math.min(a[i][1], b[j][1]);
        if (e > s) out.push([s, e]);
        if (a[i][1] < b[j][1]) i++; else j++;
    }
    return out;
};

const subtract = (a, b) => {
    const out = [];
    let j = 0;
    a.forEach(([start, end]) => {
        let s = start;
        while (j < b.length && b[j][1] <= s) j++;
        for (let k = j; k < b.length && b[k][0] < end; k++) {
            if (b[k][0] > s) out.push([s, b[k][0]]);
            s = Math.max(s, b[k][1]);
        }
        if (end > s) out.push([s, end]);
    });
    return out;
};

const seconds = (list) => Math.round(list.reduce((sum, [s, e]) => sum + e - s, 0) / 1000);

// ---- The formula ----

const ms = (value) => new Date(value).getTime();
const isBreakStatus = (status) => ['BREAK', 'ON_BREAK'].includes(String(status || '').toUpperCase());

/** Logs of the web clock-in button: they cover the whole session and say nothing about the computer. */
const isSessionLog = (log) => log.appWebsite === 'Work Session';

const latest = (rows, key) => rows.reduce((last, row) => (!last || ms(row[key]) > ms(last[key]) ? row : last), null);

const logInterval = (log, now) => {
    const at = ms(log.timestamp);
    const length = (log.duration || 0) * 1000;
    // This one is written when the idle time is noticed, so it covers the time before it
    if (log.activityType === 'IDLE' && log.appWebsite === 'Away from Computer (Idle)') return [at - length, at];
    return [at, Math.min(at + length, Math.max(at, now))];
};

const percent = (part, whole) => (whole > 0 ? Math.min(100, Math.round((part / whole) * 100)) : null);

/** Hours of one person on one day. `raw` holds the lists of that person, `day` the limits. */
const calculateDay = (raw, day) => {
    const cut = (list) => intersect(union(list), [[day.start, day.end]]);

    const login = cut(raw.login);
    const idleLogs = cut(raw.idle);
    const activeLogs = cut([...raw.productive, ...raw.unproductive, ...raw.neutral]);

    const breaks = intersect(cut(raw.breaks), login);
    const atWork = subtract(login, breaks);
    const idle = intersect(idleLogs, atWork);
    const active = subtract(atWork, idle);
    const manual = subtract(cut(raw.manual), atWork);

    const productive = intersect(cut(raw.productive), active);
    const unproductive = subtract(intersect(cut(raw.unproductive), active), productive);
    const reported = intersect(activeLogs, active);
    const hasComputerData = reported.length > 0 || idle.length > 0;

    const activeTime = seconds(active);
    const idleTime = seconds(idle);
    const manualTime = seconds(manual);
    const productiveTime = seconds(productive);
    const unproductiveActive = seconds(unproductive);

    return {
        workTime: activeTime + idleTime + manualTime,
        activeTime,
        idleTime,
        breakTime: seconds(breaks),
        manualTime,
        productiveTime,
        unproductiveTime: unproductiveActive + idleTime,
        // Login time that no app report covers is neither productive nor unproductive
        neutralTime: Math.max(0, activeTime - productiveTime - unproductiveActive),
        // Kept apart so that people without computer data do not change the percentages of a team
        measuredActive: hasComputerData ? activeTime : 0,
        measuredIdle: hasComputerData ? idleTime : 0,
        reportedTime: seconds(reported) + idleTime,
        intervals: { active, idle, break: breaks, manual },
        // What the computer reported, for the productivity of a single hour
        measured: { productive, reported: union([...reported, ...idle]) },
    };
};

const FIELDS = ['workTime', 'activeTime', 'idleTime', 'breakTime', 'manualTime', 'productiveTime', 'unproductiveTime',
    'neutralTime', 'measuredActive', 'measuredIdle', 'reportedTime'];

/** Adds day results (of one person or of many) and works out the percentages. */
const sumTimes = (items) => {
    const total = Object.fromEntries(FIELDS.map((field) => [field, items.reduce((sum, item) => sum + item[field], 0)]));
    total.utilization = percent(total.measuredActive, total.measuredActive + total.measuredIdle);
    total.productivity = percent(total.productiveTime, total.reportedTime);
    return total;
};

/** 24 buckets (seconds) of one day of loadWorkedTime, by the hour of the organization's clock. */
const hourBuckets = (day, lists = day.intervals) => Array.from({ length: 24 }, (_, hour) => {
    const slot = [[day.start + hour * 60 * MINUTE, day.start + (hour + 1) * 60 * MINUTE]];
    return Object.fromEntries(Object.entries(lists).map(([type, list]) => [type, seconds(intersect(list, slot))]));
});

const EMPTY = () => ({ login: [], breaks: [], idle: [], productive: [], unproductive: [], neutral: [], manual: [] });

/**
 * Loads the records and calculates every person and day of the range.
 * It does no permission check: the caller must scope organization, employee, team and role.
 * employeeId and teamId may be an id or a Prisma filter such as { in: [...] }.
 */
const loadWorkedTime = async ({ organizationId, employeeId = null, teamId = null, role = null, range, now = Date.now() }) => {
    const scope = { organizationId };
    if (employeeId) scope.employeeId = employeeId;
    if (teamId || role) scope.employee = { ...(teamId ? { teamId } : {}), ...(role ? { role } : {}) };
    const from = new Date(range.start);
    const to = new Date(range.end);

    const [logs, manualRows, attendances] = await Promise.all([
        prisma.activityLog.findMany({
            where: {
                ...scope,
                OR: [
                    { timestamp: { gte: from, lt: to } },
                    // A break can start before midnight and go on after it
                    { activityType: 'BREAK', timestamp: { gte: new Date(range.start - DAY), lt: from } },
                ],
            },
            select: { employeeId: true, activityType: true, productivity: true, duration: true, timestamp: true, appWebsite: true, taskId: true },
        }),
        prisma.manualTime.findMany({
            where: { ...scope, startTime: { lt: to }, endTime: { gt: from } },
            select: { employeeId: true, startTime: true, endTime: true },
        }),
        prisma.attendance.findMany({
            // Every open session is loaded, to know which one of a person is the latest
            where: { ...scope, OR: [{ clockIn: { lt: to }, clockOut: { gt: from } }, { clockOut: null }] },
            select: { employeeId: true, clockIn: true, clockOut: true, employee: { select: { status: true } } },
        }),
    ]);

    const rows = new Map();
    const rowsOf = (id) => {
        if (!rows.has(id)) rows.set(id, { logs: [], manual: [], attendances: [] });
        return rows.get(id);
    };
    logs.forEach((row) => rowsOf(row.employeeId).logs.push(row));
    manualRows.forEach((row) => rowsOf(row.employeeId).manual.push(row));
    attendances.forEach((row) => rowsOf(row.employeeId).attendances.push(row));

    const people = new Map();
    rows.forEach((own, id) => {
        const byDay = range.days.map(EMPTY);
        const put = (type, [start, end]) => {
            if (!(end > start) || end <= range.start || start >= range.end) return;
            // A day can have 23 or 25 hours, so start one day early and check the limits
            let index = Math.max(0, Math.floor((start - range.start) / DAY) - 1);
            for (; index < range.days.length && range.days[index].start < end; index++) {
                if (range.days[index].end > start) byDay[index][type].push([start, end]);
            }
        };

        // An older session that was never closed is a mistake, not days of work
        const open = latest(own.attendances.filter((row) => !row.clockOut), 'clockIn');
        own.attendances.forEach((row) => {
            if (row.clockOut) put('login', [ms(row.clockIn), Math.min(ms(row.clockOut), now)]);
            else if (row === open) put('login', [ms(row.clockIn), now]);
        });

        const status = open?.employee?.status;
        const openBreak = open && isBreakStatus(status)
            ? latest(own.logs.filter((log) => log.activityType === 'BREAK' && !log.duration && ms(log.timestamp) >= ms(open.clockIn)), 'timestamp')
            : null;
        if (openBreak) put('breaks', [ms(openBreak.timestamp), now]);

        const taskSeconds = range.days.map(() => ({}));
        own.logs.forEach((log) => {
            const interval = logInterval(log, now);
            if (log.activityType === 'BREAK') put('breaks', interval);
            else if (log.activityType === 'IDLE') put('idle', interval);
            else if (log.activityType === 'MANUAL') put('manual', interval);
            else if (!isSessionLog(log)) {
                put(log.productivity === 'PRODUCTIVE' ? 'productive' : log.productivity === 'UNPRODUCTIVE' ? 'unproductive' : 'neutral', interval);
            }
            if (log.taskId && log.duration > 0) {
                const at = ms(log.timestamp);
                const index = range.days.findIndex((day) => at >= day.start && at < day.end);
                if (index >= 0) taskSeconds[index][log.taskId] = (taskSeconds[index][log.taskId] || 0) + log.duration;
            }
        });
        own.manual.forEach((row) => put('manual', [ms(row.startTime), ms(row.endTime)]));

        const days = range.days.map((day, index) => ({ ...day, taskSeconds: taskSeconds[index], ...calculateDay(byDay[index], day) }));
        const inRange = Boolean(open) && now >= range.start && now < range.end;
        people.set(id, {
            employeeId: id,
            days,
            total: sumTimes(days),
            openBreakAt: openBreak ? openBreak.timestamp : null,
            isOnBreak: inRange && isBreakStatus(status),
            isLive: inRange && !isBreakStatus(status) && String(status || '').toUpperCase() !== 'OFFLINE',
        });
    });
    return people;
};

module.exports = { addDays, buildRange, getRange, loadWorkedTime, sumTimes, hourBuckets };
