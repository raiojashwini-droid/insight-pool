/**
 * Monthly salary and payslip calculation (pure: no database).
 *
 * The salary structure is what a person earns for a FULL month. For a real month it is
 * prorated by the days that are paid:
 *
 *   factor        = min(1, payable days / working days)        (working days = the organization's working weekdays in the month)
 *   each earning  = monthly amount x factor
 *   daily rate    = monthly gross / working days
 *   extra days    = payable days beyond the working days (work on a weekly off) paid at the daily rate
 *   overtime      = overtime hours x (daily rate / hours of a full day) x multiplier
 *   gross earned  = earnings + extra days + overtime
 *
 * Deductions:
 *   PF     auto: rate% of the basic earned (up to the wage ceiling when the ceiling is on), or a fixed amount
 *   ESIC   auto: rate% of the gross earned, only when the MONTHLY gross is within the ESIC limit, or a fixed amount
 *   Professional tax, TDS and the custom deductions are fixed monthly amounts.
 *          They are taken only when something was earned (nothing is earned in a fully unpaid month).
 *   Employer PF and ESIC are shown for information; they are not taken from the salary.
 *
 * Net pay is never below zero; a shortfall is reported in `warnings`.
 */

const { roundMoney } = require('./money');
const { workingWeekdays, isWorkingFor } = require('./dayPay');

const DEFAULT_RULES = Object.freeze({
    pfEmployeeRate: 12,
    pfEmployerRate: 12,
    pfWageCeiling: 15000,
    pfCeilingOn: true,
    esicEmployeeRate: 0.75,
    esicEmployerRate: 3.25,
    esicGrossLimit: 21000,
    // Overtime and day length (the same rules the day pay uses)
    overtimeEnabled: true,
    overtimeMultiplier: 1.5,
    fullDayMinutes: 480,
    halfDayMinutes: 240
});

const money = (value) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
};

// Rules from the database (or nothing) on top of the defaults
const cleanRules = (rules = {}) => {
    const out = { ...DEFAULT_RULES };
    for (const key of Object.keys(DEFAULT_RULES)) {
        if (rules && rules[key] !== undefined && rules[key] !== null) {
            out[key] = typeof DEFAULT_RULES[key] === 'boolean' ? !!rules[key] : (Number.isFinite(Number(rules[key])) ? Number(rules[key]) : DEFAULT_RULES[key]);
        }
    }
    return out;
};

// A list of { name, amount } given as an array or as the JSON text saved in the database
const parseList = (value) => {
    let list = value;
    if (typeof value === 'string') {
        try { list = JSON.parse(value); } catch { list = []; }
    }
    if (!Array.isArray(list)) return [];
    return list
        .map(item => ({ name: String((item && item.name) || '').trim(), amount: money(item && item.amount) }))
        .filter(item => item.name && item.amount > 0);
};

// How many days of the month the organization works (workDays like "Monday,Tuesday"; holidays are included).
// offDays: optional Set of "YYYY-MM-DD" weekly offs of one person (from the roster). A rostered week is decided by the roster alone (see isWorkingFor).
const workingDaysInMonth = (month, workDays, offDays) => {
    const [y, m] = String(month).split('-').map(Number);
    if (!y || !m) return 0;
    const working = workingWeekdays(workDays);
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    let count = 0;
    for (let d = 1; d <= last; d++) {
        const key = `${month}-${String(d).padStart(2, '0')}`;
        if (isWorkingFor(key, working, offDays)) count++;
    }
    return count;
};

// The earning lines of a structure for a full month
const earningLines = (structure) => [
    { key: 'basic', label: 'Basic Salary', amount: money(structure.basic) },
    { key: 'hra', label: 'House Rent Allowance (HRA)', amount: money(structure.hra) },
    { key: 'conveyance', label: 'Conveyance Allowance', amount: money(structure.conveyance) },
    { key: 'medical', label: 'Medical Allowance', amount: money(structure.medical) },
    { key: 'specialAllowance', label: 'Special Allowance', amount: money(structure.specialAllowance) },
    ...parseList(structure.customEarnings).map((item, i) => ({ key: `custom${i + 1}`, label: item.name, amount: item.amount }))
].filter(line => line.amount > 0);

const monthlyGrossOf = (structure) => earningLines(structure).reduce((sum, line) => sum + line.amount, 0);

/**
 * @param {object} input
 *   structure       the SalaryStructure (amounts per month)
 *   rules           PayrollSetting (PF / ESIC rules); missing values use the defaults
 *   payableDays     paid days of the month (from attendance: worked, paid leave, paid holidays)
 *   workingDays     working days of the month
 *   overtimeMinutes overtime minutes of the month
 *   currency        for rounding
 */
const calculateSalary = ({
    structure = {},
    rules,
    payableDays = 0,
    workingDays = 0,
    overtimeMinutes = 0,
    currency = 'INR',
    fullDayMinutes,
    overtimeMultiplier
} = {}) => {
    const r = cleanRules(rules);
    // The organization rules apply unless the caller passes its own
    if (fullDayMinutes === undefined) fullDayMinutes = r.fullDayMinutes;
    if (overtimeMultiplier === undefined) overtimeMultiplier = r.overtimeMultiplier;
    const round = (v) => roundMoney(v, currency);
    const wd = Math.max(0, Number(workingDays) || 0);
    const payable = money(payableDays);
    const factor = wd > 0 ? Math.min(1, payable / wd) : 0;

    const lines = earningLines(structure);
    const monthlyGross = round(lines.reduce((sum, line) => sum + line.amount, 0));
    const dailyRate = wd > 0 ? monthlyGross / wd : 0;

    const earnings = lines.map(line => ({ key: line.key, label: line.label, monthly: round(line.amount), amount: round(line.amount * factor) }));
    const earnedBase = earnings.reduce((sum, line) => sum + line.amount, 0);

    const extraDays = wd > 0 ? Math.max(0, payable - wd) : 0;
    const extraDaysPay = round(dailyRate * extraDays);
    const hoursInDay = Math.max(1, Number(fullDayMinutes) || 480) / 60;
    const overtimePay = r.overtimeEnabled
        ? round((money(overtimeMinutes) / 60) * (dailyRate / hoursInDay) * Math.max(1, Number(overtimeMultiplier) || 1.5))
        : 0;

    const grossEarned = round(earnedBase + extraDaysPay + overtimePay);
    const basicEarned = (earnings.find(line => line.key === 'basic') || { amount: 0 }).amount;

    // --- deductions ---
    const pfWage = r.pfCeilingOn ? Math.min(basicEarned, money(r.pfWageCeiling)) : basicEarned;
    const pfAuto = structure.pfAuto !== false;
    const pfEmployee = pfAuto ? round(pfWage * r.pfEmployeeRate / 100) : round(money(structure.pfEmployee));
    const pfEmployer = round(pfWage * r.pfEmployerRate / 100);

    const esicApplies = money(r.esicGrossLimit) > 0 && monthlyGross <= money(r.esicGrossLimit);
    const esicAuto = structure.esicAuto !== false;
    const esicEmployee = esicAuto ? (esicApplies ? round(grossEarned * r.esicEmployeeRate / 100) : 0) : round(money(structure.esicEmployee));
    const esicEmployer = esicApplies ? round(grossEarned * r.esicEmployerRate / 100) : 0;

    const earnedSomething = grossEarned > 0;
    const fixed = (amount) => (earnedSomething ? round(money(amount)) : 0);
    // "monthly" = what the line would be for a full month (the fixed amount shown on the payslip)
    const basicMonthly = (lines.find(line => line.key === 'basic') || { amount: 0 }).amount;
    const pfMonthly = pfAuto ? round((r.pfCeilingOn ? Math.min(basicMonthly, money(r.pfWageCeiling)) : basicMonthly) * r.pfEmployeeRate / 100) : round(money(structure.pfEmployee));
    const esicMonthly = esicAuto ? (esicApplies ? round(monthlyGross * r.esicEmployeeRate / 100) : 0) : round(money(structure.esicEmployee));
    const deductions = [
        { key: 'pf', label: 'Provident Fund (PF)', amount: pfEmployee, monthly: pfMonthly },
        { key: 'esic', label: 'ESIC', amount: esicEmployee, monthly: esicMonthly },
        { key: 'professionalTax', label: 'Professional Tax', amount: fixed(structure.professionalTax), monthly: round(money(structure.professionalTax)) },
        { key: 'tds', label: 'TDS (Income Tax)', amount: fixed(structure.tds), monthly: round(money(structure.tds)) },
        ...parseList(structure.customDeductions).map((item, i) => ({ key: `deduction${i + 1}`, label: item.name, amount: fixed(item.amount), monthly: round(money(item.amount)) }))
    ].filter(line => line.amount > 0 || line.monthly > 0);

    const totalDeductions = round(deductions.reduce((sum, line) => sum + line.amount, 0));
    const warnings = [];
    let netPay = round(grossEarned - totalDeductions);
    if (netPay < 0) {
        warnings.push(`Deductions are ${round(totalDeductions - grossEarned)} more than the earnings. Net pay is shown as 0.`);
        netPay = 0;
    }
    if (wd === 0) warnings.push('This month has no working days in the organization week, so nothing is earned.');

    return {
        currency,
        workingDays: wd,
        payableDays: payable,
        factor: Math.round(factor * 10000) / 10000,
        monthlyGross,
        dailyRate: round(dailyRate),
        earnings,
        extraDays,
        extraDaysPay,
        overtimeMinutes: money(overtimeMinutes),
        overtimePay,
        grossEarned,
        deductions,
        totalDeductions,
        employer: { pf: pfEmployer, esic: esicEmployer },
        esicApplies,
        netPay,
        warnings
    };
};

module.exports = { DEFAULT_RULES, cleanRules, parseList, workingDaysInMonth, earningLines, monthlyGrossOf, calculateSalary };
