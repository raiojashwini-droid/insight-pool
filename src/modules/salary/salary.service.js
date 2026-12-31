/**
 * Salary structures, payroll rules and the payslip preview. Admin only (the routes check the role).
 * Everything is scoped by organization. Salary is sensitive: nothing here is returned by other modules.
 */
const prisma = require('../../config/db');
const { notify } = require('../../utils/notify');
const { createAuditLog } = require('../../utils/audit.util');
const { getOrgCurrency } = require('../../utils/orgCurrency');
const { cleanRules, parseList, monthlyGrossOf, DEFAULT_RULES } = require('../../utils/salaryCalc');
const payrollService = require('../payroll/payroll.service');
const { rateOf } = require('../../utils/hourlyCost');

const fail = (message, statusCode) => {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
};

const todayKey = () => new Date().toISOString().slice(0, 10);
const lastDayOf = (month) => {
    const [y, m] = month.split('-').map(Number);
    return `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
};
const parseDetails = (text) => { try { return JSON.parse(text); } catch { return {}; } };
const shapeSlip = (row) => ({
    id: row.id, employeeId: row.employeeId, period: row.period, currency: row.currency, status: row.status,
    payableDays: row.payableDays, workingDays: row.workingDays,
    grossEarned: row.grossEarned, totalDeductions: row.totalDeductions, netPay: row.netPay,
    finalizedByName: row.finalizedByName || null, finalizedAt: row.createdAt
});
const findSlip = (organizationId, employeeId, period) => prisma.payslip.findFirst({ where: { organizationId, employeeId, period } });
// The payroll record of one person for one calendar month (the payroll service is the one place that calculates pay)
const recordFor = async (organizationId, employeeId, month) => {
    const [y, m] = month.split('-').map(Number);
    const records = await payrollService.getPayrollRecords(organizationId, new Date(y, m - 1, 1), new Date(y, m, 0), { userId: employeeId }, { role: 'ADMIN' });
    return records[0] || null;
};

const keyOf = (value) => new Date(value).toISOString().slice(0, 10);
const toDate = (key) => new Date(`${key}T00:00:00Z`);

const shapeStructure = (row) => ({
    id: row.id,
    effectiveFrom: keyOf(row.effectiveFrom),
    basic: row.basic,
    hra: row.hra,
    conveyance: row.conveyance,
    medical: row.medical,
    specialAllowance: row.specialAllowance,
    customEarnings: parseList(row.customEarnings),
    pfAuto: row.pfAuto,
    pfEmployee: row.pfEmployee,
    esicAuto: row.esicAuto,
    esicEmployee: row.esicEmployee,
    professionalTax: row.professionalTax,
    tds: row.tds,
    customDeductions: parseList(row.customDeductions),
    monthlyGross: monthlyGrossOf(row),
    createdByName: row.createdByName || null,
    createdAt: row.createdAt
});

// Only a salaried person (employee or manager) has a salary structure
const findPerson = async (organizationId, employeeId) => {
    const person = await prisma.employee.findFirst({
        where: { id: employeeId, organizationId },
        select: { id: true, fullName: true, role: true, payRateType: true, dailyRate: true, hourlyRate: true, status: true }
    });
    if (!person) throw fail('Employee not found', 404);
    if (person.role === 'ADMIN') throw fail('Salary is set for employees and managers only', 400);
    return person;
};

const salaryService = {
    // ---- payroll rules ----
    getRules: async (organizationId) => {
        let row = null;
        try {
            row = await prisma.payrollSetting.findUnique({ where: { organizationId } });
        } catch {
            row = null; // table not created yet: the defaults apply
        }
        return { ...cleanRules(row || {}), isDefault: !row, defaults: DEFAULT_RULES };
    },

    saveRules: async (organizationId, data, admin) => {
        const row = await prisma.payrollSetting.upsert({
            where: { organizationId },
            create: { organizationId, ...data, updatedById: admin.id || null, updatedByName: admin.name || null },
            update: { ...data, updatedById: admin.id || null, updatedByName: admin.name || null }
        });
        await createAuditLog({
            organizationId, userId: admin.id, action: 'Payroll rules updated', status: 'Success',
            metadata: { changed: Object.keys(data) }
        });
        return { ...cleanRules(row), isDefault: false, defaults: DEFAULT_RULES };
    },

    // ---- salary structure of one person ----
    getEmployeeSalary: async (organizationId, employeeId) => {
        const person = await findPerson(organizationId, employeeId);
        const rows = await prisma.salaryStructure.findMany({
            where: { organizationId, employeeId },
            orderBy: { effectiveFrom: 'desc' }
        });
        const history = rows.map(shapeStructure);
        const today = new Date().toISOString().slice(0, 10);
        // The structure in force today: the latest one that has started
        const current = history.find(h => h.effectiveFrom <= today) || null;
        return {
            employee: { id: person.id, fullName: person.fullName, role: person.role },
            payRateType: person.payRateType || 'DAILY',
            dailyRate: person.dailyRate,
            hourlyRate: person.hourlyRate,
            currency: await getOrgCurrency(organizationId),
            // The pay of one day and one hour this month (the roster decides a rostered week, the organization the other weeks)
            currentRate: await rateOf(organizationId, employeeId, today),
            current,
            upcoming: history.filter(h => h.effectiveFrom > today),
            history
        };
    },

    // A new version from a date (or the same date again: it is replaced). Saving makes the person monthly paid.
    saveStructure: async (organizationId, employeeId, data, admin) => {
        const person = await findPerson(organizationId, employeeId);
        const effectiveFrom = toDate(data.effectiveFrom);

        const before = await prisma.salaryStructure.findFirst({
            where: { organizationId, employeeId, effectiveFrom: { lte: new Date() } },
            orderBy: { effectiveFrom: 'desc' }
        });

        const fields = {
            basic: data.basic, hra: data.hra, conveyance: data.conveyance, medical: data.medical, specialAllowance: data.specialAllowance,
            customEarnings: JSON.stringify(data.customEarnings || []),
            pfAuto: data.pfAuto, pfEmployee: data.pfEmployee,
            esicAuto: data.esicAuto, esicEmployee: data.esicEmployee,
            professionalTax: data.professionalTax, tds: data.tds,
            customDeductions: JSON.stringify(data.customDeductions || []),
            createdById: admin.id || null, createdByName: admin.name || null
        };

        const same = await prisma.salaryStructure.findFirst({ where: { organizationId, employeeId, effectiveFrom } });
        const saved = same
            ? await prisma.salaryStructure.update({ where: { id: same.id }, data: fields })
            : await prisma.salaryStructure.create({ data: { organizationId, employeeId, effectiveFrom, ...fields } });

        if (person.payRateType !== 'MONTHLY') {
            await prisma.employee.update({ where: { id: employeeId }, data: { payRateType: 'MONTHLY' } });
        }

        await createAuditLog({
            organizationId, userId: admin.id, action: 'Salary structure changed', status: 'Success',
            metadata: {
                employeeId, employee: person.fullName, effectiveFrom: data.effectiveFrom,
                monthlyGrossBefore: before ? monthlyGrossOf(before) : null, monthlyGrossAfter: monthlyGrossOf(saved)
            }
        });
        await notify(organizationId, {
            title: 'Salary structure updated',
            description: `Your salary structure was updated, effective ${data.effectiveFrom}.`,
            type: 'info',
            link: '/my-payslip',
            targetUserId: employeeId,
            metadata: { event: 'salary-changed', employeeId, effectiveFrom: data.effectiveFrom }
        });
        return shapeStructure(saved);
    },

    // Daily rate or monthly salary. Monthly needs a structure first.
    setMode: async (organizationId, employeeId, payRateType, admin) => {
        const person = await findPerson(organizationId, employeeId);
        if (payRateType === 'MONTHLY') {
            const count = await prisma.salaryStructure.count({ where: { organizationId, employeeId } });
            if (!count) throw fail('Add a salary structure first', 400);
        }
        await prisma.employee.update({ where: { id: employeeId }, data: { payRateType } });
        await createAuditLog({
            organizationId, userId: admin.id, action: 'Pay type changed', status: 'Success',
            metadata: { employeeId, employee: person.fullName, payRateType }
        });
        return { id: employeeId, payRateType };
    },

    // ---- payslip of one month ----
    // One calculation for every screen: the Payroll records (so the preview, the Payroll page and the saved payslip agree)
    previewPayslip: async (organizationId, employeeId, month) => {
        const person = await findPerson(organizationId, employeeId); // a person who left (deactivated) still has a last payslip
        const record = await recordFor(organizationId, employeeId, month);
        if (!record) throw fail('No payroll data for this employee', 404);
        if (record.payType !== 'MONTHLY') throw fail('This person is paid by a daily rate. Add a monthly salary first.', 400);
        return {
            employee: { id: person.id, fullName: person.fullName, role: person.role, status: person.status },
            month,
            monthComplete: lastDayOf(month) < todayKey(),
            attendanceLocked: (await require('../attendance/attendanceLock.service').personState(organizationId, month, employeeId)) === 'LOCKED',
            record,
            finalized: await findSlip(organizationId, employeeId, month).then(row => !!row)
        };
    },

    // Freeze the payslip of a finished month. The saved copy never changes with later salary or rule changes.
    finalizePayslip: async (organizationId, employeeId, month, admin) => {
        const person = await findPerson(organizationId, employeeId);
        if (lastDayOf(month) >= todayKey()) throw fail('The month is not over yet. Finalize it after its last day.', 400);
        if (await findSlip(organizationId, employeeId, month)) throw fail('This payslip is already finalized. Reopen it to change it.', 409);
        const lockState = await require('../attendance/attendanceLock.service').personState(organizationId, month, employeeId);
        if (lockState === 'OPEN' || lockState === 'NOT_IN_LOCK') {
            throw fail('Lock the attendance of this person first (Time & Attendance > Monthly Attendance > the lock icon in their row, or Lock month).', 409);
        }
        if (lockState === 'REOPENED') {
            throw fail('This person\'s attendance is open for a correction. Lock the person again first.', 409);
        }

        const record = await recordFor(organizationId, employeeId, month);
        if (!record || record.payType !== 'MONTHLY') throw fail('There is no monthly salary for this person in this month', 400);

        const currency = await getOrgCurrency(organizationId);
        const details = {
            employee: { id: person.id, fullName: person.fullName, role: person.role },
            orgName: record.orgName, team: record.team, period: month, currency,
            particulars: record.particulars, employer: record.employerContribution, warnings: record.warnings,
            counts: {
                fullDays: record.fullDays, halfDays: record.halfDays, leaveDays: record.leaveDays, unpaidLeaveDays: record.unpaidLeaveDays,
                holidayDays: record.holidayDays, overtimeHours: record.overtimeHours, totalHours: record.totalHours
            },
            dailyRate: record.dailyRate
        };
        const row = await prisma.payslip.create({
            data: {
                organizationId, employeeId, period: month, currency,
                payableDays: record.payableDays, workingDays: record.workingDays,
                grossEarned: record.grossPay, totalDeductions: record.deductions, netPay: record.netPay,
                details: JSON.stringify(details), status: 'FINALIZED',
                finalizedById: admin.id || null, finalizedByName: admin.name || null
            }
        });
        await createAuditLog({
            organizationId, userId: admin.id, action: 'Payslip finalized', status: 'Success',
            metadata: { employeeId, employee: person.fullName, period: month, netPay: record.netPay }
        });
        await notify(organizationId, {
            title: `Payslip ready for ${month}`,
            description: 'Your payslip is finalized. You can view it in My Payslip.',
            type: 'success',
            link: '/my-payslip',
            targetUserId: employeeId,
            metadata: { event: 'payslip-finalized', employeeId, period: month }
        });
        return shapeSlip(row);
    },

    // Finalize the whole month for everyone paid monthly, one person at a time with the same checks as finalizePayslip.
    // A person who cannot be finalized (attendance not locked, already finalized, no salary) is skipped with the reason;
    // the others still go through.
    finalizeAll: async (organizationId, month, admin) => {
        if (lastDayOf(month) >= todayKey()) throw fail('The month is not over yet. Finalize it after its last day.', 400);
        const people = await prisma.employee.findMany({
            where: { organizationId, role: { in: ['EMPLOYEE', 'MANAGER'] }, payRateType: 'MONTHLY' },
            select: { id: true, fullName: true },
            orderBy: { fullName: 'asc' }
        });
        const finalized = [];
        const skipped = [];
        for (const person of people) {
            try {
                const slip = await salaryService.finalizePayslip(organizationId, person.id, month, admin);
                finalized.push({ employeeId: person.id, name: person.fullName, netPay: slip.netPay });
            } catch (err) {
                skipped.push({
                    employeeId: person.id,
                    name: person.fullName,
                    reason: err.statusCode ? err.message : 'Could not be finalized. Try this person alone.',
                    alreadyFinalized: err.statusCode === 409 && /already finalized/.test(err.message)
                });
            }
        }
        await createAuditLog({
            organizationId, userId: admin.id, action: 'Payslips finalized for everyone', status: 'Success',
            metadata: { period: month, finalized: finalized.length, skipped: skipped.length }
        });
        return { month, total: people.length, finalized, skipped };
    },

    // Admin only: take a finalized payslip back so it can be corrected and finalized again
    reopenPayslip: async (organizationId, employeeId, month, admin, reason) => {
        const person = await findPerson(organizationId, employeeId);
        const slip = await findSlip(organizationId, employeeId, month);
        if (!slip) throw fail('This payslip is not finalized', 404);
        await prisma.payslip.delete({ where: { id: slip.id } });
        await createAuditLog({
            organizationId, userId: admin.id, action: 'Payslip reopened', status: 'Success',
            metadata: { employeeId, employee: person.fullName, period: month, previousNetPay: slip.netPay, reason: reason || null }
        });
        return { employeeId, period: month, reopened: true };
    },

    // Finalized payslips of a month for the people the requester may see (admin everyone, manager their team)
    listPayslips: async (organizationId, month, requester) => {
        const scope = await payrollService.scopeEmployeeWhere(organizationId, requester, {});
        const people = await prisma.employee.findMany({ where: scope, select: { id: true, fullName: true, role: true } });
        const rows = await prisma.payslip.findMany({
            where: { organizationId, period: month, employeeId: { in: people.map(p => p.id) } }
        });
        const byId = new Map(people.map(p => [p.id, p]));
        return rows.map(r => ({ ...shapeSlip(r), employeeName: (byId.get(r.employeeId) || {}).fullName || null }));
    },

    // One finalized payslip: the person themselves or an admin
    getPayslip: async (organizationId, employeeId, month, requester) => {
        const isSelf = requester.employeeId && requester.employeeId === employeeId;
        if (!isSelf && requester.role !== 'ADMIN') throw fail('Not allowed', 403);
        const slip = await findSlip(organizationId, employeeId, month);
        if (!slip) throw fail('No finalized payslip for this month', 404);
        return { ...shapeSlip(slip), details: parseDetails(slip.details) };
    },

    // The months a person has a finalized payslip (newest first)
    listMyPayslips: async (organizationId, employeeId) => {
        const rows = await prisma.payslip.findMany({ where: { organizationId, employeeId }, orderBy: { period: 'desc' } });
        return rows.map(shapeSlip);
    }
};

module.exports = salaryService;
