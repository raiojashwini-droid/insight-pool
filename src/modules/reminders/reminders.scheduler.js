const cron = require('node-cron');
const { runSweep } = require('./reminders.service');

// Deadline reminders: a sweep when the server starts and then every hour.
// The sweep never repeats a reminder, so running it often is safe.
const init = () => {
    const run = () => runSweep().catch(err => console.error('[Reminders] Sweep failed:', err.message));
    cron.schedule('10 * * * *', run);
    setTimeout(run, 30 * 1000);
};

module.exports = { init };
