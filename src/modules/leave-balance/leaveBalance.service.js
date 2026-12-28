const prisma = require('../../config/db');
const { workingWeekdays, isWorkingDay } = require('../../utils/dayPay');
const { createAuditLog } = require('../../utils/audit.util');

const fail = (message, statusCode, code) => {
    const err = new Error(message);
    err.statusCode = statusCode;
    if (code) err.code = code;
    return err;
};

/*
 * Leave rules
 *  - "Annual Leave" is the TOTAL of the yearly paid leave. It is divided by the admin into
 *    Paid Leave + Casual Leave + Sick Leave and the three must add up to the total exactly.
 *    The total balance is never stored: it is the sum of the three.
 *  - Those three are credited month by month (2 or 3 days of the total each month, all 12 months = the total).
 *  - Maternity / Paternity are separate and given in full for the year.
 *  - Unpaid leave and types without a quota are not limited.
 */
const ANNUAL_TYPE = 'Annual Leave';
const SPLIT_TYPES = ['Paid Leave', 'Casual Leave', 'Sick Leave'];
const GROUP_TYPES = [ANNUAL_TYPE, ...SPLIT_TYPES];
// Old leave entries made with the type "Annual Leave" are Paid Leave
const normType = (type) => (type === ANNUAL_TYPE ? 'Paid Leave' : type);

const keyOf = (value) => new Date(value).toISOString().slice(0, 10);
const addDayKey = (key, days) => {
    const d = new Date(`${key}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
};
const round2 = (n) => Math.round(n * 100) / 100;
const typeOf = (leave) => normType(leave.timeOffType || leave.type || '');
// Maternity is only for female employees and Paternity only for male employees. No gender set = neither.
const genderRuleOf = (type) => {
    if (/maternity/i.test(String(type || ''))) return { gender: 'FEMALE', label: 'Maternity', who: 'female' };
    if (/paternity/i.test(String(type || ''))) return { gender: 'MALE', label: 'Paternity', who: 'male' };
    return null;
};
const genderBlock = (type, gender) => {
    const rule = genderRuleOf(type);
    if (!rule || gender === rule.gender) return null;
    return gender
        ? `${rule.label} leave is only for ${rule.who} employees.`
        : `${rule.label} leave needs the employee's gender. Set the gender in the employee profile first.`;
};
const isUnpaidType = (type) => /unpaid|\blop\b|loss of pay/i.test(String(type || ''));

/**
 * Month by month credit of whole days. `quotas` are the yearly days of each type (whole numbers).
 * The total credited up to month m is round(total * m / 12) (so 28 days = 2 or 3 days a month),
 * and each day is given to the type that is furthest behind its share. Returns, for every type,
 * the days credited in total up to each month: result[typeIndex][month - 1]. December = the yearly quota.
 */
const monthlySchedule = (quotas) => {
    const total = quotas.reduce((a, b) => a + b, 0);
    const credited = quotas.map(() => 0);
    const result = quotas.map(() => []);
    let previousTotal = 0;
    for (let month = 1; month <= 12; month += 1) {
        const target = Math.round((total * month) / 12);
        let days = target - previousTotal;
        previousTotal = target;
        while (days > 0) {
            let best = -1;
            let bestGap = -Infinity;
            quotas.forEach((q, i) => {
                if (credited[i] >= q) return;
                const gap = (q * month) / 12 - credited[i];
                if (gap > bestGap + 1e-9) { bestGap = gap; best = i; }
            });
            if (best < 0) break;
            credited[best] += 1;
            days -= 1;
        }
        credited.forEach((c, i) => result[i].push(c));
    }
    return result;
};

/**
 * Leave days a leave uses between fromKey and toKey: working days only, no holidays, half day = 0.5.
 * (Same rule payroll uses for leave days.)
 */
const daysInRange = (leave, fromKey, toKey, working, holidayKeys) => {
    const start = keyOf(leave.startDate);
    const end = keyOf(leave.endDate);
    let count = 0;
    for (let d = start < fromKey ? fromKey : start; d <= end && d <= toKey; d = addDayKey(d, 1)) {
        if (!isWorkingDay(d, working) || holidayKeys.has(d)) continue;
        count += leave.halfDay ? 0.5 : 1;
    }
    return count;
};

// Quota of each leave type for one employee: their own row wins; an own Annual row replaces the whole default group
const quotaMapFor = (rows, employeeId) => {
    const map = new Map();
    const own = rows.filter((r) => r.employeeId === employeeId);
    const ownGroup = own.some((r) => r.leaveType === ANNUAL_TYPE);
    rows.filter((r) => !r.employeeId).forEach((r) => {
        if (!(ownGroup && GROUP_TYPES.includes(r.leaveType))) map.set(r.leaveType, r);
    });
    own.forEach((r) => map.set(r.leaveType, r));
    return map;
};

// Months credited so far: this year = up to this month, an earlier year = all 12, a later year = none
const monthsCredited = (year, now = new Date()) => {
    const nowYear = now.getUTCFullYear();
    if (year < nowYear) return 12;
    if (year > nowYear) return 0;
    return now.getUTCMonth() + 1;
};

/**
 * Balance of every leave type that has a quota, for one employee, one year (Jan - Dec) and one month.
 * Balance = carried forward from earlier years + days credited up to `month` - approved paid leave used.
 * Nothing is stored: it is always worked out from the leave entries.
 */
const computeItems = ({ quotaMap, leaves, workDays, holidayKeys, year, month, excludeId, gender }) => {
    const working = workingWeekdays(workDays);
    const yearStart = `${year}-01-01`;
    const yearEnd = `${year}-12-31`;
    const paid = leaves.filter((l) => l.id !== excludeId && l.isPaid !== false);

    const hasGroup = quotaMap.has(ANNUAL_TYPE);
    const groupRow = quotaMap.get(ANNUAL_TYPE);
    const splitDays = SPLIT_TYPES.map((t) => (hasGroup ? Math.max(0, Math.round(quotaMap.get(t)?.daysPerYear || 0)) : 0));
    const schedule = hasGroup ? monthlySchedule(splitDays) : null;

    const buildItem = (leaveType, quota, credited) => {
        const startYear = Math.min(quota.startYear, year);
        const ofType = paid.filter((l) => typeOf(l) === leaveType);
        const sumDays = (status, from, to) => ofType
            .filter((l) => l.status === status)
            .reduce((sum, l) => sum + daysInRange(l, from, to, working, holidayKeys), 0);

        const used = sumDays('APPROVED', yearStart, yearEnd);
        const pending = sumDays('PENDING', yearStart, yearEnd);
        let carried = 0;
        if (quota.carryForward && year > startYear) {
            carried = quota.daysPerYear * (year - startYear) - sumDays('APPROVED', `${startYear}-01-01`, `${year - 1}-12-31`);
        }
        const balance = carried + credited - used;
        return {
            leaveType,
            daysPerYear: quota.daysPerYear,
            carryForward: quota.carryForward,
            isCustom: Boolean(quota.employeeId),
            carried: round2(carried),
            credited: round2(credited),
            used: round2(used),
            pending: round2(pending),
            balance: round2(balance),
            available: round2(balance - pending),
        };
    };

    const items = [];
    const splitItems = [];
    if (hasGroup) {
        SPLIT_TYPES.forEach((type, i) => {
            const row = quotaMap.get(type) || { daysPerYear: 0, carryForward: groupRow.carryForward, startYear: groupRow.startYear, employeeId: groupRow.employeeId };
            const credited = month > 0 ? schedule[i][month - 1] : 0;
            splitItems.push(buildItem(type, { ...row, daysPerYear: splitDays[i] }, credited));
        });
        const sum = (key) => round2(splitItems.reduce((s, it) => s + it[key], 0));
        items.push({
            leaveType: ANNUAL_TYPE,
            isTotal: true,
            daysPerYear: sum('daysPerYear'),
            carryForward: groupRow.carryForward,
            isCustom: Boolean(groupRow.employeeId),
            carried: sum('carried'),
            credited: sum('credited'),
            used: sum('used'),
            pending: sum('pending'),
            balance: sum('balance'),
            available: sum('available'),
        });
        items.push(...splitItems);
    }
    for (const [leaveType, quota] of quotaMap.entries()) {
        if (GROUP_TYPES.includes(leaveType)) continue;
        if (genderBlock(leaveType, gender)) continue;
        // Maternity / Paternity and any other typed quota: the whole year is given at once
        items.push(buildItem(leaveType, quota, quota.daysPerYear));
    }
    return items;
};

const earliestYear = (quotaRows, year) => quotaRows.reduce((min, r) => Math.min(min, r.startYear), year);

const loadContext = async (organizationId, employeeIds, year) => {
    const quotaRows = await prisma.leaveQuota.findMany({
        where: { organizationId, OR: [{ employeeId: null }, { employeeId: { in: employeeIds } }] },
    });
    if (!quotaRows.length) return { quotaRows, leaves: [], workDays: null, holidayKeys: new Set() };

    const fromKey = `${earliestYear(quotaRows, year)}-01-01`;
    const toKey = `${year}-12-31`;
    const [org, leaves, holidays] = await Promise.all([
        prisma.organization.findUnique({ where: { id: organizationId }, select: { workDays: true } }),
        prisma.timeOff.findMany({
            where: {
                organizationId,
                employeeId: { in: employeeIds },
                status: { in: ['APPROVED', 'PENDING'] },
                startDate: { lte: new Date(`${toKey}T00:00:00Z`) },
                endDate: { gte: new Date(`${fromKey}T00:00:00Z`) },
            },
        }),
        prisma.holiday.findMany({
            where: { organizationId, date: { gte: new Date(`${fromKey}T00:00:00Z`), lte: new Date(`${toKey}T00:00:00Z`) } },
        }),
    ]);
    return { quotaRows, leaves, workDays: org?.workDays || null, holidayKeys: new Set(holidays.map((h) => keyOf(h.date))) };
};

// Who may see whose balance: employee only self, manager self + own team employees, admin everyone in the company
const assertCanView = async (organizationId, requester, targetId) => {
    if (targetId === requester.employeeId) return;
    if (requester.role === 'EMPLOYEE') throw fail('Access denied: you can only see your own leave balance', 403);
    const target = await prisma.employee.findUnique({
        where: { id: targetId },
        select: { id: true, organizationId: true, role: true, teamId: true },
    });
    if (!target || target.organizationId !== organizationId) throw fail('Employee not found', 404);
    if (requester.role === 'MANAGER') {
        if (target.role !== 'EMPLOYEE' || !requester.teamId || target.teamId !== requester.teamId) {
            throw fail('Access denied: employee is outside your team', 403);
        }
    }
};

const upsertQuota = async (organizationId, employeeId, leaveType, daysPerYear, carryForward) => {
    const existing = await prisma.leaveQuota.findFirst({ where: { organizationId, employeeId: employeeId || null, leaveType } });
    if (existing) {
        return prisma.leaveQuota.update({ where: { id: existing.id }, data: { daysPerYear, carryForward } });
    }
    return prisma.leaveQuota.create({
        data: { organizationId, employeeId: employeeId || null, leaveType, daysPerYear, carryForward, startYear: new Date().getUTCFullYear() },
    });
};

const assertEmployeeInOrg = async (organizationId, employeeId) => {
    const emp = await prisma.employee.findUnique({ where: { id: employeeId }, select: { organizationId: true, role: true } });
    if (!emp || emp.organizationId !== organizationId) throw fail('Employee not found', 404);
    if (emp.role === 'ADMIN') throw fail('Admin users do not have a leave quota', 400);
};

const leaveBalanceService = {
    daysInRange,
    genderBlock,
    isUnpaidType,
    monthlySchedule,
    ANNUAL_TYPE,
    SPLIT_TYPES,
    GROUP_TYPES,

    getBalances: async (organizationId, requester, { employeeId, year }) => {
        const targetId = employeeId || requester.employeeId;
        if (!targetId) throw fail('employeeId is required', 400);
        await assertCanView(organizationId, requester, targetId);
        const y = year || new Date().getUTCFullYear();
        const ctx = await loadContext(organizationId, [targetId], y);
        const quotaMap = quotaMapFor(ctx.quotaRows, targetId);
        const person = await prisma.employee.findUnique({ where: { id: targetId }, select: { gender: true } });
        return {
            employeeId: targetId,
            year: y,
            month: monthsCredited(y),
            items: computeItems({ ...ctx, quotaMap, year: y, month: monthsCredited(y), gender: person?.gender || null }),
        };
    },

    // Admin: everyone. Manager: self + own team employees.
    getTeamBalances: async (organizationId, requester, { year }) => {
        const y = year || new Date().getUTCFullYear();
        const month = monthsCredited(y);
        const where = { organizationId, status: { not: 'DEACTIVATED' }, role: { not: 'ADMIN' } };
        if (requester.role === 'MANAGER') {
            where.OR = [{ id: requester.employeeId }];
            if (requester.teamId) where.OR.push({ teamId: requester.teamId, role: 'EMPLOYEE' });
        }
        const employees = await prisma.employee.findMany({
            where,
            select: { id: true, fullName: true, role: true, teamId: true, gender: true },
            orderBy: { fullName: 'asc' },
        });
        const ctx = await loadContext(organizationId, employees.map((e) => e.id), y);
        const rows = employees.map((e) => ({
            employeeId: e.id,
            fullName: e.fullName,
            role: e.role,
            items: computeItems({
                ...ctx,
                quotaMap: quotaMapFor(ctx.quotaRows, e.id),
                leaves: ctx.leaves.filter((l) => l.employeeId === e.id),
                year: y,
                month,
                gender: e.gender || null,
            }),
        }));
        const types = [];
        rows.forEach((r) => r.items.forEach((it) => { if (!types.includes(it.leaveType)) types.push(it.leaveType); }));
        return { year: y, month, leaveTypes: types, employees: rows };
    },

    /**
     * What would this leave do to the balance? Only paid leave of a type that has a quota counts.
     * The balance is what is credited up to the month the leave ends in (a leave in a later month
     * cannot use days that are not credited yet). `available` also keeps the employee's other pending leave aside.
     */
    checkBalance: async (organizationId, employeeId, { timeOffType, startDate, endDate, halfDay, isPaid, excludeId }) => {
        if (!timeOffType) return { applies: false };
        if (genderRuleOf(timeOffType)) {
            const person = await prisma.employee.findUnique({ where: { id: employeeId }, select: { gender: true } });
            const blocked = genderBlock(timeOffType, person?.gender || null);
            if (blocked) return { applies: false, blocked };
        }
        if (isPaid === false || isUnpaidType(timeOffType)) return { applies: false };
        const type = normType(timeOffType);
        const startKey = keyOf(startDate);
        const endKey = keyOf(endDate);
        const year = Number(startKey.slice(0, 4));
        const month = endKey.slice(0, 4) === String(year) ? Number(endKey.slice(5, 7)) : 12;
        const ctx = await loadContext(organizationId, [employeeId], year);
        const personGender = genderRuleOf(type)
            ? (await prisma.employee.findUnique({ where: { id: employeeId }, select: { gender: true } }))?.gender || null
            : null;
        const items = computeItems({ ...ctx, quotaMap: quotaMapFor(ctx.quotaRows, employeeId), year, month, excludeId, gender: personGender });
        const item = items.find((it) => it.leaveType === type && !it.isTotal);
        if (!item) return { applies: false };

        const days = round2(daysInRange(
            { startDate, endDate, halfDay: Boolean(halfDay) },
            startKey,
            endKey,
            workingWeekdays(ctx.workDays),
            ctx.holidayKeys
        ));
        const total = items.find((it) => it.isTotal);
        return {
            applies: true,
            leaveType: item.leaveType,
            year,
            days,
            balance: item.balance,
            pending: item.pending,
            available: item.available,
            after: round2(item.available - days),
            over: days > item.available,
            // The Annual Leave total (all paid leave together), for showing next to the type
            annual: total && SPLIT_TYPES.includes(type)
                ? { leaveType: ANNUAL_TYPE, available: total.available, after: round2(total.available - days) }
                : null,
        };
    },

    // Used when a leave is created or edited. Admin / manager may go over the balance on purpose.
    assertBalance: async (organizationId, employeeId, leave, { allowOver = false } = {}) => {
        const check = await leaveBalanceService.checkBalance(organizationId, employeeId, leave);
        if (check.blocked) throw fail(check.blocked, 400, 'LEAVE_TYPE_NOT_ALLOWED_FOR_GENDER');
        if (check.applies && check.over && !allowOver) {
            const left = Math.max(0, check.available);
            throw fail(
                `Not enough ${check.leaveType} balance: ${left} day(s) left, this leave needs ${check.days}.`,
                409,
                'INSUFFICIENT_LEAVE_BALANCE'
            );
        }
        return check;
    },

    listQuotas: async (organizationId) => {
        const rows = await prisma.leaveQuota.findMany({
            where: { organizationId },
            include: { employee: { select: { fullName: true } } },
            orderBy: [{ leaveType: 'asc' }],
        });
        return rows.map((r) => ({
            id: r.id,
            employeeId: r.employeeId,
            employeeName: r.employee?.fullName || null,
            leaveType: r.leaveType,
            daysPerYear: r.daysPerYear,
            carryForward: r.carryForward,
            startYear: r.startYear,
        }));
    },

    // Month by month credit for a split (what the policy screen shows before saving)
    preview: (splits) => {
        const quotas = SPLIT_TYPES.map((t) => Math.max(0, Math.round(Number(splits?.[t]) || 0)));
        const cumulative = monthlySchedule(quotas);
        const perMonth = (arr) => arr.map((v, i) => v - (i === 0 ? 0 : arr[i - 1]));
        const perType = {};
        SPLIT_TYPES.forEach((t, i) => { perType[t] = perMonth(cumulative[i]); });
        const total = Array.from({ length: 12 }, (_, m) => SPLIT_TYPES.reduce((s, t) => s + perType[t][m], 0));
        return { total, perType };
    },

    // One quota for a type outside the Annual group (Maternity, Paternity). employeeId null = company default.
    setQuota: async (organizationId, { employeeId = null, leaveType, daysPerYear, carryForward = true }, actor = {}, ipAddress = null) => {
        const type = String(leaveType).trim();
        if (GROUP_TYPES.includes(type)) {
            throw fail('Paid, Casual and Sick leave are set together with the Annual leave total', 400);
        }
        if (employeeId) await assertEmployeeInOrg(organizationId, employeeId);
        const saved = await upsertQuota(organizationId, employeeId, type, daysPerYear, carryForward);
        await createAuditLog({
            organizationId,
            userId: actor.employeeId,
            action: 'Leave Quota Saved',
            status: 'Success',
            ipAddress,
            metadata: { leaveType: type, daysPerYear, carryForward, employeeId: employeeId || null },
        });
        return saved;
    },

    // Annual total + how it is divided. The division must add up to the total exactly.
    setPolicy: async (organizationId, { employeeId = null, annualTotal, splits, carryForward = true }, actor = {}, ipAddress = null) => {
        const parts = SPLIT_TYPES.map((t) => Number(splits?.[t]));
        if (parts.some((p) => !Number.isInteger(p) || p < 0)) {
            throw fail('Paid, Casual and Sick leave must be whole days (0 or more)', 400);
        }
        const sum = parts.reduce((a, b) => a + b, 0);
        if (sum !== annualTotal) {
            throw fail(`Paid + Casual + Sick add up to ${sum}, but the Annual total is ${annualTotal}. They must match exactly.`, 400);
        }
        if (employeeId) await assertEmployeeInOrg(organizationId, employeeId);

        await upsertQuota(organizationId, employeeId, ANNUAL_TYPE, annualTotal, carryForward);
        for (let i = 0; i < SPLIT_TYPES.length; i += 1) {
            await upsertQuota(organizationId, employeeId, SPLIT_TYPES[i], parts[i], carryForward);
        }
        await createAuditLog({
            organizationId,
            userId: actor.employeeId,
            action: 'Leave Policy Saved',
            status: 'Success',
            ipAddress,
            metadata: { annualTotal, splits, carryForward, employeeId: employeeId || null },
        });
        return { employeeId: employeeId || null, annualTotal, splits: Object.fromEntries(SPLIT_TYPES.map((t, i) => [t, parts[i]])), carryForward };
    },

    // Remove one employee's own Annual group (they go back to the company default)
    deletePolicy: async (organizationId, employeeId, actor = {}, ipAddress = null) => {
        if (!employeeId) throw fail('employeeId is required', 400);
        await prisma.leaveQuota.deleteMany({ where: { organizationId, employeeId, leaveType: { in: GROUP_TYPES } } });
        await createAuditLog({
            organizationId,
            userId: actor.employeeId,
            action: 'Leave Policy Removed',
            status: 'Success',
            ipAddress,
            metadata: { employeeId },
        });
        return { employeeId };
    },

    deleteQuota: async (organizationId, id, actor = {}, ipAddress = null) => {
        const existing = await prisma.leaveQuota.findFirst({ where: { id, organizationId } });
        if (!existing) throw fail('Leave quota not found', 404);
        if (GROUP_TYPES.includes(existing.leaveType)) {
            throw fail('Paid, Casual, Sick and Annual leave are changed together in the Annual leave policy', 400);
        }
        await prisma.leaveQuota.delete({ where: { id } });
        await createAuditLog({
            organizationId,
            userId: actor.employeeId,
            action: 'Leave Quota Removed',
            status: 'Success',
            ipAddress,
            metadata: { leaveType: existing.leaveType, employeeId: existing.employeeId },
        });
        return { id };
    },
};

module.exports = leaveBalanceService;
