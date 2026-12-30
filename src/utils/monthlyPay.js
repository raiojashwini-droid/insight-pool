/**
 * Pay of a person for a date range, one rule for every screen (Payroll, summary, payslip, finalize).
 *
 * DAILY person:   pay = paid days x daily rate (done by the caller, this returns null).
 * MONTHLY person: the range is cut into calendar months. For each month the salary structure in force at
 *                 the END of that month is used and calculateSalary prorates it by that month's paid days.
 *                 A month with no structure yet (it starts later) is paid by the daily rate, so a salary saved
 *                 with a future date starts exactly on that date and not earlier.
 *
 * Pure (no database): the caller gives `dayPayFor(startKey, endKey)` that returns the day pay of a stretch of days.
 */
const { roundMoney } = require('./money');
const { calculateSalary, workingDaysInMonth } = require('./salaryCalc');

const pad = (n) => String(n).padStart(2, '0');

// "2026-01-15" .. "2026-03-02" -> [{ month:'2026-01', startKey, endKey }, ...]
const monthSegments = (startKey, endKey) => {
    const out = [];
    let [y, m] = startKey.split('-').map(Number);
    const [ey, em] = endKey.split('-').map(Number);
    while (y < ey || (y === ey && m <= em)) {
        const month = `${y}-${pad(m)}`;
        const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
        const monthStart = `${month}-01`;
        const monthEnd = `${month}-${pad(last)}`;
        out.push({
            month,
            startKey: startKey > monthStart ? startKey : monthStart,
            endKey: endKey < monthEnd ? endKey : monthEnd,
            monthEnd
        });
        m += 1;
        if (m > 12) { m = 1; y += 1; }
    }
    return out;
};

const keyOf = (value) => (value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10));

// The structure in force on a day: the latest one that started on or before it
const effectiveStructure = (structures = [], dayKeyValue) => {
    let best = null;
    for (const s of structures) {
        const from = keyOf(s.effectiveFrom);
        if (from <= dayKeyValue && (!best || from > keyOf(best.effectiveFrom) || (from === keyOf(best.effectiveFrom) && new Date(s.createdAt || 0) > new Date(best.createdAt || 0)))) best = s;
    }
    return best;
};

const COUNTS = ['fullDays', 'halfDays', 'leaveDays', 'unpaidLeaveDays', 'holidayDays', 'payableDays', 'overtimeMinutes', 'overtimePay'];

/**
 * @returns null when the person is not paid monthly (or has no structure at all), else
 *   { gross, deductions, net, dailyRate, counts, earnings[], deductionLines[], extraDaysPay, overtimePay, employer, warnings, usesSalary }
 */
const monthlyPayForRange = ({ employee, structures, rules, currency = 'INR', workDays, offDays, startKey, endKey, dayPayFor }) => {
    if (!employee || employee.payRateType !== 'MONTHLY' || !structures || !structures.length) return null;

    const round = (v) => roundMoney(v, currency);
    const counts = Object.fromEntries(COUNTS.map(k => [k, 0]));
    const earnings = new Map();
    const deductionLines = new Map();
    const warnings = [];
    let gross = 0, deductions = 0, extraDaysPay = 0, overtimePay = 0, dailyRate = 0, usedSalary = false;
    const employer = { pf: 0, esic: 0 };
    const segments = [];

    for (const seg of monthSegments(startKey, endKey)) {
        const dayPay = dayPayFor(seg.startKey, seg.endKey);
        for (const k of COUNTS) counts[k] += Number(dayPay[k]) || 0;

        const structure = effectiveStructure(structures, seg.monthEnd);
        if (!structure) {
            // Not started yet: paid by the daily rate as before
            gross += Number(dayPay.totalPay) || 0;
            dailyRate = dayPay.dailyRate || dailyRate;
            segments.push({ month: seg.month, mode: 'DAILY' });
            continue;
        }

        usedSalary = true;
        const sal = calculateSalary({
            structure, rules,
            payableDays: dayPay.payableDays,
            workingDays: workingDaysInMonth(seg.month, workDays, offDays),
            overtimeMinutes: dayPay.overtimeMinutes,
            currency
        });
        gross += sal.grossEarned;
        deductions += sal.totalDeductions;
        extraDaysPay += sal.extraDaysPay;
        overtimePay += sal.overtimePay;
        dailyRate = sal.dailyRate;
        employer.pf += sal.employer.pf;
        employer.esic += sal.employer.esic;
        warnings.push(...sal.warnings);
        const addLine = (map, l) => { const cur = map.get(l.label) || { amount: 0, monthly: 0 }; map.set(l.label, { amount: cur.amount + l.amount, monthly: cur.monthly + (l.monthly || 0) }); };
        for (const e of sal.earnings) addLine(earnings, e);
        for (const d of sal.deductions) addLine(deductionLines, d);
        segments.push({ month: seg.month, mode: 'MONTHLY', structureEffectiveFrom: keyOf(structure.effectiveFrom), monthlyGross: sal.monthlyGross, factor: sal.factor });
    }

    // No month had a structure yet: the person is still paid by the daily rate
    if (!usedSalary) return null;

    gross = round(gross);
    deductions = round(deductions);
    return {
        usesSalary: usedSalary,
        gross,
        deductions,
        net: Math.max(0, round(gross - deductions)),
        dailyRate: round(dailyRate),
        counts: { ...counts, overtimePay: round(overtimePay) },
        earnings: [...earnings].map(([label, v]) => ({ label, amount: round(v.amount), monthly: round(v.monthly) })),
        deductionLines: [...deductionLines].map(([label, v]) => ({ label, amount: round(v.amount), monthly: round(v.monthly) })),
        extraDaysPay: round(extraDaysPay),
        overtimePay: round(overtimePay),
        employer: { pf: round(employer.pf), esic: round(employer.esic) },
        warnings: [...new Set(warnings)],
        segments
    };
};

module.exports = { monthSegments, effectiveStructure, monthlyPayForRange };
