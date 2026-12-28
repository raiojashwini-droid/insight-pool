const express = require('express');
const router = express.Router();
const { access } = require('../../middlewares/access.middleware');
const attendanceController = require('./attendance.controller');
const authMiddleware = require('../../middlewares/auth.middleware');
const roleMiddleware = require('../../middlewares/role.middleware');

router.use(authMiddleware);

router.post('/clock-in', attendanceController.clockIn);
router.post('/clock-out', attendanceController.clockOut);
router.get('/timesheets', access(), attendanceController.getTimesheets);
router.post('/manual-time', roleMiddleware(['ADMIN', 'MANAGER']), access(), attendanceController.addManualTime);
router.get('/manual-time', roleMiddleware(['ADMIN', 'MANAGER']), access(), attendanceController.getManualTimes);
router.get('/shifts', access(), attendanceController.getShifts);
router.post('/shifts', roleMiddleware(['ADMIN', 'MANAGER']), access(), attendanceController.createShift);
router.get('/time-off', access(), attendanceController.getTimeOffs);
router.post('/time-off', access(), attendanceController.createTimeOff);
router.put('/time-off/:id', roleMiddleware(['ADMIN', 'MANAGER']), access(), attendanceController.updateTimeOff);
router.patch('/time-off/:id/review', roleMiddleware(['ADMIN', 'MANAGER']), access(), attendanceController.reviewTimeOff);
router.delete('/time-off/:id', access(), attendanceController.cancelTimeOff);
router.get('/monthly', access(), attendanceController.getMonthlyAttendance);
router.get('/locks', attendanceController.getLocks);
router.get('/lock', roleMiddleware(['ADMIN']), attendanceController.getLockStatus);
router.post('/lock', roleMiddleware(['ADMIN']), attendanceController.lockMonth);
router.post('/unlock', roleMiddleware(['ADMIN']), attendanceController.unlockMonth);
router.post('/unlock/person', roleMiddleware(['ADMIN']), attendanceController.reopenPerson);
router.post('/lock/person', roleMiddleware(['ADMIN']), attendanceController.relockPerson);
router.get('/holidays', attendanceController.getHolidays);
router.post('/holidays', roleMiddleware(['ADMIN']), attendanceController.createHoliday);
router.post('/holidays/bulk', roleMiddleware(['ADMIN']), attendanceController.createHolidays);
router.put('/holidays/:id', roleMiddleware(['ADMIN']), attendanceController.updateHoliday);
router.delete('/holidays/:id', roleMiddleware(['ADMIN']), attendanceController.deleteHoliday);
router.post('/start-break', attendanceController.startBreak);
router.post('/end-break', attendanceController.endBreak);

module.exports = router;
