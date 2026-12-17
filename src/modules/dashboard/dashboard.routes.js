const express = require('express');
const router = express.Router();
const { access } = require('../../middlewares/access.middleware');
const dashboardController = require('./dashboard.controller');
const authMiddleware = require('../../middlewares/auth.middleware');
const roleMiddleware = require('../../middlewares/role.middleware');

router.use(authMiddleware);

router.get('/admin', roleMiddleware(['ADMIN']), access(), dashboardController.getAdminDashboard);
router.get('/manager', roleMiddleware(['MANAGER', 'ADMIN']), access(), dashboardController.getManagerDashboard);
router.get('/me', access(), dashboardController.getEmployeeDashboard);

module.exports = router;
