/**
 * Pure, deterministic resolver for real-time employee presence status.
 * Priority order:
 *  1. DEACTIVATED -> DEACTIVATED
 *  2. INVITED -> INVITED
 *  3. Agent heartbeat > 180s or unavailable -> OFFLINE
 *  4. Agent connected + no open attendance -> ONLINE_NOT_CLOCKED_IN
 *  5. Active attendance + explicit break -> ON_BREAK
 *  6. Active attendance + idle >= 300s -> IDLE
 *  7. Active attendance + recent input -> WORKING
 */

const HEARTBEAT_TIMEOUT_MS = 180 * 1000; // 180 seconds
const IDLE_THRESHOLD_SECONDS = 300; // 5 minutes

function resolveEmployeePresence({
    employeeStatus,
    agent = null,
    hasOpenAttendance = false,
    idleStartTime = null,
    latestIdleSeconds = 0,
    now = new Date(),
}) {
    const rawStatus = String(employeeStatus || '').toUpperCase();
    const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();

    const lastSeenDate = agent?.lastSeen ? new Date(agent.lastSeen) : null;
    const lastSeenMs = lastSeenDate && !Number.isNaN(lastSeenDate.getTime()) ? lastSeenDate.getTime() : null;
    const agentConnected = Boolean(
        agent &&
        String(agent.status || '').toLowerCase() === 'active' &&
        lastSeenMs !== null &&
        (nowMs - lastSeenMs) <= HEARTBEAT_TIMEOUT_MS
    );

    // 1. Deactivated
    if (rawStatus === 'DEACTIVATED') {
        return {
            presenceStatus: 'DEACTIVATED',
            statusLabel: 'Deactivated',
            legacyStatus: 'DEACTIVATED',
            agentConnected,
            isClockedIn: Boolean(hasOpenAttendance),
            isOnBreak: false,
            isIdle: false,
            lastSeen: lastSeenDate ? lastSeenDate.toISOString() : null,
        };
    }

    // 2. Invited
    if (rawStatus === 'INVITED') {
        return {
            presenceStatus: 'INVITED',
            statusLabel: 'Invited',
            legacyStatus: 'INVITED',
            agentConnected,
            isClockedIn: Boolean(hasOpenAttendance),
            isOnBreak: false,
            isIdle: false,
            lastSeen: lastSeenDate ? lastSeenDate.toISOString() : null,
        };
    }

    // 3. Agent heartbeat timed out (> 180s) or unavailable
    if (!agentConnected) {
        return {
            presenceStatus: 'OFFLINE',
            statusLabel: 'Offline',
            legacyStatus: 'OFFLINE',
            agentConnected: false,
            isClockedIn: Boolean(hasOpenAttendance),
            isOnBreak: false,
            isIdle: false,
            lastSeen: lastSeenDate ? lastSeenDate.toISOString() : null,
        };
    }

    // 4. Agent connected, no active attendance
    if (!hasOpenAttendance) {
        return {
            presenceStatus: 'ONLINE_NOT_CLOCKED_IN',
            statusLabel: 'Online · Not Clocked In',
            legacyStatus: 'ONLINE_NOT_CLOCKED_IN',
            agentConnected: true,
            isClockedIn: false,
            isOnBreak: false,
            isIdle: false,
            lastSeen: lastSeenDate ? lastSeenDate.toISOString() : null,
        };
    }

    // 5. Active attendance + explicit break (takes precedence over idle)
    if (rawStatus === 'BREAK') {
        return {
            presenceStatus: 'ON_BREAK',
            statusLabel: 'On Break',
            legacyStatus: 'BREAK',
            agentConnected: true,
            isClockedIn: true,
            isOnBreak: true,
            isIdle: false,
            lastSeen: lastSeenDate ? lastSeenDate.toISOString() : null,
        };
    }

    // 6. Active attendance + idle >= 300s (5 minutes)
    const idleFromStartSec = idleStartTime
        ? Math.max(0, Math.floor((nowMs - new Date(idleStartTime).getTime()) / 1000))
        : 0;
    const effectiveIdleSec = Math.max(idleFromStartSec, Number(latestIdleSeconds) || 0);
    const isIdle = (rawStatus === 'IDLE' && (!idleStartTime || effectiveIdleSec >= IDLE_THRESHOLD_SECONDS))
        || effectiveIdleSec >= IDLE_THRESHOLD_SECONDS;

    if (isIdle) {
        return {
            presenceStatus: 'IDLE',
            statusLabel: 'Idle',
            legacyStatus: 'IDLE',
            agentConnected: true,
            isClockedIn: true,
            isOnBreak: false,
            isIdle: true,
            lastSeen: lastSeenDate ? lastSeenDate.toISOString() : null,
        };
    }

    // 7. Active attendance + recent input
    return {
        presenceStatus: 'WORKING',
        statusLabel: 'Working',
        legacyStatus: 'ACTIVE',
        agentConnected: true,
        isClockedIn: true,
        isOnBreak: false,
        isIdle: false,
        lastSeen: lastSeenDate ? lastSeenDate.toISOString() : null,
    };
}

module.exports = {
    HEARTBEAT_TIMEOUT_MS,
    IDLE_THRESHOLD_SECONDS,
    resolveEmployeePresence,
};
