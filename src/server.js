const { PORT } = require('./config/env');
const app = require('./app');
const logger = require('./utils/logger');
const activitySimulator = require('./services/activitySimulator');
const { startSimulator: startScreenshotSimulator } = require('./modules/screenshots/screenshotSimulator');
const { startAppUsageSimulator } = require('./services/appUsageSimulator');
const { initSocketServer } = require('./socket/server');
const cleanupService = require('./modules/screenshots/cleanup.service');
const reportScheduler = require('./modules/email-reports/reportScheduler');
const aiSummary = require('./modules/ai/ai.summary');
const reminders = require('./modules/reminders/reminders.scheduler');
const { processAllStaleSessions } = require('./utils/attendanceSession');

const server = app.listen(PORT, () => {
    logger.info(`Server running in ${process.env.NODE_ENV || 'development'} mode on port ${PORT}`);
    
    // Start Cleanup Service
    cleanupService.init();

    // Start Automated PDF Email Reports Scheduler (Developer 4)
    reportScheduler.init();

    // Daily / weekly AI summaries (does nothing until an admin turns them on)
    aiSummary.init();

    // Deadline reminders for tasks, phases and projects (due tomorrow, due today, overdue)
    reminders.init();

    // Auto clock-out when agent silent for 10+ minutes
    setInterval(() => {
        processAllStaleSessions().catch((err) => {
            logger.error('Stale attendance sweep failed:', err.message);
        });
    }, 60 * 1000);

    // Start simulation engines (Disabled for production/real-data mode)
    // activitySimulator.start();
    // startScreenshotSimulator();
    // startAppUsageSimulator();
});

// Initialize Socket.IO
initSocketServer(server);

// Handle unhandled promise rejections
process.on('unhandledRejection', (err) => {
    logger.error('Unhandled Rejection! Shutting down...', err.message, err.stack);
    server.close(() => {
        process.exit(1);
    });
});

// Handle uncaught exceptions
process.on('uncaughtException', (err) => {
    logger.error('Uncaught Exception! Shutting down...', err.message, err.stack);
    process.exit(1);
});
