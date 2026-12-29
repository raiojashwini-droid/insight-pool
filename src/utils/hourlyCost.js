const prisma = require('../config/db');
const { cleanRules } = require('./dayPay');
const { effectiveStructure } = require('./monthlyPay');
const { monthlyGrossOf, workingDaysInMonth } = require('./salaryCalc');

/**
 * What one hour of a person costs the company on a day ("YYYY-MM-DD"): the pay of one day / the hours of a full day.
 * Monthly paid people: a day is the monthly gross / the working days of that month (as in payroll).
 * null when no pay is set.
 */
const hourlyCostOf = async (organizationId, employeeId, dayKey) => {
    const [employee, org] = await Promise.all([
        prisma.employee.findUnique({ where: { id: employeeId }, select: { dailyRate: true, payRateType: true } }),
        prisma.organization.findUnique({ where: { id: organizationId }, select: { workDays: true, payrollSetting: { select: { fullDayMinutes: true } } } }),
    ]);
    let dayPay = employee?.dailyRate || 0;
    if (employee?.payRateType === 'MONTHLY') {
        const structures = await prisma.salaryStructure.findMany({
            where: { organizationId, employeeId, effectiveFrom: { lte: new Date(`${dayKey}T00:00:00Z`) } },
        });
        const structure = effectiveStructure(structures, dayKey);
        const days = workingDaysInMonth(dayKey.slice(0, 7), org?.workDays);
        if (structure) dayPay = days ? monthlyGrossOf(structure) / days : 0;
    }
    const cost = dayPay / (cleanRules(org?.payrollSetting).fullDayMinutes / 60);
    return cost > 0 ? Math.round(cost * 100) / 100 : null;
};

module.exports = { hourlyCostOf };
