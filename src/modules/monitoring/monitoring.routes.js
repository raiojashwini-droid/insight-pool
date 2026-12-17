const express = require('express');
const router = express.Router();
const roleMiddleware = require('../../middlewares/role.middleware');
const { access } = require('../../middlewares/access.middleware');
const monitoringController = require('./monitoring.controller');
const authMiddleware = require('../../middlewares/auth.middleware');

router.use(authMiddleware);

router.get('/online', roleMiddleware(['ADMIN', 'MANAGER']), monitoringController.getOnlineEmployees);
router.get('/live-feed', roleMiddleware(['ADMIN', 'MANAGER']), monitoringController.getLiveFeed);
router.get('/employee/:id', roleMiddleware(['ADMIN', 'MANAGER']), access({ id: 'employee' }), monitoringController.getEmployeeLiveData);

module.exports = router;
