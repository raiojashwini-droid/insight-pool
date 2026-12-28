const prisma = require('../../config/db');
const { getIO, updateSessionStatus } = require('../../socket/server');
const { getDistance } = require('../../utils/geo');
const { tzOffsetMinutes } = require('../../utils/orgTime');
const attendanceLock = require('./attendanceLock.service');
const leaveBalance = require('../leave-balance/leaveBalance.service');

function getOrgCalendarDayBounds(now, timeZone) {
    let offsetMinutes = -now.getTimezoneOffset();
    let ymd = null;

    if (timeZone && typeof timeZone === 'string') {
        const utcMatch = timeZone.match(/UTC\s*([+-])\s*(\d{1,2})(?::(\d{2}))?/i);
        if (utcMatch) {
            const sign = utcMatch[1] === '-' ? -1 : 1;
            const hrs = parseInt(utcMatch[2], 10);
            const mins = parseInt(utcMatch[3] || '0', 10);
            offsetMinutes = sign * (hrs * 60 + mins);
        } else if (timeZone !== 'UTC') {
            try {
                const formatted = new Intl.DateTimeFormat('en-CA', {
                    timeZone,
                    year: 'numeric',
                    month: '2-digit',
                    day: '2-digit',
                }).format(now);
                if (/^\d{4}-\d{2}-\d{2}$/.test(formatted)) {
                    ymd = formatted.split('-').map(Number);
                    const utcMidnight = Date.UTC(ymd[0], ymd[1] - 1, ymd[2], 0, 0, 0, 0);
                    const tzLocalAsUtc = Date.parse(
                        new Date(now.toLocaleString('en-US', { timeZone })).toISOString()
                    );
                    if (!Number.isNaN(tzLocalAsUtc)) {
                        offsetMinutes = Math.round((tzLocalAsUtc - now.getTime()) / 60000);
                    }
                    const dayStartUtc = new Date(utcMidnight - offsetMinutes * 60000);
                    const dayEndUtc = new Date(dayStartUtc.getTime() + 86400000 - 1);
                    const today = new Date(Date.UTC(ymd[0], ymd[1] - 1, ymd[2], 12, 0, 0, 0));
                    return { today, dayStartUtc, dayEndUtc };
                }
            } catch {
                // Fall back to server local offset
            }
        } else {
            offsetMinutes = 0;
        }
    }

    const shifted = new Date(now.getTime() + offsetMinutes * 60000);
    const y = shifted.getUTCFullYear();
    const m = shifted.getUTCMonth();
    const d = shifted.getUTCDate();
    const today = new Date(Date.UTC(y, m, d, 12, 0, 0, 0));
    const dayStartUtc = new Date(Date.UTC(y, m, d, 0, 0, 0, 0) - offsetMinutes * 60000);
    const dayEndUtc = new Date(dayStartUtc.getTime() + 86400000 - 1);
    return { today, dayStartUtc, dayEndUtc };
}

function normalizeGpsPayload(gps = {}) {
    const lat = gps?.latitude;
    const lng = gps?.longitude;
    const hasValidCoords =
        lat !== null &&
        lat !== undefined &&
        lng !== null &&
        lng !== undefined &&
        lat !== '' &&
        lng !== '' &&
        Number.isFinite(Number(lat)) &&
        Number.isFinite(Number(lng)) &&
        Math.abs(Number(lat)) <= 90 &&
        Math.abs(Number(lng)) <= 180;

    if (hasValidCoords) {
        const parsedAt =
            gps.locationTimestamp && !Number.isNaN(Date.parse(gps.locationTimestamp))
                ? new Date(gps.locationTimestamp)
                : new Date();
        const parsedAccuracy =
            gps.accuracy !== null &&
            gps.accuracy !== undefined &&
            gps.accuracy !== '' &&
            Number.isFinite(Number(gps.accuracy)) &&
            Number(gps.accuracy) >= 0
                ? Number(gps.accuracy)
                : null;
        return {
            latitude: Number(lat),
            longitude: Number(lng),
            accuracy: parsedAccuracy,
            locationAt: parsedAt,
            locationStatus: gps.locationStatus || 'CAPTURED',
        };
    }

    return {
        latitude: null,
        longitude: null,
        accuracy: null,
        locationAt: null,
        locationStatus: gps?.locationStatus || 'LOCATION_UNAVAILABLE',
    };
}

const leaveDay = (d) => new Date(d).toISOString().slice(0, 10);
const formatLeaveDates = (t) => (leaveDay(t.startDate) === leaveDay(t.endDate) ? leaveDay(t.startDate) : leaveDay(t.startDate) + ' to ' + leaveDay(t.endDate));

const attendanceService = {
    clockIn: async (employeeId, organizationId, gpsPayload = {}) => {
        // Check if employee is deactivated & fetch workMode/workZone for office geofence comparison
        const employee = await prisma.employee.findUnique({
            where: { id: employeeId },
            select: {
                status: true,
                workMode: true,
                workZoneId: true,
                workZone: {
                    select: { id: true, name: true, type: true, latitude: true, longitude: true, radius: true }
                }
            }
        });
        if (!employee) throw new Error('Employee not found');
        if (employee.status === 'DEACTIVATED') {
            const err = new Error('Cannot clock in: Employee account is deactivated');
            err.code = 'ACCOUNT_DEACTIVATED';
            err.statusCode = 403;
            throw err;
        }

        const org = await prisma.organization.findUnique({
            where: { id: organizationId },
            select: { timeZone: true },
        });
        const now = new Date();
        const { today, dayStartUtc, dayEndUtc } = getOrgCalendarDayBounds(now, org?.timeZone);

        // Fast check: enforce strictly ONE Clock In per employee per local calendar date (plus any unclosed session)
        const existingDaily = await prisma.attendance.findFirst({
            where: {
                employeeId,
                organizationId,
                OR: [
                    { clockOut: null },
                    { date: today },
                    { clockIn: { gte: dayStartUtc, lte: dayEndUtc } },
                ],
            },
            orderBy: { clockIn: 'desc' }
        });

        if (existingDaily) {
            const err = new Error('You have already clocked in today. Only one Clock In is allowed per day.');
            err.code = 'ALREADY_CLOCKED_IN_TODAY';
            err.statusCode = 409;
            err.data = existingDaily;
            throw err;
        }

        // Guard: Prevent clocking in if a PAST period's timesheet is already approved and locked
        try {
            const timesheetsService = require('../timesheets/timesheets.service');
            const currentWeekMonday = timesheetsService.getMondayOf(now);
            const isLocked = await timesheetsService.isPeriodLocked(organizationId, employeeId, today);
            if (isLocked) {
                const weekStartOfToday = timesheetsService.getMondayOf(today);
                // If this is the current active week, auto-reopen to DRAFT so employee can clock in and work
                if (weekStartOfToday === currentWeekMonday) {
                    await prisma.timesheet.updateMany({
                        where: { organizationId, employeeId, weekStart: weekStartOfToday, status: 'APPROVED' },
                        data: { status: 'DRAFT' }
                    });
                    console.log(`[AttendanceService] Reopened current week's approved timesheet to DRAFT for clock-in: ${employeeId}`);
                } else {
                    const err = new Error('Cannot clock in: The timesheet for this past period has already been approved and locked');
                    err.statusCode = 409;
                    throw err;
                }
            }
        } catch (lErr) {
            if (lErr.statusCode === 409) throw lErr;
        }

        // Get employee's shift for today or overnight shift starting yesterday (in org timezone)
        const todayDate = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), 0, 0, 0, 0));
        const yesterdayDate = new Date(todayDate.getTime() - 86400000);
        const todayKeyStr = todayDate.toISOString().slice(0, 10);
        const yesterdayKeyStr = yesterdayDate.toISOString().slice(0, 10);
        const orgOffsetMin = tzOffsetMinutes(org?.timeZone, now);

        const shift = await prisma.shift.findFirst({
            where: {
                employeeId,
                OR: [
                    { date: todayDate },
                    { date: yesterdayDate }
                ]
            },
            orderBy: { date: 'desc' }
        });

        let late = false;
        if (shift) {
            const [sHour, sMin] = shift.startTime.split(':').map(Number);
            const [eHour, eMin] = shift.endTime.split(':').map(Number);
            const isOvernight = sHour > eHour || (sHour === eHour && sMin > eMin);

            const sDate = new Date(shift.date);
            const shiftStartMs = Date.UTC(sDate.getUTCFullYear(), sDate.getUTCMonth(), sDate.getUTCDate(), sHour, sMin, 0, 0) - orgOffsetMin * 60000;
            const shiftDateKey = sDate.toISOString().slice(0, 10);

            if (isOvernight && shiftDateKey === yesterdayKeyStr) {
                if (now.getTime() > shiftStartMs) {
                    late = true;
                }
            } else if (!isOvernight && shiftDateKey === todayKeyStr) {
                if (now.getTime() > shiftStartMs) {
                    late = true;
                }
            }
        }

        const gps = normalizeGpsPayload(gpsPayload);

        let clockInGeofenceStatus = 'REMOTE';
        let clockInDistanceMeters = null;
        const isOfficeAssigned = employee.workMode === 'Office' || employee.workMode === 'Branch';
        if (isOfficeAssigned) {
            if (employee.workZone && employee.workZone.latitude != null && employee.workZone.longitude != null) {
                if (gps.latitude != null && gps.longitude != null) {
                    const dist = getDistance(
                        gps.latitude,
                        gps.longitude,
                        employee.workZone.latitude,
                        employee.workZone.longitude
                    );
                    clockInDistanceMeters = Math.round(dist * 10) / 10;
                    const radius = employee.workZone.radius || 100;
                    clockInGeofenceStatus = dist <= radius ? 'INSIDE_OFFICE' : 'OUTSIDE_OFFICE';
                } else {
                    clockInGeofenceStatus = 'LOCATION_UNAVAILABLE';
                }
            } else {
                clockInGeofenceStatus = 'NO_OFFICE_ASSIGNED';
            }
        }

        // Serialize concurrent Clock In requests per employee inside a transaction to prevent race-condition duplicates
        const attendance = await prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM employees WHERE id = ${employeeId} FOR UPDATE`;

            const existingInTx = await tx.attendance.findFirst({
                where: {
                    employeeId,
                    organizationId,
                    OR: [
                        { clockOut: null },
                        { date: today },
                        { clockIn: { gte: dayStartUtc, lte: dayEndUtc } },
                    ],
                },
                orderBy: { clockIn: 'desc' },
            });

            if (existingInTx) {
                const err = new Error('You have already clocked in today. Only one Clock In is allowed per day.');
                err.code = 'ALREADY_CLOCKED_IN_TODAY';
                err.statusCode = 409;
                err.data = existingInTx;
                throw err;
            }

            return await tx.attendance.create({
                data: {
                    employeeId,
                    organizationId,
                    date: today,
                    clockIn: now,
                    status: 'PRESENT',
                    late,
                    clockInLatitude: gps.latitude,
                    clockInLongitude: gps.longitude,
                    clockInLocationAccuracy: gps.accuracy,
                    clockInLocationAt: gps.locationAt,
                    clockInLocationStatus: gps.locationStatus,
                    clockInGeofenceStatus,
                    clockInDistanceMeters,
                }
            });
        });

        // Record persistent active work log in database
        try {
            await prisma.activityLog.create({
                data: {
                    employeeId,
                    organizationId,
                    activityType: 'ACTIVE',
                    productivity: 'PRODUCTIVE',
                    duration: 0,
                    timestamp: now,
                    appWebsite: 'Work Session'
                }
            });
        } catch (actErr) {
            console.error('[AttendanceService] Could not create initial active activity log:', actErr.message);
        }

        // Update employee status to ACTIVE (Guard: Ensure not deactivated)
        if (employee && employee.status !== 'DEACTIVATED') {
            await prisma.employee.update({
                where: { id: employeeId },
                data: { status: 'ACTIVE' }
            });
        }

        // Emit real-time events
        const io = getIO();
        if (io) {
            io.to(`org_${organizationId}`).emit('attendance:update', { employeeId, type: 'clock-in' });
            io.to(`org_${organizationId}`).emit('employee:status', { employeeId, status: 'ACTIVE' });
        }

        // Persist notification for attendance event (scoped to employeeId)
        try {
            const empUser = await prisma.employee.findUnique({ where: { id: employeeId }, include: { user: true } });
            const empName = empUser?.user?.name || empUser?.fullName || `Employee ${employeeId}`;
            await prisma.notification.create({
                data: {
                    organizationId,
                    title: 'Work session started',
                    description: `${empName} clocked in`,
                    type: 'success',
                    targetUserId: employeeId,
                    metadata: JSON.stringify({ employeeId, userId: empUser?.user?.id, event: 'clock-in' }),
                    unread: true
                }
            });
        } catch (ne) {
            console.error('[AttendanceService] Notification create error on clock-in:', ne.message);
        }

        // Evaluate Late Arrival Alert in background (non-blocking)
        try {
            const alertsService = require('../alerts/alerts.service');
            alertsService.evaluateLateArrival({
                employeeId,
                organizationId,
                clockInTime: now
            }).catch(err => console.error('[AttendanceService] Late alert evaluation failed:', err.message));
        } catch (e) {
            console.error('[AttendanceService] Could not trigger late alert:', e.message);
        }

        return { ...attendance, openBreak: null, totalBreakSeconds: 0 };
    },

    clockOut: async (employeeId, customClockOutTime = null, gpsPayload = {}) => {
        const now = customClockOutTime ? new Date(customClockOutTime) : new Date();

        // Find the most recent active session regardless of date
        const attendance = await prisma.attendance.findFirst({
            where: {
                employeeId,
                clockOut: null,
            },
            orderBy: {
                clockIn: 'desc'
            }
        });

        if (!attendance) {
            throw new Error('No active clock-in session found');
        }

        // Close any open break logs unconditionally on clock-out
        const employeeInfo = await prisma.employee.findUnique({ where: { id: employeeId }, select: { status: true, organizationId: true } });
        const openBreaks = await prisma.activityLog.findMany({
            where: {
                employeeId,
                activityType: 'BREAK',
                duration: 0
            },
            orderBy: { timestamp: 'desc' }
        });

        if (openBreaks.length > 0) {
            for (let i = 0; i < openBreaks.length; i++) {
                const brk = openBreaks[i];
                const bDuration = (i === 0 && employeeInfo?.status === 'BREAK')
                    ? Math.max(1, Math.floor((now - new Date(brk.timestamp).getTime()) / 1000))
                    : 1;
                await prisma.activityLog.update({
                    where: { id: brk.id },
                    data: { duration: bDuration }
                });
            }
        }

        // Close any open ACTIVE work log
        try {
            const openActive = await prisma.activityLog.findFirst({
                where: { employeeId, activityType: 'ACTIVE', duration: 0 },
                orderBy: { timestamp: 'desc' }
            });
            if (openActive) {
                const aDuration = Math.max(1, Math.floor((now - new Date(openActive.timestamp).getTime()) / 1000));
                await prisma.activityLog.update({
                    where: { id: openActive.id },
                    data: { duration: aDuration }
                });
            }
        } catch (actErr) {
            console.error('[AttendanceService] Could not close active activity log:', actErr.message);
        }

        // Calculate unpaid breaks during this attendance session
        const breakLogs = await prisma.activityLog.findMany({
            where: {
                employeeId,
                activityType: 'BREAK',
                timestamp: { gte: attendance.clockIn, lte: now }
            }
        });
        const breakSeconds = breakLogs.reduce((acc, b) => acc + (b.duration || 0), 0);
        const grossDuration = Math.floor((now - attendance.clockIn) / 1000); // in seconds
        const netDuration = Math.max(0, grossDuration - breakSeconds);

        const gps = normalizeGpsPayload(gpsPayload);

        const updatedAttendance = await prisma.attendance.update({
            where: { id: attendance.id },
            data: {
                clockOut: now,
                duration: netDuration,
                clockOutLatitude: gps.latitude,
                clockOutLongitude: gps.longitude,
                clockOutLocationAccuracy: gps.accuracy,
                clockOutLocationAt: gps.locationAt,
                clockOutLocationStatus: gps.locationStatus,
            }
        });

        // Update employee status to OFFLINE (Guard: Ensure not deactivated)
        if (employeeInfo && employeeInfo.status !== 'DEACTIVATED') {
            await prisma.employee.update({
                where: { id: employeeId },
                data: { status: 'OFFLINE' }
            });
        }

        // Auto-stop any running task timer
        try {
            const tasksService = require('../tasks/tasks.service');
            await tasksService.stopActiveTimerForEmployee(employeeId, now);
        } catch (e) {
            console.error('[AttendanceService] Auto-stopping task timer on clock-out failed:', e.message);
        }

        // Emit real-time events
        const io = getIO();
        if (io) {
            io.to(`org_${attendance.organizationId}`).emit('attendance:update', { employeeId, type: 'clock-out' });
            io.to(`org_${attendance.organizationId}`).emit('employee:status', { employeeId, status: 'OFFLINE' });
        }

        // Persist notification for clock-out (scoped to employeeId)
        try {
            const empUser = await prisma.employee.findUnique({ where: { id: employeeId }, include: { user: true } });
            const empName = empUser?.user?.name || empUser?.fullName || `Employee ${employeeId}`;
            await prisma.notification.create({
                data: {
                    organizationId: attendance.organizationId,
                    title: 'Work session ended',
                    description: `${empName} clocked out`,
                    type: 'info',
                    targetUserId: employeeId,
                    metadata: JSON.stringify({ employeeId, userId: empUser?.user?.id, event: 'clock-out' }),
                    unread: true
                }
            });
        } catch (ne) {
            console.error('[AttendanceService] Notification create error on clock-out:', ne.message);
        }

        return updatedAttendance;
    },

    getTimesheets: async (organizationId, filters = {}) => {
        const where = {
            organizationId
        };

        const roleFilter = filters.role ? filters.role : { not: 'ADMIN' };
        where.employee = { role: roleFilter };
        if (filters.employeeId) where.employeeId = filters.employeeId;
        if (filters.teamId) where.employee = { ...(where.employee || {}), teamId: filters.teamId };
        if (filters.startDate && filters.endDate) {
            const start = new Date(filters.startDate);
            start.setHours(0, 0, 0, 0);
            const end = new Date(filters.endDate);
            end.setHours(23, 59, 59, 999);
            where.OR = [
                { date: { gte: start, lte: end } },
                { clockIn: { gte: start, lte: end } }
            ];
        }

        return await prisma.attendance.findMany({
            where,
            include: {
                employee: {
                    select: {
                        fullName: true,
                        location: true,
                        role: true,
                        teamId: true,
                        team: {
                            select: { name: true, description: true },
                        },
                    },
                },
            },
            orderBy: [{ date: 'desc' }, { clockIn: 'desc' }],
        });
    },

    /**
     * One row per employee per day (merged sessions, correct total hours).
     */
    getTimesheetsGrouped: async (organizationId, filters = {}) => {
        const where = {
            organizationId
        };
        const roleFilter = filters.role ? filters.role : { not: 'ADMIN' };
        where.employee = { role: roleFilter };
        if (filters.employeeId) where.employeeId = filters.employeeId;
        if (filters.teamId) where.employee = { ...(where.employee || {}), teamId: filters.teamId };
        if (filters.startDate && filters.endDate) {
            const start = new Date(filters.startDate);
            start.setHours(0, 0, 0, 0);
            const end = new Date(filters.endDate);
            end.setHours(23, 59, 59, 999);
            where.OR = [
                { date: { gte: start, lte: end } },
                { clockIn: { gte: start, lte: end } }
            ];
        }

        const records = await prisma.attendance.findMany({
            where,
            include: {
                employee: {
                    select: {
                        fullName: true,
                        location: true,
                        role: true,
                        teamId: true,
                        team: { select: { name: true, description: true } },
                    },
                },
            },
            orderBy: [{ date: 'desc' }, { clockIn: 'asc' }],
        });

        const manualWhere = {
            organizationId,
            employee: where.employee,
        };
        if (filters.employeeId) manualWhere.employeeId = filters.employeeId;
        if (filters.startDate && filters.endDate) {
            const start = new Date(filters.startDate);
            start.setHours(0, 0, 0, 0);
            const end = new Date(filters.endDate);
            end.setHours(23, 59, 59, 999);
            manualWhere.startTime = { gte: start, lte: end };
        }

        const manualRecords = await prisma.manualTime.findMany({
            where: manualWhere,
            include: {
                employee: {
                    select: {
                        fullName: true,
                        location: true,
                        role: true,
                        teamId: true,
                        team: { select: { name: true, description: true } },
                    },
                },
            },
            orderBy: [{ startTime: 'asc' }],
        });

        const map = new Map();
        const now = Date.now();

        records.forEach((row) => {
            const dateKey = new Date(row.date).toISOString().split('T')[0];
            const key = `${row.employeeId}_${dateKey}`;

            if (!map.has(key)) {
                map.set(key, {
                    id: key,
                    employeeId: row.employeeId,
                    organizationId: row.organizationId,
                    employee: row.employee,
                    date: row.date,
                    clockIn: row.clockIn,
                    clockOut: null,
                    duration: 0,
                    sessionCount: 0,
                    late: false,
                    hasOpen: false,
                    clockInLatitude: row.clockInLatitude ?? null,
                    clockInLongitude: row.clockInLongitude ?? null,
                    clockInLocationAccuracy: row.clockInLocationAccuracy ?? null,
                    clockInLocationAt: row.clockInLocationAt ?? null,
                    clockInLocationStatus: row.clockInLocationStatus ?? null,
                    clockInGeofenceStatus: row.clockInGeofenceStatus ?? null,
                    clockInDistanceMeters: row.clockInDistanceMeters ?? null,
                    clockOutLatitude: null,
                    clockOutLongitude: null,
                    clockOutLocationAccuracy: null,
                    clockOutLocationAt: null,
                    clockOutLocationStatus: null,
                });
            }

            const agg = map.get(key);
            agg.sessionCount += 1;
            if (row.late) agg.late = true;

            if (row.clockIn && (!agg.clockIn || new Date(row.clockIn) < new Date(agg.clockIn))) {
                agg.clockIn = row.clockIn;
                agg.clockInLatitude = row.clockInLatitude ?? null;
                agg.clockInLongitude = row.clockInLongitude ?? null;
                agg.clockInLocationAccuracy = row.clockInLocationAccuracy ?? null;
                agg.clockInLocationAt = row.clockInLocationAt ?? null;
                agg.clockInLocationStatus = row.clockInLocationStatus ?? null;
                agg.clockInGeofenceStatus = row.clockInGeofenceStatus ?? null;
                agg.clockInDistanceMeters = row.clockInDistanceMeters ?? null;
            } else if (!agg.clockInLocationStatus && row.clockInLocationStatus) {
                // If earlier session predated GPS tracking (status === null), surface the day's captured GPS
                agg.clockInLatitude = row.clockInLatitude ?? null;
                agg.clockInLongitude = row.clockInLongitude ?? null;
                agg.clockInLocationAccuracy = row.clockInLocationAccuracy ?? null;
                agg.clockInLocationAt = row.clockInLocationAt ?? null;
                agg.clockInLocationStatus = row.clockInLocationStatus ?? null;
                agg.clockInGeofenceStatus = row.clockInGeofenceStatus ?? null;
                agg.clockInDistanceMeters = row.clockInDistanceMeters ?? null;
            }

            if (!row.clockOut) {
                agg.hasOpen = true;
                agg.clockOut = null;
                agg.clockOutLatitude = null;
                agg.clockOutLongitude = null;
                agg.clockOutLocationAccuracy = null;
                agg.clockOutLocationAt = null;
                agg.clockOutLocationStatus = null;
                agg.duration += Math.floor((now - new Date(row.clockIn).getTime()) / 1000);
            } else {
                const seg =
                    row.duration ||
                    Math.floor((new Date(row.clockOut) - new Date(row.clockIn)) / 1000);
                agg.duration += seg;
                if (!agg.hasOpen) {
                    if (!agg.clockOut || new Date(row.clockOut) > new Date(agg.clockOut)) {
                        agg.clockOut = row.clockOut;
                        agg.clockOutLatitude = row.clockOutLatitude ?? null;
                        agg.clockOutLongitude = row.clockOutLongitude ?? null;
                        agg.clockOutLocationAccuracy = row.clockOutLocationAccuracy ?? null;
                        agg.clockOutLocationAt = row.clockOutLocationAt ?? null;
                        agg.clockOutLocationStatus = row.clockOutLocationStatus ?? null;
                    }
                }
            }
        });

        manualRecords.forEach((row) => {
            const dateKey = new Date(row.startTime).toISOString().split('T')[0];
            const key = `${row.employeeId}_${dateKey}`;

            if (!map.has(key)) {
                map.set(key, {
                    id: key,
                    employeeId: row.employeeId,
                    organizationId: row.organizationId,
                    employee: row.employee,
                    date: row.startTime,
                    clockIn: row.startTime,
                    clockOut: row.endTime,
                    duration: 0,
                    sessionCount: 0,
                    late: false,
                    hasOpen: false,
                    isManual: true,
                    clockInLatitude: null,
                    clockInLongitude: null,
                    clockInLocationAccuracy: null,
                    clockInLocationAt: null,
                    clockInLocationStatus: null,
                    clockInGeofenceStatus: null,
                    clockInDistanceMeters: null,
                    clockOutLatitude: null,
                    clockOutLongitude: null,
                    clockOutLocationAccuracy: null,
                    clockOutLocationAt: null,
                    clockOutLocationStatus: null,
                });
            }

            const agg = map.get(key);
            agg.sessionCount += 1;
            agg.isManual = true;

            if (row.startTime && (!agg.clockIn || new Date(row.startTime) < new Date(agg.clockIn))) {
                agg.clockIn = row.startTime;
            }

            const seg =
                row.duration ||
                Math.max(0, Math.floor((new Date(row.endTime) - new Date(row.startTime)) / 1000));
            agg.duration += seg;

            if (!agg.hasOpen && row.endTime && (!agg.clockOut || new Date(row.endTime) > new Date(agg.clockOut))) {
                agg.clockOut = row.endTime;
            }
        });

        return Array.from(map.values())
            .map(({ hasOpen, ...agg }) => ({
                ...agg,
                isGrouped: true,
            }))
            .sort((a, b) => new Date(b.date) - new Date(a.date));
    },

    addManualTime: async (data) => {
        const { employeeId, organizationId, startDate, startTime, endDate, endTime, timezone, type, description } = data;

        // Guard: Reject deactivated employee
        const emp = await prisma.employee.findUnique({ where: { id: employeeId }, select: { status: true } });
        if (!emp) throw new Error('Employee not found');
        if (emp.status === 'DEACTIVATED') {
            const err = new Error('Cannot add manual time: Employee account is deactivated');
            err.code = 'ACCOUNT_DEACTIVATED';
            err.statusCode = 403;
            throw err;
        }

        // The month of this time must not be locked
        await attendanceLock.assertDatesOpen(organizationId, [startDate, endDate], employeeId);

        // Guard: Prevent adding manual time if timesheet for this period is already approved and locked
        try {
            const timesheetsService = require('../timesheets/timesheets.service');
            const targetDate = startDate || (startTime ? (String(startTime).includes('T') ? String(startTime).slice(0, 10) : startTime) : null) || data.date;
            const isLocked = await timesheetsService.isPeriodLocked(organizationId, employeeId, targetDate);
            if (isLocked) {
                const err = new Error('Cannot add manual time: The timesheet for this period has already been approved and locked. Reopen the timesheet to make adjustments.');
                err.statusCode = 409;
                throw err;
            }
        } catch (lErr) {
            if (lErr.statusCode === 409) throw lErr;
        }

        const start = new Date(`${startDate} ${startTime}`);
        const end = new Date(`${endDate} ${endTime}`);
        const duration = Math.floor((end - start) / 1000);

        const org = await prisma.organization.findUnique({
            where: { id: organizationId },
            select: { timeZone: true },
        });
        const { dayStartUtc, dayEndUtc } = getOrgCalendarDayBounds(start, timezone || org?.timeZone);

        const manualTime = await prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM employees WHERE id = ${employeeId} FOR UPDATE`;

            const existingManualForDate = await tx.manualTime.findFirst({
                where: {
                    employeeId,
                    organizationId,
                    OR: [
                        { startTime: { gte: dayStartUtc, lte: dayEndUtc } },
                        { startTime: { lt: end }, endTime: { gt: start } },
                    ],
                },
            });

            if (existingManualForDate) {
                const err = new Error('A manual attendance entry already exists for this employee on this date. Only one entry per day is allowed.');
                err.code = 'MANUAL_ATTENDANCE_EXISTS_TODAY';
                err.statusCode = 409;
                throw err;
            }

            return await tx.manualTime.create({
                data: {
                    employeeId,
                    organizationId,
                    startTime: start,
                    endTime: end,
                    timezone,
                    type: type || 'Regular',
                    duration: duration > 0 ? duration : 0,
                    note: description,
                }
            });
        });

        // Emit real-time event
        const io = getIO();
        if (io) {
            io.to(`org_${organizationId}`).emit('attendance:update', { employeeId, type: 'manual-time' });
        }

        return manualTime;
    },

    getManualTimes: async (filters) => {
        const where = { organizationId: filters.organizationId };
        if (filters.employeeId) where.employeeId = filters.employeeId;
        if (filters.teamId) where.employee = { teamId: filters.teamId };
        
        if (filters.startDate && filters.endDate) {
            where.startTime = {
                gte: new Date(filters.startDate),
            };
            where.endTime = {
                lte: new Date(`${filters.endDate} 23:59:59`),
            };
        }

        return await prisma.manualTime.findMany({
            where,
            include: {
                employee: {
                    select: { fullName: true }
                }
            },
            orderBy: { startTime: 'desc' }
        });
    },

    getShifts: async (organizationId, filters = {}) => {
        const where = { organizationId };
        if (filters.employeeId) where.employeeId = filters.employeeId;
        if (filters.teamId) where.employee = { ...(where.employee || {}), teamId: filters.teamId };
        if (filters.startDate && filters.endDate) {
            where.date = {
                gte: new Date(filters.startDate),
                lte: new Date(filters.endDate),
            };
        }

        return await prisma.shift.findMany({
            where,
            include: {
                employee: { select: { fullName: true } }
            },
            orderBy: { date: 'asc' }
        });
    },

    createShift: async (data) => {
        // Guard: Reject deactivated employee
        const emp = await prisma.employee.findUnique({ where: { id: data.employeeId }, select: { status: true } });
        if (!emp) throw new Error('Employee not found');
        if (emp.status === 'DEACTIVATED') {
            const err = new Error('Cannot schedule shifts for a deactivated employee');
            err.code = 'ACCOUNT_DEACTIVATED';
            err.statusCode = 403;
            throw err;
        }

        const shift = await prisma.shift.create({
            data: {
                employeeId: data.employeeId,
                organizationId: data.organizationId,
                startTime: data.startTime,
                endTime: data.endTime,
                date: new Date(data.date),
            },
            include: { employee: { select: { fullName: true } } }
        });

        // Emit real-time event
        const io = getIO();
        if (io) {
            io.to(`org_${data.organizationId}`).emit('attendance:update', { employeeId: data.employeeId, type: 'shift-new' });
        }

        return shift;
    },

    createTimeOff: async (data) => {
        // Guard: Reject deactivated employee
        const emp = await prisma.employee.findUnique({ where: { id: data.employeeId }, select: { status: true } });
        if (!emp) throw new Error('Employee not found');
        if (emp.status === 'DEACTIVATED') {
            const err = new Error('Cannot request or schedule time off for a deactivated employee');
            err.code = 'ACCOUNT_DEACTIVATED';
            err.statusCode = 403;
            throw err;
        }

        const startDate = new Date(data.startDate);
        const endDate = new Date(data.endDate);
        if (endDate < startDate) {
            const err = new Error('End date cannot be before the start date');
            err.statusCode = 400;
            throw err;
        }

        // No new leave in a locked month
        await attendanceLock.assertRangeOpen(data.organizationId, startDate, endDate, data.employeeId);

        // One leave at a time: no overlap with a pending or approved leave
        const overlap = await prisma.timeOff.findFirst({
            where: {
                employeeId: data.employeeId,
                status: { in: ['PENDING', 'APPROVED'] },
                startDate: { lte: endDate },
                endDate: { gte: startDate }
            }
        });
        if (overlap) {
            const err = new Error('This employee already has a leave request for these dates');
            err.statusCode = 409;
            throw err;
        }

        const status = data.status === 'PENDING' ? 'PENDING' : 'APPROVED';

        // Paid leave of a type with a quota needs enough balance (admin / manager can override on purpose)
        await leaveBalance.assertBalance(
            data.organizationId,
            data.employeeId,
            { timeOffType: data.timeOffType || data.type, startDate, endDate, halfDay: !!data.halfDay, isPaid: data.isPaid },
            { allowOver: data.allowOverBalance === true }
        );

        // Paid unless it was asked as unpaid, or the leave type itself says so (Unpaid Leave, LOP, Loss of Pay)
        const isPaid = typeof data.isPaid === 'boolean'
            ? data.isPaid
            : !/unpaid|\blop\b|loss of pay/i.test(String(data.timeOffType || data.type || ''));
        const timeOff = await prisma.timeOff.create({
            data: {
                employeeId: data.employeeId,
                organizationId: data.organizationId,
                startDate,
                endDate,
                status,
                reviewedById: status === 'APPROVED' ? (data.reviewedById || null) : null,
                reviewedByName: status === 'APPROVED' ? (data.reviewedByName || null) : null,
                reviewedAt: status === 'APPROVED' ? new Date() : null,
                type: data.type || 'Days',
                timeOffType: data.timeOffType || null,
                timezone: data.timezone || null,
                note: data.note || null,
                singleDay: data.singleDay || false,
                isPaid,
                halfDay: !!data.halfDay,
                halfDayPeriod: data.halfDay ? data.halfDayPeriod || null : null,
            },
            include: { employee: { select: { fullName: true, role: true, teamId: true } } }
        });

        // Admin (and the team manager) are told about a request that needs a decision
        if (status === 'PENDING') {
            await attendanceService.notifyLeave(timeOff, 'Leave request', `${timeOff.employee?.fullName || 'An employee'} requested ${timeOff.timeOffType || 'leave'} (${formatLeaveDates(timeOff)}). Waiting for approval.`, 'info');
        }

        // Emit real-time event
        const io = getIO();
        if (io) {
            io.to(`org_${data.organizationId}`).emit('attendance:update', { employeeId: data.employeeId, type: 'time-off-new' });
        }

        return timeOff;
    },

    // Notification is addressed to the employee: the admin sees all, the team manager sees the team's
    notifyLeave: async (timeOff, title, description, type) => {
        try {
            await prisma.notification.create({
                data: {
                    organizationId: timeOff.organizationId,
                    title,
                    description,
                    type,
                    targetUserId: timeOff.employeeId,
                    metadata: JSON.stringify({ employeeId: timeOff.employeeId, timeOffId: timeOff.id, event: 'leave' }),
                    unread: true
                }
            });
        } catch (ne) {
            console.error('[AttendanceService] Notification create error on leave:', ne.message);
        }
    },

    // Edit an existing leave (dates, type, full / half day). Who may edit is checked by the controller.
    updateTimeOff: async (organizationId, timeOffId, data, reviewer = {}) => {
        const existing = await prisma.timeOff.findFirst({
            where: { id: timeOffId, organizationId },
            include: { employee: { select: { fullName: true, role: true, teamId: true } } }
        });
        if (!existing) {
            const err = new Error('Leave not found');
            err.statusCode = 404;
            throw err;
        }
        const newStatus = data.status || existing.status;
        const statusChanged = newStatus !== existing.status;
        const stillRejected = existing.status === 'REJECTED' && newStatus === 'REJECTED';

        const startDate = new Date(data.startDate);
        const endDate = new Date(data.endDate);
        if (endDate < startDate) {
            const err = new Error('End date cannot be before the start date');
            err.statusCode = 400;
            throw err;
        }

        // Both the old and the new dates must be in open months (pay and attendance depend on leave)
        // (a leave that was rejected and stays rejected has no effect on pay, so it can always be edited)
        if (!stillRejected) {
            await attendanceLock.assertRangeOpen(organizationId, existing.startDate, existing.endDate, existing.employeeId);
            await attendanceLock.assertRangeOpen(organizationId, startDate, endDate, existing.employeeId);
        }

        // A rejected leave takes no days, so overlap and balance only matter for pending or approved
        const overlap = newStatus === 'REJECTED' ? null : await prisma.timeOff.findFirst({
            where: {
                id: { not: timeOffId },
                employeeId: existing.employeeId,
                status: { in: ['PENDING', 'APPROVED'] },
                startDate: { lte: endDate },
                endDate: { gte: startDate }
            }
        });
        if (overlap) {
            const err = new Error('This employee already has a leave request for these dates');
            err.statusCode = 409;
            throw err;
        }

        const newType = data.timeOffType || existing.timeOffType || null;
        const typeChanged = Boolean(data.timeOffType) && data.timeOffType !== existing.timeOffType;
        const isPaid = typeof data.isPaid === 'boolean'
            ? data.isPaid
            : (typeChanged ? !/unpaid|\blop\b|loss of pay/i.test(String(newType || '')) : existing.isPaid !== false);

        // The edited leave must still fit the balance (its own old days are not counted twice)
        if (newStatus !== 'REJECTED') {
            await leaveBalance.assertBalance(
                organizationId,
                existing.employeeId,
                { timeOffType: newType, startDate, endDate, halfDay: !!data.halfDay, isPaid, excludeId: timeOffId },
                { allowOver: data.allowOverBalance === true }
            );
        }

        const updated = await prisma.timeOff.update({
            where: { id: timeOffId },
            data: {
                startDate,
                endDate,
                timeOffType: newType,
                singleDay: startDate.getTime() === endDate.getTime(),
                isPaid,
                halfDay: !!data.halfDay,
                halfDayPeriod: data.halfDay ? data.halfDayPeriod || null : null,
                ...(statusChanged ? {
                    status: newStatus,
                    // Back to pending means nobody has decided yet
                    reviewedById: newStatus === 'PENDING' ? null : (reviewer.id || null),
                    reviewedByName: newStatus === 'PENDING' ? null : (reviewer.name || null),
                    reviewedAt: newStatus === 'PENDING' ? null : new Date(),
                    reviewNote: newStatus === 'PENDING' ? null : (data.reviewNote || null),
                } : {})
            },
            include: { employee: { select: { fullName: true, role: true, teamId: true } } }
        });

        const who = existing.employee?.fullName || 'Employee';
        if (statusChanged) {
            const word = newStatus === 'APPROVED' ? 'approved' : newStatus === 'REJECTED' ? 'rejected' : 'set back to pending';
            await attendanceService.notifyLeave(
                updated,
                newStatus === 'APPROVED' ? 'Leave approved' : newStatus === 'REJECTED' ? 'Leave rejected' : 'Leave updated',
                `${who}'s leave (${formatLeaveDates(updated)}) was ${word}${newStatus === 'APPROVED' ? `. It is a ${isPaid ? 'paid' : 'unpaid'} leave` : ''}.`,
                newStatus === 'APPROVED' ? 'success' : newStatus === 'REJECTED' ? 'warning' : 'info'
            );
        } else {
            await attendanceService.notifyLeave(
                updated,
                'Leave updated',
                `${who}'s leave was updated to ${formatLeaveDates(updated)}${updated.halfDay ? ' (half day)' : ''}.`,
                'info'
            );
        }

        const io = getIO();
        if (io) {
            io.to(`org_${organizationId}`).emit('attendance:update', { employeeId: existing.employeeId, type: 'time-off-update' });
        }
        return updated;
    },

    // Approve or reject a pending leave. Who may decide is checked by the controller.
    reviewTimeOff: async (organizationId, timeOffId, reviewer, decision, note, isPaid) => {
        const existing = await prisma.timeOff.findFirst({
            where: { id: timeOffId, organizationId },
            include: { employee: { select: { fullName: true, role: true, teamId: true } } }
        });
        if (!existing) {
            const err = new Error('Leave request not found');
            err.statusCode = 404;
            throw err;
        }
        // An approval changes pay and attendance, so it is not allowed in a locked month (a rejection is)
        if (decision === 'APPROVED') await attendanceLock.assertRangeOpen(organizationId, existing.startDate, existing.endDate, existing.employeeId);
        const decided = await prisma.timeOff.updateMany({
            where: { id: timeOffId, organizationId, status: 'PENDING' },
            data: {
                status: decision,
                reviewedById: reviewer.id || null,
                reviewedByName: reviewer.name || null,
                reviewedAt: new Date(),
                reviewNote: note || null,
                // Only an approval can change paid or unpaid
                ...(decision === 'APPROVED' && typeof isPaid === 'boolean' ? { isPaid } : {})
            }
        });
        if (!decided.count) {
            const err = new Error('This leave request was already reviewed');
            err.statusCode = 409;
            throw err;
        }
        const finalPaid = decision === 'APPROVED' && typeof isPaid === 'boolean' ? isPaid : existing.isPaid !== false;
        const updated = { ...existing, status: decision, isPaid: finalPaid, reviewedById: reviewer.id || null, reviewedByName: reviewer.name || null, reviewNote: note || null };

        await attendanceService.notifyLeave(
            updated,
            decision === 'APPROVED' ? 'Leave approved' : 'Leave rejected',
            decision === 'APPROVED'
                ? `${existing.employee?.fullName || 'Employee'}'s leave (${formatLeaveDates(existing)}) was approved. It is a ${finalPaid ? 'paid' : 'unpaid'} leave.`
                : `${existing.employee?.fullName || 'Employee'}'s leave (${formatLeaveDates(existing)}) was rejected${note ? `: ${note}` : ''}.`,
            decision === 'APPROVED' ? 'success' : 'warning'
        );

        const io = getIO();
        if (io) {
            io.to(`org_${organizationId}`).emit('attendance:update', { employeeId: existing.employeeId, type: 'time-off-review' });
        }
        return updated;
    },

    // The employee withdraws a request that is still waiting
    cancelTimeOff: async (organizationId, timeOffId, employeeId) => {
        const removed = await prisma.timeOff.deleteMany({
            where: { id: timeOffId, organizationId, employeeId, status: 'PENDING' }
        });
        if (!removed.count) {
            const err = new Error('Only your own pending leave request can be cancelled');
            err.statusCode = 409;
            throw err;
        }
        const io = getIO();
        if (io) {
            io.to(`org_${organizationId}`).emit('attendance:update', { employeeId, type: 'time-off-cancel' });
        }
        return { id: timeOffId };
    },

    getTimeOffs: async (organizationId, filters = {}) => {
        const where = { organizationId };
        if (filters.employeeId) where.employeeId = filters.employeeId;
        if (filters.teamId) where.employee = { ...(where.employee || {}), teamId: filters.teamId };
        if (filters.status) where.status = String(filters.status).toUpperCase();
        if (filters.startDate && filters.endDate) {
            where.startDate = { lte: new Date(filters.endDate) };
            where.endDate = { gte: new Date(filters.startDate) };
        }

        return await prisma.timeOff.findMany({
            where,
            include: { employee: { select: { fullName: true, role: true, teamId: true } } },
            orderBy: { startDate: 'asc' }
        });
    },

    startBreak: async (employeeId, organizationId) => {
        // Validation: Ensure valid IDs are passed
        if (!employeeId || employeeId === '') {
            console.error('[AttendanceService] startBreak failed: employeeId is missing or empty');
            throw new Error('Employee ID is required to start a break');
        }
        if (!organizationId) {
            console.warn('[AttendanceService] startBreak: organizationId is missing, using default');
        }

        console.log(`[AttendanceService] Starting break for employee: ${employeeId}, org: ${organizationId}`);

        try {
            // Update employee status to BREAK (Must match Enum exactly: BREAK)
            // Guard: Ensure not deactivated
            const emp = await prisma.employee.findUnique({ where: { id: employeeId }, select: { status: true } });
            if (emp && emp.status === 'DEACTIVATED') {
                throw new Error('Deactivated employees cannot start a break');
            }
            if (emp && emp.status === 'BREAK') {
                const err = new Error('Break is already active');
                err.statusCode = 400;
                throw err;
            }

            const activeAttendance = await prisma.attendance.findFirst({
                where: { employeeId, clockOut: null },
                select: { id: true },
            });
            if (!activeAttendance) {
                const err = new Error('Cannot start break: No active clock-in session found');
                err.statusCode = 400;
                throw err;
            }

            await prisma.employee.update({
                where: { id: employeeId },
                data: { status: 'BREAK' }
            });

            // Close any open ACTIVE activity log so work duration up to break is locked
            try {
                const openActive = await prisma.activityLog.findFirst({
                    where: { employeeId, activityType: 'ACTIVE', duration: 0 },
                    orderBy: { timestamp: 'desc' }
                });
                if (openActive) {
                    const dur = Math.max(1, Math.floor((Date.now() - new Date(openActive.timestamp).getTime()) / 1000));
                    await prisma.activityLog.update({
                        where: { id: openActive.id },
                        data: { duration: dur }
                    });
                }
            } catch (aErr) {
                console.error('[AttendanceService] Could not close open active log on break:', aErr.message);
            }

            // Create an activity log for the break start
            const log = await prisma.activityLog.create({
                data: {
                    employeeId,
                    organizationId: organizationId || 'default-org-id',
                    activityType: 'BREAK',
                    productivity: 'NEUTRAL',
                    duration: 0,
                    timestamp: new Date(),
                    appWebsite: 'Break'
                }
            });

            // Auto-stop any running task timer
            try {
                const tasksService = require('../tasks/tasks.service');
                await tasksService.stopActiveTimerForEmployee(employeeId, new Date());
            } catch (e) {
                console.error('[AttendanceService] Auto-stopping task timer on break failed:', e.message);
            }

            // Notify real-time
            updateSessionStatus(employeeId, 'BREAK');

            const io = getIO();
            if (io) {
                // We still emit these for backward compatibility or direct listeners
                io.to(`org_${organizationId}`).emit('attendance:update', { employeeId, type: 'break-start' });
                io.to(`org_${organizationId}`).emit('employee:status', { employeeId, status: 'BREAK' });
            }

            // Persist notification for start break (scoped to employeeId)
            try {
                const empUser = await prisma.employee.findUnique({ where: { id: employeeId }, include: { user: true } });
                const empName = empUser?.user?.name || empUser?.fullName || `Employee ${employeeId}`;
                await prisma.notification.create({
                    data: {
                        organizationId,
                        title: 'Break started',
                        description: `${empName} started a break`,
                        type: 'warning',
                        targetUserId: employeeId,
                        metadata: JSON.stringify({ employeeId, userId: empUser?.user?.id, event: 'break-start' }),
                        unread: true
                    }
                });
            } catch (ne) {
                console.error('[AttendanceService] Notification create error on break-start:', ne.message);
            }

            return { ...log, openBreak: log.timestamp };
        } catch (error) {
            console.error('[AttendanceService] startBreak Error:', error);
            // Hint for common enum error
            if (error.message.includes('Value \'\' not found in enum')) {
                console.error('[AttendanceService] Critical error: An enum field (likely EmployeeStatus) is being set to an empty string. Please check database data.');
            }
            throw error;
        }
    },

    endBreak: async (employeeId) => {
        if (!employeeId || employeeId === '') {
            console.error('[AttendanceService] endBreak failed: employeeId is missing or empty');
            throw new Error('Employee ID is required to end a break');
        }

        // Fetch employee to get organizationId for socket
        const employee = await prisma.employee.findUnique({
            where: { id: employeeId },
            select: { organizationId: true }
        });

        if (!employee) {
            throw new Error('Employee not found');
        }

        console.log(`[AttendanceService] Ending break for employee: ${employeeId}, org: ${employee.organizationId}`);

        try {
            // Update employee status back to ACTIVE (Guard: Ensure not deactivated)
            const empInfo = await prisma.employee.findUnique({ where: { id: employeeId }, select: { status: true } });
            if (empInfo && empInfo.status !== 'DEACTIVATED') {
                await prisma.employee.update({
                    where: { id: employeeId },
                    data: { status: 'ACTIVE' }
                });
            }

            // Find the last BREAK activity log for this employee that has 0 duration
            const lastBreak = await prisma.activityLog.findFirst({
                where: {
                    employeeId,
                    activityType: 'BREAK',
                    duration: 0
                },
                orderBy: { timestamp: 'desc' }
            });

            let duration = 0;
            if (lastBreak) {
                const now = new Date();
                duration = Math.max(1, Math.floor((now - lastBreak.timestamp) / 1000));
                await prisma.activityLog.update({
                    where: { id: lastBreak.id },
                    data: { duration }
                });
            }

            // Start a new open ACTIVE activity log now that work has resumed
            try {
                await prisma.activityLog.create({
                    data: {
                        employeeId,
                        organizationId: employee.organizationId || 'default-org-id',
                        activityType: 'ACTIVE',
                        productivity: 'PRODUCTIVE',
                        duration: 0,
                        timestamp: new Date(),
                        appWebsite: 'Work Session'
                    }
                });
            } catch (aErr) {
                console.error('[AttendanceService] Could not start new active log on resume:', aErr.message);
            }

            // Notify real-time
            updateSessionStatus(employeeId, 'ACTIVE');

            const io = getIO();
            if (io) {
                io.to(`org_${employee.organizationId}`).emit('attendance:update', { employeeId, type: 'break-end' });
                io.to(`org_${employee.organizationId}`).emit('employee:status', { employeeId, status: 'ACTIVE' });
            }

            // Persist notification for end break (scoped to employeeId)
            try {
                const empUser = await prisma.employee.findUnique({ where: { id: employeeId }, include: { user: true } });
                const empName = empUser?.user?.name || empUser?.fullName || `Employee ${employeeId}`;
                await prisma.notification.create({
                    data: {
                        organizationId: employee.organizationId,
                        title: 'Break ended',
                        description: `${empName} resumed work`,
                        type: 'success',
                        targetUserId: employeeId,
                        metadata: JSON.stringify({ employeeId, userId: empUser?.user?.id, event: 'break-end' }),
                        unread: true
                    }
                });
            } catch (ne) {
                console.error('[AttendanceService] Notification create error on break-end:', ne.message);
            }

            return { success: true, duration };
        } catch (error) {
            console.error('[AttendanceService] endBreak Error:', error);
            throw error;
        }
    }
};

module.exports = attendanceService;
