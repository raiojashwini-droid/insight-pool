// Admins and managers sit in the `org_<id>` room and receive every organization update.
// Employees are not in that room; this decides what is also forwarded to them.

// These carry only an id, so the screen just reloads the employee's own list
const RELOAD_ONLY = new Set(['project:update', 'task:update', 'team:update']);
const GOAL_EVENTS = new Set(['goal:new', 'goal:update']);

const staffRoom = (organizationId) => `org_${organizationId}_staff`;

function employeeRooms(organizationId, event, data) {
    if (RELOAD_ONLY.has(event)) return [staffRoom(organizationId)];
    if (GOAL_EVENTS.has(event)) {
        return (data?.stakeholders || []).map(s => s.employeeId).filter(Boolean).map(id => `employee_${id}`);
    }
    // Anything about one employee goes to that employee only
    return data?.employeeId ? [`employee_${data.employeeId}`] : [];
}

/** Apply the rule to every existing `io.to('org_<id>').emit(...)` call */
function restrictOrganizationBroadcasts(io) {
    const to = io.to.bind(io);
    io.to = (room) => {
        const match = typeof room === 'string' && !/_(managers|staff)$/.test(room) && /^org_(.+)$/.exec(room);
        if (!match) return to(room);
        return {
            emit: (event, data) => {
                // Chaining rooms delivers once, even to a socket that is in several of them
                const target = employeeRooms(match[1], event, data).reduce((op, extra) => op.to(extra), to(room));
                return target.emit(event, data);
            }
        };
    };
    return io;
}

module.exports = { restrictOrganizationBroadcasts, employeeRooms, staffRoom };
