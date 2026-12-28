const prisma = require("../../config/db");

function getDateRangeFilter(startDate, endDate) {
  let start, end;
  if (startDate && endDate) {
    start = new Date(startDate);
    start.setHours(0, 0, 0, 0);
    end = new Date(endDate);
    end.setHours(23, 59, 59, 999);
  } else {
    start = new Date();
    start.setHours(0, 0, 0, 0);
    end = new Date();
    end.setHours(23, 59, 59, 999);
  }
  return { gte: start, lte: end };
}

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

// Calculate summary metrics
async function calculateMetrics(
  organizationId,
  employeeId = null,
  teamId = null,
  startDate = null,
  endDate = null,
  role = null,
) {
  const dateFilter = getDateRangeFilter(startDate, endDate);

  const whereClause = { organizationId, timestamp: dateFilter };
  if (employeeId) whereClause.employeeId = employeeId;
  if (teamId) whereClause.employee = { teamId };
  if (role) {
    whereClause.employee = { ...(whereClause.employee || {}), role };
  }

  const logs = await prisma.activityLog.findMany({ where: whereClause });

  let activeTime = 0;
  let idleTime = 0;
  let breakTime = 0;
  let productiveTime = 0;
  let unproductiveTime = 0;
  let neutralTime = 0;
  logs.forEach((log) => {
    if (log.activityType === "ACTIVE") activeTime += log.duration;
    if (log.activityType === "IDLE") idleTime += log.duration;
    if (log.activityType === "BREAK" && log.duration > 0) {
      breakTime += log.duration;
    }

    if (log.productivity === "PRODUCTIVE") productiveTime += log.duration;
    else if (log.productivity === "UNPRODUCTIVE")
      unproductiveTime += log.duration;
    else if (log.productivity === "NEUTRAL") neutralTime += log.duration;
  });

  const manualWhere = { organizationId, startTime: dateFilter };
  if (employeeId) manualWhere.employeeId = employeeId;
  if (teamId) manualWhere.employee = { teamId };
  if (role) {
    manualWhere.employee = { ...(manualWhere.employee || {}), role };
  }
  const manualLogs = await prisma.manualTime.findMany({ where: manualWhere });
  const manualTime = manualLogs.reduce((acc, log) => acc + log.duration, 0);
  // manualTime is typically productive or neutral. We'll count it towards productive
  productiveTime += manualTime;

  // Incorporate persistent attendance sessions (auto-close any sessions stale for > 15m)
  try {
    const {
      processAllStaleSessions,
    } = require("../../utils/attendanceSession");
    await processAllStaleSessions();
  } catch (sErr) {}

  const attWhere = {
    organizationId,
    OR: [{ date: dateFilter }, { clockIn: dateFilter }],
  };
  if (employeeId) attWhere.employeeId = employeeId;
  if (teamId) attWhere.employee = { teamId };
  if (role) {
    attWhere.employee = { ...(attWhere.employee || {}), role };
  }

  const attendances = await prisma.attendance.findMany({
    where: attWhere,
    include: {
      employee: {
        select: { status: true }
      }
    }
  });
  let attendanceWorkTime = 0;
  let hasLiveActiveSession = false;
  let hasLiveBreakSession = false;
  let earliestClockIn = null;
  const now = Date.now();
  attendances.forEach((att) => {
    if (att.clockIn) {
      const ciMs = new Date(att.clockIn).getTime();
      if (earliestClockIn === null || ciMs < earliestClockIn) {
        earliestClockIn = ciMs;
      }
    }
    if (att.duration && att.duration > 0) {
      attendanceWorkTime += att.duration;
    } else if (att.clockIn && !att.clockOut) {
      attendanceWorkTime += Math.max(
        0,
        Math.floor((now - new Date(att.clockIn).getTime()) / 1000),
      );
      const empStatus = (att.employee?.status || '').toUpperCase();
      if (empStatus === 'BREAK' || empStatus === 'ON_BREAK') {
        hasLiveBreakSession = true;
      } else if (empStatus !== 'OFFLINE') {
        hasLiveActiveSession = true;
      }
    } else if (att.clockIn && att.clockOut) {
      attendanceWorkTime += Math.max(
        0,
        Math.floor(
          (new Date(att.clockOut).getTime() - new Date(att.clockIn).getTime()) /
            1000,
        ),
      );
    }
  });

  // For a single employee with attendance records today, only count activity logs since their first clock-in
  if (employeeId && earliestClockIn !== null) {
    activeTime = 0;
    idleTime = 0;
    breakTime = 0;
    productiveTime = manualTime;
    unproductiveTime = 0;
    neutralTime = 0;
    logs.forEach((log) => {
      if (new Date(log.timestamp).getTime() < earliestClockIn) return;
      if (log.activityType === "ACTIVE") activeTime += log.duration;
      if (log.activityType === "IDLE") idleTime += log.duration;
      if (log.activityType === "BREAK" && log.duration > 0) {
        breakTime += log.duration;
      }

      if (log.productivity === "PRODUCTIVE") productiveTime += log.duration;
      else if (log.productivity === "UNPRODUCTIVE")
        unproductiveTime += log.duration;
      else if (log.productivity === "NEUTRAL") neutralTime += log.duration;
    });
  }

  // Only add live elapsed seconds for an open BREAK log (duration === 0) if the employee is ACTUALLY on break right now
  if (hasLiveBreakSession) {
    const openBreakLogs = logs.filter((log) => {
      if (log.activityType !== "BREAK" || log.duration > 0) return false;
      if (employeeId && earliestClockIn !== null && new Date(log.timestamp).getTime() < earliestClockIn) return false;
      return true;
    });
    if (openBreakLogs.length > 0) {
      const latestOpenBreak = openBreakLogs.reduce((latest, cur) =>
        new Date(cur.timestamp).getTime() > new Date(latest.timestamp).getTime() ? cur : latest
      );
      breakTime += Math.max(0, Math.floor((now - new Date(latestOpenBreak.timestamp).getTime()) / 1000));
    }
  }

  // Keep Work Time anchored to actual clocked-in Attendance + Manual Time (no double-counting Idle/Break on top)
  if (attendanceWorkTime > 0) {
    breakTime = Math.min(breakTime, attendanceWorkTime);
    const remainingAfterBreak = Math.max(0, attendanceWorkTime - breakTime);
    idleTime = Math.min(idleTime, remainingAfterBreak);
    activeTime = Math.max(0, remainingAfterBreak - idleTime);
    const categorizedTotal = productiveTime + unproductiveTime + neutralTime;
    const targetTotal = remainingAfterBreak + manualTime;
    if (targetTotal > categorizedTotal) {
      // Unlogged active session time counts toward productive/active time
      productiveTime += (targetTotal - categorizedTotal);
    }
  }

  const workTime = activeTime + manualTime + idleTime + breakTime;

  const utilization =
    workTime > 0 ? Math.min(100, Math.round((productiveTime / workTime) * 100)) : 0;

  return {
    workTime: formatToHM(workTime),
    activeTime: formatToHM(activeTime),
    idleTime: formatToHM(idleTime),
    breakTime: formatToHM(breakTime),
    manualTime: formatToHM(manualTime),
    productiveTime: formatToHM(productiveTime),
    unproductiveTime: formatToHM(unproductiveTime || idleTime), // Use actual UNPRODUCTIVE or fallback roughly to idle
    neutralTime: formatToHM(neutralTime),
    utilization,
    productivity: utilization,
    totalWorkHours: Number((workTime / 3600).toFixed(2)),
    rawSeconds: {
      workTime,
      activeTime,
      idleTime,
      breakTime,
      manualTime,
      productiveTime,
      unproductiveTime: unproductiveTime || idleTime,
      neutralTime,
      utilization,
      isLive: hasLiveActiveSession,
      isOnBreak: hasLiveBreakSession,
    },
  };
}

// Helper to compute delta % and formatted diff hours between reference and compared periods
function calculateDeltaKPI(currentVal, previousVal, isPercentage = false) {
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
    const refRange = getDateRangeFilter(startDate, endDate);
    const durationMs = refRange.lte.getTime() - refRange.gte.getTime();
    const prevEnd = new Date(refRange.gte.getTime() - 1);
    const prevStart = new Date(prevEnd.getTime() - durationMs);

    const toLocalYMD = (d) => {
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, "0");
      const day = String(d.getDate()).padStart(2, "0");
      return `${y}-${m}-${day}`;
    };
    compStart = toLocalYMD(prevStart);
    compEnd = toLocalYMD(prevEnd);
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
  const dateFilter = getDateRangeFilter(startDate, endDate);
  const whereClause = { organizationId, timestamp: dateFilter };
  if (employeeId) whereClause.employeeId = employeeId;
  if (teamId) whereClause.employee = { teamId };
  if (role) {
    whereClause.employee = { ...(whereClause.employee || {}), role };
  }

  const logs = await prisma.activityLog.findMany({
    where: whereClause,
    select: {
      timestamp: true,
      duration: true,
      productivity: true,
      activityType: true,
    },
  });

  // Group logs by YYYY-MM-DD
  const dayMap = {};
  logs.forEach((log) => {
    const d = new Date(log.timestamp);
    const dayKey = d.toISOString().split("T")[0];
    if (!dayMap[dayKey]) {
      dayMap[dayKey] = {
        productive: 0,
        unproductive: 0,
        neutral: 0,
        active: 0,
        idle: 0,
        breakTime: 0,
      };
    }
    const durHours = (log.duration || 0) / 3600;
    if (log.productivity === "PRODUCTIVE")
      dayMap[dayKey].productive += durHours;
    else if (log.productivity === "UNPRODUCTIVE")
      dayMap[dayKey].unproductive += durHours;
    else dayMap[dayKey].neutral += durHours;

    if (log.activityType === "IDLE") dayMap[dayKey].idle += durHours;
    else if (log.activityType === "BREAK") dayMap[dayKey].breakTime += durHours;
    else if (log.activityType === "ACTIVE") dayMap[dayKey].active += durHours;
  });

  // Also include attendance sessions in daily breakdown
  const attWhere = {
    organizationId,
    OR: [{ date: dateFilter }, { clockIn: dateFilter }],
  };
  if (employeeId) attWhere.employeeId = employeeId;
  if (teamId) attWhere.employee = { teamId };
  if (role) {
    attWhere.employee = { ...(attWhere.employee || {}), role };
  }
  if (role) {
    attWhere.employee = { ...(attWhere.employee || {}), role };
  }

  const attendances = await prisma.attendance.findMany({ where: attWhere });
  attendances.forEach((att) => {
    const attDate = att.date || att.clockIn;
    const dayKey = new Date(attDate).toISOString().split("T")[0];
    if (!dayMap[dayKey]) {
      dayMap[dayKey] = {
        productive: 0,
        unproductive: 0,
        neutral: 0,
        active: 0,
        idle: 0,
        breakTime: 0,
      };
    }
    let dur = 0;
    if (att.duration && att.duration > 0) {
      dur = att.duration;
    } else if (att.clockIn && !att.clockOut) {
      dur = Math.max(
        0,
        Math.floor((Date.now() - new Date(att.clockIn).getTime()) / 1000),
      );
    } else if (att.clockIn && att.clockOut) {
      dur = Math.max(
        0,
        Math.floor(
          (new Date(att.clockOut).getTime() - new Date(att.clockIn).getTime()) /
            1000,
        ),
      );
    }
    const durHours = dur / 3600;
    if (durHours > dayMap[dayKey].productive) {
      dayMap[dayKey].productive = Math.max(0.01, Number(durHours.toFixed(2)));
    }
  });

  // Ensure today's date exists if there is an active session or agent
  const todayKey = new Date().toISOString().split("T")[0];
  if (!dayMap[todayKey]) {
    const agentWhere = {
      status: "active",
      lastSeen: { gte: new Date(Date.now() - 5 * 60 * 1000) },
    };
    if (organizationId) agentWhere.employee = { organizationId };
    if (employeeId) agentWhere.employeeId = employeeId;
    const activeAgent = await prisma.agent.findFirst({ where: agentWhere });
    if (activeAgent) {
      dayMap[todayKey] = {
        productive: 0.01,
        unproductive: 0,
        neutral: 0,
        active: 0.01,
        idle: 0,
        breakTime: 0,
      };
    }
  }

  const result = Object.keys(dayMap)
    .sort()
    .map((key) => {
      const dateObj = new Date(key + "T00:00:00");
      const monthName = dateObj.toLocaleString("en-US", { month: "short" });
      const dayNum = dateObj.getDate();
      const p = Number(dayMap[key].productive.toFixed(2));
      const u = Number(dayMap[key].unproductive.toFixed(2));
      const n = Number(dayMap[key].neutral.toFixed(2));
      const active = Number((dayMap[key].active || 0).toFixed(2));
      const idle = Number((dayMap[key].idle || 0).toFixed(2));
      const breakTime = Number((dayMap[key].breakTime || 0).toFixed(2));
      return {
        date: key,
        name: `${monthName} ${dayNum}`,
        productive: p,
        unproductive: u,
        neutral: n,
        total: Number((p + u + n).toFixed(2)),
        active,
        idle,
        breakTime,
        activityTotal: Number((active + idle + breakTime).toFixed(2)),
      };
    });

  return result;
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
  const dateFilter = getDateRangeFilter(startDate, endDate);

  const whereClause = { organizationId, timestamp: dateFilter };
  if (employeeId) whereClause.employeeId = employeeId;
  if (teamId) whereClause.employee = { teamId };
  if (role) {
    whereClause.employee = { ...(whereClause.employee || {}), role };
  }

  const logs = await prisma.activityLog.findMany({ where: whereClause });

  const manualWhere = { organizationId, startTime: dateFilter };
  if (employeeId) manualWhere.employeeId = employeeId;
  if (teamId) manualWhere.employee = { teamId };
  if (role) {
    manualWhere.employee = { ...(manualWhere.employee || {}), role };
  }
  const manualLogs = await prisma.manualTime.findMany({ where: manualWhere });

  const attWhere = {
    organizationId,
    OR: [{ date: dateFilter }, { clockIn: dateFilter }],
  };
  if (employeeId) attWhere.employeeId = employeeId;
  if (teamId) attWhere.employee = { teamId };
  if (role) {
    attWhere.employee = { ...(attWhere.employee || {}), role };
  }
  if (role) {
    attWhere.employee = { ...(attWhere.employee || {}), role };
  }
  const attendances = await prisma.attendance.findMany({ where: attWhere });

  // Group by hour
  const hourlyData = {};
  for (let i = 0; i < 24; i++) {
    hourlyData[i] = { active: 0, idle: 0, break: 0, manual: 0 };
  }

  logs.forEach((log) => {
    const hour = new Date(log.timestamp).getHours();
    if (log.activityType === "ACTIVE") hourlyData[hour].active += log.duration;
    else if (log.activityType === "IDLE") hourlyData[hour].idle += log.duration;
    else if (log.activityType === "BREAK")
      hourlyData[hour].break += log.duration;
  });

  manualLogs.forEach((log) => {
    const hour = new Date(log.startTime).getHours();
    hourlyData[hour].manual += log.duration;
  });

  // Also distribute attendance sessions into intraday hours
  attendances.forEach((att) => {
    const start = new Date(att.clockIn);
    const end = att.clockOut ? new Date(att.clockOut) : new Date();
    const startHour = start.getHours();
    const endHour = end.getHours();
    for (let h = startHour; h <= Math.min(23, endHour); h++) {
      if (hourlyData[h]) {
        const hourSeconds =
          startHour === endHour
            ? Math.max(300, Math.floor((end - start) / 1000))
            : 3600;
        hourlyData[h].active = Math.max(hourlyData[h].active, hourSeconds);
      }
    }
  });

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
  const dateFilter = getDateRangeFilter(startDate, endDate);

  const whereClause = { organizationId, timestamp: dateFilter };
  if (teamId) whereClause.employee = { teamId };
  if (role) {
    whereClause.employee = { ...(whereClause.employee || {}), role };
  }

  const logs = await prisma.activityLog.findMany({
    where: whereClause,
    include: { employee: { include: { team: true } } },
  });

  const manualWhere = { organizationId, startTime: dateFilter };
  if (teamId) manualWhere.employee = { teamId };
  if (role) {
    manualWhere.employee = { ...(manualWhere.employee || {}), role };
  }

  const manualLogs = await prisma.manualTime.findMany({
    where: manualWhere,
    include: { employee: true },
  });

  const empStats = {};

  const initEmp = (emp) => {
    if (!empStats[emp.id]) {
      empStats[emp.id] = {
        id: emp.id,
        name: emp.fullName,
        initials: emp.fullName.substring(0, 2).toUpperCase(),
        team: emp.team?.name || "Unassigned",
        role: emp.role,
        status: emp.status, // Include status here
        active: 0,
        idle: 0,
        manual: 0,
        productive: 0,
        unproductive: 0,
      };
    }
  };

  logs.forEach((log) => {
    initEmp(log.employee);
    if (log.activityType === "ACTIVE")
      empStats[log.employee.id].active += log.duration;
    if (log.activityType === "IDLE")
      empStats[log.employee.id].idle += log.duration;

    if (log.productivity === "PRODUCTIVE")
      empStats[log.employee.id].productive += log.duration;
    if (log.productivity === "UNPRODUCTIVE")
      empStats[log.employee.id].unproductive += log.duration;
  });

  manualLogs.forEach((log) => {
    initEmp(log.employee);
    empStats[log.employee.id].manual += log.duration;
    empStats[log.employee.id].productive += log.duration; // manual assumed productive
  });

  const attWhere = {
    organizationId,
    OR: [{ date: dateFilter }, { clockIn: dateFilter }],
  };
  if (teamId) attWhere.employee = { teamId };
  if (role) {
    attWhere.employee = { ...(attWhere.employee || {}), role };
  }

  const attendances = await prisma.attendance.findMany({
    where: attWhere,
    include: { employee: { include: { team: true } } },
  });

  const now = Date.now();
  attendances.forEach((att) => {
    if (!att.employee) return;
    initEmp(att.employee);
    let dur = 0;
    if (att.duration && att.duration > 0) {
      dur = att.duration;
    } else if (att.clockIn && !att.clockOut) {
      dur = Math.max(
        0,
        Math.floor((now - new Date(att.clockIn).getTime()) / 1000),
      );
      empStats[att.employee.id].status = "ACTIVE";
    } else if (att.clockIn && att.clockOut) {
      dur = Math.max(
        0,
        Math.floor(
          (new Date(att.clockOut).getTime() - new Date(att.clockIn).getTime()) /
            1000,
        ),
      );
    }
    if (dur > empStats[att.employee.id].active) {
      const delta = dur - empStats[att.employee.id].active;
      empStats[att.employee.id].active = dur;
      empStats[att.employee.id].productive += delta;
    }
  });

  const rankings = Object.values(empStats).map((e) => {
    const total = e.active + e.manual + e.idle; // Total logged tracking time
    const util = total > 0 ? Math.round((e.productive / total) * 100) : 0;
    return {
      ...e,
      productive: formatToHM(e.productive),
      unproductive: formatToHM(e.unproductive || e.idle), // Fallback to idle if none specific
      utilization: util,
      _rawUtil: util, // For sorting
    };
  });

  rankings.sort((a, b) => b._rawUtil - a._rawUtil);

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
