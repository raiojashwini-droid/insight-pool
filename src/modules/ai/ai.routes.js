const express = require('express');
const router = express.Router();
const aiController = require('./ai.controller');
const authMiddleware = require('../../middlewares/auth.middleware');
const roleMiddleware = require('../../middlewares/role.middleware');

// The whole AI module is ADMIN only
router.use(authMiddleware);
router.use(roleMiddleware(['ADMIN']));

router.get('/settings', aiController.getSettings);
router.put('/settings', aiController.updateSettings);
router.get('/usage', aiController.getUsage);
router.post('/chat', aiController.chat);
router.get('/summary', aiController.getSummary);
router.put('/summary', aiController.updateSummary);
router.post('/summary/run', aiController.runSummary);

module.exports = router;
