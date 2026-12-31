const prisma = require('../../config/db');
const { getIO } = require('../../socket/server');
const { projectTotals } = require('../../utils/trackedTime');
const { projectStats } = require('../../utils/projectStats');
const { applyTemplateWith, recordNewTasks, cleanProjectPhases, createPhasesWith } = require('../phases/phases.service');

const PROJECT_STATUSES = ['PLANNED', 'ACTIVE', 'ON_HOLD', 'COMPLETED'];
const badRequest = (message) => Object.assign(new Error(message), { statusCode: 400 });

/**
 * Validate the client, status, date and manager fields.
 * A field that was not sent is left out; an empty value clears it.
 */
async function projectDetails(data, organizationId, existing = {}) {
    const details = {};

    if (data.clientName !== undefined) {
        const clientName = String(data.clientName || '').trim();
        if (clientName.length > 150) throw badRequest('Client name is too long');
        details.clientName = clientName || null;
    }

    if (data.status !== undefined && data.status !== '') {
        if (!PROJECT_STATUSES.includes(data.status)) throw badRequest('Invalid project status');
        details.status = data.status;
    }

    for (const field of ['startDate', 'dueDate']) {
        if (data[field] === undefined) continue;
        const date = data[field] ? new Date(data[field]) : null;
        if (date && Number.isNaN(date.getTime())) throw badRequest('Invalid date');
        details[field] = date;
    }
    const start = details.startDate !== undefined ? details.startDate : existing.startDate;
    const due = details.dueDate !== undefined ? details.dueDate : existing.dueDate;
    if (start && due && due < start) throw badRequest('Deadline cannot be before the start date');

    if (data.managerId !== undefined) {
        if (!data.managerId) {
            details.managerId = null;
        } else if (data.managerId !== existing.managerId) {
            const manager = await prisma.employee.findUnique({
                where: { id: String(data.managerId) },
                select: { organizationId: true, role: true, status: true }
            });
            if (!manager || manager.organizationId !== organizationId
                || !['ADMIN', 'MANAGER'].includes(manager.role) || manager.status === 'DEACTIVATED') {
                throw badRequest('Project manager must be an active Admin or Manager');
            }
            details.managerId = String(data.managerId);
        }
    }

    return details;
}

const detailFields = (project) => ({
    clientName: project.clientName || null,
    status: project.status,
    startDate: project.startDate,
    dueDate: project.dueDate,
    managerId: project.managerId || null,
    managerName: project.manager?.fullName || null
});

class ProjectsService {
    async createProject(data, organizationId) {
        const { name, billRate, employeeIds } = data;
        const details = await projectDetails(data, organizationId);
        let templateTasks = [];
        const phaseRows = cleanProjectPhases(data.phases);

        const created = await prisma.$transaction(async (tx) => {
            let assignedNames = [];
            if (employeeIds && employeeIds.length > 0) {
                const emps = await tx.employee.findMany({
                    where: { id: { in: employeeIds } },
                    select: { fullName: true }
                });
                assignedNames = emps.map(e => e.fullName).filter(Boolean);
            }

            const project = await tx.project.create({
                include: { manager: { select: { fullName: true } } },
                data: {
                    name,
                    description: data.description,
                    billableRate: parseFloat(billRate) || 0,
                    budget: parseFloat(data.budget) || 0,
                    organizationId,
                    assignedTo: assignedNames.length > 0 ? assignedNames.join(', ') : null,
                    ...details,
                },
            });

            if (employeeIds && employeeIds.length > 0) {
                await tx.projectAssignment.createMany({
                    data: employeeIds.map(employeeId => ({
                        projectId: project.id,
                        employeeId,
                    })),
                });
            }

            // A template gives the project its phases (and their first tasks), saved together with the project
            let templatePhases = [];
            if (data.templateId) {
                const applied = await applyTemplateWith(tx, organizationId, project.id, String(data.templateId));
                templatePhases = applied.phases;
                templateTasks = applied.tasks;
            }

            // Phases (and their tasks) typed in the New Project form are saved together with the project
            if (phaseRows.length) {
                const made = await createPhasesWith(tx, organizationId, project.id, phaseRows);
                templatePhases = [...templatePhases, ...made.phases];
                templateTasks = [...templateTasks, ...made.tasks];
            }

            const result = {
                id: project.id,
                projectName: project.name,
                assignees: employeeIds?.length || 0,
                assignedEmployeeIds: employeeIds || [],
                assignedEmployees: assignedNames,
                assignedTo: project.assignedTo,
                phases: templatePhases,
                tasks: templateTasks.length,
                totalTime: '00:00',
                clockedTime: '00:00',
                manualTime: '00:00',
                billRate: project.billableRate,
                totalCosts: (parseFloat(data.budget) || 0).toFixed(2),
                ...detailFields(project),
            };

            // Emit real-time event
            const io = getIO();
            if (io) {
                io.to(`org_${organizationId}`).emit('project:update', { projectId: project.id, type: 'new' });
            }

            return result;
        });

        if (templateTasks.length) await recordNewTasks(organizationId, templateTasks);
        return created;
    }

    async getProjects(organizationId, filter = {}) {
        let where = {};
        
        if (filter.employeeId) {
            // Find employee to check their actual organizationId and name
            const emp = await prisma.employee.findUnique({
                where: { id: filter.employeeId },
                select: { id: true, organizationId: true, fullName: true, email: true }
            });

            // Primary filter: match projects where this employee is directly assigned OR has tasks assigned
            where = {
                OR: [
                    { assignments: { some: { employeeId: filter.employeeId } } },
                    { tasks: { some: { employeeId: filter.employeeId } } }
                ]
            };
        } else if (organizationId) {
            where = { organizationId };
        }

        let projects = await prisma.project.findMany({
            where,
            include: {
                manager: { select: { fullName: true } },
                phases: { orderBy: { sortOrder: 'asc' } },
                assignments: {
                    include: {
                        employee: true,
                    },
                },
                tasks: {
                    include: {
                        employee: {
                            select: {
                                id: true,
                                fullName: true,
                                avatar: true
                            }
                        },
                        timeLogs: true
                    }
                },
                _count: {
                    select: { tasks: true }
                }
            },
        });

        const viewer = filter.viewerEmployeeId;
        const visible = projects.map(fullProject => (viewer
            ? {
                ...fullProject,
                tasks: (fullProject.tasks || []).filter(t => t.employeeId === viewer),
                _count: undefined
            }
            : fullProject));
        const [totals, stats] = await Promise.all([
            projectTotals(visible, { employeeId: viewer }),
            projectStats(visible, { employeeId: viewer })
        ]);

        return projects.map((fullProject, index) => {
            const project = visible[index];
            const { totalSeconds, clockedSeconds, manualSeconds } = totals.get(project.id);

            // Combine both project assignments and task assignees
            const allAssigneeIds = new Set([
                ...project.assignments.map(a => a.employeeId),
                ...fullProject.tasks.map(t => t.employeeId).filter(Boolean)
            ]);

            const completedTasks = (project.tasks || []).filter(t => t.status === 'FINALIZED').length;
            const totalTasks = project.tasks?.length || project._count?.tasks || 0;
            const inProgressTasks = (project.tasks || []).filter(t => t.status === 'IN_OPERATIONS' || t.status === 'QUALITY_ASSURANCE').length;
            const progress = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;
            const efficiency = totalTasks > 0 ? Math.min(100, Math.round(((completedTasks + (inProgressTasks * 0.7)) / totalTasks) * 100)) : 100;

            const assignedEmployees = [
                ...project.assignments.map(a => a.employee?.fullName).filter(Boolean),
                ...fullProject.tasks.map(t => t.employee?.fullName).filter(Boolean)
            ];
            const uniqueAssigneeNames = Array.from(new Set(assignedEmployees));

            const result = {
                id: project.id,
                projectName: project.name,
                name: project.name,
                assignees: allAssigneeIds.size || (project.assignments.length > 0 ? project.assignments.length : 1),
                assignedEmployeeIds: Array.from(allAssigneeIds),
                assignedEmployees: uniqueAssigneeNames,
                phases: project.phases || [],
                assignedTo: project.assignedTo || (uniqueAssigneeNames.length > 0 ? uniqueAssigneeNames.join(', ') : null),
                leadStakeholder: uniqueAssigneeNames[0] || 'Unassigned',
                tasks: totalTasks,
                completedTasks,
                inProgressTasks,
                progress,
                efficiency,
                tasksData: project.tasks,
                totalSeconds,
                totalTime: this.formatDuration(totalSeconds),
                clockedTime: this.formatDuration(clockedSeconds),
                manualTime: this.formatDuration(manualSeconds),
                billRate: project.billableRate || 0,
                billableRate: project.billableRate || 0,
                totalCosts: (project.budget ?? 0).toFixed(2),
                ...stats.get(project.id),
                description: project.description,
                ...detailFields(project),
            };

            if (viewer) {
                delete result.billRate;
                delete result.billableRate;
                delete result.totalCosts;
            }
            return result;
        });
    }

    async assignEmployees(projectId, employeeIds) {
        if (employeeIds && employeeIds.length > 0) {
            const deactivated = await prisma.employee.findMany({
                where: { id: { in: employeeIds }, status: 'DEACTIVATED' },
                select: { fullName: true }
            });
            if (deactivated.length > 0) {
                const names = deactivated.map(e => e.fullName).join(', ');
                const err = new Error(`Cannot assign deactivated employee(s) to project: ${names}`);
                err.code = 'ACCOUNT_DEACTIVATED';
                err.statusCode = 403;
                throw err;
            }
        }

        return await prisma.projectAssignment.createMany({
            data: employeeIds.map(employeeId => ({
                projectId,
                employeeId,
            })),
            skipDuplicates: true,
        });
    }

    async updateProject(id, data) {
        const { name, billRate, employeeIds } = data;
        const existing = await prisma.project.findUnique({
            where: { id },
            select: { organizationId: true, startDate: true, dueDate: true, managerId: true }
        });
        if (!existing) throw Object.assign(new Error('Project not found'), { statusCode: 404 });
        const details = await projectDetails(data, existing.organizationId, existing);

        return await prisma.$transaction(async (tx) => {
            // Update project basic info
            const project = await tx.project.update({
                where: { id },
                data: {
                    name,
                    description: data.description,
                    // Omitted values keep what is already saved
                    billableRate: billRate === undefined || billRate === '' ? undefined : parseFloat(billRate) || 0,
                    budget: data.budget === undefined || data.budget === '' ? undefined : parseFloat(data.budget) || 0,
                    ...details,
                },
            });

            // Update assignments - simple way: delete all and re-add
            if (employeeIds) {
                await tx.projectAssignment.deleteMany({
                    where: { projectId: id },
                });

                let assignedNames = [];
                if (employeeIds.length > 0) {
                    await tx.projectAssignment.createMany({
                        data: employeeIds.map(employeeId => ({
                            projectId: id,
                            employeeId,
                        })),
                    });
                    const emps = await tx.employee.findMany({
                        where: { id: { in: employeeIds } },
                        select: { fullName: true }
                    });
                    assignedNames = emps.map(e => e.fullName).filter(Boolean);
                }

                await tx.project.update({
                    where: { id },
                    data: { assignedTo: assignedNames.length > 0 ? assignedNames.join(', ') : null }
                });
            }

            // Return the full project object as the frontend expects it
            const fullProject = await tx.project.findUnique({
                where: { id },
                include: {
                    manager: { select: { fullName: true } },
                    phases: { orderBy: { sortOrder: 'asc' } },
                    assignments: { include: { employee: true } },
                    tasks: {
                        include: {
                            employee: {
                                select: {
                                    id: true,
                                    fullName: true,
                                    avatar: true
                                }
                            },
                            timeLogs: true
                        }
                    },
                    _count: { select: { tasks: true } }
                }
            });

            const { totalSeconds, clockedSeconds, manualSeconds } = (await projectTotals([fullProject], { client: tx })).get(fullProject.id);

            const taskAssigneeIds = new Set(fullProject.tasks.map(t => t.employeeId).filter(id => !!id));

            const result = {
                id: fullProject.id,
                projectName: fullProject.name,
                assignees: fullProject.assignments.length, // FIXED: use ProjectAssignment count
                assignedEmployeeIds: fullProject.assignments.map(a => a.employeeId), // For frontend use
                assignedEmployees: fullProject.assignments.map(a => a.employee?.fullName).filter(Boolean),
                assignedTo: fullProject.assignedTo || null,
                phases: fullProject.phases || [],
                tasks: fullProject._count.tasks,
                tasksData: fullProject.tasks,
                totalTime: this.formatDuration(totalSeconds),
                clockedTime: this.formatDuration(clockedSeconds),
                manualTime: this.formatDuration(manualSeconds),
                billRate: fullProject.billableRate,
                totalCosts: (fullProject.budget ?? 0).toFixed(2),
                ...(await projectStats([fullProject], { client: tx })).get(fullProject.id),
                description: fullProject.description,
                ...detailFields(fullProject),
            };

            // Emit real-time event
            const io = getIO();
            if (io) {
                io.to(`org_${fullProject.organizationId}`).emit('project:update', { projectId: id, type: 'update' });
            }

            return result;
        // The save reads a lot after writing: on a remote database the default 5 second limit can cancel it
        }, { maxWait: 10000, timeout: 30000 });
    }

    async deleteProject(id) {
        return await prisma.$transaction(async (tx) => {
            // Recorded work must never be erased by deleting a project
            const recorded = await Promise.all([
                tx.projectTimeLog.count({ where: { projectId: id } }),
                tx.projectTimeEntry.count({ where: { projectId: id } }),
                tx.taskTimeLog.count({ where: { task: { projectId: id } } }),
                tx.activityLog.count({ where: { task: { projectId: id } } })
            ]);
            if (recorded.some(count => count > 0)) {
                const err = new Error('Cannot delete a project that has recorded time');
                err.statusCode = 400;
                throw err;
            }

            // Delete related entries first
            await tx.projectAssignment.deleteMany({ where: { projectId: id } });
            await tx.task.deleteMany({ where: { projectId: id } }); // Optional, but tasks usually belong to projects
            
            const project = await tx.project.delete({
                where: { id },
            });

            // Emit real-time event
            const io = getIO();
            if (io) {
                io.to(`org_${project.organizationId}`).emit('project:update', { projectId: id, type: 'delete' });
            }

            return project;
        });
    }

    formatDuration(seconds) {
        const hours = Math.floor(seconds / 3600);
        const minutes = Math.floor((seconds % 3600) / 60);
        return `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}`;
    }
}

module.exports = new ProjectsService();
