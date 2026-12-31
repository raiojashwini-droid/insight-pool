/**
 * Time & Cost (admin only): approved project time, what it bills and what it costs.
 *
 *   Tracked hours  = approved minutes / 60
 *   Billable value = billable hours x the Bill Rate of the project (per hour)
 *   Labour cost    = hours x the hourly cost of the person
 *   Gross profit   = Billable value - Labour cost
 *   Phase used     = hours of the phase / planned hours of the phase
 *   Budget used    = labour cost of the project / cost budget of the project
 *
 * Only APPROVED time counts. Time that waits for approval is shown apart. The totals follow the chosen dates;
 * "Phase used" and "Budget used" compare the planned hours and the budget with ALL approved time up to the end date.
 * Hourly cost of a person: daily rate (or monthly gross / working days of the month) / hours of a full day.
 */
const prisma = require('../../config/db');
const { tzOffsetMinutes } = require('../../utils/orgTime');
const { cleanRules, dayRateOf } = require('../../utils/dayPay');
const { effectiveStructure } = require('../../utils/monthlyPay');
const { workingDaysInMonth, monthlyGrossOf } = require('../../utils/salaryCalc');
const { loadRosterOffDays } = require('../../utils/rosterOff');

const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const keyOf = (value) => new Date(value).toISOString().slice(0, 10);
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const minutesOf = (seconds) => Math.round((Number(seconds) || 0) / 60);
const hoursOf = (minutes) => round2(minutes / 60);
const lastDayOf = (month) => {
    const [y, m] = month.split('-').map(Number);
    return `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
};
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The dates of a request: given, or this month so far in the organization time zone */
const rangeOf = async (organizationId, { from, to } = {}) => {
    const org = await prisma.organization.findUnique({
        where: { id: organizationId },
        select: { timeZone: true, currency: true, workDays: true, payrollSetting: true },
    });
    if (!org) throw fail('Organization not found', 404);
    const today = keyOf(Date.now() + tzOffsetMinutes(org.timeZone) * 60000);
    const start = from || `${today.slice(0, 7)}-01`;
    const end = to || today;
    if (!DATE.test(start) || !DATE.test(end) || Number.isNaN(Date.parse(start)) || Number.isNaN(Date.parse(end))) throw fail('Dates must be YYYY-MM-DD');
    if (start > end) throw fail('The start date is after the end date');
    if (Date.parse(end) - Date.parse(start) > 366 * 86400000) throw fail('Choose at most one year');
    return { org, from: start, to: end };
};

/**
 * Everything the report needs, calculated once. `entries` are the approved rows up to the end date,
 * each with its minutes and cost; `inRange` marks the rows inside the chosen dates.
 */
const load = async (organizationId, range, projectId) => {
    const { org, from, to } = range;
    const rows = await prisma.projectTimeEntry.findMany({
        where: {
            organizationId, status: 'APPROVED', date: { lte: new Date(`${to}T00:00:00Z`) },
            projectId: projectId || { not: null },
        },
        select: { employeeId: true, projectId: true, phaseId: true, date: true, duration: true, billable: true },
    });
    const waiting = await prisma.projectTimeEntry.findMany({
        where: {
            organizationId, status: { in: ['SUBMITTED', 'DRAFT'] }, projectId: projectId || { not: null },
            date: { gte: new Date(`${from}T00:00:00Z`), lte: new Date(`${to}T00:00:00Z`) },
        },
        select: { duration: true, status: true },
    });

    const personIds = [...new Set(rows.map((r) => r.employeeId))];
    const people = personIds.length ? await prisma.employee.findMany({
        where: { organizationId, id: { in: personIds } },
        select: { id: true, fullName: true, dailyRate: true, hourlyRate: true, payRateType: true, salaryStructures: true },
    }) : [];
    const personOf = new Map(people.map((p) => [p.id, p]));
    const fullDayHours = cleanRules(org.payrollSetting).fullDayMinutes / 60;

    // Weekly offs from the roster of everyone with time, from their first time entry to the end date
    let offBy = new Map();
    if (people.length) {
        const first = rows.reduce((min, r) => { const k = keyOf(r.date); return !min || k < min ? k : min; }, null);
        const lastDay = new Date(Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5, 7)), 0)).getUTCDate();
        offBy = await loadRosterOffDays(organizationId, people.map((p) => p.id), `${first.slice(0, 7)}-01`, `${to.slice(0, 7)}-${String(lastDay).padStart(2, '0')}`);
    }

    // Hourly cost of a person in a month (cached)
    const costCache = new Map();
    const hourlyCost = (person, month) => {
        const cacheKey = `${person.id}|${month}`;
        if (costCache.has(cacheKey)) return costCache.get(cacheKey);
        let perDay = dayRateOf(person, org.payrollSetting);
        if (person.payRateType === 'MONTHLY') {
            const structure = effectiveStructure(person.salaryStructures || [], lastDayOf(month));
            if (structure) {
                // The weekly offs of this person: the roster decides a rostered week, the organization the other weeks (as in payroll)
                const days = workingDaysInMonth(month, org.workDays, offBy.get(person.id));
                perDay = days > 0 ? monthlyGrossOf(structure) / days : 0;
            }
        }
        const cost = perDay / fullDayHours;
        costCache.set(cacheKey, cost);
        return cost;
    };

    const noRate = new Map();
    const entries = rows.map((row) => {
        const person = personOf.get(row.employeeId);
        const date = keyOf(row.date);
        const minutes = minutesOf(row.duration);
        const perHour = person ? hourlyCost(person, date.slice(0, 7)) : 0;
        if (person && perHour === 0 && minutes > 0) noRate.set(person.id, person.fullName);
        return {
            employeeId: row.employeeId, projectId: row.projectId, phaseId: row.phaseId, date,
            minutes, billable: !!row.billable, cost: (minutes / 60) * perHour, inRange: date >= from,
        };
    });
    // Time not yet counted: submitted (waits for approval) and draft (not even submitted)
    const waitingMinutes = waiting.filter((r) => r.status === 'SUBMITTED').reduce((sum, r) => sum + minutesOf(r.duration), 0);
    const draftMinutes = waiting.filter((r) => r.status === 'DRAFT').reduce((sum, r) => sum + minutesOf(r.duration), 0);
    return { org, entries, personOf, noRate: [...noRate.values()].sort(), waitingMinutes, draftMinutes };
};

const emptyTotals = () => ({ trackedMinutes: 0, billableMinutes: 0, billableValue: 0, labourCost: 0 });

/** Add one entry to a totals object */
const add = (totals, entry, billRate) => {
    totals.trackedMinutes += entry.minutes;
    if (entry.billable) {
        totals.billableMinutes += entry.minutes;
        totals.billableValue += (entry.minutes / 60) * billRate;
    }
    totals.labourCost += entry.cost;
};

/** Round and add the profit */
const finish = (totals) => ({
    trackedHours: hoursOf(totals.trackedMinutes),
    billableHours: hoursOf(totals.billableMinutes),
    billableValue: round2(totals.billableValue),
    labourCost: round2(totals.labourCost),
    grossProfit: round2(totals.billableValue - totals.labourCost),
});

const pct = (part, whole) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : null);

/** Every project with approved time in the dates, and the totals */
const summary = async (organizationId, query = {}) => {
    const range = await rangeOf(organizationId, query);
    const { org, entries, noRate, waitingMinutes, draftMinutes } = await load(organizationId, range);
    const projectIds = [...new Set(entries.map((e) => e.projectId))];
    const projects = projectIds.length ? await prisma.project.findMany({
        where: { organizationId, id: { in: projectIds } },
        select: { id: true, name: true, billableRate: true, budget: true, status: true },
    }) : [];
    const phases = projectIds.length ? await prisma.phase.findMany({
        where: { organizationId, projectId: { in: projectIds } },
        select: { projectId: true, plannedHours: true },
    }) : [];

    const rows = [];
    const total = emptyTotals();
    for (const project of projects) {
        const mine = entries.filter((e) => e.projectId === project.id);
        const inRange = mine.filter((e) => e.inRange);
        if (!inRange.length) continue; // only projects that have approved time in the dates
        const t = emptyTotals();
        for (const e of inRange) { add(t, e, project.billableRate || 0); add(total, e, project.billableRate || 0); }
        const allCost = mine.reduce((sum, e) => sum + e.cost, 0);
        const planned = phases.filter((p) => p.projectId === project.id).reduce((sum, p) => sum + (Number(p.plannedHours) || 0), 0);
        const allHours = mine.reduce((sum, e) => sum + e.minutes, 0) / 60;
        rows.push({
            projectId: project.id, name: project.name, status: project.status,
            billRate: project.billableRate || 0, costBudget: project.budget || 0,
            ...finish(t),
            plannedHours: round2(planned),
            hoursUsedPct: pct(allHours, planned), // all approved time against the planned hours of its phases
            budgetUsedPct: pct(allCost, project.budget || 0), // all labour cost against the cost budget
        });
    }
    rows.sort((a, b) => b.trackedHours - a.trackedHours || a.name.localeCompare(b.name));
    return {
        from: range.from, to: range.to, currency: org.currency || 'INR',
        totals: finish(total), projects: rows,
        waitingApprovalHours: hoursOf(waitingMinutes),
        draftHours: hoursOf(draftMinutes),
        peopleWithoutRate: noRate,
    };
};

/** One project: its phases and its people */
const project = async (organizationId, projectId, query = {}) => {
    if (!projectId) throw fail('Choose a project');
    const range = await rangeOf(organizationId, query);
    const found = await prisma.project.findFirst({
        where: { id: projectId, organizationId },
        select: { id: true, name: true, billableRate: true, budget: true },
    });
    if (!found) throw fail('Project not found', 404);
    const { org, entries, personOf, noRate, waitingMinutes, draftMinutes } = await load(organizationId, range, projectId);
    const phases = await prisma.phase.findMany({
        where: { organizationId, projectId },
        select: { id: true, name: true, plannedHours: true, sortOrder: true },
        orderBy: { sortOrder: 'asc' },
    });
    const rate = found.billableRate || 0;

    const phaseRows = phases.map((ph) => {
        const mine = entries.filter((e) => e.phaseId === ph.id);
        const t = emptyTotals();
        for (const e of mine.filter((x) => x.inRange)) add(t, e, rate);
        const allHours = mine.reduce((sum, e) => sum + e.minutes, 0) / 60;
        const planned = Number(ph.plannedHours) || 0;
        return { phaseId: ph.id, name: ph.name, plannedHours: round2(planned), ...finish(t), usedPct: pct(allHours, planned) };
    });
    const noPhase = entries.filter((e) => !e.phaseId);
    if (noPhase.some((e) => e.inRange)) {
        const t = emptyTotals();
        for (const e of noPhase.filter((x) => x.inRange)) add(t, e, rate);
        phaseRows.push({ phaseId: null, name: 'No phase', plannedHours: 0, ...finish(t), usedPct: null });
    }

    const byPerson = new Map();
    for (const e of entries.filter((x) => x.inRange)) {
        const t = byPerson.get(e.employeeId) || emptyTotals();
        add(t, e, rate);
        byPerson.set(e.employeeId, t);
    }
    const peopleRows = [...byPerson.entries()]
        .map(([id, t]) => ({ employeeId: id, name: (personOf.get(id) || {}).fullName || 'Unknown', ...finish(t) }))
        .sort((a, b) => b.trackedHours - a.trackedHours || a.name.localeCompare(b.name));

    const all = emptyTotals();
    for (const e of entries.filter((x) => x.inRange)) add(all, e, rate);
    const allCost = entries.reduce((sum, e) => sum + e.cost, 0);
    return {
        from: range.from, to: range.to, currency: org.currency || 'INR',
        project: { id: found.id, name: found.name, billRate: rate, costBudget: found.budget || 0, budgetUsedPct: pct(allCost, found.budget || 0) },
        totals: finish(all), phases: phaseRows, people: peopleRows,
        waitingApprovalHours: hoursOf(waitingMinutes), draftHours: hoursOf(draftMinutes), peopleWithoutRate: noRate,
    };
};

// A cell that starts with = + - @ could run as a formula in a spreadsheet: keep it as text
const cell = (value) => {
    let text = value === null || value === undefined ? '' : String(value);
    if (/^[=+\-@\t\r]/.test(text) && Number.isNaN(Number(text))) text = `'${text}`;
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};
const line = (cells) => cells.map(cell).join(',');

/** CSV of the summary; with a projectId, of that project's phases and people */
const exportCsv = async (organizationId, query = {}) => {
    const money = (n) => (Number(n) || 0).toFixed(2);
    if (query.projectId) {
        const d = await project(organizationId, query.projectId, query);
        const out = [
            line(['Project', d.project.name, 'From', d.from, 'To', d.to, 'Currency', d.currency]),
            '', line(['Phase', 'Planned hours', 'Tracked hours', 'Billable hours', `Billable value (${d.currency})`, `Labour cost (${d.currency})`, `Gross profit (${d.currency})`, 'Phase used %']),
            ...d.phases.map((p) => line([p.name, p.plannedHours, p.trackedHours, p.billableHours, money(p.billableValue), money(p.labourCost), money(p.grossProfit), p.usedPct ?? ''])),
            '', line(['Person', 'Tracked hours', 'Billable hours', `Billable value (${d.currency})`, `Labour cost (${d.currency})`, `Gross profit (${d.currency})`]),
            ...d.people.map((p) => line([p.name, p.trackedHours, p.billableHours, money(p.billableValue), money(p.labourCost), money(p.grossProfit)])),
        ];
        return { name: `time-cost-${d.project.name.replace(/[^A-Za-z0-9]+/g, '-').slice(0, 40)}-${d.from}-${d.to}.csv`, text: out.join('\r\n') };
    }
    const d = await summary(organizationId, query);
    const out = [
        line(['Time & Cost', 'From', d.from, 'To', d.to, 'Currency', d.currency]),
        '', line(['Project', 'Tracked hours', 'Billable hours', 'Bill rate (per hour)', `Billable value (${d.currency})`, `Labour cost (${d.currency})`, `Gross profit (${d.currency})`, 'Planned hours', 'Hours used %', `Cost budget (${d.currency})`, 'Budget used %']),
        ...d.projects.map((p) => line([p.name, p.trackedHours, p.billableHours, money(p.billRate), money(p.billableValue), money(p.labourCost), money(p.grossProfit), p.plannedHours, p.hoursUsedPct ?? '', money(p.costBudget), p.budgetUsedPct ?? ''])),
        line(['Total', d.totals.trackedHours, d.totals.billableHours, '', money(d.totals.billableValue), money(d.totals.labourCost), money(d.totals.grossProfit)]),
    ];
    return { name: `time-cost-${d.from}-${d.to}.csv`, text: out.join('\r\n') };
};

module.exports = { summary, project, exportCsv };
