const prisma = require('../../config/db');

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

function toDayKey(dateVal) {
    const d = new Date(dateVal);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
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

        const { start, end } = resolveBounds(startDate, endDate);
        const nowMs = Date.now();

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
            shiftTimeline: { date: toDayKey(end), hours: TIMELINE_HOURS, rows: [] }
        };

        if (empIds.length === 0) return emptyResult;

        const rangeMs = end.getTime() - start.getTime();
        const selectedDays = Math.max(1, Math.round(rangeMs / (1000 * 60 * 60 * 24)));

        // Heatmap covers selected range (up to 14 days) or 7-day rolling window when <= 2 days selected
        const heatmapStart = new Date(selectedDays >= 3 ? start : end);
        if (selectedDays < 3) {
            heatmapStart.setDate(heatmapStart.getDate() - 6);
        } else if (selectedDays > 14) {
            heatmapStart.setTime(end.getTime());
            heatmapStart.setDate(heatmapStart.getDate() - 13);
        }
        heatmapStart.setHours(0, 0, 0, 0);

        const timelineStart = new Date(end);
        timelineStart.setHours(0, 0, 0, 0);

        const [
            activityLogs,
            appUsageLogs,
            attendances,
            heatmapLogs,
            heatmapAttendances
        ] = await Promise.all([
            prisma.activityLog.findMany({
                where: { organizationId, employeeId: { in: empIds }, timestamp: { gte: start, lte: end } },
                select: { employeeId: true, activityType: true, productivity: true, duration: true, timestamp: true, appWebsite: true }
            }),
            prisma.appUsageLog.findMany({
                where: { organizationId, employeeId: { in: empIds }, timestamp: { gte: start, lte: end } },
                select: { employeeId: true, appName: true, domain: true, category: true, productivity: true, duration: true }
            }),
            prisma.attendance.findMany({
                where: { organizationId, employeeId: { in: empIds }, OR: [{ date: { gte: start, lte: end } }, { clockIn: { gte: start, lte: end } }] },
                select: { employeeId: true, date: true, clockIn: true, clockOut: true, duration: true }
            }),
            prisma.activityLog.findMany({
                where: { organizationId, employeeId: { in: empIds }, timestamp: { gte: heatmapStart, lte: end } },
                select: { activityType: true, productivity: true, duration: true, timestamp: true }
            }),
            prisma.attendance.findMany({
                where: { organizationId, employeeId: { in: empIds }, OR: [{ date: { gte: heatmapStart, lte: end } }, { clockIn: { gte: heatmapStart, lte: end } }] },
                select: { clockIn: true, clockOut: true, duration: true }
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
            activityLogs.forEach((log) => recordAppEntry(log.appWebsite || 'Active Work', '', 'Tracked Activity', log.productivity, log.duration || 0));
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
        const heatmapDays = [];
        const cursor = new Date(heatmapStart);
        while (cursor <= end) {
            const key = toDayKey(cursor);
            const dayLabel = cursor.toLocaleDateString('en-US', { weekday: 'short', day: 'numeric' });
            const cells = {};
            HEATMAP_HOURS.forEach((h) => {
                cells[h] = { activeSec: 0, productiveSec: 0, idleSec: 0, totalSec: 0 };
            });
            heatmapDays.push({ date: key, dayLabel, cells });
            cursor.setDate(cursor.getDate() + 1);
        }
        const dayIndex = new Map(heatmapDays.map((d) => [d.date, d]));

        heatmapLogs.forEach((log) => {
            const ts = new Date(log.timestamp);
            const bucket = dayIndex.get(toDayKey(ts));
            const h = ts.getHours();
            if (!bucket || !bucket.cells[h]) return;
            const dur = log.duration || 0;
            bucket.cells[h].totalSec += dur;
            if (log.activityType === 'ACTIVE') bucket.cells[h].activeSec += dur;
            else if (log.activityType === 'IDLE') bucket.cells[h].idleSec += dur;
            if (log.productivity === 'PRODUCTIVE') bucket.cells[h].productiveSec += dur;
        });

        heatmapAttendances.forEach((att) => {
            if (!att.clockIn) return;
            const attStart = new Date(att.clockIn);
            const attEnd = att.clockOut ? new Date(att.clockOut) : new Date();
            const bucket = dayIndex.get(toDayKey(attStart));
            if (!bucket) return;
            const sH = attStart.getHours();
            const eH = Math.min(20, attEnd.getHours());
            for (let h = Math.max(8, sH); h <= eH; h++) {
                if (bucket.cells[h] && bucket.cells[h].totalSec === 0) {
                    const spanEnd = h === eH ? attEnd.getMinutes() * 60 + attEnd.getSeconds() : 3600;
                    const spanStart = h === sH ? attStart.getMinutes() * 60 + attStart.getSeconds() : 0;
                    const estSec = Math.max(60, spanEnd - spanStart);
                    bucket.cells[h].activeSec = estSec;
                    bucket.cells[h].productiveSec = estSec;
                    bucket.cells[h].totalSec = estSec;
                }
            }
        });

        const heatmapRows = heatmapDays.map((d) => ({
            date: d.date,
            dayLabel: d.dayLabel,
            cells: HEATMAP_HOURS.map((h) => {
                const c = d.cells[h];
                const total = c.totalSec;
                const prodPct = total > 0 ? Math.round((c.productiveSec / total) * 100) : 0;
                return {
                    hour: h,
                    hourLabel: `${String(h).padStart(2, '0')}:00`,
                    activeHours: Number((c.activeSec / 3600).toFixed(2)),
                    productiveHours: Number((c.productiveSec / 3600).toFixed(2)),
                    idleHours: Number((c.idleSec / 3600).toFixed(2)),
                    totalHours: Number((total / 3600).toFixed(2)),
                    productivityPct: prodPct
                };
            })
        }));

        // 3. Per-Employee Aggregation (powers Department Comparison + Workload Balance)
        const empStatsMap = new Map();
        scopedEmployees.forEach((emp) => {
            empStatsMap.set(emp.id, {
                id: emp.id,
                name: emp.fullName,
                teamId: emp.teamId || 'unassigned',
                teamName: emp.team?.name || 'Unassigned',
                productiveSec: 0,
                unproductiveSec: 0,
                neutralSec: 0,
                activeSec: 0,
                idleSec: 0,
                attendanceSec: 0,
                dailyShiftHours: parseShiftDurationHours(emp.shifts?.[0]?.startTime, emp.shifts?.[0]?.endTime)
            });
        });

        activityLogs.forEach((log) => {
            const st = empStatsMap.get(log.employeeId);
            if (!st) return;
            const dur = log.duration || 0;
            if (log.productivity === 'PRODUCTIVE') st.productiveSec += dur;
            else if (log.productivity === 'UNPRODUCTIVE') st.unproductiveSec += dur;
            else st.neutralSec += dur;
            if (log.activityType === 'ACTIVE') st.activeSec += dur;
            else if (log.activityType === 'IDLE') st.idleSec += dur;
        });

        attendances.forEach((att) => {
            const st = empStatsMap.get(att.employeeId);
            if (!st) return;
            st.attendanceSec += computeAttendanceSeconds(att, nowMs);
        });

        // Department / Team Comparison (empty for Employee view)
        let departmentComparison = [];
        if (!isEmployeeView) {
            const deptMap = new Map();
            empStatsMap.forEach((st) => {
                if (!deptMap.has(st.teamId)) {
                    deptMap.set(st.teamId, {
                        id: st.teamId,
                        name: st.teamName,
                        memberCount: 0,
                        productiveSec: 0,
                        unproductiveSec: 0,
                        neutralSec: 0,
                        workedSec: 0
                    });
                }
                const d = deptMap.get(st.teamId);
                d.memberCount += 1;
                const logTotal = st.productiveSec + st.unproductiveSec + st.neutralSec;
                const effectiveProdSec = Math.max(st.productiveSec, st.attendanceSec > logTotal ? st.attendanceSec - st.unproductiveSec - st.neutralSec : st.productiveSec);
                d.productiveSec += effectiveProdSec;
                d.unproductiveSec += st.unproductiveSec;
                d.neutralSec += st.neutralSec;
                d.workedSec += Math.max(logTotal, st.attendanceSec);
            });

            departmentComparison = Array.from(deptMap.values())
                .map((d) => {
                    const totalCat = d.productiveSec + d.unproductiveSec + d.neutralSec;
                    const productivityPct = totalCat > 0 ? Math.round((d.productiveSec / totalCat) * 100) : 0;
                    return {
                        id: d.id,
                        name: d.name,
                        memberCount: d.memberCount,
                        productiveHours: Number((d.productiveSec / 3600).toFixed(2)),
                        unproductiveHours: Number((d.unproductiveSec / 3600).toFixed(2)),
                        neutralHours: Number((d.neutralSec / 3600).toFixed(2)),
                        totalHours: Number((d.workedSec / 3600).toFixed(2)),
                        productivityPct
                    };
                })
                .sort((a, b) => b.totalHours - a.totalHours || b.productivityPct - a.productivityPct);
        }

        // 4. Workload / Burnout Balance Monitor
        const workloadCounts = { overworked: 0, optimal: 0, underutilized: 0, noActivity: 0 };
        const workloadEmployees = [];

        empStatsMap.forEach((st) => {
            const targetHours = Number((st.dailyShiftHours * selectedDays).toFixed(1));
            const loggedSec = Math.max(st.activeSec + st.idleSec, st.attendanceSec);
            const loggedHours = Number((loggedSec / 3600).toFixed(2));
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

        // 5. Daily Employee Activity Timeline Strip (for endDate)
        const dayKeyTarget = toDayKey(timelineStart);
        const dayAttendances = attendances.filter((a) => toDayKey(a.clockIn || a.date) === dayKeyTarget);
        const dayLogs = activityLogs.filter((l) => toDayKey(l.timestamp) === dayKeyTarget);

        const timelineRows = scopedEmployees.slice(0, 12).map((emp) => {
            const empDayAtts = dayAttendances.filter((a) => a.employeeId === emp.id);
            const empDayLogs = dayLogs.filter((l) => l.employeeId === emp.id);

            const slotsMap = {};
            TIMELINE_HOURS.forEach((h) => {
                slotsMap[h] = { activeSec: 0, idleSec: 0, breakSec: 0 };
            });

            empDayLogs.forEach((l) => {
                const h = new Date(l.timestamp).getHours();
                if (!slotsMap[h]) return;
                const dur = l.duration || 0;
                if (l.activityType === 'IDLE') slotsMap[h].idleSec += dur;
                else if (l.activityType === 'BREAK') slotsMap[h].breakSec += dur;
                else slotsMap[h].activeSec += dur;
            });

            empDayAtts.forEach((att) => {
                if (!att.clockIn) return;
                const cIn = new Date(att.clockIn);
                const cOut = att.clockOut ? new Date(att.clockOut) : new Date();
                const sH = cIn.getHours();
                const eH = Math.min(21, cOut.getHours());
                for (let h = Math.max(8, sH); h <= eH; h++) {
                    if (slotsMap[h] && slotsMap[h].activeSec === 0 && slotsMap[h].idleSec === 0 && slotsMap[h].breakSec === 0) {
                        const spanEnd = h === eH ? cOut.getMinutes() * 60 + cOut.getSeconds() : 3600;
                        const spanStart = h === sH ? cIn.getMinutes() * 60 + cIn.getSeconds() : 0;
                        slotsMap[h].activeSec = Math.max(60, spanEnd - spanStart);
                    }
                }
            });

            const totalSec = empDayAtts.reduce((acc, a) => acc + computeAttendanceSeconds(a, nowMs), 0)
                || empDayLogs.reduce((acc, l) => acc + (l.duration || 0), 0);

            const firstIn = empDayAtts.length > 0
                ? new Date(Math.min(...empDayAtts.map((a) => new Date(a.clockIn).getTime())))
                : null;
            const lastOutAtt = empDayAtts.find((a) => !a.clockOut)
                ? null
                : (empDayAtts.length > 0 ? new Date(Math.max(...empDayAtts.filter((a) => a.clockOut).map((a) => new Date(a.clockOut).getTime()))) : null);

            const slots = TIMELINE_HOURS.map((h) => {
                const s = slotsMap[h];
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
                clockIn: firstIn ? firstIn.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : null,
                clockOut: lastOutAtt ? lastOutAtt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : (firstIn ? 'Live' : null),
                totalHours: Number((totalSec / 3600).toFixed(2)),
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
                date: dayKeyTarget,
                hours: TIMELINE_HOURS,
                rows: timelineRows
            }
        };
    },
};

module.exports = analyticsService;
