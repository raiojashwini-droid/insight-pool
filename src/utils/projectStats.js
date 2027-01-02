const prisma = require('../config/db');

/**
 * Approved time, phase and budget figures of projects. Every screen, report and assistant answer takes them from here.
 *   approved      hours an admin approved (the "tracked hours" of the client)
 *   billable      the approved hours the client pays for
 *   pending       hours the employee submitted and an admin has not reviewed yet
 *   draft         hours the employee has not submitted (also approved time that an admin reopened)
 *   rejected      hours an admin rejected and the employee has not submitted again
 *   phase used    approved hours of the phase / its planned hours
 *   labour cost   approved hours x the hourly cost of the person, saved at approval
 *   budget used   labour cost / budget of the project
 */
const percent = (part, whole) => (whole > 0 ? Math.round((part / whole) * 100) : null);
const newCount = () => ({ approvedSeconds: 0, billableSeconds: 0, pendingSeconds: 0, draftSeconds: 0, rejectedSeconds: 0 });
const NOT_APPROVED = { SUBMITTED: 'pendingSeconds', DRAFT: 'draftSeconds', REJECTED: 'rejectedSeconds' };

const addTo = (count, row) => {
    const seconds = row._sum.duration || 0;
    if (NOT_APPROVED[row.status]) count[NOT_APPROVED[row.status]] += seconds;
    else if (row.status === 'APPROVED') {
        count.approvedSeconds += seconds;
        if (row.billable) count.billableSeconds += seconds;
    }
};

/** The phase to show for a project: one that is in progress, else any with planned hours; the fullest one first */
const mainPhase = (phases) => {
    const planned = phases.filter((p) => p.usedPercent !== null);
    const active = planned.filter((p) => p.status === 'IN_PROGRESS');
    return (active.length ? active : planned).sort((a, b) => b.usedPercent - a.usedPercent)[0] || null;
};

/**
 * Map of projectId -> { time, labourCost, budgetUsed, costMissing }.
 * projects: [{ id, budget, phases: [{ id, name, plannedHours, status }] }]
 * employeeId: only the time of this person, without the figures of the whole project (phase used, cost).
 * Only an admin may receive labourCost, budgetUsed and costMissing.
 */
const projectStats = async (projects, { employeeId, client = prisma } = {}) => {
    if (!projects.length) return new Map();
    const rows = await client.projectTimeEntry.groupBy({
        by: ['projectId', 'phaseId', 'employeeId', 'status', 'billable', 'costRate'],
        where: { projectId: { in: projects.map((p) => p.id) }, ...(employeeId ? { employeeId } : {}) },
        _sum: { duration: true },
    });
    const people = rows.length
        ? await client.employee.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.employeeId))] } }, select: { id: true, fullName: true } })
        : [];
    const nameOf = new Map(people.map((p) => [p.id, p.fullName]));

    return new Map(projects.map((project) => {
        const total = newCount();
        const byPhase = new Map();
        const lines = new Map(); // one per phase and person
        let labourCost = 0;
        let costMissing = false;
        for (const row of rows) {
            if (row.projectId !== project.id) continue;
            const phaseId = row.phaseId || null;
            const key = `${phaseId}|${row.employeeId}`;
            if (!byPhase.has(phaseId)) byPhase.set(phaseId, newCount());
            if (!lines.has(key)) lines.set(key, { phaseId, employeeId: row.employeeId, employeeName: nameOf.get(row.employeeId) || 'Employee', ...newCount() });
            [total, byPhase.get(phaseId), lines.get(key)].forEach((count) => addTo(count, row));
            if (row.status !== 'APPROVED') continue;
            if (row.costRate === null) costMissing = true;
            else labourCost += ((row._sum.duration || 0) / 3600) * row.costRate;
        }

        const phases = (project.phases || []).map((p) => {
            const count = byPhase.get(p.id) || newCount();
            return { id: p.id, name: p.name, status: p.status, plannedHours: p.plannedHours, ...count, usedPercent: employeeId ? null : percent(count.approvedSeconds / 3600, p.plannedHours) };
        });
        if (byPhase.has(null)) phases.push({ id: null, name: 'No phase', status: null, plannedHours: null, ...byPhase.get(null), usedPercent: null });
        const main = mainPhase(phases);

        return [project.id, {
            time: { ...total, phases, lines: [...lines.values()], phaseUsed: main && { name: main.name, percent: main.usedPercent } },
            ...(employeeId ? {} : { labourCost: Math.round(labourCost * 100) / 100, budgetUsed: percent(labourCost, project.budget), costMissing }),
        }];
    }));
};

module.exports = { projectStats };
