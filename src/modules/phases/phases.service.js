const prisma = require('../../config/db');
const { getIO } = require('../../socket/server');
const tasksService = require('../tasks/tasks.service');

const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

const PHASE_STATUSES = ['NOT_STARTED', 'IN_PROGRESS', 'COMPLETED'];
const MAX_PHASES = 30;
const MAX_TASKS_PER_PHASE = 50;

const dayDate = (value) => (value ? new Date(`${String(value).slice(0, 10)}T00:00:00Z`) : null);

const emit = (organizationId, projectId) => {
    const io = getIO();
    if (io) io.to(`org_${organizationId}`).emit('project:update', { projectId, type: 'update' });
};

/** Name, planned hours, dates and status of a phase. A field that was not sent is left out. */
const phaseFields = (data, existing = {}, { requireName = false } = {}) => {
    const fields = {};

    if (data.name !== undefined || requireName) {
        const name = String(data.name || '').trim();
        if (!name) throw fail('Phase name is required');
        if (name.length > 150) throw fail('Phase name is too long');
        fields.name = name;
    }

    if (data.plannedHours !== undefined) {
        const empty = data.plannedHours === null || data.plannedHours === '';
        const hours = empty ? null : Number(data.plannedHours);
        if (!empty && !(Number.isFinite(hours) && hours > 0)) throw fail('Planned hours must be more than 0');
        fields.plannedHours = hours;
    }

    for (const field of ['startDate', 'dueDate']) {
        if (data[field] === undefined) continue;
        if (!data[field]) { fields[field] = null; continue; }
        const date = dayDate(data[field]);
        if (Number.isNaN(date.getTime())) throw fail('Invalid date');
        fields[field] = date;
    }
    const start = fields.startDate !== undefined ? fields.startDate : existing.startDate;
    const due = fields.dueDate !== undefined ? fields.dueDate : existing.dueDate;
    if (start && due && due < start) throw fail('The phase deadline cannot be before its start date');

    if (data.status !== undefined && data.status !== '') {
        if (!PHASE_STATUSES.includes(data.status)) throw fail('Invalid phase status');
        fields.status = data.status;
    }
    return fields;
};

const loadProject = async (organizationId, projectId) => {
    if (!projectId) throw fail('Choose a project');
    const project = await prisma.project.findFirst({ where: { id: String(projectId), organizationId }, select: { id: true } });
    if (!project) throw fail('Project not found', 404);
    return project;
};

const loadPhase = async (organizationId, id) => {
    const phase = await prisma.phase.findFirst({ where: { id, organizationId } });
    if (!phase) throw fail('Phase not found', 404);
    return phase;
};

/** An employee sees the phases of a project only when they are on it (assigned, or given a task in it) */
const assertViewer = async (projectId, viewer) => {
    if (!viewer || viewer.role !== 'EMPLOYEE') return;
    // Never query without an id: Prisma would treat a missing id as "match everyone"
    if (!viewer.employeeId) throw fail('You are not on this project', 403);
    const onProject = await prisma.project.findFirst({
        where: {
            id: projectId,
            OR: [
                { assignments: { some: { employeeId: viewer.employeeId } } },
                { tasks: { some: { employeeId: viewer.employeeId } } }
            ]
        },
        select: { id: true }
    });
    if (!onProject) throw fail('You are not on this project', 403);
};

/** The phases of a project, in order, each with how many of its tasks are done */
const listPhases = async (organizationId, projectId, viewer) => {
    await loadProject(organizationId, projectId);
    await assertViewer(projectId, viewer);

    const [phases, tasks] = await Promise.all([
        prisma.phase.findMany({ where: { projectId, organizationId }, orderBy: { sortOrder: 'asc' } }),
        prisma.task.findMany({ where: { projectId, organizationId }, select: { phaseId: true, status: true } })
    ]);

    const stats = new Map();
    for (const task of tasks) {
        const key = task.phaseId || '';
        const row = stats.get(key) || { taskCount: 0, doneCount: 0 };
        row.taskCount += 1;
        if (task.status === 'FINALIZED') row.doneCount += 1;
        stats.set(key, row);
    }
    const withStats = (id) => {
        const row = stats.get(id) || { taskCount: 0, doneCount: 0 };
        return { ...row, progress: row.taskCount ? Math.round((row.doneCount / row.taskCount) * 100) : 0 };
    };

    return {
        phases: phases.map((phase) => ({ ...phase, ...withStats(phase.id) })),
        noPhase: withStats('')
    };
};

const createPhase = async (organizationId, data) => {
    await loadProject(organizationId, data.projectId);
    const fields = phaseFields(data, {}, { requireName: true });

    const last = await prisma.phase.findMany({ where: { projectId: data.projectId }, select: { sortOrder: true } });
    const sortOrder = last.reduce((max, p) => Math.max(max, p.sortOrder), -1) + 1;

    const phase = await prisma.phase.create({
        data: { ...fields, projectId: data.projectId, organizationId, sortOrder }
    });
    emit(organizationId, data.projectId);
    return phase;
};

const updatePhase = async (organizationId, id, data) => {
    const existing = await loadPhase(organizationId, id);
    const fields = phaseFields(data, existing);
    const phase = await prisma.phase.update({ where: { id }, data: fields });
    emit(organizationId, existing.projectId);
    return phase;
};

/** The tasks of a deleted phase are kept: they go back to "No phase" */
const deletePhase = async (organizationId, id) => {
    const existing = await loadPhase(organizationId, id);
    if (await prisma.projectTimeEntry.count({ where: { phaseId: id } })) throw fail('Cannot delete a phase that has recorded time');
    await prisma.task.updateMany({ where: { phaseId: id }, data: { phaseId: null } });
    await prisma.phase.delete({ where: { id } });
    emit(organizationId, existing.projectId);
    return { id };
};

/** phaseIds is the new order: every phase of the project, once */
const reorderPhases = async (organizationId, { projectId, phaseIds }) => {
    await loadProject(organizationId, projectId);
    if (!Array.isArray(phaseIds)) throw fail('Send the phases in their new order');
    const current = await prisma.phase.findMany({ where: { projectId, organizationId }, select: { id: true } });
    const same = phaseIds.length === current.length
        && new Set(phaseIds).size === phaseIds.length
        && current.every((p) => phaseIds.includes(p.id));
    if (!same) throw fail('The list must have every phase of the project once');

    for (let i = 0; i < phaseIds.length; i += 1) {
        await prisma.phase.update({ where: { id: phaseIds[i] }, data: { sortOrder: i } });
    }
    emit(organizationId, projectId);
    return { projectId, phaseIds };
};

/* ---------------- Templates ---------------- */

const parseNames = (text) => {
    if (!text) return [];
    try {
        const list = JSON.parse(text);
        return Array.isArray(list) ? list.map(String) : [];
    } catch {
        return [];
    }
};

const presentTemplate = (template) => ({
    id: template.id,
    name: template.name,
    description: template.description || '',
    createdAt: template.createdAt,
    phases: [...(template.phases || [])]
        .sort((a, b) => a.sortOrder - b.sortOrder)
        .map((p) => ({ id: p.id, name: p.name, sortOrder: p.sortOrder, plannedHours: p.plannedHours, tasks: parseNames(p.taskNames) }))
});

/** Checks the phases typed in a form (name, planned hours, task names) and gives back clean rows */
const phaseRowsInput = (phases, { label = 'A project' } = {}) => {
    if (phases.length > MAX_PHASES) throw fail(`${label} can have at most ${MAX_PHASES} phases at creation`);
    return phases.map((phase, index) => {
        const phaseName = String((phase && phase.name) || '').trim();
        if (!phaseName) throw fail('Every phase needs a name');
        if (phaseName.length > 150) throw fail('Phase name is too long');
        const fields = phaseFields({ plannedHours: phase.plannedHours });
        const tasks = (Array.isArray(phase.tasks) ? phase.tasks : [])
            .map((t) => String(t || '').trim()).filter(Boolean);
        if (tasks.length > MAX_TASKS_PER_PHASE) throw fail(`A phase can have at most ${MAX_TASKS_PER_PHASE} tasks`);
        if (tasks.some((t) => t.length > 150)) throw fail('Task name is too long');
        return { name: phaseName, sortOrder: index, plannedHours: fields.plannedHours === undefined ? null : fields.plannedHours, taskNames: tasks.length ? JSON.stringify(tasks) : null };
    });
};

/** Checks the template the admin typed and gives back the rows to save */
const templateInput = (data) => {
    const name = String(data.name || '').trim();
    if (!name) throw fail('Template name is required');
    if (name.length > 150) throw fail('Template name is too long');
    const phases = Array.isArray(data.phases) ? data.phases : [];
    if (!phases.length) throw fail('Add at least one phase to the template');
    const rows = phaseRowsInput(phases, { label: 'A template' });
    return { name, description: data.description ? String(data.description).trim() : null, rows };
};

const listTemplates = async (organizationId) => {
    const templates = await prisma.phaseTemplate.findMany({
        where: { organizationId },
        include: { phases: true },
        orderBy: { createdAt: 'asc' }
    });
    return templates.map(presentTemplate);
};

const createTemplate = async (organizationId, data) => {
    const input = templateInput(data);
    const created = await prisma.phaseTemplate.create({
        data: {
            organizationId,
            name: input.name,
            description: input.description,
            phases: { create: input.rows }
        },
        include: { phases: true }
    });
    return presentTemplate(created);
};

const updateTemplate = async (organizationId, id, data) => {
    const existing = await prisma.phaseTemplate.findFirst({ where: { id, organizationId } });
    if (!existing) throw fail('Template not found', 404);
    const input = templateInput(data);
    await prisma.phaseTemplatePhase.deleteMany({ where: { templateId: id } });
    const updated = await prisma.phaseTemplate.update({
        where: { id },
        data: { name: input.name, description: input.description, phases: { create: input.rows } },
        include: { phases: true }
    });
    return presentTemplate(updated);
};

const deleteTemplate = async (organizationId, id) => {
    const existing = await prisma.phaseTemplate.findFirst({ where: { id, organizationId } });
    if (!existing) throw fail('Template not found', 404);
    await prisma.phaseTemplate.delete({ where: { id } });
    return { id };
};

/**
 * Create the phases (and their first tasks) of a template inside a project.
 * `client` is the database or an open transaction, so a new project and its phases are saved together.
 * Phases are added after the ones the project already has. Returns the new phases and tasks.
 */
const applyTemplateWith = async (client, organizationId, projectId, templateId) => {
    const template = await client.phaseTemplate.findFirst({ where: { id: templateId, organizationId }, include: { phases: true } });
    if (!template) throw fail('Template not found', 404);

    const existing = await client.phase.findMany({ where: { projectId }, select: { sortOrder: true } });
    let next = existing.reduce((max, p) => Math.max(max, p.sortOrder), -1) + 1;

    const phases = [];
    const tasks = [];
    for (const row of [...template.phases].sort((a, b) => a.sortOrder - b.sortOrder)) {
        const phase = await client.phase.create({
            data: { projectId, organizationId, name: row.name, plannedHours: row.plannedHours, sortOrder: next }
        });
        next += 1;
        phases.push(phase);
        for (const name of parseNames(row.taskNames)) {
            tasks.push(await client.task.create({
                data: { name, status: 'BACKLOG', priority: 'MEDIUM', projectId, organizationId, phaseId: phase.id }
            }));
        }
    }
    return { phases, tasks };
};

/**
 * Create phases typed in the New Project form. Rows without a name are ignored (an empty row is not an error).
 * Check them first with cleanProjectPhases(), then call this inside the transaction that creates the project.
 */
const cleanProjectPhases = (phases) => {
    if (phases === undefined || phases === null) return [];
    if (!Array.isArray(phases)) throw fail('Phases must be a list');
    const filled = phases.filter((p) => p && (String(p.name || '').trim() || (Array.isArray(p.tasks) && p.tasks.some((t) => String(t || '').trim()))));
    return phaseRowsInput(filled);
};

const createPhasesWith = async (client, organizationId, projectId, rows) => {
    const phases = [];
    const tasks = [];
    for (const row of rows) {
        const phase = await client.phase.create({
            data: { projectId, organizationId, name: row.name, plannedHours: row.plannedHours, sortOrder: row.sortOrder }
        });
        phases.push(phase);
        for (const name of parseNames(row.taskNames)) {
            tasks.push(await client.task.create({
                data: { name, status: 'BACKLOG', priority: 'MEDIUM', projectId, organizationId, phaseId: phase.id }
            }));
        }
    }
    return { phases, tasks };
};

/** New tasks start in BACKLOG; the board history records that, like it does for a task made by hand */
const recordNewTasks = async (organizationId, tasks) => {
    for (const task of tasks) await tasksService.recordStatusTransition(task.id, organizationId, null, task.status, 0);
};

const applyTemplate = async (organizationId, { projectId, templateId }) => {
    await loadProject(organizationId, projectId);
    if (!templateId) throw fail('Choose a template');
    const result = await prisma.$transaction((tx) => applyTemplateWith(tx, organizationId, projectId, templateId));
    await recordNewTasks(organizationId, result.tasks);
    emit(organizationId, projectId);
    return result;
};

module.exports = {
    listPhases, createPhase, updatePhase, deletePhase, reorderPhases,
    listTemplates, createTemplate, updateTemplate, deleteTemplate,
    applyTemplate, applyTemplateWith, recordNewTasks, cleanProjectPhases, createPhasesWith
};
