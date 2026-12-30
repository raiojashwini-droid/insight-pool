/**
 * Attendance correction.
 *
 * An employee asks to fix the clock in / clock out of one past day (and optionally the day status).
 * Nothing changes until an admin (or the manager of the employee's team) approves it. The admin can also
 * edit a day directly. Every change is saved as a row of attendance_corrections with the old values.
 *
 * Applying a correction: the day gets ONE attendance row with the new times (other rows of that day are
 * removed, they are kept in the history). A day status (FULL / HALF / ABSENT) is saved on that row and
 * replaces what the hours would give (see utils/dayPay).
 */
const prisma = require('../../config/db');
const { getIO } = require('../../socket/server');
const { tzOffsetMinutes } = require('../../utils/orgTime');
const { buildDayFlags } = require('../../utils/dayPay');
const { loadRosterOffDays } = require('../../utils/rosterOff');
const { loadHolidays } = require('../../utils/holidays');
const attendanceLock = require('../attendance/attendanceLock.service');
const { createAuditLog } = require('../../utils/audit.util');

const fail = (message, statusCode, code) => {
    const err = new Error(message);
    err.statusCode = statusCode;
    if (code) err.code = code;
    return err;
};

const dayDate = (key) => new Date(`${key}T00:00:00Z`);
const keyOf = (value) => new Date(value).toISOString().slice(0, 10);
const addDay = (key, n) => { const d = dayDate(key); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

// "HH:mm" on a date of the organization time zone -> the real moment
const momentOf = (key, hhmm, offsetMin) => {
    const [h, m] = hhmm.split(':').map(Number);
    const [y, mo, d] = key.split('-').map(Number);
    return new Date(Date.UTC(y, mo - 1, d, h, m, 0, 0) - offsetMin * 60000);
};

const clock = (value, offsetMin) => new Date(new Date(value).getTime() + offsetMin * 60000).toISOString().slice(11, 16);

const loadOrg = (organizationId) => prisma.organization.findUnique({ where: { id: organizationId }, select: { timeZone: true, workDays: true } });
const orgToday = (org) => new Date(Date.now() + tzOffsetMinutes(org?.timeZone) * 60000).toISOString().slice(0, 10);

const loadEmployee = async (organizationId, employeeId) => {
    const emp = await prisma.employee.findUnique({ where: { id: employeeId }, select: { id: true, fullName: true, role: true, teamId: true, organizationId: true } });
    if (!emp || emp.organizationId !== organizationId) throw fail('Employee not found', 404);
    return emp;
};

// Admin: any employee. Manager: only an employee of their own team, never themselves.
const assertCanReview = (reviewer, target) => {
    if (reviewer.role === 'ADMIN') return;
    if (reviewer.role === 'MANAGER') {
        if (target.id === reviewer.employeeId) throw fail('You cannot approve your own correction. Ask an admin.', 403);
        if (target.role !== 'EMPLOYEE') throw fail("Only an admin can handle a manager's correction", 403);
        if (!reviewer.teamId || target.teamId !== reviewer.teamId) throw fail('Access denied: employee is outside your team', 403);
        return;
    }
    throw fail('Access denied', 403);
};

/**
 * Is this day open for a correction? Past days only, month not locked, and not a leave, holiday or weekly off
 * (those are changed in Leave Management / Holidays / Roster).
 */
const assertDayOpen = async (organizationId, employeeId, key, org) => {
    if (key >= orgToday(org)) throw fail('Only a day before today can be corrected', 400);
    await attendanceLock.assertRangeOpen(organizationId, dayDate(key), dayDate(key), employeeId);

    const [leaves, holidays] = await Promise.all([
        prisma.timeOff.findMany({ where: { organizationId, employeeId, status: 'APPROVED', startDate: { lte: dayDate(key) }, endDate: { gte: dayDate(key) } } }),
        loadHolidays(organizationId, dayDate(key), dayDate(key)),
    ]);
    const offDays = (await loadRosterOffDays(organizationId, [employeeId], key, key)).get(employeeId);
    const flag = buildDayFlags({ leaves, holidays, startKey: key, endKey: key, workDays: org?.workDays, offDays }).get(key) || {};
    if (flag.holiday) throw fail('This day is a company holiday. Change it in the Holiday Calendar first.', 409);
    if (flag.leave || flag.unpaidLeave || flag.halfLeave) throw fail('This day has an approved leave. Change the leave first.', 409);
    if (flag.working === false) throw fail('This day is a weekly off. Change the weekly off first.', 409);
};

const buildTimes = (key, clockIn, clockOut, offsetMin) => {
    const inAt = momentOf(key, clockIn, offsetMin);
    const outAt = momentOf(key, clockOut, offsetMin);
    if (outAt <= inAt) throw fail('Clock out must be after clock in', 400);
    return { inAt, outAt };
};

const snapshotOf = (rows, offsetMin) => JSON.stringify(rows.map((r) => ({
    id: r.id,
    clockIn: r.clockIn,
    clockOut: r.clockOut || null,
    clockInText: clock(r.clockIn, offsetMin),
    clockOutText: r.clockOut ? clock(r.clockOut, offsetMin) : null,
    late: !!r.late,
    statusOverride: r.statusOverride || null,
})));

const rowsOfDay = (organizationId, employeeId, key) => prisma.attendance.findMany({
    where: { organizationId, employeeId, date: dayDate(key) },
    orderBy: { clockIn: 'asc' },
});

// Late = the new clock in is after the start of the roster shift of that day (no shift = not late)
const isLate = async (employeeId, key, inAt, offsetMin) => {
    const shift = await prisma.shift.findFirst({ where: { employeeId, date: dayDate(key) } });
    if (!shift || !shift.startTime) return false;
    const [h, m] = shift.startTime.split(':').map(Number);
    const startMs = Date.UTC(...key.split('-').map((v, i) => (i === 1 ? Number(v) - 1 : Number(v))), h, m, 0, 0) - offsetMin * 60000;
    return inAt.getTime() > startMs;
};

// Write the corrected day. Returns the old rows (as saved text) so the history keeps them.
const applyToAttendance = async ({ organizationId, employeeId, key, inAt, outAt, dayStatus, offsetMin }) => {
    const rows = await rowsOfDay(organizationId, employeeId, key);
    const before = snapshotOf(rows, offsetMin);
    const late = await isLate(employeeId, key, inAt, offsetMin);
    const data = {
        clockIn: inAt,
        clockOut: outAt,
        duration: Math.floor((outAt - inAt) / 1000),
        late,
        status: 'PRESENT',
        statusOverride: dayStatus || null,
    };
    const ops = [];
    if (rows.length) {
        ops.push(prisma.attendance.update({ where: { id: rows[0].id }, data }));
        rows.slice(1).forEach((r) => ops.push(prisma.attendance.delete({ where: { id: r.id } })));
    } else {
        ops.push(prisma.attendance.create({ data: { ...data, employeeId, organizationId, date: dayDate(key) } }));
    }
    await prisma.$transaction(ops);
    return before;
};

// Put the day back to what it was before a correction (the saved old rows). Rows that are not in the copy are removed.
const restoreDay = async ({ organizationId, employeeId, key, snapshot }) => {
    let old = [];
    try { old = snapshot ? JSON.parse(snapshot) : []; } catch { old = []; }
    const rows = await rowsOfDay(organizationId, employeeId, key);
    const keep = new Set(old.map((o) => o.id));
    const ops = [];
    old.forEach((o) => {
        const data = {
            clockIn: new Date(o.clockIn),
            clockOut: o.clockOut ? new Date(o.clockOut) : null,
            duration: o.clockOut ? Math.floor((new Date(o.clockOut) - new Date(o.clockIn)) / 1000) : 0,
            late: !!o.late,
            statusOverride: o.statusOverride || null,
        };
        if (rows.some((r) => r.id === o.id)) ops.push(prisma.attendance.update({ where: { id: o.id }, data }));
        else ops.push(prisma.attendance.create({ data: { ...data, status: 'PRESENT', employeeId, organizationId, date: dayDate(key) } }));
    });
    rows.filter((r) => !keep.has(r.id)).forEach((r) => ops.push(prisma.attendance.delete({ where: { id: r.id } })));
    if (ops.length) await prisma.$transaction(ops);
};

const notify = async (organizationId, employeeId, title, description, type, extra = {}) => {
    try {
        await prisma.notification.create({
            data: {
                organizationId,
                title,
                description,
                type,
                targetUserId: employeeId,
                metadata: JSON.stringify({ employeeId, event: 'attendance-correction', ...extra }),
                unread: true,
            },
        });
    } catch (e) {
        console.error('[AttendanceCorrection] notification error:', e.message);
    }
};

const emit = (organizationId, employeeId, type) => {
    const io = getIO();
    if (io) io.to(`org_${organizationId}`).emit('attendance:update', { employeeId, type });
};

const present = (row, offsetMin) => ({
    ...row,
    dateKey: keyOf(row.date),
    clockInText: clock(row.clockIn, offsetMin),
    clockOutText: clock(row.clockOut, offsetMin),
    before: (() => { try { return row.beforeSnapshot ? JSON.parse(row.beforeSnapshot) : []; } catch { return []; } })(),
});

const include = { employee: { select: { fullName: true, role: true, teamId: true } } };
const nice = (key) => new Date(`${key}T00:00:00Z`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
const statusWord = { FULL: 'Present', HALF: 'Half day', ABSENT: 'Absent' };

const attendanceCorrectionService = {
    // An employee (or manager) asks for a correction of their own day
    create: async (organizationId, requester, body) => {
        if (!requester.employeeId) throw fail('Your account is not linked to an employee', 400);
        if (requester.role === 'ADMIN') throw fail('An admin edits the attendance directly', 400);
        const emp = await loadEmployee(organizationId, requester.employeeId);
        const org = await loadOrg(organizationId);
        const offsetMin = tzOffsetMinutes(org?.timeZone);
        await assertDayOpen(organizationId, emp.id, body.date, org);
        const { inAt, outAt } = buildTimes(body.date, body.clockIn, body.clockOut, offsetMin);

        const pending = await prisma.attendanceCorrection.findFirst({
            where: { organizationId, employeeId: emp.id, date: dayDate(body.date), status: 'PENDING' },
        });
        if (pending) throw fail('You already have a pending correction for this day', 409);

        const rows = await rowsOfDay(organizationId, emp.id, body.date);
        const created = await prisma.attendanceCorrection.create({
            data: {
                organizationId,
                employeeId: emp.id,
                date: dayDate(body.date),
                clockIn: inAt,
                clockOut: outAt,
                dayStatus: body.dayStatus || null,
                reason: body.reason,
                status: 'PENDING',
                source: 'REQUEST',
                beforeSnapshot: snapshotOf(rows, offsetMin),
            },
            include,
        });
        await notify(organizationId, emp.id, 'Attendance correction request',
            `${emp.fullName} asked to correct ${nice(body.date)} to ${body.clockIn} - ${body.clockOut}. Waiting for approval.`, 'info', { correctionId: created.id });
        emit(organizationId, emp.id, 'correction-new');
        return present(created, offsetMin);
    },

    // Admin: everything. Manager: self + own team employees. Employee: own.
    list: async (organizationId, requester, filters = {}) => {
        const org = await loadOrg(organizationId);
        const offsetMin = tzOffsetMinutes(org?.timeZone);
        const where = { organizationId };
        if (filters.status) where.status = filters.status;
        if (filters.month) {
            const [y, m] = filters.month.split('-').map(Number);
            where.date = { gte: new Date(Date.UTC(y, m - 1, 1)), lt: new Date(Date.UTC(y, m, 1)) };
        }
        if (requester.role === 'ADMIN') {
            if (filters.employeeId) where.employeeId = filters.employeeId;
        } else if (requester.role === 'MANAGER') {
            const team = requester.teamId
                ? await prisma.employee.findMany({ where: { organizationId, teamId: requester.teamId, role: 'EMPLOYEE' }, select: { id: true } })
                : [];
            const ids = [requester.employeeId, ...team.map((t) => t.id)].filter(Boolean);
            where.employeeId = filters.employeeId ? (ids.includes(filters.employeeId) ? filters.employeeId : '__none__') : { in: ids };
        } else {
            where.employeeId = requester.employeeId || '__none__';
        }
        const rows = await prisma.attendanceCorrection.findMany({ where, include, orderBy: [{ createdAt: 'desc' }] });
        // Pending first, then newest
        rows.sort((a, b) => (a.status === 'PENDING' ? 0 : 1) - (b.status === 'PENDING' ? 0 : 1) || new Date(b.createdAt) - new Date(a.createdAt));
        return rows.map((r) => present(r, offsetMin));
    },

    // Approve or reject. Approving changes the attendance.
    review: async (organizationId, reviewer, id, decision, note) => {
        const existing = await prisma.attendanceCorrection.findFirst({ where: { id, organizationId }, include });
        if (!existing) throw fail('Correction request not found', 404);
        const target = { id: existing.employeeId, role: existing.employee?.role, teamId: existing.employee?.teamId };
        assertCanReview(reviewer, target);
        if (existing.status !== 'PENDING') throw fail('This request was already reviewed', 409);

        const org = await loadOrg(organizationId);
        const offsetMin = tzOffsetMinutes(org?.timeZone);
        const key = keyOf(existing.date);
        let before = existing.beforeSnapshot;

        if (decision === 'APPROVED') {
            // The month may have been locked after the request was sent
            await assertDayOpen(organizationId, existing.employeeId, key, org);
            before = await applyToAttendance({
                organizationId, employeeId: existing.employeeId, key,
                inAt: existing.clockIn, outAt: existing.clockOut, dayStatus: existing.dayStatus, offsetMin,
            });
        }

        const decided = await prisma.attendanceCorrection.updateMany({
            where: { id, organizationId, status: 'PENDING' },
            data: {
                status: decision,
                beforeSnapshot: before,
                reviewedById: reviewer.employeeId || null,
                reviewedByName: reviewer.name || null,
                reviewedAt: new Date(),
                reviewNote: note || null,
            },
        });
        if (!decided.count) throw fail('This request was already reviewed', 409);

        const who = existing.employee?.fullName || 'Employee';
        await notify(organizationId, existing.employeeId,
            decision === 'APPROVED' ? 'Attendance correction approved' : 'Attendance correction rejected',
            decision === 'APPROVED'
                ? `${who}'s attendance for ${nice(key)} was corrected to ${clock(existing.clockIn, offsetMin)} - ${clock(existing.clockOut, offsetMin)}${existing.dayStatus ? ` (${statusWord[existing.dayStatus]})` : ''}.`
                : `${who}'s correction for ${nice(key)} was rejected${note ? `: ${note}` : ''}.`,
            decision === 'APPROVED' ? 'success' : 'warning', { correctionId: id });
        emit(organizationId, existing.employeeId, 'correction-review');
        return present({ ...existing, status: decision, reviewedByName: reviewer.name || null, reviewNote: note || null, beforeSnapshot: before }, offsetMin);
    },

    // The employee withdraws a request that is still waiting
    cancel: async (organizationId, requester, id) => {
        const removed = await prisma.attendanceCorrection.deleteMany({
            where: { id, organizationId, employeeId: requester.employeeId || '__none__', status: 'PENDING' },
        });
        if (!removed.count) throw fail('Only your own pending request can be cancelled', 409);
        emit(organizationId, requester.employeeId, 'correction-cancel');
        return { id };
    },

    // Admin changes a correction row again: time, day status, reason, or Approved <-> Rejected.
    // The row itself is updated (one row per day in the list); the change is written to the audit log.
    edit: async (organizationId, admin, id, body, ip) => {
        if (admin.role !== 'ADMIN') throw fail('Only an admin can edit a correction', 403);
        const existing = await prisma.attendanceCorrection.findFirst({ where: { id, organizationId }, include });
        if (!existing) throw fail('Correction not found', 404);
        const org = await loadOrg(organizationId);
        const offsetMin = tzOffsetMinutes(org?.timeZone);
        const key = keyOf(existing.date);
        const { inAt, outAt } = buildTimes(key, body.clockIn, body.clockOut, offsetMin);

        const from = existing.status;
        // A request that is still waiting is decided with Approve / Reject, not with a status here
        const to = from === 'PENDING' ? 'PENDING' : (body.status || from);
        const dayStatus = body.dayStatus || null;
        let before = existing.beforeSnapshot;

        if (to === 'APPROVED') {
            await assertDayOpen(organizationId, existing.employeeId, key, org);
            const other = await prisma.attendanceCorrection.findFirst({
                where: { organizationId, employeeId: existing.employeeId, date: existing.date, status: 'PENDING' },
            });
            if (other && other.id !== id) throw fail('Another request is waiting for this day. Decide it first.', 409);
            const snap = await applyToAttendance({ organizationId, employeeId: existing.employeeId, key, inAt, outAt, dayStatus, offsetMin });
            // The first approval keeps the day as it was before any correction
            if (from !== 'APPROVED') before = snap;
        } else if (from === 'APPROVED' && to === 'REJECTED') {
            // Undo: the day goes back to what it was before the correction
            await attendanceLock.assertRangeOpen(organizationId, dayDate(key), dayDate(key), existing.employeeId);
            await restoreDay({ organizationId, employeeId: existing.employeeId, key, snapshot: before });
        }

        const decidedNow = to !== 'PENDING';
        const updated = await prisma.attendanceCorrection.update({
            where: { id },
            data: {
                clockIn: inAt,
                clockOut: outAt,
                dayStatus,
                reason: body.reason,
                status: to,
                source: 'ADMIN_EDIT',
                beforeSnapshot: before,
                ...(decidedNow ? { reviewedById: admin.employeeId || null, reviewedByName: admin.name || null, reviewedAt: new Date() } : {}),
            },
            include,
        });

        await createAuditLog({
            organizationId,
            userId: admin.employeeId,
            action: 'Attendance correction edited',
            status: 'Success',
            ipAddress: ip,
            metadata: {
                correctionId: id,
                employeeId: existing.employeeId,
                date: key,
                statusFrom: from,
                statusTo: to,
                oldTime: `${clock(existing.clockIn, offsetMin)} - ${clock(existing.clockOut, offsetMin)}`,
                newTime: `${body.clockIn} - ${body.clockOut}`,
                oldDayStatus: existing.dayStatus || null,
                newDayStatus: dayStatus,
                oldReason: existing.reason,
                newReason: body.reason,
            },
        });
        await notify(organizationId, existing.employeeId, 'Attendance edited',
            to === 'REJECTED' && from === 'APPROVED'
                ? `${existing.employee?.fullName || 'Employee'}'s correction for ${nice(key)} was cancelled by an admin. The attendance is back to what it was.`
                : `${existing.employee?.fullName || 'Employee'}'s attendance for ${nice(key)} was edited to ${body.clockIn} - ${body.clockOut}${dayStatus ? ` (${statusWord[dayStatus]})` : ''} by an admin.`,
            'info', { correctionId: id });
        emit(organizationId, existing.employeeId, 'correction-edit');
        return present(updated, offsetMin);
    },

    // Admin edits a day directly. It is saved in the history as an approved correction.
    // If the day already has an approved correction, that row is updated (one row per day).
    adminEdit: async (organizationId, admin, body, ip) => {
        if (admin.role !== 'ADMIN') throw fail('Only an admin can edit attendance directly', 403);
        const emp = await loadEmployee(organizationId, body.employeeId);
        if (emp.role === 'ADMIN') throw fail('Admins do not have attendance to edit', 400);
        const org = await loadOrg(organizationId);
        const offsetMin = tzOffsetMinutes(org?.timeZone);
        const approved = await prisma.attendanceCorrection.findFirst({
            where: { organizationId, employeeId: emp.id, date: dayDate(body.date), status: 'APPROVED' },
        });
        if (approved) {
            return attendanceCorrectionService.edit(organizationId, admin, approved.id,
                { clockIn: body.clockIn, clockOut: body.clockOut, dayStatus: body.dayStatus || null, reason: body.reason, status: 'APPROVED' }, ip);
        }
        await assertDayOpen(organizationId, emp.id, body.date, org);
        const { inAt, outAt } = buildTimes(body.date, body.clockIn, body.clockOut, offsetMin);

        const before = await applyToAttendance({
            organizationId, employeeId: emp.id, key: body.date, inAt, outAt, dayStatus: body.dayStatus || null, offsetMin,
        });
        // A request waiting for the same day is now settled by this edit
        await prisma.attendanceCorrection.deleteMany({ where: { organizationId, employeeId: emp.id, date: dayDate(body.date), status: 'PENDING' } });
        const created = await prisma.attendanceCorrection.create({
            data: {
                organizationId,
                employeeId: emp.id,
                date: dayDate(body.date),
                clockIn: inAt,
                clockOut: outAt,
                dayStatus: body.dayStatus || null,
                reason: body.reason,
                status: 'APPROVED',
                source: 'ADMIN_EDIT',
                beforeSnapshot: before,
                reviewedById: admin.employeeId || null,
                reviewedByName: admin.name || null,
                reviewedAt: new Date(),
            },
            include,
        });
        await notify(organizationId, emp.id, 'Attendance edited',
            `${emp.fullName}'s attendance for ${nice(body.date)} was edited to ${body.clockIn} - ${body.clockOut}${body.dayStatus ? ` (${statusWord[body.dayStatus]})` : ''} by an admin.`, 'info', { correctionId: created.id });
        emit(organizationId, emp.id, 'attendance-edit');
        return present(created, offsetMin);
    },
};

module.exports = attendanceCorrectionService;
