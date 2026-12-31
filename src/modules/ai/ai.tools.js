// Read-only functions the assistant may call. Every query is limited to the
// admin's own organization (the id comes from the login, never from the model),
// and each data type works only while the admin has it switched on.
const prisma = require('../../config/db');
const { getOrgCurrency } = require('../../utils/orgCurrency');
const dashboardService = require('../dashboard/dashboard.service');

const MAX_DAYS = 92;
const MAX_EMPLOYEES = 50;
const MAX_TASKS = 200;

const hours = (seconds) => Math.round(((seconds || 0) / 3600) * 100) / 100;

const dayText = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

const parseDay = (value, fallback) => {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value || '');
    return match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : fallback;
};

const getRange = ({ startDate, endDate }) => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    let start = parseDay(startDate, today);
    const end = parseDay(endDate, today);
    if (start > end) start = new Date(end);
    const earliest = new Date(end);
    earliest.setDate(earliest.getDate() - (MAX_DAYS - 1));
    if (start < earliest) start = earliest;
    const endOfDay = new Date(end);
    endOfDay.setHours(23, 59, 59, 999);
    return { startDate: dayText(start), endDate: dayText(end), filter: { gte: start, lte: endOfDay } };
};

const findEmployee = async (organizationId, employeeId) => {
    const employee = await prisma.employee.findFirst({
        where: { id: employeeId, organizationId },
        select: { id: true, fullName: true }
    });
    if (!employee) throw new Error('Employee not found');
    return employee;
};

const findTeam = async (organizationId, teamId) => {
    const team = await prisma.team.findFirst({ where: { id: teamId, organizationId }, select: { id: true, name: true } });
    if (!team) throw new Error('Team not found');
    return team;
};

const listPeople = (organizationId, extra = {}) => prisma.employee.findMany({
    where: { organizationId, status: { not: 'DEACTIVATED' }, ...extra },
    select: { id: true, fullName: true, role: true, status: true, teamId: true },
    orderBy: { fullName: 'asc' }
});

// Same calculation as the dashboard
const summarize = async (organizationId, range, employeeId = null, teamId = null) => {
    const metrics = await dashboardService.calculateMetrics(organizationId, employeeId, teamId, range.startDate, range.endDate);
    const raw = metrics.rawSeconds;
    return {
        productivityPercent: metrics.utilization,
        workHours: hours(raw.workTime),
        activeHours: hours(raw.activeTime),
        idleHours: hours(raw.idleTime),
        breakHours: hours(raw.breakTime),
        manualHours: hours(raw.manualTime),
        productiveHours: hours(raw.productiveTime),
        unproductiveHours: hours(raw.unproductiveTime),
        neutralHours: hours(raw.neutralTime)
    };
};

const period = (range) => range.startDate === range.endDate ? range.startDate : `${range.startDate} to ${range.endDate}`;

const dates = {
    startDate: { type: 'string', description: 'YYYY-MM-DD, default today' },
    endDate: { type: 'string', description: 'YYYY-MM-DD, default today' }
};
const employeeId = { type: 'string', description: 'Employee id from list_people' };
const teamId = { type: 'string', description: 'Team id from list_people' };

const TOOLS = [
    {
        name: 'list_people',
        description: 'List all employees, managers, admins and teams with their ids. Call this first to turn a name into an id.',
        parameters: {},
        run: async (organizationId) => {
            const [people, teams] = await Promise.all([
                listPeople(organizationId),
                prisma.team.findMany({ where: { organizationId }, select: { id: true, name: true } })
            ]);
            return { data: { people, teams } };
        }
    },
    {
        name: 'get_productivity_summary',
        flag: 'allowProductivity',
        description: 'Time and productivity totals for one employee, one team, or the whole company (give neither id).',
        parameters: { employeeId, teamId, ...dates },
        run: async (organizationId, args) => {
            const range = getRange(args);
            let subject = 'Whole company';
            let employee = null;
            let team = null;
            if (args.employeeId) {
                const found = await findEmployee(organizationId, args.employeeId);
                employee = found.id;
                subject = found.fullName;
            } else if (args.teamId) {
                const found = await findTeam(organizationId, args.teamId);
                team = found.id;
                subject = found.name;
            }
            const summary = await summarize(organizationId, range, employee, team);
            return {
                data: { subject, period: period(range), ...summary },
                chart: {
                    title: `${subject}: hours (${period(range)})`,
                    unit: 'h',
                    items: [
                        { name: 'Productive', value: summary.productiveHours },
                        { name: 'Unproductive', value: summary.unproductiveHours },
                        { name: 'Neutral', value: summary.neutralHours },
                        { name: 'Idle', value: summary.idleHours }
                    ]
                }
            };
        }
    },
    {
        name: 'compare_employees',
        flag: 'allowProductivity',
        description: 'Time and productivity for each employee, to rank or compare them. Optionally only one team.',
        parameters: { teamId, ...dates },
        run: async (organizationId, args) => {
            const range = getRange(args);
            if (args.teamId) await findTeam(organizationId, args.teamId);
            const all = await listPeople(organizationId, { role: { not: 'ADMIN' }, ...(args.teamId && { teamId: args.teamId }) });
            const rows = [];
            for (const person of all.slice(0, MAX_EMPLOYEES)) {
                rows.push({ name: person.fullName, ...(await summarize(organizationId, range, person.id)) });
            }
            rows.sort((a, b) => b.productivityPercent - a.productivityPercent);
            return {
                data: { period: period(range), totalEmployees: all.length, included: rows.length, employees: rows },
                chart: {
                    title: `Productivity % (${period(range)})`,
                    unit: '%',
                    items: rows.filter(r => r.productivityPercent !== null).slice(0, 10).map(r => ({ name: r.name, value: r.productivityPercent }))
                }
            };
        }
    },
    {
        name: 'get_attendance',
        flag: 'allowAttendance',
        description: 'Days present, late days, clocked hours and who is clocked in now. For everyone or one employee.',
        parameters: { employeeId, ...dates },
        run: async (organizationId, args) => {
            const range = getRange(args);
            if (args.employeeId) await findEmployee(organizationId, args.employeeId);
            const [records, people] = await Promise.all([
                prisma.attendance.findMany({
                    where: { organizationId, clockIn: range.filter, ...(args.employeeId && { employeeId: args.employeeId }) },
                    select: { employeeId: true, clockIn: true, clockOut: true, late: true, duration: true }
                }),
                listPeople(organizationId, { role: { not: 'ADMIN' }, ...(args.employeeId && { id: args.employeeId }) })
            ]);
            const rows = people.map(person => {
                const mine = records.filter(r => r.employeeId === person.id);
                const seconds = mine.reduce((total, r) => total + (r.duration || Math.max(0, ((r.clockOut || new Date()) - r.clockIn) / 1000)), 0);
                return {
                    name: person.fullName,
                    daysPresent: new Set(mine.map(r => dayText(r.clockIn))).size,
                    lateDays: new Set(mine.filter(r => r.late).map(r => dayText(r.clockIn))).size,
                    clockedHours: hours(seconds),
                    clockedInNow: mine.some(r => !r.clockOut)
                };
            });
            return { data: { period: period(range), employees: rows } };
        }
    },
    {
        name: 'get_app_usage',
        flag: 'allowAppUsage',
        description: 'Most used apps and websites with hours and productivity label, for the company or one employee.',
        parameters: { employeeId, ...dates },
        run: async (organizationId, args) => {
            const range = getRange(args);
            if (args.employeeId) await findEmployee(organizationId, args.employeeId);
            const groups = await prisma.activityLog.groupBy({
                by: ['appWebsite', 'productivity'],
                where: { organizationId, timestamp: range.filter, activityType: 'ACTIVE', ...(args.employeeId && { employeeId: args.employeeId }) },
                _sum: { duration: true }
            });
            const apps = groups
                .map(g => ({ app: g.appWebsite || 'Unknown', label: g.productivity, hours: hours(g._sum.duration) }))
                .sort((a, b) => b.hours - a.hours)
                .slice(0, 20);
            return {
                data: { period: period(range), apps },
                chart: { title: `Top apps (${period(range)})`, unit: 'h', items: apps.slice(0, 8).map(a => ({ name: a.app, value: a.hours })) }
            };
        }
    },
    {
        name: 'get_projects_and_tasks',
        flag: 'allowProjectsTasks',
        description: 'Projects and their tasks with status, priority, due date, assignee and estimate.',
        parameters: {},
        run: async (organizationId) => {
            const [projects, tasks] = await Promise.all([
                prisma.project.findMany({
                    where: { organizationId },
                    select: { id: true, name: true, clientName: true, status: true, startDate: true, dueDate: true, manager: { select: { fullName: true } } }
                }),
                prisma.task.findMany({
                    where: { organizationId },
                    orderBy: { updatedAt: 'desc' },
                    take: MAX_TASKS,
                    select: { name: true, status: true, priority: true, dueDate: true, estimatedHours: true, projectId: true, employee: { select: { fullName: true } } }
                })
            ]);
            return {
                data: {
                    note: tasks.length === MAX_TASKS ? `Only the ${MAX_TASKS} most recently updated tasks are listed.` : undefined,
                    projects: projects.map(({ id, manager, ...project }) => ({
                        ...project,
                        manager: manager?.fullName || null,
                        tasks: tasks.filter(t => t.projectId === id).map(({ projectId, employee, ...task }) => ({ ...task, assignee: employee?.fullName || null }))
                    }))
                }
            };
        }
    },
    {
        name: 'get_pay_and_budgets',
        flag: 'allowPayroll',
        description: "Pay of employees (an hourly rate, an old daily rate, or the gross monthly salary for monthly-paid people) and budgets and daily billing rates of projects. All amounts are in the organization's currency, named in the currency field.",
        parameters: {},
        run: async (organizationId) => {
            const [people, projects] = await Promise.all([
                prisma.employee.findMany({ where: { organizationId }, select: { id: true, fullName: true, dailyRate: true, hourlyRate: true, payRateType: true } }),
                prisma.project.findMany({ where: { organizationId }, select: { name: true, budget: true, billableRate: true } })
            ]);
            // Monthly-paid people: show the gross monthly salary of the structure in force today (totals only, no deduction details)
            const monthly = new Map();
            if (prisma.salaryStructure && people.some(p => p.payRateType === 'MONTHLY')) {
                try {
                    const { effectiveStructure } = require('../../utils/monthlyPay');
                    const { monthlyGrossOf } = require('../../utils/salaryCalc');
                    const rows = await prisma.salaryStructure.findMany({ where: { organizationId, effectiveFrom: { lte: new Date() } } });
                    for (const p of people.filter(x => x.payRateType === 'MONTHLY')) {
                        const s = effectiveStructure(rows.filter(r => r.employeeId === p.id), new Date().toISOString().slice(0, 10));
                        if (s) monthly.set(p.id, monthlyGrossOf(s));
                    }
                } catch { /* the salary tables may not exist yet */ }
            }
            const employees = people.map(p => monthly.has(p.id)
                ? { fullName: p.fullName, payType: 'MONTHLY', monthlyGrossSalary: monthly.get(p.id) }
                : (p.dailyRate > 0 || !(p.hourlyRate > 0))
                    ? { fullName: p.fullName, payType: 'DAILY', dailyRate: p.dailyRate }
                    : { fullName: p.fullName, payType: 'HOURLY', hourlyRate: p.hourlyRate });
            return { data: { currency: await getOrgCurrency(organizationId), employees, projects } };
        }
    },
    {
        name: 'get_project_time_and_cost',
        flag: 'allowPayroll',
        description: "Approved project hours, billable value, labour cost, gross profit and budget used. Give projectName (or projectId) for one project with its phases and people; give neither for all projects. Only approved time counts; time waiting for approval is shown separately. Default dates: this month so far. Amounts are in the currency field.",
        parameters: {
            projectName: { type: 'string', description: 'Project name (any capital or small letters)' },
            projectId: { type: 'string', description: 'Project id from get_projects_and_tasks' },
            startDate: { type: 'string', description: 'YYYY-MM-DD, default first day of this month' },
            endDate: { type: 'string', description: 'YYYY-MM-DD, default today' }
        },
        run: async (organizationId, args) => {
            const timeCost = require('../time-cost/timeCost.service');
            const query = { from: args.startDate, to: args.endDate };
            let id = args.projectId;
            if (!id && args.projectName) {
                const wanted = String(args.projectName).trim().toLowerCase();
                const all = await prisma.project.findMany({ where: { organizationId }, select: { id: true, name: true } });
                const exact = all.filter(p => p.name.trim().toLowerCase() === wanted);
                const found = exact.length ? exact : all.filter(p => p.name.toLowerCase().includes(wanted));
                if (!found.length) return { data: { error: 'Project not found' } };
                if (found.length > 1) return { data: { error: 'More than one project matches. Ask which one.', matches: found.map(p => p.name) } };
                id = found[0].id;
            }
            if (id) {
                const data = await timeCost.project(organizationId, id, query);
                return {
                    data,
                    chart: {
                        title: `${data.project.name}: hours by phase`,
                        unit: 'h',
                        items: data.phases.map(ph => ({ name: ph.name, value: ph.trackedHours }))
                    }
                };
            }
            const data = await timeCost.summary(organizationId, query);
            return {
                data,
                chart: {
                    title: `Project hours (${data.from} to ${data.to})`,
                    unit: 'h',
                    items: data.projects.slice(0, 10).map(p => ({ name: p.name, value: p.trackedHours }))
                }
            };
        }
    },
    {
        name: 'get_work_locations',
        flag: 'allowLocation',
        description: 'Office or remote work mode and location name of each employee.',
        parameters: {},
        run: async (organizationId) => ({
            data: {
                employees: await prisma.employee.findMany({
                    where: { organizationId, status: { not: 'DEACTIVATED' } },
                    select: { fullName: true, workMode: true, location: true }
                })
            }
        })
    }
];

const isAllowed = (tool, settings) => !tool.flag || settings[tool.flag] === true;

const definitions = (settings) => TOOLS.filter(tool => isAllowed(tool, settings)).map(tool => ({
    type: 'function',
    function: {
        name: tool.name,
        description: tool.description,
        parameters: { type: 'object', properties: tool.parameters, additionalProperties: false }
    }
}));

const runTool = async (name, args, { organizationId, settings }) => {
    const tool = TOOLS.find(t => t.name === name);
    if (!tool || !isAllowed(tool, settings)) return { data: { error: 'This data is not available. The admin has not allowed it.' } };
    try {
        return await tool.run(organizationId, args || {});
    } catch (error) {
        console.error('[AI tool]', name, error.message);
        return { data: { error: /not found/.test(error.message) ? error.message : 'Could not read this data' } };
    }
};

module.exports = { definitions, runTool, getRange };
