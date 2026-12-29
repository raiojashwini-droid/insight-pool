const prisma = require('../config/db');
const { errorResponse } = require('../utils/response');
const { getOrganizationId } = require('../utils/orgId');
const { containsPrivateUploadPath } = require('../utils/signedUploads');

/**
 * Organization and ownership checks for every record referenced by a request.
 * Must run after authentication (and after multer on upload routes).
 *
 * - A record that belongs to another organization is answered with 404.
 * - EMPLOYEE / AGENT can only reference their own employee data.
 * - MANAGER cannot reference ADMIN employees.
 * IDs that do not exist are left to the route handler.
 */

// Request field name -> record type
const FIELDS = {
    employeeId: 'employee',
    employee_id: 'employee',
    employeeIds: 'employee',
    stakeholders: 'employee',
    userId: 'employee',
    teamId: 'team',
    team_id: 'team',
    projectId: 'project',
    autoMappedProjectId: 'project',
    taskId: 'task',
    phaseId: 'phase',
    templateId: 'phaseTemplate',
    organizationId: 'organization',
    orgId: 'organization'
};

const EMPTY = ['', 'null', 'undefined', 'all', 'All', 'none'];

const byOrg = (model, extra = {}) => (id) =>
    prisma[model].findUnique({ where: { id }, select: { organizationId: true, ...extra } });

const LOADERS = {
    employee: async (id) => {
        const emp = await byOrg('employee', { role: true })(id);
        return emp && { organizationId: emp.organizationId, role: emp.role, employeeId: id };
    },
    team: byOrg('team'),
    project: byOrg('project'),
    task: byOrg('task'),
    phase: byOrg('phase'),
    phaseTemplate: byOrg('phaseTemplate'),
    projectTime: byOrg('projectTimeEntry', { employeeId: true }),
    goal: byOrg('goal'),
    alertRule: byOrg('alertRule'),
    productivityTag: byOrg('productivityTag'),
    screenshot: byOrg('screenshot', { employeeId: true }),
    videoRecording: byOrg('videoRecording', { employeeId: true }),
    // Agent routes accept either the agent id or the employee id
    agent: async (id) => {
        const agent = await prisma.agent.findFirst({
            where: { OR: [{ id }, { employeeId: id }] },
            select: { employeeId: true, employee: { select: { organizationId: true, role: true } } }
        });
        return agent && { ...agent.employee, employeeId: agent.employeeId };
    }
};

const isSelfScoped = (user) => user.role !== 'ADMIN' && user.role !== 'MANAGER';

/** Returns { status, message } when access is not allowed, otherwise null. */
const checkReference = async (user, organizationId, type, value) => {
    if (value === undefined || value === null) return null;

    if (Array.isArray(value)) {
        for (const item of value) {
            const denied = await checkReference(user, organizationId, type, item);
            if (denied) return denied;
        }
        return null;
    }

    if (typeof value !== 'string') return { status: 400, message: 'Invalid identifier' };

    // Comma separated filters, e.g. userId=a,b
    if (value.includes(',')) return checkReference(user, organizationId, type, value.split(','));

    const id = value.trim();
    if (EMPTY.includes(id)) return null;

    if (type === 'organization') {
        return id === organizationId ? null : { status: 404, message: 'Not found' };
    }

    if (type === 'employee' && (id === user.employeeId || id === user.userId)) return null;
    if (type === 'employee' && isSelfScoped(user)) {
        return { status: 403, message: 'Access denied: You can only access your own data' };
    }

    const record = await LOADERS[type](id);
    if (!record) return null;

    if (record.organizationId !== organizationId) return { status: 404, message: 'Not found' };

    if (record.employeeId && record.employeeId !== user.employeeId) {
        if (isSelfScoped(user)) {
            return { status: 403, message: 'Access denied: You can only access your own data' };
        }
        if (user.role === 'MANAGER' && record.role === 'ADMIN') {
            return { status: 403, message: 'Access denied: You cannot access admin data' };
        }
    }
    return null;
};

/**
 * @param {Object} options
 * @param {string} [options.id]     record type of req.params.id
 * @param {string} [options.ids]    record type of req.body.ids
 * @param {boolean} [options.device] also check req.body.deviceId
 */
const access = (options = {}) => async (req, res, next) => {
    try {
        if (containsPrivateUploadPath(req.body)) return errorResponse(res, 'Invalid file reference', 400);

        const organizationId = await getOrganizationId(req);
        const references = [];

        for (const source of [req.params, req.query, req.body, req.body?.data]) {
            if (!source || typeof source !== 'object') continue;
            for (const [field, type] of Object.entries(FIELDS)) {
                if (Object.prototype.hasOwnProperty.call(source, field)) {
                    references.push([type, source[field]]);
                }
            }
        }
        if (options.id) references.push([options.id, req.params.id]);
        if (options.ids) references.push([options.ids, req.body?.ids]);

        if (options.device && typeof req.body?.deviceId === 'string') {
            const agent = await prisma.agent.findUnique({
                where: { deviceId: req.body.deviceId },
                select: { employeeId: true }
            });
            if (agent) references.push(['agent', agent.employeeId]);
        }

        for (const [type, value] of references) {
            const denied = await checkReference(req.user, organizationId, type, value);
            if (denied) return errorResponse(res, denied.message, denied.status);
        }
        return next();
    } catch (err) {
        console.error('[Access] check failed:', err.message);
        return errorResponse(res, 'Access check failed', err.statusCode || 500);
    }
};

/**
 * Limits on account changes made through employee / agent management.
 * - Nobody can attach or take over a login that belongs to another organization.
 * - A MANAGER can only create or change EMPLOYEE accounts, and cannot grant other roles.
 * @param {'employee'|'agent'} [target] record type of req.params.id
 */
const protectAccounts = (target) => async (req, res, next) => {
    try {
        const organizationId = await getOrganizationId(req);
        const isManager = req.user.role === 'MANAGER';
        const deny = (message) => errorResponse(res, message, 403);

        let targetEmployee = null;
        if (target) {
            const where = target === 'agent'
                ? { agent: { is: { id: req.params.id } } }
                : { id: req.params.id };
            targetEmployee = await prisma.employee.findFirst({ where, select: { id: true, role: true } });
            if (!targetEmployee && target === 'agent') {
                targetEmployee = await prisma.employee.findUnique({
                    where: { id: req.params.id },
                    select: { id: true, role: true }
                });
            }
            if (isManager && targetEmployee && targetEmployee.role !== 'EMPLOYEE') {
                return deny('Managers can only manage employee accounts');
            }
        }

        const { role, email } = req.body || {};
        if (isManager && role && role !== 'EMPLOYEE') {
            return deny('Only an administrator can assign the manager or admin role');
        }

        if (typeof email === 'string' && email.trim()) {
            const login = await prisma.user.findFirst({
                where: { email: email.trim().toLowerCase() },
                select: { role: true, employeeId: true, employee: { select: { organizationId: true } } }
            });
            if (login && !(targetEmployee && login.employeeId === targetEmployee.id)) {
                if (login.employee && login.employee.organizationId !== organizationId) {
                    return deny('This email cannot be used');
                }
                if (isManager && login.role !== 'EMPLOYEE') {
                    return deny('This email belongs to a manager or admin account');
                }
            }
        }
        return next();
    } catch (err) {
        console.error('[Access] account check failed:', err.message);
        return errorResponse(res, 'Access check failed', err.statusCode || 500);
    }
};

module.exports = { access, protectAccounts, checkReference };
