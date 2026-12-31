const prisma = require('../config/db');
const { cleanRules, dayRateOf } = require('./dayPay');
const { effectiveStructure } = require('./monthlyPay');
const { monthlyGrossOf, workingDaysInMonth } = require('./salaryCalc');
const { loadRosterOffDays } = require('./rosterOff');

const round2 = (value) => Math.round(value * 100) / 100;
const lastDayOfMonth = (month) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();

/**
 * What a person is paid in the month of a day ("YYYY-MM-DD"): the pay of one day and of one hour.
 *   one day  = the pay of one day / the working days of the month (monthly paid people: the monthly gross / the working days
 *              of THEIR month: the roster decides a rostered week, the organization the other weeks, as in payroll)
 *   one hour = one day / the hours of a full day (Payroll Rules)
 * Returns { month, workingDays (monthly paid only), perDay, perHour }; perHour is 0 when no pay is set.
 */
const rateOf = async (organizationId, employeeId, dayKey) => {
    const [employee, org] = await Promise.all([
        prisma.employee.findUnique({ where: { id: employeeId }, select: { dailyRate: true, hourlyRate: true, payRateType: true } }),
        prisma.organization.findUnique({ where: { id: organizationId }, select: { workDays: true, payrollSetting: { select: { fullDayMinutes: true } } } }),
    ]);
    const month = dayKey.slice(0, 7);
    let perDay = dayRateOf(employee, org?.payrollSetting);
    let workingDays = null;
    if (employee?.payRateType === 'MONTHLY') {
        const structures = await prisma.salaryStructure.findMany({
            where: { organizationId, employeeId, effectiveFrom: { lte: new Date(`${dayKey}T00:00:00Z`) } },
        });
        const structure = effectiveStructure(structures, dayKey);
        if (structure) {
            const offDays = (await loadRosterOffDays(organizationId, [employeeId], `${month}-01`, `${month}-${String(lastDayOfMonth(month)).padStart(2, '0')}`)).get(employeeId);
            workingDays = workingDaysInMonth(month, org?.workDays, offDays);
            perDay = workingDays ? monthlyGrossOf(structure) / workingDays : 0;
        }
    }
    const hours = cleanRules(org?.payrollSetting).fullDayMinutes / 60;
    return { month, workingDays, days: workingDays, hours, perDay: round2(perDay), perHour: round2(perDay / hours) };
};

/** What one hour of a person costs the company on a day; null when no pay is set. */
const hourlyCostOf = async (organizationId, employeeId, dayKey) => {
    const { perHour } = await rateOf(organizationId, employeeId, dayKey);
    return perHour > 0 ? perHour : null;
};

module.exports = { hourlyCostOf, rateOf };
