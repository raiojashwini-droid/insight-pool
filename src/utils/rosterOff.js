/**
 * Weekly offs from the roster.
 *
 * The roster has no "off" record: a day with no shift is the day off. So for an employee:
 *   - a week (Monday to Sunday) with at least one shift is rostered: every day of it without a shift is a weekly off
 *   - a week with no shift at all is not rostered: nothing is off, the organization's workdays apply as before
 * A day with a company holiday or an approved leave is never taken as an off day (the roster leaves such
 * days empty on purpose, and they must keep their holiday / leave pay).
 *
 * The result goes to buildDayFlags (offDays) and workingDaysInMonth (offDays), so Monthly Attendance,
 * Payroll, Timesheets and Attendance Correction all see the same weekly offs.
 */
const prisma = require('../config/db');
const { mondayOf, addDays } = require('./timesheetCalc');
const { loadHolidays } = require('./holidays');

const keyOf = (value) => new Date(value).toISOString().slice(0, 10);
const utc = (key) => new Date(`${key}T00:00:00Z`);

/**
 * Pure part. shifts: [{ employeeId, date }], leaves: [{ employeeId, startDate, endDate }] (approved),
 * holidayKeys: Set of "YYYY-MM-DD". Returns Map employeeId -> Set of off day keys inside startKey..endKey.
 */
const computeRosterOffDays = ({ shifts = [], leaves = [], holidayKeys = new Set(), employeeIds = [], startKey, endKey }) => {
    const shiftDays = new Map(); // employeeId -> Set of days with a shift
    const rosteredWeeks = new Set(); // "employeeId|monday"
    for (const s of shifts) {
        const key = keyOf(s.date);
        if (!shiftDays.has(s.employeeId)) shiftDays.set(s.employeeId, new Set());
        shiftDays.get(s.employeeId).add(key);
        rosteredWeeks.add(`${s.employeeId}|${mondayOf(key)}`);
    }
    const onLeave = (employeeId, key) => leaves.some(l => l.employeeId === employeeId && keyOf(l.startDate) <= key && keyOf(l.endDate) >= key);

    const result = new Map();
    for (const employeeId of employeeIds) {
        const off = new Set();
        for (let monday = mondayOf(startKey); monday <= endKey; monday = addDays(monday, 7)) {
            if (!rosteredWeeks.has(`${employeeId}|${monday}`)) continue;
            for (let i = 0; i < 7; i++) {
                const day = addDays(monday, i);
                if (day < startKey || day > endKey) continue;
                if (shiftDays.get(employeeId).has(day) || holidayKeys.has(day) || onLeave(employeeId, day)) continue;
                off.add(day);
            }
        }
        if (off.size) result.set(employeeId, off);
    }
    return result;
};

let warned = false;

/**
 * Loads what is needed and returns Map employeeId -> Set of off days (people with no off days are not in the map).
 * If the shifts table cannot be read, there are simply no roster offs (the organization's workdays apply) and one warning is logged.
 */
const loadRosterOffDays = async (organizationId, employeeIds = [], startKey, endKey) => {
    if (!employeeIds.length || !prisma.shift) return new Map();
    const weekFrom = mondayOf(startKey);
    const weekTo = addDays(mondayOf(endKey), 6);
    try {
        const [shifts, holidays, leaves] = await Promise.all([
            prisma.shift.findMany({
                where: { organizationId, employeeId: { in: employeeIds }, date: { gte: utc(weekFrom), lte: utc(weekTo) } },
                select: { employeeId: true, date: true }
            }),
            loadHolidays(organizationId, utc(weekFrom), utc(weekTo)),
            prisma.timeOff.findMany({
                where: { organizationId, employeeId: { in: employeeIds }, status: 'APPROVED', startDate: { lte: utc(weekTo) }, endDate: { gte: utc(weekFrom) } },
                select: { employeeId: true, startDate: true, endDate: true }
            })
        ]);
        return computeRosterOffDays({
            shifts, leaves, employeeIds, startKey, endKey,
            holidayKeys: new Set(holidays.map(h => keyOf(h.date)))
        });
    } catch (err) {
        if (!warned) { warned = true; console.warn('[RosterOff] Could not read the roster, using the organization workdays:', err.code || 'error'); }
        return new Map();
    }
};

module.exports = { computeRosterOffDays, loadRosterOffDays };
