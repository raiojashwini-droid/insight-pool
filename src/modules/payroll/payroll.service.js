const prisma = require('../../config/db');
const { mergeIntervals, subtractIntervals } = require('../../utils/timesheetCalc');
const { sendMail } = require('../../utils/email.service');
const { calculateDayPay, cleanRules: cleanDayRules, dayRateOf, dailyMinutesInRange, buildDayFlags } = require('../../utils/dayPay');
const { loadHolidays } = require('../../utils/holidays');
const { formatMoney } = require('../../utils/money');
const { getOrgCurrency } = require('../../utils/orgCurrency');
const { tzOffsetMinutes } = require('../../utils/orgTime');
const { workingDaysInMonth, monthlyGrossOf } = require('../../utils/salaryCalc');
const { monthlyPayForRange } = require('../../utils/monthlyPay');
const { loadRosterOffDays } = require('../../utils/rosterOff');
const attendanceLock = require('../attendance/attendanceLock.service');

const pad = (n) => String(n).padStart(2, '0');
const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

// Pay by the day, from the attendance, manual time and breaks loaded for this employee
// Approved paid leave and paid holidays on working days count as a paid day; unpaid leave and unpaid holidays do not
const payForPeriod = (emp, start, end, now, offsetMinutes = 0, workDays, holidays = [], rules, offDays) => calculateDayPay(
    dailyMinutesInRange({
        attendance: emp.attendance || [],
        manual: emp.manualTimeEntries || [],
        breaks: emp.activityLogs || [],
        startKey: dayKey(start),
        endKey: dayKey(end),
        nowMs: now.getTime(),
        offsetMinutes,
        dayFlags: buildDayFlags({ leaves: emp.timeOffs || [], holidays, startKey: dayKey(start), endKey: dayKey(end), workDays, offDays })
    }),
    dayRateOf(emp, rules),
    rules
);

// Local date from a "YYYY-MM-DD" key (the same local-day convention as dayKey)
const dateFromKey = (key) => { const [y, m, d] = key.split('-').map(Number); return new Date(y, m - 1, d); };

// Pay of a monthly-paid person for the period, or null when the person is paid by the day (see utils/monthlyPay)
const monthlyPayFor = (emp, org, start, end, now, offsetMinutes, holidays, saved = new Map(), offDays) => monthlyPayForRange({
    employee: emp,
    structures: emp.salaryStructures || [],
    rules: org && org.payrollSetting,
    currency: (org && org.currency) || 'INR',
    workDays: org && org.workDays,
    offDays,
    startKey: dayKey(start),
    endKey: dayKey(end),
    dayPayFor: (startKey, endKey) => {
        // A whole locked month: use the day counts saved when it was locked
        const month = startKey.slice(0, 7);
        const counts = saved.get(`${emp.id}|${month}`);
        const last = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
        if (counts && startKey === `${month}-01` && endKey === `${month}-${String(last).padStart(2, '0')}`) {
            const day = cleanDayRules(org && org.payrollSetting);
            const rate = dayRateOf(emp, org && org.payrollSetting);
            const overtimePay = day.overtimeEnabled ? Math.round(((counts.overtimeMinutes || 0) / 60) * (rate / (day.fullDayMinutes / 60)) * day.overtimeMultiplier * 100) / 100 : 0;
            return { ...counts, overtimePay, totalPay: Math.round(((counts.payableDays || 0) * rate + overtimePay) * 100) / 100, dailyRate: rate };
        }
        return payForPeriod(emp, dateFromKey(startKey), dateFromKey(endKey), now, offsetMinutes, org && org.workDays, holidays, org && org.payrollSetting, offDays);
    }
});

// Weekly offs from the roster for the whole month(s) of the period (the salary of a month needs all of its days)
const loadOffDays = (organizationId, employees, start, end) => {
    const [y, m] = dayKey(end).split('-').map(Number);
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return loadRosterOffDays(organizationId, employees.map(e => e.id), `${dayKey(start).slice(0, 7)}-01`, `${y}-${pad(m)}-${pad(last)}`);
};

// The months a period touches, for loading the saved counts
const monthsOfPeriod = (start, end) => require('../../utils/monthlyPay').monthSegments(dayKey(start), dayKey(end)).map(s => s.month);

// The earning and deduction lines of a monthly payslip (the same list every screen shows)
const monthlyParticulars = (m) => {
    // monthly = the fixed amount for a full month; amount = what was actually earned / deducted
    const line = (label, type, amount, monthly = null) => ({ label, type, amount, monthly });
    const amountOf = (list, label) => (list.find(l => l.label === label) || { amount: 0 }).amount;
    const monthlyOf = (list, label) => (list.find(l => l.label === label) || { monthly: 0 }).monthly || 0;
    const standardEarn = ['Basic Salary', 'House Rent Allowance (HRA)', 'Conveyance Allowance', 'Medical Allowance', 'Special Allowance'];
    const standardDed = ['Provident Fund (PF)', 'ESIC', 'Professional Tax', 'TDS (Income Tax)'];
    return [
        ...standardEarn.map(label => line(label, 'Earning', amountOf(m.earnings, label), monthlyOf(m.earnings, label))),
        ...m.earnings.filter(e => !standardEarn.includes(e.label)).map(e => line(e.label, 'Earning', e.amount, e.monthly || 0)),
        ...(m.extraDaysPay > 0 ? [line('Extra days worked', 'Earning', m.extraDaysPay)] : []),
        ...(m.overtimePay > 0 ? [line(`Overtime (${Math.round((m.counts.overtimeMinutes / 60) * 100) / 100}h)`, 'Earning', m.overtimePay)] : []),
        ...standardDed.map(label => line(label, 'Deduction', amountOf(m.deductionLines, label), monthlyOf(m.deductionLines, label))),
        ...m.deductionLines.filter(d => !standardDed.includes(d.label)).map(d => line(d.label, 'Deduction', d.amount, d.monthly || 0))
    ];
};

// Who a requester may see: an admin everyone (not admins), a manager the employees of their own team and themselves
const scopeEmployeeWhere = async (organizationId, requester, params = {}) => {
    const { userId, teamId } = params;
    const where = { organizationId, role: { not: 'ADMIN' } };
    if (requester && requester.role === 'MANAGER') {
        const me = await prisma.employee.findUnique({ where: { id: requester.employeeId }, select: { teamId: true } });
        where.OR = [{ id: requester.employeeId }];
        if (me && me.teamId) where.OR.push({ teamId: me.teamId, role: 'EMPLOYEE' });
        // Filters can only narrow what a manager may see
        const and = [];
        if (userId) and.push({ id: userId });
        if (teamId) and.push({ teamId });
        if (and.length) where.AND = and;
        return where;
    }
    if (userId) {
        delete where.role;
        where.id = userId;
    } else if (teamId) {
        where.teamId = teamId;
    }
    return where;
};

/**
 * Get payroll summary for an organization
 */
const getPayrollSummary = async (organizationId, params = {}, requester = { role: 'ADMIN' }) => {
    const { startDate, endDate } = params;
    
    // Default: current month
    const now = new Date();
    const start = startDate ? new Date(startDate) : new Date(now.getFullYear(), now.getMonth(), 1);
    start.setHours(0, 0, 0, 0);
    const end = endDate ? new Date(endDate) : new Date();
    end.setHours(23, 59, 59, 999);

    const employeeWhere = await scopeEmployeeWhere(organizationId, requester, params);

    const startStr = dayKey(start);
    const endStr = dayKey(end);

    // Days follow the organization's time zone; shift the data windows to match
    const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { timeZone: true, workDays: true, currency: true, payrollSetting: true } });
    const offsetMinutes = tzOffsetMinutes(org && org.timeZone, start);
    const qStart = new Date(start.getTime() - offsetMinutes * 60000);
    const qEnd = new Date(end.getTime() - offsetMinutes * 60000);
    const holidays = await loadHolidays(organizationId, start, end);

    const employees = await prisma.employee.findMany({
        where: employeeWhere,
        include: {
            attendance: {
                where: { date: { gte: start, lte: end } }
            },
            manualTimeEntries: {
                where: {
                    startTime: { gte: qStart },
                    endTime: { lte: qEnd }
                }
            },
            activityLogs: {
                where: {
                    activityType: 'BREAK',
                    timestamp: { gte: qStart, lte: qEnd }
                }
            },
            timeOffs: {
                where: { status: 'APPROVED', startDate: { lte: end }, endDate: { gte: start } }
            },
            timesheets: {
                where: {
                    status: 'APPROVED',
                    weekStart: { gte: startStr, lte: endStr }
                }
            },
            salaryStructures: {
                where: { effectiveFrom: { lte: new Date(`${endStr}T00:00:00Z`) } },
                orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }]
            }
        }
    });

    let totalGross = 0;
    let totalHours = 0;
    let approvedGross = 0;
    let approvedHours = 0;
    
    const savedCounts = await attendanceLock.payCounts(organizationId, monthsOfPeriod(start, end), employees.map(e => e.id));
    const offBy = await loadOffDays(organizationId, employees, start, end);
    employees.forEach(emp => {
        const hasApprovedTimesheets = emp.timesheets && emp.timesheets.length > 0;
        const monthly = monthlyPayFor(emp, org, start, end, now, offsetMinutes, holidays, savedCounts, offBy.get(emp.id));

        if (monthly) {
            // Monthly salary: the pay comes from the salary structure, hours from the approved timesheets or live time
            const monthlyHours = hasApprovedTimesheets ? emp.timesheets.reduce((acc, t) => acc + (t.totalMinutes / 60), 0) : 0;
            totalGross += monthly.gross;
            totalHours += monthlyHours;
            if (hasApprovedTimesheets) {
                approvedGross += monthly.gross;
                approvedHours += monthlyHours;
            }
        } else if (hasApprovedTimesheets) {
            // Authoritative: Use approved timesheet hours & pay
            const tsHours = emp.timesheets.reduce((acc, t) => acc + (t.totalMinutes / 60), 0);
            const tsPay = emp.timesheets.reduce((acc, t) => acc + t.totalPay, 0);

            approvedHours += tsHours;
            approvedGross += tsPay;
            totalHours += tsHours;
            totalGross += tsPay;
        } else {
            // Unapproved fallback: interval deduplication & break deduction
            const workIntervals = [];
            (emp.attendance || []).forEach(a => {
                const s = new Date(a.clockIn).getTime();
                const e = a.clockOut ? new Date(a.clockOut).getTime() : now.getTime();
                if (e > s) workIntervals.push([s, e]);
            });
            (emp.manualTimeEntries || []).forEach(m => {
                if (String(m.type || '').trim().toUpperCase() !== 'BREAK') {
                    const s = new Date(m.startTime).getTime();
                    const e = new Date(m.endTime).getTime();
                    if (e > s) workIntervals.push([s, e]);
                }
            });

            const breakIntervals = [];
            (emp.activityLogs || []).forEach(b => {
                const s = new Date(b.timestamp).getTime();
                const durationSec = b.duration || 0;
                const e = s + (durationSec * 1000);
                if (e > s) breakIntervals.push([s, e]);
            });
            (emp.manualTimeEntries || []).forEach(m => {
                if (String(m.type || '').trim().toUpperCase() === 'BREAK') {
                    const s = new Date(m.startTime).getTime();
                    const e = new Date(m.endTime).getTime();
                    if (e > s) breakIntervals.push([s, e]);
                }
            });

            const mergedWork = mergeIntervals(workIntervals);
            const mergedBreaks = mergeIntervals(breakIntervals);
            const netWork = subtractIntervals(mergedWork, mergedBreaks);

            const netSeconds = netWork.reduce((acc, [s, e]) => acc + (e - s), 0) / 1000;
            const empHours = netSeconds / 3600;
            const empPay = payForPeriod(emp, start, end, now, offsetMinutes, org && org.workDays, holidays, org && org.payrollSetting, offBy.get(emp.id)).totalPay;

            totalHours += empHours;
            totalGross += empPay;
        }
    });

    const avgRate = employees.length > 0
        ? employees.reduce((acc, e) => {
            const structure = (e.payRateType === 'MONTHLY') ? (e.salaryStructures || [])[0] : null;
            if (!structure) return acc + dayRateOf(e, org && org.payrollSetting);
            const days = workingDaysInMonth(dayKey(end).slice(0, 7), org && org.workDays, offBy.get(e.id)) || 1;
            return acc + monthlyGrossOf(structure) / days;
        }, 0) / employees.length
        : 0;

    // Calculate real monthly earnings trend for the last 6 months from Prisma database records
    const trendStart = new Date(now.getFullYear(), now.getMonth() - 5, 1);
    trendStart.setHours(0, 0, 0, 0);
    const trendEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
    const trendStartStr = trendStart.toISOString().split('T')[0];
    const trendEndStr = trendEnd.toISOString().split('T')[0];

    const trendTimesheets = await prisma.timesheet.findMany({
        where: {
            status: 'APPROVED',
            weekStart: { gte: trendStartStr, lte: trendEndStr },
            employee: employeeWhere
        }
    });

    const monthlyTrends = [];
    for (let i = 5; i >= 0; i--) {
        const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
        const mStart = new Date(d.getFullYear(), d.getMonth(), 1);
        const mEnd = new Date(d.getFullYear(), d.getMonth() + 1, 0, 23, 59, 59, 999);
        const mLabel = d.toLocaleString('en-US', { month: 'short' });

        const mTimesheets = trendTimesheets.filter(t => {
            const td = new Date(t.weekStart);
            return td >= mStart && td <= mEnd;
        });

        let mPay = mTimesheets.reduce((acc, t) => acc + (t.totalPay || 0), 0);
        let mHours = mTimesheets.reduce((acc, t) => acc + ((t.totalMinutes || 0) / 60), 0);

        if (i === 0 && mPay === 0) {
            mPay = totalGross;
            mHours = totalHours;
        }

        monthlyTrends.push({
            month: mLabel,
            earnings: Math.round(mPay * 100) / 100,
            hours: Math.round(mHours * 10) / 10
        });
    }

    const prevMonthEarnings = monthlyTrends[4]?.earnings || 0;
    const currMonthEarnings = monthlyTrends[5]?.earnings || 0;
    const computedTrend = prevMonthEarnings > 0
        ? Math.round(((currMonthEarnings - prevMonthEarnings) / prevMonthEarnings) * 1000) / 10
        : 0;

    return {
        totalPayroll: Math.round(totalGross * 100) / 100,
        approvedPayroll: Math.round(approvedGross * 100) / 100,
        pendingPayroll: Math.round((totalGross - approvedGross) * 100) / 100,
        totalHours: Math.round(totalHours * 100) / 100,
        approvedHours: Math.round(approvedHours * 100) / 100,
        avgDailyRate: Math.round(avgRate * 10) / 10,
        // The average pay of one hour: the average day pay / the hours of a full day (Payroll Rules)
        avgHourlyRate: Math.round((avgRate / (cleanDayRules(org && org.payrollSetting).fullDayMinutes / 60)) * 100) / 100,
        staffCount: employees.length,
        trend: computedTrend,
        avgRateTrend: 0,
        monthlyTrends
    };
};

/**
 * Get payroll records (timesheet + payslip data) for all employees in org
 */
const getPayrollRecords = async (organizationId, startDate, endDate, params = {}, requester = { role: 'ADMIN' }) => {
    
    // Default: current month
    const now = new Date();
    const start = startDate instanceof Date ? startDate : (startDate ? new Date(startDate) : new Date(now.getFullYear(), now.getMonth(), 1));
    start.setHours(0, 0, 0, 0);
    const end = endDate instanceof Date ? endDate : (endDate ? new Date(endDate) : new Date());
    end.setHours(23, 59, 59, 999);

    const employeeWhere = await scopeEmployeeWhere(organizationId, requester, params);

    const startStr = dayKey(start);
    const endStr = dayKey(end);

    // Days follow the organization's time zone; shift the data windows to match
    const org = await prisma.organization.findUnique({
        where: { id: organizationId },
        select: { legalName: true, timeZone: true, workDays: true, currency: true, payrollSetting: true }
    });
    const offsetMinutes = tzOffsetMinutes(org && org.timeZone, start);
    const qStart = new Date(start.getTime() - offsetMinutes * 60000);
    const qEnd = new Date(end.getTime() - offsetMinutes * 60000);
    const holidays = await loadHolidays(organizationId, start, end);
    const monthKey = startStr.slice(0, 7);

    const employees = await prisma.employee.findMany({
        where: employeeWhere,
        include: {
            attendance: {
                where: { date: { gte: start, lte: end } }
            },
            manualTimeEntries: {
                where: {
                    startTime: { gte: qStart },
                    endTime: { lte: qEnd }
                }
            },
            activityLogs: {
                where: {
                    activityType: 'BREAK',
                    timestamp: { gte: qStart, lte: qEnd }
                }
            },
            timeOffs: {
                where: { status: 'APPROVED', startDate: { lte: end }, endDate: { gte: start } }
            },
            timesheets: {
                where: {
                    weekStart: { gte: startStr, lte: endStr }
                },
                orderBy: { weekStart: 'desc' }
            },
            salaryStructures: {
                where: { effectiveFrom: { lte: new Date(`${endStr}T00:00:00Z`) } },
                orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }]
            },
            team: { select: { name: true } }
        }
    });

    const savedCounts = await attendanceLock.payCounts(organizationId, monthsOfPeriod(start, end), employees.map(e => e.id));
    const offBy = await loadOffDays(organizationId, employees, start, end);
    const periodLabel = `${start.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} – ${end.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`;

    return employees.map(emp => {
        const approvedTimesheets = (emp.timesheets || []).filter(t => t.status === 'APPROVED');
        const hasApprovedTimesheets = approvedTimesheets.length > 0;

        let totalHours = 0;
        let grossPay = 0;
        let timesheetStatus = 'PENDING_APPROVAL';

        // Days worked come from the tracked time; an approved timesheet keeps the pay it was approved with
        const dayPay = payForPeriod(emp, start, end, now, offsetMinutes, org && org.workDays, holidays, org && org.payrollSetting, offBy.get(emp.id));

        if (hasApprovedTimesheets) {
            // Authoritative: Use approved timesheet hours & pay
            const totalMinutes = approvedTimesheets.reduce((acc, t) => acc + (t.totalMinutes || 0), 0);
            totalHours = Math.round((totalMinutes / 60) * 100) / 100;
            grossPay = Math.round(approvedTimesheets.reduce((acc, t) => acc + (t.totalPay || 0), 0) * 100) / 100;
            timesheetStatus = 'APPROVED';
        } else {
            // Unapproved calculation with interval deduplication & break deduction
            const workIntervals = [];
            (emp.attendance || []).forEach(a => {
                const s = new Date(a.clockIn).getTime();
                const e = a.clockOut ? new Date(a.clockOut).getTime() : now.getTime();
                if (e > s) workIntervals.push([s, e]);
            });
            (emp.manualTimeEntries || []).forEach(m => {
                if (String(m.type || '').trim().toUpperCase() !== 'BREAK') {
                    const s = new Date(m.startTime).getTime();
                    const e = new Date(m.endTime).getTime();
                    if (e > s) workIntervals.push([s, e]);
                }
            });

            const breakIntervals = [];
            (emp.activityLogs || []).forEach(b => {
                const s = new Date(b.timestamp).getTime();
                const durationSec = b.duration || 0;
                const e = s + (durationSec * 1000);
                if (e > s) breakIntervals.push([s, e]);
            });
            (emp.manualTimeEntries || []).forEach(m => {
                if (String(m.type || '').trim().toUpperCase() === 'BREAK') {
                    const s = new Date(m.startTime).getTime();
                    const e = new Date(m.endTime).getTime();
                    if (e > s) breakIntervals.push([s, e]);
                }
            });

            const mergedWork = mergeIntervals(workIntervals);
            const mergedBreaks = mergeIntervals(breakIntervals);
            const netWork = subtractIntervals(mergedWork, mergedBreaks);

            const netSeconds = netWork.reduce((acc, [s, e]) => acc + (e - s), 0) / 1000;
            totalHours = Math.round((netSeconds / 3600) * 100) / 100;

            grossPay = dayPay.totalPay;

            const latestTs = emp.timesheets && emp.timesheets[0];
            if (latestTs) {
                timesheetStatus = latestTs.status;
            } else {
                timesheetStatus = totalHours > 0 || dayPay.payableDays > 0 ? 'PENDING_APPROVAL' : 'NO_HOURS';
            }
        }

        const monthly = monthlyPayFor(emp, org, start, end, now, offsetMinutes, holidays, savedCounts, offBy.get(emp.id));
        let deductions = 0;
        let netPay = 0;
        let effectiveDailyRate = dayPay.dailyRate;
        let particulars = [];

        if (monthly) {
            grossPay = monthly.gross;
            deductions = monthly.deductions;
            netPay = monthly.net;
            effectiveDailyRate = monthly.dailyRate;
            particulars = monthlyParticulars(monthly);
        } else {
            // No monthly salary structure: pay is days x daily rate, with no automatic deduction
            deductions = 0;
            netPay = grossPay;
            particulars = [
                { label: 'Basic Salary', type: 'Earning', amount: grossPay },
                { label: 'House Rent Allowance (HRA)', type: 'Earning', amount: 0 },
                { label: 'Conveyance Allowance', type: 'Earning', amount: 0 },
                { label: 'Medical Allowance', type: 'Earning', amount: 0 },
                { label: 'Special Allowance', type: 'Earning', amount: 0 },
                ...(dayPay.overtimePay > 0 ? [{ label: `Overtime (${Math.round((dayPay.overtimeMinutes / 60) * 100) / 100}h)`, type: 'Earning', amount: dayPay.overtimePay }] : []),
                { label: 'Provident Fund (PF)', type: 'Deduction', amount: 0 },
                { label: 'Professional Tax', type: 'Deduction', amount: 0 },
                { label: 'Income Tax (TDS)', type: 'Deduction', amount: deductions },
                { label: 'Employee ESIC', type: 'Deduction', amount: 0 },
                { label: 'Other Deduction', type: 'Deduction', amount: 0 }
            ];
        }

        return {
            id: emp.id,
            employee: emp.fullName,
            role: emp.role,
            team: emp.team?.name || 'No Team',
            orgName: (org && org.legalName) || 'Organization',
            avatar: `https://ui-avatars.com/api/?name=${encodeURIComponent(emp.fullName)}&background=random`,
            period: periodLabel,
            totalHours,
            workingDays: workingDaysInMonth(monthKey, org && org.workDays, offBy.get(emp.id)),
            employeeId: emp.id,
            dailyRate: effectiveDailyRate,
            // One hour of pay: the day rate / the hours of a full day (the Payroll Rules)
            hourlyRate: Math.round((effectiveDailyRate / ((dayPay.rules.fullDayMinutes || 480) / 60)) * 100) / 100,
            // A monthly person shows the same day counts the salary was calculated from (saved ones for a locked month)
            fullDays: monthly ? monthly.counts.fullDays : dayPay.fullDays,
            halfDays: monthly ? monthly.counts.halfDays : dayPay.halfDays,
            leaveDays: monthly ? monthly.counts.leaveDays : dayPay.leaveDays,
            unpaidLeaveDays: monthly ? monthly.counts.unpaidLeaveDays : dayPay.unpaidLeaveDays,
            holidayDays: monthly ? monthly.counts.holidayDays : dayPay.holidayDays,
            payableDays: Math.round((monthly ? monthly.counts.payableDays : dayPay.payableDays) * 100) / 100,
            overtimeHours: Math.round(((monthly ? monthly.counts.overtimeMinutes : dayPay.overtimeMinutes) / 60) * 100) / 100,
            overtimePay: monthly ? monthly.overtimePay : dayPay.overtimePay,
            payType: monthly ? 'MONTHLY' : 'DAILY',
            employerContribution: monthly ? monthly.employer : null,
            warnings: monthly ? monthly.warnings : [],
            grossPay,
            deductions,
            netPay,
            particulars,
            status: timesheetStatus === 'APPROVED' ? 'Approved' : (totalHours > 0 || dayPay.payableDays > 0 ? 'Pending' : 'No Hours'),
            timesheetStatus,
        };
    });
};

// Text that goes into the email HTML is escaped, so a name or label can never inject markup
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// The payslip e-mail is built on the server: the amounts are never taken from the request.
// A finalized month is sent as it was saved; any other period is calculated now.
const emailPayslip = async (organizationId, payload, requester = { role: 'ADMIN' }) => {
    const { employeeId, startDate, endDate } = payload || {};
    const startD = startDate ? new Date(startDate) : null;
    const endD = endDate ? new Date(endDate) : null;
    if (!startD || !endD || Number.isNaN(startD.getTime()) || Number.isNaN(endD.getTime())) {
        const err = new Error('startDate and endDate are required');
        err.statusCode = 400;
        throw err;
    }

    // A manager may only send the payslip of their own team (or their own)
    if (requester && requester.role === 'MANAGER') {
        const scope = await scopeEmployeeWhere(organizationId, requester, {});
        const allowed = await prisma.employee.findFirst({ where: { ...scope, id: employeeId }, select: { id: true } });
        if (!allowed) {
            const err = new Error('You can only send payslips of your own team');
            err.statusCode = 403;
            throw err;
        }
    }

    const [employee, org] = await Promise.all([
        prisma.employee.findFirst({
            where: { id: employeeId, organizationId },
            include: { team: { select: { name: true } } }
        }),
        prisma.organization.findUnique({
            where: { id: organizationId },
            select: { legalName: true }
        })
    ]);

    if (!employee) {
        const err = new Error('Employee not found in organization');
        err.statusCode = 404;
        throw err;
    }

    if (!employee.email) {
        const err = new Error('Employee does not have an email address configured');
        err.statusCode = 400;
        throw err;
    }

    const records = await getPayrollRecords(organizationId, startD, endD, { userId: employeeId }, requester);
    const rec = (records || []).find(r => r.id === employeeId);
    if (!rec) {
        const err = new Error('No payroll found for this employee and period');
        err.statusCode = 404;
        throw err;
    }
    let slip = { ...rec };
    const month = dayKey(startD).slice(0, 7);
    if (dayKey(endD).slice(0, 7) === month && prisma.payslip) {
        const saved = await prisma.payslip.findFirst({ where: { organizationId, employeeId, period: month } }).catch(() => null);
        if (saved) {
            let details = {};
            try { details = JSON.parse(saved.details || '{}'); } catch (e) { details = {}; }
            slip = {
                ...slip,
                particulars: Array.isArray(details.particulars) ? details.particulars : slip.particulars,
                grossPay: saved.grossEarned, deductions: saved.totalDeductions, netPay: saved.netPay,
                payableDays: saved.payableDays, workingDays: saved.workingDays, status: 'Finalized'
            };
        }
    }
    const {
        period = 'Current Period', totalHours = 0, workingDays = 0, payableDays = 0, fullDays = 0, halfDays = 0,
        leaveDays = 0, dailyRate = 0, hourlyRate = 0, grossPay = 0, deductions = 0, netPay = 0, particulars = [], status = 'Pending'
    } = slip;

    const currency = await getOrgCurrency(organizationId);
    const fmt = (value) => formatMoney(value, currency);
    const orgName = (org && org.legalName) || 'Organization';
    const empCode = String(employee.id || '').slice(0, 8).toUpperCase();
    const rows = Array.isArray(particulars) && particulars.length > 0 ? particulars : [
        { label: 'Basic Salary', type: 'Earning', amount: grossPay },
        { label: 'House Rent Allowance (HRA)', type: 'Earning', amount: 0 },
        { label: 'Conveyance Allowance', type: 'Earning', amount: 0 },
        { label: 'Medical Allowance', type: 'Earning', amount: 0 },
        { label: 'Special Allowance', type: 'Earning', amount: 0 },
        { label: 'Provident Fund (PF)', type: 'Deduction', amount: 0 },
        { label: 'Professional Tax', type: 'Deduction', amount: 0 },
        { label: 'Income Tax (TDS)', type: 'Deduction', amount: deductions },
        { label: 'Employee ESIC', type: 'Deduction', amount: 0 },
        { label: 'Other Deduction', type: 'Deduction', amount: 0 }
    ];

    const subject = `Payslip for ${period} — ${employee.fullName}`;
    const text = [
        `${orgName} — Payslip`,
        `Period: ${period}`,
        `Employee: ${employee.fullName} (${empCode})`,
        `Designation: ${employee.role} | Department: ${employee.team?.name || 'General'}`,
        `Paid Days: ${payableDays} (${totalHours}h tracked)`,
        '',
        ...rows.map((r, i) => `${i + 1}. ${r.label} [${r.type}]: ${fmt(r.amount)}`),
        '',
        `Total Earnings: ${fmt(grossPay)}`,
        `Total Deductions: ${fmt(deductions)}`,
        `Net Pay (Payable Amount): ${fmt(netPay)}`,
        `Status: ${status}`
    ].join('\n');

    const tableRowsHtml = rows.map((r, idx) => {
        const isEarn = r.type === 'Earning';
        const textStyle = isEarn ? 'color:#15803d;' : 'color:#dc2626;';
        return `
            <tr>
                <td style="padding:7px 10px;border-bottom:1px solid #e2e8f0;color:#64748b;">${idx + 1}</td>
                <td style="padding:7px 10px;border-bottom:1px solid #e2e8f0;color:#1e293b;">${esc(r.label)}</td>
                <td style="padding:7px 10px;border-bottom:1px solid #e2e8f0;text-align:center;"><span style="font-size:11px;font-weight:bold;${textStyle}">${esc(r.type)}</span></td>
                <td style="padding:7px 10px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:600;">${fmt(r.amount)}</td>
            </tr>
        `;
    }).join('');

    const html = `
        <div style="font-family:Arial,sans-serif;max-width:660px;margin:0 auto;border:1px solid #cbd5e1;border-radius:10px;overflow:hidden;background:#ffffff;color:#1e293b;padding:24px;">
            <table style="width:100%;border-collapse:collapse;border-bottom:1px solid #cbd5e1;padding-bottom:12px;">
                <tr>
                    <td style="vertical-align:top;">
                        <h2 style="margin:0;font-size:18px;color:#0f172a;">${esc(orgName)}</h2>
                        <p style="margin:2px 0 0;font-size:12px;color:#64748b;">Official Salary Statement</p>
                    </td>
                    <td style="text-align:right;vertical-align:top;">
                        <h1 style="margin:0;font-size:22px;color:#0f172a;">Payslip</h1>
                        <p style="margin:4px 0 0;font-size:12px;color:#475569;">For ${esc(period)}</p>
                        <p style="margin:2px 0 0;font-size:11px;color:#64748b;">Status: <strong>${esc(status)}</strong></p>
                    </td>
                </tr>
            </table>

            <div style="margin-top:16px;border:1px solid #cbd5e1;border-radius:6px;overflow:hidden;">
                <div style="background:#f1f5f9;padding:6px 12px;font-size:12px;font-weight:bold;border-bottom:1px solid #cbd5e1;">Employee Details</div>
                <table style="width:100%;border-collapse:collapse;font-size:12px;">
                    <tr>
                        <td style="padding:10px 12px;width:50%;vertical-align:top;border-right:1px solid #e2e8f0;">
                            <div><strong>Employee Name:</strong> ${esc(employee.fullName)}</div>
                            <div style="margin-top:4px;"><strong>Employee ID:</strong> ${esc(empCode)}</div>
                            <div style="margin-top:4px;"><strong>Designation:</strong> ${esc(employee.role)}</div>
                            <div style="margin-top:4px;"><strong>Department:</strong> ${esc(employee.team?.name || 'General')}</div>
                        </td>
                        <td style="padding:10px 12px;width:50%;vertical-align:top;">
                            <div><strong>Pay Period:</strong> ${esc(period)}</div>
                            <div style="margin-top:4px;"><strong>Rate:</strong> ${fmt(dailyRate)}/day &middot; ${fmt(hourlyRate)}/hour</div>
                            <div style="margin-top:4px;"><strong>Paid Days:</strong> ${payableDays}${workingDays ? ` / ${workingDays}` : ''} (${totalHours}h)</div>
                            <div style="margin-top:4px;"><strong>Full / Part-day / Leave:</strong> ${fullDays} / ${halfDays} / ${leaveDays}</div>
                        </td>
                    </tr>
                </table>
            </div>

            <table style="width:100%;border-collapse:collapse;font-size:12px;margin-top:16px;border:1px solid #cbd5e1;">
                <thead>
                    <tr style="background:#f1f5f9;border-bottom:1px solid #cbd5e1;">
                        <th style="padding:8px 10px;text-align:left;width:30px;">#</th>
                        <th style="padding:8px 10px;text-align:left;">Particulars</th>
                        <th style="padding:8px 10px;text-align:center;">Type</th>
                        <th style="padding:8px 10px;text-align:right;">Amount (${currency})</th>
                    </tr>
                </thead>
                <tbody>
                    ${tableRowsHtml}
                </tbody>
                <tfoot>
                    <tr><td colspan="3" style="padding:8px 10px;font-weight:bold;border-bottom:1px solid #e2e8f0;">Total Earnings</td><td style="padding:8px 10px;text-align:right;font-weight:bold;border-bottom:1px solid #e2e8f0;">${fmt(grossPay)}</td></tr>
                    <tr><td colspan="3" style="padding:8px 10px;font-weight:bold;border-bottom:1px solid #e2e8f0;">Total Deductions</td><td style="padding:8px 10px;text-align:right;font-weight:bold;border-bottom:1px solid #e2e8f0;">${fmt(deductions)}</td></tr>
                    <tr style="background:#eff6ff;"><td colspan="3" style="padding:10px;font-size:14px;font-weight:bold;">Net Pay (Payable Amount)</td><td style="padding:10px;text-align:right;font-size:14px;font-weight:bold;">${fmt(netPay)}</td></tr>
                </tfoot>
            </table>

            <p style="margin:14px 0 0;font-size:11px;color:#64748b;"><strong>Note:</strong> This is a system-generated payslip and does not require a signature.</p>
        </div>
    `;

    const mailResult = await sendMail({ to: employee.email, subject, text, html });

    // Persist notification so offline employees also see it
    await prisma.notification.create({
        data: {
            organizationId,
            title: `Payslip sent for ${period}`,
            description: `Net Payable: ${fmt(netPay)} (${payableDays} days)`,
            type: 'success',
            targetUserId: employee.id,
            metadata: JSON.stringify({ employeeId: employee.id, period, netPay, event: 'payslip-emailed' }),
            unread: true
        }
    }).catch(() => {});

    return {
        email: employee.email,
        sent: !!mailResult.sent,
        simulated: !!mailResult.simulated,
        error: mailResult.error || null
    };
};

module.exports = {
    scopeEmployeeWhere,
    getPayrollSummary,
    getPayrollRecords,
    emailPayslip
};
