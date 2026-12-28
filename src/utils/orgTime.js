/**
 * Offset (in minutes, east of UTC positive) of an organization's time zone.
 * Accepts "UTC", "UTC+5:30 (IST)" (as saved by Organization settings), "GMT-8" and IANA names such as "Asia/Kolkata".
 * Anything unknown gives 0, so pay behaves exactly as the old UTC days.
 */
const tzOffsetMinutes = (timeZone, at = new Date()) => {
    if (!timeZone || typeof timeZone !== 'string' || timeZone.trim().toUpperCase() === 'UTC') return 0;

    const fixed = timeZone.match(/^(?:UTC|GMT)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?\s*(?:\(.*\))?$/i);
    if (fixed) {
        const sign = fixed[1] === '-' ? -1 : 1;
        return sign * (parseInt(fixed[2], 10) * 60 + parseInt(fixed[3] || '0', 10));
    }

    try {
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone,
            hourCycle: 'h23',
            year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', second: '2-digit'
        }).formatToParts(at);
        const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
        const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
        const real = Math.floor(at.getTime() / 1000) * 1000;
        return Math.round((asUtc - real) / 60000);
    } catch {
        return 0;
    }
};

module.exports = { tzOffsetMinutes };
