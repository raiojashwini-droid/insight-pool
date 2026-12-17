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
router.post('/start-break', attendanceController.startBreak);
router.post('/end-break', attendanceController.endBreak);

module.exports = router;
