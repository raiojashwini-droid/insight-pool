/**
 * Pay by the hour, shown in days.
 *
 * A day's worked time is its net minutes: clocked time and manual time with
 * breaks taken out (the "minutes" of each entry from buildDailyBreakdown).
 * Pay follows the hours worked: worked minutes / full day minutes, at most 1 day
 *   a full day or more   -> pays 1 day
 *   less than a full day -> pays that part of a day (5 of 8 hours = 0.625 day)
 *   no time              -> pays nothing
 * (The half day setting no longer decides the pay.)
 * Overtime: the net minutes beyond a full day (on any day) are paid by the hour, at the daily rate
 * divided by the hours of a full day, times the overtime multiplier (1.5 by default).
 * The day itself still pays at most one day.
 *
 * Day flags (all optional, they come from buildDayFlags):
 *   leave: true          approved PAID leave for the whole day -> pays 1 day
 *   unpaidLeave: true    approved UNPAID leave for the whole day -> pays only what was worked
 *   halfLeave: 'PAID' | 'UNPAID'  half day leave: the leave half pays 0.5 (paid) or 0 (unpaid),
 *                        the other half pays up to 0.5 from the time worked
 *   holiday: 'PAID' | 'UNPAID'    company holiday: paid pays 1 day (a day never pays more than 1)
 *   working: false       weekly off (not a working day of the organization); pays only if worked
 *   override: 'FULL' | 'HALF' | 'ABSENT'  set by an approved attendance correction: it replaces what the
 *                        worked minutes would give (leave and holiday still come first)
 * Priority on one day: holiday, then paid leave, then half leave, then unpaid leave, then the worked time.
 */

const { mondayOf, addDays, buildDailyBreakdown } = require('./timesheetCalc');

const DEFAULT_RULES = Object.freeze({ fullDayMinutes: 480, halfDayMinutes: 240, overtimeMultiplier: 1.5, overtimeEnabled: true });

const toMinutes = (value) => {
    const minutes = Number(value);
    return Number.isFinite(minutes) && minutes > 0 ? minutes : 0;
};

const cleanRules = (given) => {
    const rules = given || {}; // a missing or null setting means the defaults
    const full = Number(rules.fullDayMinutes) > 0 ? Number(rules.fullDayMinutes) : DEFAULT_RULES.fullDayMinutes;
    const half = Number(rules.halfDayMinutes) > 0 ? Number(rules.halfDayMinutes) : DEFAULT_RULES.halfDayMinutes;
    // A half day can never need more time than a full day
    const multiplier = Number(rules.overtimeMultiplier) >= 1 ? Number(rules.overtimeMultiplier) : DEFAULT_RULES.overtimeMultiplier;
    // Overtime is on unless the organization turned it off (a missing value means on)
    const overtimeEnabled = rules.overtimeEnabled === false ? false : DEFAULT_RULES.overtimeEnabled;
    return { fullDayMinutes: full, halfDayMinutes: Math.min(half, full), overtimeMultiplier: multiplier, overtimeEnabled };
};

// The part of a day that is paid for the worked minutes: 0 to 1 (pay follows the hours, 5 of 8 hours = 0.625)
const dayValue = (minutes, rules) => {
    const { fullDayMinutes } = cleanRules(rules);
    return Math.min(1, toMinutes(minutes) / fullDayMinutes);
};

const roundMoney = (amount) => Math.round(amount * 100) / 100;

// What one full day pays a person who has no monthly salary: the day rate that was saved (old data), or else
// the hourly rate x the hours of a full day (the Payroll Rules). 0 when no rate is set.
const dayRateOf = (employee, rules) => {
    const day = Number(employee && employee.dailyRate);
    if (day > 0) return day;
    const hour = Number(employee && employee.hourlyRate);
    return hour > 0 ? (hour * cleanRules(rules).fullDayMinutes) / 60 : 0;
};

// What a worked day is called: full, part of a day (HALF) or nothing (absent)
const workedStatus = (worked) => (worked >= 1 ? 'FULL' : worked > 0 ? 'HALF' : 'ABSENT');

/**
 * Value (0 to 1) and status of one day.
 * Status: FULL, HALF, ABSENT, LEAVE_PAID, LEAVE_UNPAID, HALF_LEAVE_PAID, HALF_LEAVE_UNPAID,
 *         HOLIDAY (paid), HOLIDAY_UNPAID, WEEKOFF
 */
const OVERRIDE_VALUE = { FULL: 1, HALF: 0.5, ABSENT: 0 };
const resolveDay = (day, rules) => {
    const worked = Object.prototype.hasOwnProperty.call(OVERRIDE_VALUE, day.override) ? OVERRIDE_VALUE[day.override] : dayValue(day.minutes, rules);
    if (day.holiday === 'PAID') return { value: 1, status: 'HOLIDAY' };
    if (day.holiday === 'UNPAID') return { value: worked, status: worked > 0 ? workedStatus(worked) : 'HOLIDAY_UNPAID' };
    if (day.leave) return { value: 1, status: 'LEAVE_PAID' };
    if (day.halfLeave) {
        const paid = day.halfLeave === 'PAID';
        return { value: (paid ? 0.5 : 0) + Math.min(0.5, worked), status: paid ? 'HALF_LEAVE_PAID' : 'HALF_LEAVE_UNPAID' };
    }
    if (day.unpaidLeave) return { value: worked, status: worked > 0 ? workedStatus(worked) : 'LEAVE_UNPAID' };
    if (day.working === false) return { value: worked, status: worked > 0 ? workedStatus(worked) : 'WEEKOFF' };
    return { value: worked, status: workedStatus(worked) };
};

/**
 * @param {Array<{date: string, minutes: number}>} days  one entry per calendar day
 * @param {number} dailyRate                              rupees per full day
 */
const calculateDayPay = (days = [], dailyRate = 0, rules) => {
    const rate = Number(dailyRate) > 0 ? Number(dailyRate) : 0;
    const perDay = days.map((day) => {
        const { value, status } = resolveDay(day, rules);
        const minutes = toMinutes(day.minutes);
        return {
            date: day.date,
            minutes,
            leave: !!day.leave,
            value,
            status,
            overtimeMinutes: cleanRules(rules).overtimeEnabled ? Math.max(0, minutes - cleanRules(rules).fullDayMinutes) : 0
        };
    });

    const count = (status) => perDay.filter(day => day.status === status).length;
    const fullDays = count('FULL');
    const halfDays = count('HALF');
    // Paid leave days (a half day leave counts 0.5), unpaid leave days, paid holidays
    const leaveDays = count('LEAVE_PAID') + count('HALF_LEAVE_PAID') * 0.5;
    const unpaidLeaveDays = count('LEAVE_UNPAID') + count('HALF_LEAVE_UNPAID') * 0.5;
    const holidayDays = count('HOLIDAY');
    const payableDays = perDay.reduce((sum, day) => sum + day.value, 0);

    // Overtime: minutes beyond a full day, paid by the hour
    const ruleSet = cleanRules(rules);
    const overtimeMinutes = perDay.reduce((sum, day) => sum + day.overtimeMinutes, 0);
    const hourlyRate = rate / (ruleSet.fullDayMinutes / 60);
    const overtimePay = roundMoney((overtimeMinutes / 60) * hourlyRate * ruleSet.overtimeMultiplier);

    return {
        dailyRate: rate,
        fullDays,
        halfDays,
        leaveDays,
        unpaidLeaveDays,
        holidayDays,
        payableDays,
        overtimeMinutes,
        overtimePay,
        totalPay: roundMoney(payableDays * rate + overtimePay),
        days: perDay,
        rules: cleanRules(rules)
    };
};

/**
 * Net minutes for every calendar day from startKey to endKey (both "YYYY-MM-DD", inclusive),
 * using the same break and overlap handling as the weekly timesheet.
 */
const dailyMinutesInRange = ({ attendance = [], manual = [], breaks = [], startKey, endKey, nowMs = Date.now(), offsetMinutes = 0, leaveDates, dayFlags }) => {
    const days = [];
    for (let monday = mondayOf(startKey); monday <= endKey; monday = addDays(monday, 7)) {
        for (const day of buildDailyBreakdown(attendance, manual, breaks, monday, nowMs, offsetMinutes)) {
            if (day.date >= startKey && day.date <= endKey) {
                days.push({
                    date: day.date,
                    minutes: day.minutes,
                    override: day.override,
                    leave: !!(leaveDates && leaveDates.has(day.date)),
                    ...(dayFlags && dayFlags.get(day.date))
                });
            }
        }
    }
    return days;
};

const WEEKDAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

// The organization's working weekdays as a Set of lower case names (missing means Monday to Friday)
const workingWeekdays = (workDays) => new Set(
    (workDays ? String(workDays).split(',') : ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'])
        .map(d => d.trim().toLowerCase())
        .filter(Boolean)
);

const isWorkingDay = (key, working) => working.has(WEEKDAY_NAMES[new Date(key + 'T00:00:00Z').getUTCDay()]);

/**
 * Is this day a working day of ONE person? Only one source decides each week:
 *   a day in a rostered week (offDays.rostered, from utils/rosterOff): working unless the roster left it without a shift
 *   any other day: the organization's working weekdays (and a plain Set of off days still counts as off)
 */
const isWorkingFor = (key, working, offDays) => {
    if (offDays && offDays.rostered && offDays.rostered.has(key)) return !offDays.has(key);
    return isWorkingDay(key, working) && !(offDays && offDays.has(key));
};

const keyOf = (value) => new Date(value).toISOString().slice(0, 10);

/**
 * The paid whole-day leave dates (Set of "YYYY-MM-DD") inside startKey..endKey.
 * Only APPROVED, paid, whole-day leave counts, and only on the organization's working days
 * (workDays like "Monday,Tuesday"; missing means Monday to Friday).
 * A leave with no isPaid value is an old one and stays paid.
 */
const leaveDateKeys = (leaves = [], startKey, endKey, workDays) => {
    const working = workingWeekdays(workDays);
    const keys = new Set();
    for (const leave of leaves) {
        if (!leave || leave.status !== 'APPROVED' || leave.isPaid === false || leave.halfDay) continue;
        const from = keyOf(leave.startDate);
        const to = keyOf(leave.endDate);
        for (let d = from < startKey ? startKey : from; d <= to && d <= endKey; d = addDays(d, 1)) {
            if (isWorkingDay(d, working)) keys.add(d);
        }
    }
    return keys;
};

/**
 * What is special about each day of startKey..endKey: Map "YYYY-MM-DD" -> flags for calculateDayPay.
 * Only days with something to say are in the map.
 *   leaves    TimeOff rows (only APPROVED count, only on working days)
 *   holidays  Holiday rows { date, isPaid } (only on working days: a holiday on a weekly off changes nothing)
 *   offDays   optional Set of days that are a weekly off for this person (from the roster, see utils/rosterOff)
 */
const buildDayFlags = ({ leaves = [], holidays = [], startKey, endKey, workDays, offDays }) => {
    const working = workingWeekdays(workDays);
    const isWorking = (key) => isWorkingFor(key, working, offDays);
    const flags = new Map();
    const at = (key) => {
        if (!flags.has(key)) flags.set(key, {});
        return flags.get(key);
    };

    for (let d = startKey; d <= endKey; d = addDays(d, 1)) {
        if (!isWorking(d)) at(d).working = false;
    }

    for (const leave of leaves) {
        if (!leave || leave.status !== 'APPROVED') continue;
        const from = keyOf(leave.startDate);
        const to = keyOf(leave.endDate);
        for (let d = from < startKey ? startKey : from; d <= to && d <= endKey; d = addDays(d, 1)) {
            if (!isWorking(d)) continue;
            const paid = leave.isPaid !== false;
            if (leave.halfDay) at(d).halfLeave = paid ? 'PAID' : 'UNPAID';
            else if (paid) at(d).leave = true;
            else at(d).unpaidLeave = true;
        }
    }

    for (const holiday of holidays) {
        if (!holiday) continue;
        const d = keyOf(holiday.date);
        if (d < startKey || d > endKey || !isWorking(d)) continue;
        at(d).holiday = holiday.isPaid === false ? 'UNPAID' : 'PAID';
    }

    return flags;
};

module.exports = { DEFAULT_RULES, cleanRules, dayRateOf, dayValue, resolveDay, calculateDayPay, dailyMinutesInRange, leaveDateKeys, buildDayFlags, workingWeekdays, isWorkingDay, isWorkingFor };
