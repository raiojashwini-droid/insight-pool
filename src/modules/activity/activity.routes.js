const express = require('express');
const router = express.Router();
const { access } = require('../../middlewares/access.middleware');
const activityController = require('./activity.controller');
const authenticate = require('../../middlewares/auth.middleware');
const authorize = require('../../middlewares/role.middleware');

// All activity routes require authentication
router.use(authenticate);

router.post('/log', access(), activityController.createActivityLog);
router.get('/employee/:employeeId', access(), activityController.getEmployeeActivity);
router.get('/team/:teamId', access(), activityController.getTeamActivity);
router.get('/team/:teamId/summary', authorize(['ADMIN', 'MANAGER']), access(), activityController.getTeamSummary);
router.get('/employee/:employeeId/summary', access(), activityController.getEmployeeSummary);
router.get('/timeline', access(), activityController.getTimelineReport);
router.get('/organization', authorize(['ADMIN', 'MANAGER']), access(), activityController.getOrganizationActivity);
router.get('/summary', authorize(['ADMIN', 'MANAGER', 'EMPLOYEE']), access(), activityController.getOrganizationSummary);

module.exports = router;
