const prisma = require('../../config/db');
const { tzOffsetMinutes } = require('../../utils/orgTime');
const { addDays, buildRange, loadWorkedTime, sumTimes, hourBuckets } = require('../../utils/workedTime');

/**
 * Build date filter for queries
 */
function buildDateWhere(startDate, endDate) {
    if (!startDate && !endDate) return {};
    const base = {};
    if (startDate) base.gte = new Date(startDate);
    if (endDate) base.lte = new Date(endDate);
    return { timestamp: base };
}

/**
 * Format seconds to "Xh Ym" string
 */
function fmtSecs(secs) {
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    return `${h}h ${m}m`;
}

/**
 * Resolve normalized start/end Date bounds (defaults to today when omitted)
 */
function resolveBounds(startDate, endDate) {
    const start = startDate ? new Date(startDate) : new Date();
    start.setHours(0, 0, 0, 0);
    const end = endDate ? new Date(endDate) : new Date();
    end.setHours(23, 59, 59, 999);
    return { start, end };
}

const hoursOf = (seconds) => Number((seconds / 3600).toFixed(2));

/** "10:05 AM" on the organization's clock */
function clockText(at, timeZone) {
    return new Date(new Date(at).getTime() + tzOffsetMinutes(timeZone, new Date(at)) * 60000)
        .toLocaleTimeString('en-US', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit' });
}

function parseShiftDurationHours(startTime, endTime) {
    if (!startTime || !endTime || !startTime.includes(':') || !endTime.includes(':')) return 8;
    const [sh, sm] = startTime.split(':').map(Number);
    const [eh, em] = endTime.split(':').map(Number);
    if ([sh, sm, eh, em].some(Number.isNaN)) return 8;
    let diff = (eh * 60 + em) - (sh * 60 + sm);
    if (diff <= 0) diff += 24 * 60;
    return Number((diff / 60).toFixed(2));
}

function computeAttendanceSeconds(att, nowMs) {
    if (att.duration && att.duration > 0) return att.duration;
    if (att.clockIn && !att.clockOut) {
        return Math.max(0, Math.floor((nowMs - new Date(att.clockIn).getTime()) / 1000));
    }
    if (att.clockIn && att.clockOut) {
        return Math.max(0, Math.floor((new Date(att.clockOut).getTime() - new Date(att.clockIn).getTime()) / 1000));
    }
    return 0;
}

const HEATMAP_HOURS = Array.from({ length: 13 }, (_, idx) => idx + 8); // 08:00 - 20:00
const TIMELINE_HOURS = Array.from({ length: 14 }, (_, idx) => idx + 8); // 08:00 - 21:00

const analyticsService = {
    /**
     * Get aggregated dashboard metrics from ActivityLog
     */
    getDashboardMetrics: async (organizationId, startDate, endDate) => {
        const { start, end } = resolveBounds(startDate, endDate);
        const dateFilter = { gte: start, lte: end };

        const [logs, manualLogs, attendances] = await Promise.all([
            prisma.activityLog.findMany({
                where: { organizationId, timestamp: dateFilter }
            }),
            prisma.manualTime.findMany({
                where: { organizationId, startTime: dateFilter }
            }),
            prisma.attendance.findMany({
                where: {
                    organizationId,
                    OR: [{ date: dateFilter }, { clockIn: dateFilter }]
                }
            })
        ]);

        let activeTime = 0, idleTime = 0;
        let productiveTime = 0, unproductiveTime = 0, neutralTime = 0;

        logs.forEach(log => {
            const dur = log.duration || 0;
            if (log.activityType === 'ACTIVE') activeTime += dur;
            if (log.activityType === 'IDLE') idleTime += dur;
            if (log.productivity === 'PRODUCTIVE') productiveTime += dur;
            else if (log.productivity === 'UNPRODUCTIVE') unproductiveTime += dur;
            else if (log.productivity === 'NEUTRAL') neutralTime += dur;
        });

        const manualTime = manualLogs.reduce((acc, log) => acc + (log.duration || 0), 0);
        productiveTime += manualTime;

        const nowMs = Date.now();
        let attendanceWorkTime = 0;
        attendances.forEach(att => {
            attendanceWorkTime += computeAttendanceSeconds(att, nowMs);
        });

        if (attendanceWorkTime > activeTime) {
            const delta = attendanceWorkTime - activeTime;
            activeTime = attendanceWorkTime;
            productiveTime += delta;
        }

        const workTime = activeTime + manualTime + idleTime;
        const utilization = workTime > 0
            ? Math.round((productiveTime / workTime) * 100)
            : 0;

        return {
            workTime: fmtSecs(workTime),
            activeTime: fmtSecs(activeTime),
            idleTime: fmtSecs(idleTime),
            manualTime: fmtSecs(manualTime),
            productiveTime: fmtSecs(productiveTime),
            unproductiveTime: fmtSecs(unproductiveTime),
            neutralTime: fmtSecs(neutralTime),
            utilization,
            // Also raw secs for chart use
            rawWorkTime: workTime,
            rawActiveTime: activeTime,
            rawIdleTime: idleTime,
            rawManualTime: manualTime,
            rawProductiveTime: productiveTime,
            rawUnproductiveTime: unproductiveTime,
            rawNeutralTime: neutralTime,
        };
    },

    /**
     * Timeline: group ActivityLog by hour returning active/idle/manual per hour
     */
    getTimeline: async (organizationId, startDate, endDate) => {
        const where = { organizationId, ...buildDateWhere(startDate, endDate) };
        const logs = await prisma.activityLog.findMany({ where });

        const hourBuckets = Array.from({ length: 24 }, (_, i) => ({
            hour: `${String(i).padStart(2, '0')}:00`,
            activeTime: 0,
            idleTime: 0,
            manualTime: 0,
        }));

        logs.forEach(log => {
            const hour = new Date(log.timestamp).getHours();
            const dur = (log.duration || 0) / 3600; // convert to hours
            if (log.activityType === 'ACTIVE') hourBuckets[hour].activeTime += dur;
            if (log.activityType === 'IDLE') hourBuckets[hour].idleTime += dur;
            if (log.activityType === 'MANUAL') hourBuckets[hour].manualTime += dur;
        });

        return hourBuckets.map(b => ({
            ...b,
            activeTime: Math.round(b.activeTime * 100) / 100,
            idleTime: Math.round(b.idleTime * 100) / 100,
            manualTime: Math.round(b.manualTime * 100) / 100,
        }));
    },

    /**
     * Top Employees by productivity score
     */
    getTopEmployees: async (organizationId, startDate, endDate) => {
        const where = { organizationId, ...buildDateWhere(startDate, endDate) };

        const logs = await prisma.activityLog.findMany({
            where,
            include: {
                employee: {
                    select: { id: true, fullName: true, team: { select: { name: true } } }
                }
            }
        });

        // Group by employee
        const empMap = {};
        logs.forEach(log => {
            if (!log.employee) return;
            const eid = log.employeeId;
            if (!empMap[eid]) {
                empMap[eid] = {
                    id: eid,
                    name: log.employee.fullName,
                    team: log.employee.team?.name || 'General',
                    productive: 0,
                    unproductive: 0,
                    total: 0,
                };
            }
            const dur = log.duration || 0;
            empMap[eid].total += dur;
            if (log.productivity === 'PRODUCTIVE') empMap[eid].productive += dur;
            if (log.productivity === 'UNPRODUCTIVE') empMap[eid].unproductive += dur;
        });

        const employees = Object.values(empMap).map(e => ({
            ...e,
            utilization: e.total > 0 ? Math.round((e.productive / e.total) * 100) : 0,
            productiveDisplay: fmtSecs(e.productive),
            unproductiveDisplay: fmtSecs(e.unproductive),
        }));

        const sorted = [...employees].sort((a, b) => b.utilization - a.utilization);

        return {
            topProductiveEmployees: sorted.slice(0, 10),
            topUnproductiveEmployees: [...employees].sort((a, b) => b.unproductive - a.unproductive).slice(0, 10),
        };
    },

    /**
     * Top Teams by average productivity
     */
    getTopTeams: async (organizationId, startDate, endDate) => {
        const where = { organizationId, ...buildDateWhere(startDate, endDate) };

        const logs = await prisma.activityLog.findMany({
            where,
            include: {
                employee: {
                    select: { team: { select: { id: true, name: true } } }
                }
            }
        });

        const teamMap = {};
        logs.forEach(log => {
            const team = log.employee?.team;
            if (!team) return;
            if (!teamMap[team.id]) {
                teamMap[team.id] = { id: team.id, name: team.name, productive: 0, unproductive: 0, total: 0 };
            }
            const dur = log.duration || 0;
            teamMap[team.id].total += dur;
            if (log.productivity === 'PRODUCTIVE') teamMap[team.id].productive += dur;
            if (log.productivity === 'UNPRODUCTIVE') teamMap[team.id].unproductive += dur;
        });

        const teams = Object.values(teamMap).map(t => ({
            ...t,
            utilization: t.total > 0 ? Math.round((t.productive / t.total) * 100) : 0,
            productivePct: t.total > 0 ? Math.round((t.productive / t.total) * 100) : 0,
            unproductivePct: t.total > 0 ? Math.round((t.unproductive / t.total) * 100) : 0,
        }));

        const sorted = [...teams].sort((a, b) => b.utilization - a.utilization);

        return {
            topProductiveTeams: sorted.slice(0, 5),
            topUnproductiveTeams: [...teams].sort((a, b) => b.unproductive - a.unproductive).slice(0, 5),
        };
    },

    /**
     * Category breakdown from AppUsageLog
     */
    getCategoryBreakdown: async (organizationId, startDate, endDate) => {
        const where = { organizationId };
        if (startDate) where.timestamp = { gte: new Date(startDate) };
        if (endDate) {
            if (where.timestamp) where.timestamp.lte = new Date(endDate);
            else where.timestamp = { lte: new Date(endDate) };
        }

        const logs = await prisma.appUsageLog.findMany({ where });

        const catMap = {};
        let totalDuration = 0;

        logs.forEach(log => {
            const cat = log.category || 'Uncategorized';
            if (!catMap[cat]) catMap[cat] = 0;
            catMap[cat] += log.duration || 0;
            totalDuration += log.duration || 0;
        });

        return Object.entries(catMap).map(([category, usage]) => ({
            category,
            totalUsage: usage,
            totalUsageFormatted: fmtSecs(usage),
            percentage: totalDuration > 0 ? Math.round((usage / totalDuration) * 100) : 0,
        })).sort((a, b) => b.totalUsage - a.totalUsage);
    },

    /**
     * Comprehensive real-data analytics for TimeChamp-style dashboard charts:
     * - appBreakdown (Productive/Neutral/Unproductive split + top apps)
     * - hourlyHeatmap (Day x Hour productivity intensity grid)
     * - departmentComparison (Team-level hours & productivity comparison)
     * - workloadBalance (Burnout / Overtime / Utilization monitor)
     * - shiftTimeline (Daily employee Gantt-style active/idle/break strip)
     * Hours come from utils/workedTime, the formula of the cards at the top of the dashboard, so both always agree.
     * Only appBreakdown is different: it is the time of the apps, not the working time.
     */
    getTimeChampInsights: async (organizationId, options = {}) => {
        const {
            startDate = null,
            endDate = null,
            employeeId = null,
            teamId = null,
            role = null,
            isEmployeeView = false
        } = options;

        const organization = await prisma.organization.findUnique({ where: { id: organizationId }, select: { timeZone: true } });
        const timeZone = organization?.timeZone;
        const range = buildRange(startDate, endDate, timeZone);
        const selectedDays = Math.max(1, range.days.length);

        const toIdFilter = (val) => {
            if (!val) return null;
            if (typeof val === 'object') return val;
            const parts = String(val).split(',').map((s) => s.trim()).filter(Boolean);
            if (parts.length === 0) return null;
            return parts.length === 1 ? parts[0] : { in: parts };
        };

        // Build scoped employee query (excluding ADMIN from workforce analytics unless specifically targeted)
        const empWhere = { organizationId, role: { not: 'ADMIN' } };
        const parsedEmployeeId = toIdFilter(employeeId);
        const parsedTeamId = toIdFilter(teamId);
        if (parsedEmployeeId) empWhere.id = parsedEmployeeId;
        if (parsedTeamId) empWhere.teamId = parsedTeamId;
        if (role && role.toUpperCase() !== 'ADMIN') empWhere.role = role.toUpperCase();

        const scopedEmployees = await prisma.employee.findMany({
            where: empWhere,
            select: {
                id: true,
                fullName: true,
                role: true,
                status: true,
                teamId: true,
                team: { select: { id: true, name: true } },
                shifts: {
                    orderBy: [{ date: 'desc' }, { updatedAt: 'desc' }],
                    take: 1,
                    select: { startTime: true, endTime: true }
                }
            },
            orderBy: { fullName: 'asc' }
        });

        const empIds = scopedEmployees.map((e) => e.id);
        const emptyResult = {
            appBreakdown: {
                summary: { productiveSec: 0, neutralSec: 0, unproductiveSec: 0, totalSec: 0, productivePct: 0, neutralPct: 0, unproductivePct: 0 },
                topApps: [],
                topProductiveApps: [],
                topUnproductiveApps: []
            },
            hourlyHeatmap: { hours: HEATMAP_HOURS, rows: [], windowLabel: 'Selected Range' },
            departmentComparison: [],
            workloadBalance: { counts: { overworked: 0, optimal: 0, underutilized: 0, noActivity: 0 }, employees: [], rangeDays: 1 },
            shiftTimeline: { date: range.last, hours: TIMELINE_HOURS, rows: [] }
        };

        if (empIds.length === 0 || range.days.length === 0) return emptyResult;

        // Heatmap covers selected range (up to 14 days) or 7-day rolling window when <= 2 days selected
        let heatmapFirst = range.first;
        if (selectedDays < 3) heatmapFirst = addDays(range.last, -6);
        else if (selectedDays > 14) heatmapFirst = addDays(range.last, -13);

        // One load covers the selected days and the days of the heatmap
        const loadRange = buildRange(heatmapFirst < range.first ? heatmapFirst : range.first, range.last, timeZone);
        const lastDay = loadRange.days[loadRange.days.length - 1];
        const inRange = { gte: new Date(range.start), lt: new Date(range.end) };

        const [worked, appUsageLogs, dayAttendances] = await Promise.all([
            loadWorkedTime({ organizationId, employeeId: { in: empIds }, range: loadRange }),
            prisma.appUsageLog.findMany({
                where: { organizationId, employeeId: { in: empIds }, timestamp: inRange },
                select: { employeeId: true, appName: true, domain: true, category: true, productivity: true, duration: true }
            }),
            prisma.attendance.findMany({
                where: {
                    organizationId, employeeId: { in: empIds },
                    OR: [{ clockIn: { lt: new Date(lastDay.end) }, clockOut: { gt: new Date(lastDay.start) } }, { clockOut: null }]
                },
                select: { employeeId: true, clockIn: true, clockOut: true }
            })
        ]);

        // 1. App & Website Breakdown (Real AppUsageLog, falling back to ActivityLog appWebsite if AppUsageLog is empty)
        let productiveSec = 0;
        let neutralSec = 0;
        let unproductiveSec = 0;
        const appMap = new Map();

        const recordAppEntry = (name, domain, category, productivity, dur) => {
            if (!dur || dur <= 0) return;
            const prodType = productivity || 'NEUTRAL';
            if (prodType === 'PRODUCTIVE') productiveSec += dur;
            else if (prodType === 'UNPRODUCTIVE') unproductiveSec += dur;
            else neutralSec += dur;

            const cleanName = (name || 'General Activity').trim();
            const key = `${cleanName.toLowerCase()}__${prodType}`;
            if (!appMap.has(key)) {
                appMap.set(key, {
                    name: cleanName,
                    domain: domain || '',
                    category: category || 'General',
                    productivity: prodType,
                    seconds: 0
                });
            }
            appMap.get(key).seconds += dur;
        };

        if (appUsageLogs.length > 0) {
            appUsageLogs.forEach((log) => recordAppEntry(log.appName, log.domain, log.category, log.productivity, log.duration || 0));
        } else {
            const activityLogs = await prisma.activityLog.findMany({
                where: { organizationId, employeeId: { in: empIds }, timestamp: inRange, activityType: 'ACTIVE' },
                select: { productivity: true, duration: true, appWebsite: true }
            });
            // 'Work Session' is the log of the clock-in button, not an app
            activityLogs.filter((log) => log.appWebsite !== 'Work Session')
                .forEach((log) => recordAppEntry(log.appWebsite || 'Active Work', '', 'Tracked Activity', log.productivity, log.duration || 0));
        }

        const totalAppSec = productiveSec + neutralSec + unproductiveSec;
        const allAppsList = Array.from(appMap.values())
            .sort((a, b) => b.seconds - a.seconds)
            .map((a) => ({
                ...a,
                hours: Number((a.seconds / 3600).toFixed(2)),
                pct: totalAppSec > 0 ? Math.round((a.seconds / totalAppSec) * 100) : 0
            }));

        const appBreakdown = {
            summary: {
                productiveSec,
                neutralSec,
                unproductiveSec,
                totalSec: totalAppSec,
                productivePct: totalAppSec > 0 ? Math.round((productiveSec / totalAppSec) * 100) : 0,
                neutralPct: totalAppSec > 0 ? Math.round((neutralSec / totalAppSec) * 100) : 0,
                unproductivePct: totalAppSec > 0 ? Math.round((unproductiveSec / totalAppSec) * 100) : 0
            },
            topApps: allAppsList.slice(0, 8),
            topProductiveApps: allAppsList.filter((a) => a.productivity === 'PRODUCTIVE').slice(0, 5),
            topUnproductiveApps: allAppsList.filter((a) => a.productivity === 'UNPRODUCTIVE').slice(0, 5)
        };

        // 2. Day x Hour Focus Heatmap
        const heatmapRows = loadRange.days.map((day, index) => {
            const cells = HEATMAP_HOURS.map(() => ({ active: 0, idle: 0, manual: 0, productive: 0, reported: 0 }));
            worked.forEach((person) => {
                const own = person.days[index];
                if (!own.workTime) return;
                const time = hourBuckets(own);
                const measured = hourBuckets(own, own.measured);
                HEATMAP_HOURS.forEach((h, i) => {
                    cells[i].active += time[h].active;
                    cells[i].idle += time[h].idle;
                    cells[i].manual += time[h].manual;
                    cells[i].productive += measured[h].productive;
                    cells[i].reported += measured[h].reported;
                });
            });
            return {
                date: day.ymd,
                dayLabel: new Date(`${day.ymd}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', day: 'numeric' }),
                cells: HEATMAP_HOURS.map((h, i) => ({
                    hour: h,
                    hourLabel: `${String(h).padStart(2, '0')}:00`,
                    activeHours: hoursOf(cells[i].active),
                    productiveHours: hoursOf(cells[i].productive),
                    idleHours: hoursOf(cells[i].idle),
                    totalHours: hoursOf(cells[i].active + cells[i].idle + cells[i].manual),
                    // null: the computer sent no data in this hour
                    productivityPct: cells[i].reported > 0 ? Math.round((cells[i].productive / cells[i].reported) * 100) : null
                }))
            };
        }).filter((row) => row.date >= heatmapFirst);

        // 3. Per-Employee totals of the selected days (powers Department Comparison + Workload Balance)
        const people = scopedEmployees.map((emp) => ({
            id: emp.id,
            name: emp.fullName,
            teamId: emp.teamId || 'unassigned',
            teamName: emp.team?.name || 'Unassigned',
            total: sumTimes((worked.get(emp.id)?.days || []).filter((day) => day.ymd >= range.first)),
            dailyShiftHours: parseShiftDurationHours(emp.shifts?.[0]?.startTime, emp.shifts?.[0]?.endTime)
        }));

        // Department / Team Comparison (empty for Employee view)
        let departmentComparison = [];
        if (!isEmployeeView) {
            const deptMap = new Map();
            people.forEach((person) => {
                if (!deptMap.has(person.teamId)) deptMap.set(person.teamId, { id: person.teamId, name: person.teamName, totals: [] });
                deptMap.get(person.teamId).totals.push(person.total);
            });

            departmentComparison = Array.from(deptMap.values())
                .map(({ id, name, totals }) => {
                    const total = sumTimes(totals);
                    return {
                        id,
                        name,
                        memberCount: totals.length,
                        productiveHours: hoursOf(total.productiveTime),
                        unproductiveHours: hoursOf(total.unproductiveTime),
                        neutralHours: hoursOf(total.neutralTime),
                        manualHours: hoursOf(total.manualTime),
                        totalHours: hoursOf(total.workTime),
                        // null: no computer data
                        productivityPct: total.productivity
                    };
                })
                .sort((a, b) => b.totalHours - a.totalHours || (b.productivityPct || 0) - (a.productivityPct || 0));
        }

        // 4. Workload / Burnout Balance Monitor
        const workloadCounts = { overworked: 0, optimal: 0, underutilized: 0, noActivity: 0 };
        const workloadEmployees = [];

        people.forEach((st) => {
            const targetHours = Number((st.dailyShiftHours * selectedDays).toFixed(1));
            const loggedHours = hoursOf(st.total.workTime);
            const ratioPct = targetHours > 0 ? Math.round((loggedHours / targetHours) * 100) : 0;

            let category = 'noActivity';
            if (loggedHours <= 0.01) category = 'noActivity';
            else if (ratioPct > 110) category = 'overworked';
            else if (ratioPct >= 75) category = 'optimal';
            else category = 'underutilized';

            workloadCounts[category] += 1;
            workloadEmployees.push({
                id: st.id,
                name: st.name,
                team: st.teamName,
                loggedHours,
                targetHours,
                utilizationPct: ratioPct,
                category
            });
        });

        workloadEmployees.sort((a, b) => b.utilizationPct - a.utilizationPct || b.loggedHours - a.loggedHours);

        // 5. Daily Employee Activity Timeline Strip (for the last selected day)
        const timelineRows = scopedEmployees.slice(0, 12).map((emp) => {
            const own = worked.get(emp.id)?.days[loadRange.days.length - 1];
            const buckets = own ? hourBuckets(own) : null;

            const rows = dayAttendances.filter((a) => a.employeeId === emp.id)
                .sort((a, b) => new Date(a.clockIn) - new Date(b.clockIn));
            // Only the latest open session counts, as in the hours
            const latestOpen = rows.filter((a) => !a.clockOut).pop();
            const open = latestOpen && new Date(latestOpen.clockIn).getTime() < lastDay.end ? latestOpen : null;
            const sessions = rows.filter((a) => a.clockOut || a === open);
            const lastOut = Math.max(...sessions.filter((a) => a.clockOut).map((a) => new Date(a.clockOut).getTime()));

            const slots = TIMELINE_HOURS.map((h) => {
                const b = buckets ? buckets[h] : { active: 0, idle: 0, break: 0, manual: 0 };
                const s = { activeSec: b.active + b.manual, idleSec: b.idle, breakSec: b.break };
                const tot = s.activeSec + s.idleSec + s.breakSec;
                let status = 'none';
                if (tot > 0) {
                    if (s.activeSec >= s.idleSec && s.activeSec >= s.breakSec) status = 'active';
                    else if (s.breakSec >= s.idleSec) status = 'break';
                    else status = 'idle';
                }
                return {
                    hour: h,
                    hourLabel: `${String(h).padStart(2, '0')}:00`,
                    status,
                    activeMins: Math.round(s.activeSec / 60),
                    idleMins: Math.round(s.idleSec / 60),
                    breakMins: Math.round(s.breakSec / 60)
                };
            });

            return {
                id: emp.id,
                name: emp.fullName,
                team: emp.team?.name || 'Unassigned',
                clockIn: sessions.length ? clockText(sessions[0].clockIn, timeZone) : null,
                clockOut: open ? 'Live' : (sessions.length ? clockText(lastOut, timeZone) : null),
                totalHours: hoursOf(own?.workTime || 0),
                slots
            };
        }).sort((a, b) => b.totalHours - a.totalHours);

        return {
            appBreakdown,
            hourlyHeatmap: {
                hours: HEATMAP_HOURS,
                rows: heatmapRows,
                windowLabel: selectedDays >= 3 ? `${selectedDays}-Day Range` : '7-Day Rolling Window'
            },
            departmentComparison,
            workloadBalance: {
                counts: workloadCounts,
                employees: workloadEmployees.slice(0, 8),
                rangeDays: selectedDays
            },
            shiftTimeline: {
                date: range.last,
                hours: TIMELINE_HOURS,
                rows: timelineRows
            }
        };
    },
};

module.exports = analyticsService;
