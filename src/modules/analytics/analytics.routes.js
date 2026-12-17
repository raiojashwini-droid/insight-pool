const express = require('express');
const router = express.Router();
const roleMiddleware = require('../../middlewares/role.middleware');
const { access } = require('../../middlewares/access.middleware');
const analyticsController = require('./analytics.controller');
const authMiddleware = require('../../middlewares/auth.middleware');

router.use(authMiddleware);

router.get('/dashboard', roleMiddleware(['ADMIN', 'MANAGER']), access(), analyticsController.getDashboard);
router.get('/timeline', roleMiddleware(['ADMIN', 'MANAGER']), access(), analyticsController.getTimeline);
router.get('/top-employees', roleMiddleware(['ADMIN', 'MANAGER']), access(), analyticsController.getTopEmployees);
router.get('/top-teams', roleMiddleware(['ADMIN', 'MANAGER']), access(), analyticsController.getTopTeams);
router.get('/category-breakdown', roleMiddleware(['ADMIN', 'MANAGER']), access(), analyticsController.getCategoryBreakdown);
router.get('/timechamp-insights', access(), analyticsController.getTimeChampInsights);

module.exports = router;
