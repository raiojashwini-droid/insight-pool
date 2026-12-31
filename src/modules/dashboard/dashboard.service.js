const prisma = require("../../config/db");
const {
  addDays,
  getRange,
  loadWorkedTime,
  sumTimes,
  hourBuckets,
} = require("../../utils/workedTime");

// Helper to format seconds to 00h 00m 00s
function formatToHM(seconds) {
  if (!seconds) return "00h 00m 00s";
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  return `${hrs.toString().padStart(2, "0")}h ${mins.toString().padStart(2, "0")}m ${secs.toString().padStart(2, "0")}s`;
}

const toIdFilter = (val) => {
  if (!val) return null;
  if (typeof val === "object") return val;
  const parts = String(val)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  return parts.length === 1 ? parts[0] : { in: parts };
};

// Calculate summary metrics (the formula itself is in utils/workedTime)
async function calculateMetrics(
  organizationId,
  employeeId = null,
  teamId = null,
  startDate = null,
  endDate = null,
  role = null,
) {
  // Auto-close any sessions without a sign of life
  try {
    const {
      processAllStaleSessions,
    } = require("../../utils/attendanceSession");
    await processAllStaleSessions();
  } catch (sErr) {}

  const range = await getRange(organizationId, startDate, endDate);
  const worked = [
    ...(
      await loadWorkedTime({ organizationId, employeeId, teamId, role, range })
    ).values(),
  ];
  const total = sumTimes(worked.map((person) => person.total));

  return {
    workTime: formatToHM(total.workTime),
    activeTime: formatToHM(total.activeTime),
    idleTime: formatToHM(total.idleTime),
    breakTime: formatToHM(total.breakTime),
    manualTime: formatToHM(total.manualTime),
    productiveTime: formatToHM(total.productiveTime),
    unproductiveTime: formatToHM(total.unproductiveTime),
    neutralTime: formatToHM(total.neutralTime),
    // null when there is no computer data to measure
    utilization: total.utilization,
    productivity: total.utilization,
    totalWorkHours: Number((total.workTime / 3600).toFixed(2)),
    rawSeconds: {
      workTime: total.workTime,
      activeTime: total.activeTime,
      idleTime: total.idleTime,
      breakTime: total.breakTime,
      manualTime: total.manualTime,
      productiveTime: total.productiveTime,
      unproductiveTime: total.unproductiveTime,
      neutralTime: total.neutralTime,
      utilization: total.utilization,
      isLive: worked.some((person) => person.isLive),
      isOnBreak: worked.some((person) => person.isOnBreak),
    },
  };
}

// Helper to compute delta % and formatted diff hours between reference and compared periods
function calculateDeltaKPI(currentVal, previousVal, isPercentage = false) {
  // Nothing to compare when one of the two periods has no value
  if (currentVal === null || previousVal === null) {
    return {
      diff: 0,
      percent: 0,
      percentFormatted: "-",
      diffHoursFormatted: "-",
      direction: "up",
    };
  }
  const diff = currentVal - previousVal;
  let percent = 0;
  if (previousVal > 0) {
    percent = Number(((diff / previousVal) * 100).toFixed(1));
  } else if (currentVal > 0) {
    percent = 100.0;
  }

  const sign = diff >= 0 ? "+" : "-";
  let formattedDiff = "";

  if (isPercentage) {
    formattedDiff = `${sign}${Math.abs(diff)}%`;
  } else {
    const absSec = Math.abs(diff);
    const h = Math.floor(absSec / 3600);
    const m = Math.floor((absSec % 3600) / 60);
    formattedDiff = `${sign}${h.toString().padStart(2, "0")}:${m.toString().padStart(2, "0")} h`;
  }

  return {
    diff,
    percent,
    percentFormatted: `${diff >= 0 ? "+" : ""}${percent}%`,
    diffHoursFormatted: formattedDiff,
    direction: diff >= 0 ? "up" : "down",
  };
}

// Compute comprehensive comparison across all 8 KPIs
async function getMetricsComparison(
  organizationId,
  employeeId = null,
  teamId = null,
  startDate = null,
  endDate = null,
  compareStartDate = null,
  compareEndDate = null,
  role = null,
) {
  const refMetrics = await calculateMetrics(
    organizationId,
    employeeId,
    teamId,
    startDate,
    endDate,
    role,
  );

  // If explicit compare range not given, compute prior duration of equal length
  let compStart = compareStartDate;
  let compEnd = compareEndDate;
  if (!compStart || !compEnd) {
    const refRange = await getRange(organizationId, startDate, endDate);
    const dayCount = Math.max(1, refRange.days.length);
    compStart = addDays(refRange.first, -dayCount);
    compEnd = addDays(refRange.first, -1);
  }

  const compMetrics = await calculateMetrics(
    organizationId,
    employeeId,
    teamId,
    compStart,
    compEnd,
    role,
  );

  const ref = refMetrics.rawSeconds;
  const comp = compMetrics.rawSeconds;

  return {
    referencePeriod: { startDate, endDate, summary: refMetrics },
    comparedPeriod: {
      startDate: compStart,
      endDate: compEnd,
      summary: compMetrics,
    },
    deltas: {
      workTime: calculateDeltaKPI(ref.workTime, comp.workTime),
      activeTime: calculateDeltaKPI(ref.activeTime, comp.activeTime),
      idleTime: calculateDeltaKPI(ref.idleTime, comp.idleTime),
      breakTime: calculateDeltaKPI(ref.breakTime, comp.breakTime),
      manualTime: calculateDeltaKPI(ref.manualTime, comp.manualTime),
      productiveTime: calculateDeltaKPI(
        ref.productiveTime,
        comp.productiveTime,
      ),
      unproductiveTime: calculateDeltaKPI(
        ref.unproductiveTime,
        comp.unproductiveTime,
      ),
      neutralTime: calculateDeltaKPI(ref.neutralTime, comp.neutralTime),
      utilization: calculateDeltaKPI(ref.utilization, comp.utilization, true),
      productivity: calculateDeltaKPI(ref.utilization, comp.utilization, true),
    },
  };
}

// Compute daily stacked productivity breakdown (Productive, Unproductive, Neutral)
async function getDailyProductivityBreakdown(
  organizationId,
  employeeId = null,
  teamId = null,
  startDate = null,
  endDate = null,
  role = null,
) {
  const range = await getRange(organizationId, startDate, endDate);
  const worked = [
    ...(
      await loadWorkedTime({ organizationId, employeeId, teamId, role, range })
    ).values(),
  ];
  const hours = (sec) => Number((sec / 3600).toFixed(2));

  return range.days
    .map((day, index) => ({
      day,
      total: sumTimes(worked.map((person) => person.days[index])),
    }))
    .filter(({ total }) => total.workTime > 0 || total.breakTime > 0)
    .map(({ day, total }) => ({
      date: day.ymd,
      name: new Date(`${day.ymd}T00:00:00Z`).toLocaleString("en-US", {
        month: "short",
        day: "numeric",
        timeZone: "UTC",
      }),
      productive: hours(total.productiveTime),
      unproductive: hours(total.unproductiveTime),
      neutral: hours(total.neutralTime),
      total: hours(total.activeTime + total.idleTime),
      active: hours(total.activeTime),
      idle: hours(total.idleTime),
      breakTime: hours(total.breakTime),
      manual: hours(total.manualTime),
      activityTotal: hours(
        total.activeTime + total.idleTime + total.breakTime,
      ),
    }));
}

// Calculate intraday chart data
async function getIntradayActivity(
  organizationId,
  employeeId = null,
  teamId = null,
  startDate = null,
  endDate = null,
  role = null,
) {
  const range = await getRange(organizationId, startDate, endDate);
  const worked = await loadWorkedTime({
    organizationId,
    employeeId,
    teamId,
    role,
    range,
  });

  // Group by hour of the organization's clock
  const hourlyData = Array.from({ length: 24 }, () => ({
    active: 0,
    idle: 0,
    break: 0,
    manual: 0,
  }));
  worked.forEach((person) =>
    person.days.forEach((day) => {
      if (!day.workTime && !day.breakTime) return;
      hourBuckets(day).forEach((bucket, hour) => {
        Object.keys(bucket).forEach((type) => {
          hourlyData[hour][type] += bucket[type];
        });
      });
    }),
  );

  // Format for Recharts - 2-hour aggregate buckets (08:00, 10:00, 12:00, 14:00, 16:00, 18:00, 20:00)
  const result = [];
  for (let i = 8; i <= 20; i += 2) {
    const activeSec =
      (hourlyData[i]?.active || 0) + (hourlyData[i + 1]?.active || 0);
    const idleSec = (hourlyData[i]?.idle || 0) + (hourlyData[i + 1]?.idle || 0);
    const breakSec =
      (hourlyData[i]?.break || 0) + (hourlyData[i + 1]?.break || 0);
    const manualSec =
      (hourlyData[i]?.manual || 0) + (hourlyData[i + 1]?.manual || 0);

    result.push({
      name: `${i.toString().padStart(2, "0")}:00`,
      active: Number((activeSec / 3600).toFixed(2)),
      idle: Number((idleSec / 3600).toFixed(2)),
      break: Number((breakSec / 3600).toFixed(2)),
      manual: Number((manualSec / 3600).toFixed(2)),
    });
  }

  return result;
}

// Calculate top/bottom employees
async function getEmployeeRankings(
  organizationId,
  teamId = null,
  startDate = null,
  endDate = null,
  role = null,
) {
  const range = await getRange(organizationId, startDate, endDate);
  const worked = await loadWorkedTime({ organizationId, teamId, role, range });
  // Without computer data there is nothing to rank
  const measured = [...worked.values()].filter(
    (person) => person.total.utilization !== null,
  );
  const employees = await prisma.employee.findMany({
    where: {
      organizationId,
      id: { in: measured.map((person) => person.employeeId) },
    },
    include: { team: true },
  });

  const rankings = employees.map((emp) => {
    const { total, isLive, isOnBreak } = worked.get(emp.id);
    return {
      id: emp.id,
      name: emp.fullName,
      initials: emp.fullName.substring(0, 2).toUpperCase(),
      team: emp.team?.name || "Unassigned",
      role: emp.role,
      status: isLive || isOnBreak ? "ACTIVE" : emp.status,
      active: total.activeTime,
      idle: total.idleTime,
      manual: total.manualTime,
      productive: formatToHM(total.productiveTime),
      unproductive: formatToHM(total.unproductiveTime),
      utilization: total.utilization,
    };
  });

  rankings.sort(
    (a, b) => b.utilization - a.utilization || b.active - a.active,
  );

  return {
    topProductive: rankings.slice(0, 5),
    topUnproductive: [...rankings].reverse().slice(0, 5),
  };
}

const getAdminDashboard = async (
  organizationId,
  startDate = null,
  endDate = null,
  compareStartDate = null,
  compareEndDate = null,
  employeeId = null,
  teamId = null,
  role = null,
) => {
  employeeId = toIdFilter(employeeId);
  teamId = toIdFilter(teamId);
  const [employees, teams, totalAttendance] = await Promise.all([
    prisma.employee.findMany({
      where: { organizationId },
      select: {
        id: true,
        fullName: true,
        email: true,
        role: true,
        teamId: true,
        status: true,
      },
    }),
    prisma.team.findMany({
      where: { organizationId },
      select: { id: true, name: true },
    }),
    prisma.attendance.count({ where: { organizationId } }),
  ]);

  const summary = await calculateMetrics(
    organizationId,
    employeeId,
    teamId,
    startDate,
    endDate,
    role,
  );
  const intradayActivity = await getIntradayActivity(
    organizationId,
    employeeId,
    teamId,
    startDate,
    endDate,
    role,
  );
  const rankings = await getEmployeeRankings(
    organizationId,
    teamId,
    startDate,
    endDate,
    role,
  );
  const comparison = await getMetricsComparison(
    organizationId,
    employeeId,
    teamId,
    startDate,
    endDate,
    compareStartDate,
    compareEndDate,
    role,
  );
  const productivityBreakdown = await getDailyProductivityBreakdown(
    organizationId,
    employeeId,
    teamId,
    startDate,
    endDate,
    role,
  );

  // Calculate real team stats
  const teamStats = teams.map((t) => {
    const teamEmployees = rankings.topProductive
      .filter((emp) => emp.team === t.name)
      .concat(rankings.topUnproductive.filter((emp) => emp.team === t.name));

    // Remove duplicates from rank concat
    const uniqueTeamEmps = Array.from(
      new Set(teamEmployees.map((e) => e.id)),
    ).map((id) => teamEmployees.find((e) => e.id === id));

    const avgProductivity =
      uniqueTeamEmps.length > 0
        ? Math.round(
            uniqueTeamEmps.reduce((acc, emp) => acc + emp.utilization, 0) /
              uniqueTeamEmps.length,
          )
        : 0;

    return {
      id: t.id,
      name: t.name,
      productivity: avgProductivity,
    };
  });

  return {
    employees,
    teams: teamStats,
    totalAttendance,
    isLive: summary?.rawSeconds?.isLive || false,
    workHours: summary.totalWorkHours,
    productivityScore: summary.utilization,
    summary,
    intradayActivity,
    topProductive: rankings.topProductive,
    topUnproductive: rankings.topUnproductive,
    comparison,
    productivityBreakdown,
  };
};

const getManagerDashboard = async (
  organizationId,
  teamId,
  startDate = null,
  endDate = null,
  compareStartDate = null,
  compareEndDate = null,
  employeeId = null,
  role = null,
) => {
  employeeId = toIdFilter(employeeId);
  teamId = toIdFilter(teamId);
  const employeeWhere = { organizationId };
  if (teamId) {
    employeeWhere.teamId = teamId;
  } else {
    employeeWhere.role = "EMPLOYEE";
  }

  const activityWhere = { organizationId };
  if (teamId) {
    activityWhere.employee = { teamId };
  } else {
    activityWhere.employee = { role: "EMPLOYEE" };
  }

  const taskWhere = { organizationId };
  if (teamId) {
    taskWhere.employee = { teamId };
  } else {
    taskWhere.employee = { role: "EMPLOYEE" };
  }

  const attendanceWhere = { organizationId };
  if (teamId) {
    attendanceWhere.employee = { teamId };
  } else {
    attendanceWhere.employee = { role: "EMPLOYEE" };
  }

  const [employees, activityLogs, tasks, attendance] = await Promise.all([
    prisma.employee.findMany({ where: employeeWhere }),
    prisma.activityLog.findMany({
      where: activityWhere,
      take: 10,
      orderBy: { timestamp: "desc" },
    }),
    prisma.task.findMany({ where: taskWhere }),
    prisma.attendance.count({ where: attendanceWhere }),
  ]);

  const effectiveRole = role || (teamId ? null : "EMPLOYEE");
  const summary = await calculateMetrics(
    organizationId,
    employeeId,
    teamId,
    startDate,
    endDate,
    effectiveRole,
  );
  const intradayActivity = await getIntradayActivity(
    organizationId,
    employeeId,
    teamId,
    startDate,
    endDate,
    effectiveRole,
  );
  const rankings = await getEmployeeRankings(
    organizationId,
    teamId,
    startDate,
    endDate,
    effectiveRole,
  );
  const comparison = await getMetricsComparison(
    organizationId,
    employeeId,
    teamId,
    startDate,
    endDate,
    compareStartDate,
    compareEndDate,
    effectiveRole,
  );
  const productivityBreakdown = await getDailyProductivityBreakdown(
    organizationId,
    employeeId,
    teamId,
    startDate,
    endDate,
    effectiveRole,
  );

  // Provide contextTeams for the manager UI to avoid crashes if UI expects an array
  const contextTeams = teamId
    ? await prisma.team.findMany({ where: { id: teamId } })
    : await prisma.team.findMany({ where: { organizationId } });

  return {
    employees,
    activityLogs,
    tasks,
    totalAttendance: attendance,
    isLive: summary?.rawSeconds?.isLive || false,
    workHours: summary.totalWorkHours,
    productivityScore: summary.utilization,
    summary,
    intradayActivity,
    topProductive: rankings.topProductive,
    topUnproductive: rankings.topUnproductive,
    teams: contextTeams,
    comparison,
    productivityBreakdown,
  };
};

const getEmployeeDashboard = async (
  organizationId,
  employeeId,
  startDate = null,
  endDate = null,
  compareStartDate = null,
  compareEndDate = null,
) => {
  if (!employeeId) {
    throw new Error("Employee ID is required for employee dashboard");
  }

  const [activityLogs, attendanceList, tasks, screenshots] = await Promise.all([
    prisma.activityLog.findMany({
      where: { organizationId, employeeId },
      take: 20,
      orderBy: { timestamp: "desc" },
    }),
    prisma.attendance.findMany({
      where: { organizationId, employeeId },
      take: 5,
      orderBy: { date: "desc" },
    }),
    prisma.task.findMany({ where: { organizationId, employeeId } }),
    prisma.screenshot.findMany({
      where: {
        organizationId,
        employeeId,
        imageUrl: {
          startsWith: "/uploads", // Only fetch real screenshots, ignore simulator dummy data
        },
      },
      take: 5,
      orderBy: { capturedAt: "desc" },
    }),
  ]);

  const summary = await calculateMetrics(
    organizationId,
    employeeId,
    null,
    startDate,
    endDate,
  );
  const intradayActivity = await getIntradayActivity(
    organizationId,
    employeeId,
    null,
    startDate,
    endDate,
  );
  const comparison = await getMetricsComparison(
    organizationId,
    employeeId,
    null,
    startDate,
    endDate,
    compareStartDate,
    compareEndDate,
  );
  const productivityBreakdown = await getDailyProductivityBreakdown(
    organizationId,
    employeeId,
    null,
    startDate,
    endDate,
  );

  return {
    activityLogs,
    attendance: attendanceList,
    tasks,
    screenshots,
    isLive: summary?.rawSeconds?.isLive || false,
    workHours: summary.totalWorkHours,
    productivityScore: summary.utilization,
    summary,
    intradayActivity,
    // RBAC: Empty peer/manager/admin data for Employees
    employees: [],
    topProductive: [],
    topUnproductive: [],
    teams: [],
    comparison,
    productivityBreakdown,
  };
};

module.exports = {
  getAdminDashboard,
  getManagerDashboard,
  getEmployeeDashboard,
  // Shared with the productivity/AI module so its numbers match the dashboard.
  // It does no permission check: the caller must scope organization, employee and team.
  calculateMetrics,
};
