/**
 * Month lock for attendance (admin only).
 *
 * Lock    after a month is over, the admin freezes it: every person's days and totals are saved as a snapshot.
 *         A locked month is read from the snapshot, so later changes can not move the numbers.
 * Blocked in a locked month: new or approved leave, holiday add/change/delete, manual time, reopening a timesheet.
 * Unlock  admin only, with a reason, and only while no payslip of that month is finalized.
 * Payslips can be finalized only for a locked month (see the salary module).
 */
const prisma = require('../../config/db');
const { createAuditLog } = require('../../utils/audit.util');
const { tzOffsetMinutes } = require('../../utils/orgTime');
const { monthSegments } = require('../../utils/monthlyPay');

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

const fail = (message, statusCode) => {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
};

const monthLabel = (month) => {
    const [y, m] = month.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
};

const lastDayOf = (month) => {
    const [y, m] = month.split('-').map(Number);
    return `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
};

// The months a list of dates (Date or "YYYY-MM-DD..." text) touch. Bad values are ignored.
const monthsOfDates = (dates = []) => {
    const out = new Set();
    for (const value of dates) {
        if (!value) continue;
        const d = value instanceof Date ? value : new Date(String(value).length === 10 ? `${value}T00:00:00Z` : value);
        if (Number.isNaN(d.getTime())) continue;
        out.add(d.toISOString().slice(0, 7));
    }
    return [...out];
};

// Every month between two dates (a leave can cross a month end)
const monthsBetween = (start, end) => {
    const keys = monthsOfDates([start, end]);
    if (keys.length < 2) return keys;
    const a = keys.sort()[0], b = keys.sort()[keys.length - 1];
    return monthSegments(`${a}-01`, lastDayOf(b)).map(s => s.month);
};

const lockedRows = async (organizationId, months) => {
    if (!prisma.attendanceLock || !months.length) return [];
    try {
        return await prisma.attendanceLock.findMany({ where: { organizationId, month: { in: months } } });
    } catch {
        return []; // the lock tables may not exist yet
    }
};

// The people a lock saved (a lock without the list freezes everybody)
const peopleOf = (row) => {
    try {
        const ids = JSON.parse(row.meta).peopleIds;
        return Array.isArray(ids) ? ids : null;
    } catch {
        return null;
    }
};

const hasSnapshot = async (organizationId, month, employeeId) => {
    if (!prisma.attendanceSnapshot) return true;
    try {
        const rows = await prisma.attendanceSnapshot.findMany({ where: { organizationId, month, employeeId: { in: [employeeId] } } });
        return rows.length > 0;
    } catch {
        return true;
    }
};

// What a month's lock means for one person
//   OPEN         the month is not locked
//   LOCKED       frozen
//   REOPENED     the month is locked but this person was opened again for a correction
//   NOT_IN_LOCK  the person was not part of the lock (joined or came back later): live, like an open month
const personStateOfRow = async (organizationId, row, employeeId) => {
    if (!row) return 'OPEN';
    const ids = peopleOf(row);
    if (ids && !ids.includes(employeeId)) return 'NOT_IN_LOCK';
    return (await hasSnapshot(organizationId, row.month, employeeId)) ? 'LOCKED' : 'REOPENED';
};

// Throws when a month is locked (for this person, when a person is given: a reopened person can be corrected).
// Used before anything that would change attendance.
const assertMonthsOpen = async (organizationId, months, employeeId) => {
    const rows = await lockedRows(organizationId, months);
    for (const row of rows) {
        if (!employeeId || (await personStateOfRow(organizationId, row, employeeId)) === 'LOCKED') {
            throw fail(`Attendance of ${monthLabel(row.month)} is locked. Ask the admin to unlock it first.`, 409);
        }
    }
};
const assertDatesOpen = (organizationId, dates, employeeId) => assertMonthsOpen(organizationId, monthsOfDates(dates), employeeId);
const assertRangeOpen = (organizationId, start, end, employeeId) => assertMonthsOpen(organizationId, monthsBetween(start, end), employeeId);

const getLock = async (organizationId, month) => {
    const rows = await lockedRows(organizationId, [month]);
    return rows[0] || null;
};
const isLocked = async (organizationId, month) => !!(await getLock(organizationId, month));

const shapeLock = (row) => row && ({ month: row.month, lockedByName: row.lockedByName || null, lockedAt: row.createdAt });

const todayKeyOf = async (organizationId) => {
    const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { timeZone: true } });
    return new Date(Date.now() + tzOffsetMinutes(org && org.timeZone, new Date()) * 60000).toISOString().slice(0, 10);
};

const attendanceLockService = {
    assertMonthsOpen,
    assertDatesOpen,
    assertRangeOpen,
    isLocked,
    getLock,
    peopleOf,
    // OPEN | LOCKED | REOPENED | NOT_IN_LOCK for one person in one month
    personState: async (organizationId, month, employeeId) => personStateOfRow(organizationId, await getLock(organizationId, month), employeeId),
    monthsOfDates,

    // Every locked month (everyone may see which months are locked)
    list: async (organizationId) => {
        if (!prisma.attendanceLock) return [];
        try {
            const rows = await prisma.attendanceLock.findMany({ where: { organizationId }, orderBy: { month: 'desc' } });
            return rows.map(shapeLock);
        } catch {
            return [];
        }
    },

    // Admin: can this month be locked, and what is still open in it
    status: async (organizationId, month) => {
        if (!MONTH_RE.test(String(month || ''))) throw fail('Month must be YYYY-MM', 400);
        const lock = await getLock(organizationId, month);
        const today = await todayKeyOf(organizationId);
        const startKey = `${month}-01`, endKey = lastDayOf(month);
        const over = endKey < today;

        const [leaves, timesheets, payslips] = await Promise.all([
            prisma.timeOff.count({ where: { organizationId, status: 'PENDING', startDate: { lte: new Date(`${endKey}T23:59:59Z`) }, endDate: { gte: new Date(`${startKey}T00:00:00Z`) } } }),
            prisma.timesheet.count({ where: { organizationId, status: { in: ['DRAFT', 'SUBMITTED'] }, weekStart: { gte: startKey, lte: endKey } } }),
            prisma.payslip ? prisma.payslip.count({ where: { organizationId, period: month } }).catch(() => 0) : 0
        ]);
        let reopened = [];
        if (lock) {
            const ids = peopleOf(lock) || [];
            const saved = prisma.attendanceSnapshot && ids.length
                ? await prisma.attendanceSnapshot.findMany({ where: { organizationId, month, employeeId: { in: ids } } }) : [];
            const have = new Set(saved.map(r => r.employeeId));
            reopened = ids.filter(id => !have.has(id));
        }
        return {
            reopenedPeople: reopened,
            month, locked: !!lock, lock: shapeLock(lock),
            canLock: over && !lock,
            reason: lock ? 'Already locked' : (over ? null : 'The month is not over yet. Lock it after its last day.'),
            pending: { leaveRequests: leaves, openTimesheets: timesheets },
            finalizedPayslips: payslips
        };
    },

    // Lock a finished month for everybody, or only for the people in employeeIds (the others stay live, so a person who
    // is still waiting for something does not hold the rest back). With a lock already there, employeeIds adds more people to it.
    lock: async (organizationId, month, admin, employeeIds) => {
        if (!MONTH_RE.test(String(month || ''))) throw fail('Month must be YYYY-MM', 400);
        if (!prisma.attendanceLock) throw fail('Attendance lock is not set up in the database yet', 500);
        if (lastDayOf(month) >= await todayKeyOf(organizationId)) throw fail('The month is not over yet. Lock it after its last day.', 400);
        const picked = Array.isArray(employeeIds) && employeeIds.length ? [...new Set(employeeIds.map(String))] : null;
        const existing = await getLock(organizationId, month);
        if (existing && !picked) throw fail('This month is already locked', 409);

        // The month as it is now, for everyone (admin view). People who are not frozen are calculated live.
        const { getMonthlyAttendance } = require('./monthlyAttendance.service');
        const data = await getMonthlyAttendance(organizationId, month, {}, { role: 'ADMIN' });

        let targets = data.employees;
        if (picked) {
            targets = [];
            for (const id of picked) {
                const entry = data.employees.find(e => e.id === id);
                if (!entry) throw fail('A selected person was not found', 404);
                const state = await personStateOfRow(organizationId, existing, id);
                if (state === 'LOCKED') throw fail(`${entry.fullName} is already locked`, 409);
                if (state === 'REOPENED') throw fail(`${entry.fullName} is open for a correction. Lock the person again from their row`, 409);
                targets.push(entry);
            }
        }
        const snapshots = targets.map(e => prisma.attendanceSnapshot.create({
            data: { organizationId, month, employeeId: e.id, data: JSON.stringify({ ...e, reopened: false, inLock: true }) }
        }));

        if (existing) {
            let meta = {};
            try { meta = JSON.parse(existing.meta); } catch { meta = {}; }
            const ids = new Set(Array.isArray(meta.peopleIds) ? meta.peopleIds : []);
            targets.forEach(e => ids.add(e.id));
            meta.peopleIds = [...ids];
            await prisma.$transaction([
                prisma.attendanceLock.update({ where: { id: existing.id }, data: { meta: JSON.stringify(meta) } }),
                ...snapshots
            ]);
        } else {
            const meta = JSON.stringify({ peopleIds: targets.map(e => e.id), holidays: data.holidays, workDays: data.workDays, daysInMonth: data.daysInMonth, startKey: data.startKey, endKey: data.endKey });
            await prisma.$transaction([
                prisma.attendanceLock.create({ data: { organizationId, month, meta, lockedById: admin.id || null, lockedByName: admin.name || null } }),
                ...snapshots
            ]);
        }
        await createAuditLog({
            organizationId, userId: admin.id, action: picked ? 'Attendance people locked' : 'Attendance month locked', status: 'Success',
            metadata: { month, people: targets.length, ...(picked ? { employees: targets.map(e => e.fullName) } : {}) }
        });
        return { month, locked: true, people: targets.length, partial: !!picked };
    },

    unlock: async (organizationId, month, admin, reason) => {
        if (!MONTH_RE.test(String(month || ''))) throw fail('Month must be YYYY-MM', 400);
        if (!reason || String(reason).trim().length < 3) throw fail('A reason is required to unlock a month', 400);
        if (!(await isLocked(organizationId, month))) throw fail('This month is not locked', 404);

        const slips = prisma.payslip ? await prisma.payslip.count({ where: { organizationId, period: month } }) : 0;
        if (slips > 0) throw fail('Payslips of this month are finalized. Reopen them first, then unlock the attendance.', 409);

        await prisma.$transaction([
            prisma.attendanceSnapshot.deleteMany({ where: { organizationId, month } }),
            prisma.attendanceLock.deleteMany({ where: { organizationId, month } })
        ]);
        await createAuditLog({
            organizationId, userId: admin.id, action: 'Attendance month unlocked', status: 'Success',
            metadata: { month, reason: String(reason).trim() }
        });
        return { month, locked: false };
    },

    // Admin: open ONE person of a locked month again for a correction (the others stay frozen)
    reopenPerson: async (organizationId, month, employeeId, admin, reason) => {
        if (!MONTH_RE.test(String(month || ''))) throw fail('Month must be YYYY-MM', 400);
        if (!reason || String(reason).trim().length < 3) throw fail('A reason is required to reopen a person', 400);
        const row = await getLock(organizationId, month);
        if (!row) throw fail('This month is not locked', 404);
        if ((await personStateOfRow(organizationId, row, employeeId)) !== 'LOCKED') throw fail('This person is not locked in this month', 409);
        if (prisma.payslip && await prisma.payslip.count({ where: { organizationId, employeeId, period: month } }) > 0) {
            throw fail('This person\'s payslip for the month is finalized. Reopen the payslip first.', 409);
        }
        const person = await prisma.employee.findFirst({ where: { id: employeeId, organizationId }, select: { fullName: true } });
        await prisma.attendanceSnapshot.deleteMany({ where: { organizationId, month, employeeId } });
        await createAuditLog({
            organizationId, userId: admin.id, action: 'Attendance person reopened', status: 'Success',
            metadata: { month, employeeId, employee: person ? person.fullName : null, reason: String(reason).trim() }
        });
        return { month, employeeId, state: 'REOPENED' };
    },

    // Admin: freeze that person again with the corrected numbers
    relockPerson: async (organizationId, month, employeeId, admin) => {
        if (!MONTH_RE.test(String(month || ''))) throw fail('Month must be YYYY-MM', 400);
        const row = await getLock(organizationId, month);
        const state = await personStateOfRow(organizationId, row, employeeId);
        if (state === 'LOCKED') throw fail('This person is already locked', 409);
        // A person who is not frozen yet (the month is open, or the person was not part of the lock): lock this person alone
        if (state === 'OPEN' || state === 'NOT_IN_LOCK') {
            await attendanceLockService.lock(organizationId, month, admin, [employeeId]);
            return { month, employeeId, state: 'LOCKED' };
        }
        const { getMonthlyAttendance } = require('./monthlyAttendance.service');
        const data = await getMonthlyAttendance(organizationId, month, { employeeId }, { role: 'ADMIN' });
        const entry = data.employees.find(e => e.id === employeeId);
        if (!entry) throw fail('Attendance is not available for this person', 404);
        await prisma.attendanceSnapshot.create({ data: { organizationId, month, employeeId, data: JSON.stringify({ ...entry, reopened: false, inLock: true }) } });
        await createAuditLog({
            organizationId, userId: admin.id, action: 'Attendance person locked again', status: 'Success',
            metadata: { month, employeeId, employee: entry.fullName }
        });
        return { month, employeeId, state: 'LOCKED' };
    },

    // The saved month for the given people (used by the monthly view)
    snapshots: async (organizationId, month, employeeIds) => {
        if (!prisma.attendanceSnapshot || !employeeIds.length) return [];
        const rows = await prisma.attendanceSnapshot.findMany({ where: { organizationId, month, employeeId: { in: employeeIds } } });
        return rows.map(r => { try { return JSON.parse(r.data); } catch { return null; } }).filter(Boolean);
    },

    // Saved day counts of people for months (payroll): Map "employeeId|month" -> pay counts
    payCounts: async (organizationId, months, employeeIds) => {
        const out = new Map();
        if (!prisma.attendanceSnapshot || !months.length || !employeeIds.length) return out;
        try {
            const rows = await prisma.attendanceSnapshot.findMany({ where: { organizationId, month: { in: months }, employeeId: { in: employeeIds } } });
            for (const r of rows) {
                try {
                    const d = JSON.parse(r.data);
                    if (d && d.summary && d.summary.payCounts) out.set(`${r.employeeId}|${r.month}`, d.summary.payCounts);
                } catch { /* a bad row is ignored: payroll then uses the live numbers */ }
            }
        } catch { /* tables not created yet */ }
        return out;
    }
};

module.exports = attendanceLockService;
