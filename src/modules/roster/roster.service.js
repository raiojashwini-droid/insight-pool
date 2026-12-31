const prisma = require('../../config/db');
const { getIO } = require('../../socket/server');
const { tzOffsetMinutes } = require('../../utils/orgTime');
const { createAuditLog } = require('../../utils/audit.util');

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DEFAULT_WORK_DAYS = 'Monday,Tuesday,Wednesday,Thursday,Friday';

const fail = (message, statusCode) => {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
};

const toUtcDate = (ymd) => new Date(`${ymd}T00:00:00Z`);
const dateKey = (value) => new Date(value).toISOString().slice(0, 10);

const addDaysKey = (ymd, days) => {
    const d = toUtcDate(ymd);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
};

const isMondayKey = (ymd) => toUtcDate(ymd).getUTCDay() === 1;

const orgTodayKey = (timeZone) => {
    const offsetMin = tzOffsetMinutes(timeZone);
    const shifted = new Date(Date.now() + offsetMin * 60000);
    const y = shifted.getUTCFullYear();
    const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
    const d = String(shifted.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
};

const mondayOfKey = (ymd) => {
    const d = toUtcDate(ymd);
    const shift = (d.getUTCDay() + 6) % 7;
    d.setUTCDate(d.getUTCDate() - shift);
    return d.toISOString().slice(0, 10);
};

const parseWorkDays = (workDaysStr) => {
    const raw = (workDaysStr || DEFAULT_WORK_DAYS)
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
    return new Set(raw);
};

const isWeeklyOffDay = (ymd, activeWorkDaysSet) => {
    const dayName = WEEKDAYS[toUtcDate(ymd).getUTCDay()].toLowerCase();
    return !activeWorkDaysSet.has(dayName);
};

const notifyLive = (organizationId, type) => {
    try {
        const io = getIO();
        if (io) io.to(`org_${organizationId}`).emit('attendance:update', { type });
    } catch {
        // Live update failure must never fail the request
    }
};

const notifyEmployee = async (organizationId, employeeId, description, metadata = {}) => {
    try {
        await prisma.notification.create({
            data: {
                organizationId,
                title: 'Shift Roster Updated',
                description,
                type: 'info',
                link: '/time-attendance',
                targetUserId: employeeId,
                metadata: JSON.stringify({ employeeId, ...metadata }),
                unread: true,
            },
        });
    } catch {
        // Notification failure must never fail the request
    }
};

const getScopedEmployees = async (organizationId, requester, { teamId } = {}) => {
    const where = {
        organizationId,
        status: { not: 'DEACTIVATED' },
    };

    if (requester.role === 'EMPLOYEE') {
        where.id = requester.employeeId;
    } else if (requester.role === 'MANAGER') {
        const me = await prisma.employee.findUnique({
            where: { id: requester.employeeId },
            select: { teamId: true },
        });
        if (teamId && (!me?.teamId || teamId !== me.teamId)) {
            throw fail('Forbidden: Managers can only access their own team', 403);
        }
        where.role = { not: 'ADMIN' };
        where.OR = [{ id: requester.employeeId }];
        if (me?.teamId) {
            where.OR.push({ teamId: me.teamId, role: 'EMPLOYEE' });
        }
    } else {
        // ADMIN
        where.role = { not: 'ADMIN' };
        if (teamId) {
            where.teamId = teamId;
        }
    }

    return prisma.employee.findMany({
        where,
        select: {
            id: true,
            fullName: true,
            role: true,
            teamId: true,
            status: true,
            avatar: true,
            team: { select: { id: true, name: true } },
        },
        orderBy: { fullName: 'asc' },
    });
};

const assertCanEditEmployee = async (organizationId, requester, targetEmployeeId) => {
    if (requester.role === 'EMPLOYEE') {
        throw fail('Forbidden: Employees cannot modify the shift roster', 403);
    }

    const target = await prisma.employee.findUnique({
        where: { id: targetEmployeeId },
        select: { id: true, organizationId: true, role: true, teamId: true, status: true, fullName: true },
    });

    if (!target || target.organizationId !== organizationId) {
        throw fail('Employee not found', 404);
    }
    if (target.role === 'ADMIN') {
        throw fail('Forbidden: Admin users cannot be scheduled on the roster', 403);
    }
    if (target.status === 'DEACTIVATED') {
        throw fail('Cannot schedule a deactivated employee', 400);
    }

    if (requester.role === 'MANAGER') {
        if (target.id === requester.employeeId) return target;
        const me = await prisma.employee.findUnique({
            where: { id: requester.employeeId },
            select: { teamId: true },
        });
        const sameTeamEmployee = me?.teamId && target.teamId === me.teamId && target.role === 'EMPLOYEE';
        if (!sameTeamEmployee) {
            throw fail('Forbidden: Managers can only edit shifts for their own team members', 403);
        }
    }

    return target;
};

const computeCellWarnings = ({ employeeId, date, holidaySet, leaveList, activeWorkDaysSet }) => {
    const warnings = [];
    const onLeave = leaveList.some(
        (l) => l.employeeId === employeeId && l.startDate <= date && l.endDate >= date
    );
    if (onLeave) warnings.push('leave');
    if (holidaySet.has(date)) warnings.push('holiday');
    // No weekly-off warning: a shift on an organization off day makes that week a rostered week, where the roster alone decides the offs
    return warnings;
};

const rosterService = {
    listTemplates: async (organizationId) => {
        return prisma.shiftTemplate.findMany({
            where: { organizationId },
            orderBy: [{ startTime: 'asc' }, { name: 'asc' }],
        });
    },

    createTemplate: async (organizationId, data, actor = {}, ipAddress = null) => {
        const name = data.name.trim();
        const existing = await prisma.shiftTemplate.findFirst({
            where: { organizationId, name },
        });
        if (existing) {
            throw fail(`A shift template named "${name}" already exists`, 409);
        }

        const template = await prisma.shiftTemplate.create({
            data: {
                organizationId,
                name,
                startTime: data.startTime,
                endTime: data.endTime,
                color: data.color || '#30382B',
            },
        });

        await createAuditLog({
            organizationId,
            userId: actor.employeeId,
            action: 'Shift Template Created',
            status: 'Success',
            ipAddress,
            metadata: { templateId: template.id, name: template.name, startTime: template.startTime, endTime: template.endTime },
        });
        notifyLive(organizationId, 'roster-template');
        return template;
    },

    updateTemplate: async (organizationId, id, data, actor = {}, ipAddress = null) => {
        const existing = await prisma.shiftTemplate.findFirst({
            where: { id, organizationId },
        });
        if (!existing) {
            throw fail('Shift template not found', 404);
        }

        const patch = {};
        if (data.name !== undefined) {
            const nextName = data.name.trim();
            if (nextName !== existing.name) {
                const dup = await prisma.shiftTemplate.findFirst({
                    where: { organizationId, name: nextName },
                });
                if (dup) throw fail(`A shift template named "${nextName}" already exists`, 409);
            }
            patch.name = nextName;
        }
        if (data.startTime !== undefined) patch.startTime = data.startTime;
        if (data.endTime !== undefined) patch.endTime = data.endTime;
        if (data.color !== undefined) patch.color = data.color || '#30382B';

        const updated = await prisma.shiftTemplate.update({
            where: { id },
            data: patch,
        });

        await createAuditLog({
            organizationId,
            userId: actor.employeeId,
            action: 'Shift Template Updated',
            status: 'Success',
            ipAddress,
            metadata: { templateId: updated.id, name: updated.name, startTime: updated.startTime, endTime: updated.endTime },
        });
        notifyLive(organizationId, 'roster-template');
        return updated;
    },

    deleteTemplate: async (organizationId, id, actor = {}, ipAddress = null) => {
        const existing = await prisma.shiftTemplate.findFirst({
            where: { id, organizationId },
        });
        if (!existing) {
            throw fail('Shift template not found', 404);
        }

        await prisma.shiftTemplate.delete({ where: { id } });

        await createAuditLog({
            organizationId,
            userId: actor.employeeId,
            action: 'Shift Template Deleted',
            status: 'Success',
            ipAddress,
            metadata: { templateId: existing.id, name: existing.name },
        });
        notifyLive(organizationId, 'roster-template');
        return { id };
    },

    getWeek: async (organizationId, requester, { weekStart: weekStartParam } = {}) => {
        const org = await prisma.organization.findUnique({
            where: { id: organizationId },
            select: { timeZone: true, workDays: true, workStartTime: true, workEndTime: true },
        });

        const today = orgTodayKey(org?.timeZone);
        let weekStart = weekStartParam;

        if (weekStart) {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(weekStart) || Number.isNaN(toUtcDate(weekStart).getTime()) || dateKey(toUtcDate(weekStart)) !== weekStart) {
                throw fail('weekStart must be a valid YYYY-MM-DD date', 400);
            }
            if (!isMondayKey(weekStart)) {
                throw fail('weekStart must be a Monday', 400);
            }
        } else {
            weekStart = mondayOfKey(today);
        }

        const dayKeys = Array.from({ length: 7 }, (_, i) => addDaysKey(weekStart, i));
        const startUtc = toUtcDate(dayKeys[0]);
        const endUtc = toUtcDate(dayKeys[6]);

        const employees = await getScopedEmployees(organizationId, requester);
        const empIds = employees.map((e) => e.id);

        const [shifts, holidays, timeOffs] = await Promise.all([
            empIds.length
                ? prisma.shift.findMany({
                    where: { organizationId, employeeId: { in: empIds }, date: { gte: startUtc, lte: endUtc } },
                    orderBy: [{ date: 'asc' }, { updatedAt: 'desc' }],
                })
                : [],
            prisma.holiday.findMany({
                where: { organizationId, date: { gte: startUtc, lte: endUtc } },
            }),
            empIds.length
                ? prisma.timeOff.findMany({
                    where: {
                        organizationId,
                        employeeId: { in: empIds },
                        // Pending leave is shown on the roster too (marked pending); only approved leave raises warnings
                        status: { in: ['APPROVED', 'PENDING'] },
                        startDate: { lte: endUtc },
                        endDate: { gte: startUtc },
                    },
                })
                : [],
        ]);

        const activeWorkDaysSet = parseWorkDays(org?.workDays);
        const holidayMap = new Map(holidays.map((h) => [dateKey(h.date), { id: h.id, name: h.name, isPaid: h.isPaid }]));
        const holidaySet = new Set(holidayMap.keys());

        const leaveList = timeOffs.map((t) => ({
            id: t.id,
            employeeId: t.employeeId,
            startDate: dateKey(t.startDate),
            endDate: dateKey(t.endDate),
            timeOffType: t.timeOffType || t.type || 'Leave',
            status: t.status || 'APPROVED',
            isPaid: t.isPaid !== false,
            halfDay: Boolean(t.halfDay),
            halfDayPeriod: t.halfDayPeriod || null,
        }));

        const shapedShifts = shifts.map((s) => {
            const d = dateKey(s.date);
            return {
                id: s.id,
                employeeId: s.employeeId,
                date: d,
                startTime: s.startTime,
                endTime: s.endTime,
                warnings: computeCellWarnings({
                    employeeId: s.employeeId,
                    date: d,
                    holidaySet,
                    leaveList: leaveList.filter((l) => l.status === 'APPROVED'),
                    activeWorkDaysSet,
                }),
            };
        });

        return {
            weekStart,
            today,
            workStartTime: org?.workStartTime || '09:00',
            workEndTime: org?.workEndTime || '18:00',
            days: dayKeys.map((d) => ({
                date: d,
                isWeeklyOff: isWeeklyOffDay(d, activeWorkDaysSet),
                holiday: holidayMap.get(d) || null,
            })),
            employees: employees.map((e) => ({
                id: e.id,
                fullName: e.fullName,
                role: e.role,
                teamId: e.teamId,
                teamName: e.team?.name || null,
                avatarUrl: e.avatar || null,
            })),
            shifts: shapedShifts,
            leaves: leaveList,
        };
    },

    setCell: async (organizationId, requester, { employeeId, date, templateId }) => {
        await assertCanEditEmployee(organizationId, requester, employeeId);

        const targetDate = toUtcDate(date);

        if (templateId === null) {
            await prisma.shift.deleteMany({
                where: { organizationId, employeeId, date: targetDate },
            });
            await notifyEmployee(
                organizationId,
                employeeId,
                `Your shift for ${date} was updated (marked Off)`,
                { date, templateId: null, event: 'roster-cleared' }
            );
            notifyLive(organizationId, 'roster-update');
            return { cleared: true, employeeId, date, shift: null, warnings: [] };
        }

        const template = await prisma.shiftTemplate.findFirst({
            where: { id: templateId, organizationId },
        });
        if (!template) {
            throw fail('Shift template not found', 404);
        }

        // Delete + create in one transaction so a failure never leaves the cell empty
        const [, shift] = await prisma.$transaction([
            prisma.shift.deleteMany({
                where: { organizationId, employeeId, date: targetDate },
            }),
            prisma.shift.create({
                data: {
                    organizationId,
                    employeeId,
                    date: targetDate,
                    startTime: template.startTime,
                    endTime: template.endTime,
                },
            }),
        ]);

        const [org, holiday, leave] = await Promise.all([
            prisma.organization.findUnique({ where: { id: organizationId }, select: { workDays: true } }),
            prisma.holiday.findFirst({ where: { organizationId, date: targetDate } }),
            prisma.timeOff.findFirst({
                where: {
                    organizationId,
                    employeeId,
                    status: 'APPROVED',
                    startDate: { lte: targetDate },
                    endDate: { gte: targetDate },
                },
            }),
        ]);

        const warnings = computeCellWarnings({
            employeeId,
            date,
            holidaySet: holiday ? new Set([date]) : new Set(),
            leaveList: leave ? [{ employeeId, startDate: date, endDate: date }] : [],
            activeWorkDaysSet: parseWorkDays(org?.workDays),
        });

        await notifyEmployee(
            organizationId,
            employeeId,
            `Your shift for ${date} was updated (${template.name}: ${template.startTime} - ${template.endTime})`,
            { date, templateId: template.id, event: 'roster-updated' }
        );
        notifyLive(organizationId, 'roster-update');

        return {
            cleared: false,
            employeeId,
            date,
            shift: {
                id: shift.id,
                employeeId: shift.employeeId,
                date,
                startTime: shift.startTime,
                endTime: shift.endTime,
            },
            warnings,
        };
    },

    // Fill one employee's whole week with a single shift template (or clear the week).
    // Fill skips holidays and approved-leave days, plus the off days chosen by the admin (offDays).
    // If offDays is not sent, the company's fixed weekly-off days are skipped instead. Clear removes all 7 days.
    fillWeek: async (organizationId, requester, { employeeId, weekStart, templateId, offDays }) => {
        await assertCanEditEmployee(organizationId, requester, employeeId);
        if (!isMondayKey(weekStart)) {
            throw fail('weekStart must be a Monday', 400);
        }

        const dayKeys = Array.from({ length: 7 }, (_, i) => addDaysKey(weekStart, i));
        const startUtc = toUtcDate(dayKeys[0]);
        const endUtc = toUtcDate(dayKeys[6]);

        if (templateId === null) {
            const removed = await prisma.shift.deleteMany({
                where: { organizationId, employeeId, date: { gte: startUtc, lte: endUtc } },
            });
            await notifyEmployee(
                organizationId,
                employeeId,
                `Your shifts for week of ${weekStart} were cleared`,
                { weekStart, event: 'roster-week-cleared' }
            );
            notifyLive(organizationId, 'roster-update');
            return { cleared: true, employeeId, weekStart, removed: removed?.count || 0, filled: 0, skippedDays: [] };
        }

        const template = await prisma.shiftTemplate.findFirst({
            where: { id: templateId, organizationId },
        });
        if (!template) {
            throw fail('Shift template not found', 404);
        }

        const [org, holidays, leaves] = await Promise.all([
            prisma.organization.findUnique({ where: { id: organizationId }, select: { workDays: true } }),
            prisma.holiday.findMany({ where: { organizationId, date: { gte: startUtc, lte: endUtc } } }),
            prisma.timeOff.findMany({
                where: {
                    organizationId,
                    employeeId,
                    status: 'APPROVED',
                    startDate: { lte: endUtc },
                    endDate: { gte: startUtc },
                },
            }),
        ]);

        const customOff = Array.isArray(offDays) ? new Set(offDays) : null;
        if (customOff && [...customOff].some((d) => !dayKeys.includes(d))) {
            throw fail('Off days must fall inside the selected week', 400);
        }

        const workDaysSet = parseWorkDays(org?.workDays);
        const holidaySet = new Set(holidays.map((h) => dateKey(h.date)));
        const skippedDays = [];
        const targetDays = [];

        for (const d of dayKeys) {
            const onLeave = leaves.some((l) => dateKey(l.startDate) <= d && dateKey(l.endDate) >= d);
            const isOff = customOff ? customOff.has(d) : isWeeklyOffDay(d, workDaysSet);
            if (isOff || holidaySet.has(d) || onLeave) {
                skippedDays.push(d);
            } else {
                targetDays.push(d);
            }
        }

        // Chosen off days must really be off, so any old shift on them is removed
        const clearDays = customOff ? [...new Set([...targetDays, ...customOff])] : targetDays;

        if (targetDays.length || clearDays.length) {
            // One transaction: either the whole week is updated or nothing changes
            await prisma.$transaction([
                prisma.shift.deleteMany({
                    where: { organizationId, employeeId, date: { in: clearDays.map(toUtcDate) } },
                }),
                ...targetDays.map((d) => prisma.shift.create({
                    data: {
                        organizationId,
                        employeeId,
                        date: toUtcDate(d),
                        startTime: template.startTime,
                        endTime: template.endTime,
                    },
                })),
            ]);

            await notifyEmployee(
                organizationId,
                employeeId,
                `Your shifts for week of ${weekStart} were updated (${template.name}: ${template.startTime} - ${template.endTime})`,
                { weekStart, templateId: template.id, event: 'roster-week-filled' }
            );
            notifyLive(organizationId, 'roster-update');
        }

        return { cleared: false, employeeId, weekStart, filled: targetDays.length, skippedDays };
    },

    copyWeek: async (organizationId, requester, { fromWeekStart, toWeekStart, teamId = null, overwrite = false }) => {
        if (requester.role === 'EMPLOYEE') {
            throw fail('Forbidden: Employees cannot copy shifts', 403);
        }
        if (!isMondayKey(fromWeekStart) || !isMondayKey(toWeekStart)) {
            throw fail('fromWeekStart and toWeekStart must both be Mondays', 400);
        }
        if (fromWeekStart === toWeekStart) {
            throw fail('Source and target weeks must be different', 400);
        }

        const editableEmployees = await getScopedEmployees(organizationId, requester, { teamId });
        const empIds = editableEmployees.map((e) => e.id);
        if (empIds.length === 0) {
            return { copied: 0, skipped: 0, fromWeekStart, toWeekStart };
        }

        const fromStartUtc = toUtcDate(fromWeekStart);
        const fromEndUtc = toUtcDate(addDaysKey(fromWeekStart, 6));
        const toStartUtc = toUtcDate(toWeekStart);
        const toEndUtc = toUtcDate(addDaysKey(toWeekStart, 6));

        const [sourceShifts, existingTargetShifts] = await Promise.all([
            prisma.shift.findMany({
                where: { organizationId, employeeId: { in: empIds }, date: { gte: fromStartUtc, lte: fromEndUtc } },
            }),
            prisma.shift.findMany({
                where: { organizationId, employeeId: { in: empIds }, date: { gte: toStartUtc, lte: toEndUtc } },
            }),
        ]);

        const existingMap = new Set(existingTargetShifts.map((s) => `${s.employeeId}:${dateKey(s.date)}`));
        const fromMs = fromStartUtc.getTime();
        let copied = 0;
        let skipped = 0;
        const affectedEmployees = new Set();
        const writeOps = [];

        for (const src of sourceShifts) {
            const offsetDays = Math.round((toUtcDate(dateKey(src.date)).getTime() - fromMs) / 86400000);
            if (offsetDays < 0 || offsetDays > 6) continue;

            const targetKey = addDaysKey(toWeekStart, offsetDays);
            const cellKey = `${src.employeeId}:${targetKey}`;

            if (existingMap.has(cellKey)) {
                if (!overwrite) {
                    skipped += 1;
                    continue;
                }
                writeOps.push(prisma.shift.deleteMany({
                    where: { organizationId, employeeId: src.employeeId, date: toUtcDate(targetKey) },
                }));
            }

            writeOps.push(prisma.shift.create({
                data: {
                    organizationId,
                    employeeId: src.employeeId,
                    date: toUtcDate(targetKey),
                    startTime: src.startTime,
                    endTime: src.endTime,
                },
            }));
            existingMap.add(cellKey);
            affectedEmployees.add(src.employeeId);
            copied += 1;
        }

        // All-or-nothing: either the whole week is copied or nothing changes
        if (writeOps.length) {
            await prisma.$transaction(writeOps);
        }

        for (const empId of affectedEmployees) {
            await notifyEmployee(
                organizationId,
                empId,
                `Your shift for week of ${toWeekStart} was updated`,
                { weekStart: toWeekStart, event: 'roster-week-copied' }
            );
        }
        if (copied > 0) {
            notifyLive(organizationId, 'roster-update');
        }

        return { copied, skipped, fromWeekStart, toWeekStart };
    },
};

module.exports = rosterService;
