const express = require('express');
const router = express.Router();
const roleMiddleware = require('../../middlewares/role.middleware');
const { access } = require('../../middlewares/access.middleware');
const processMiningController = require('./processMining.controller');
const authMiddleware = require('../../middlewares/auth.middleware');

router.get('/discovery', authMiddleware, roleMiddleware(['ADMIN', 'MANAGER']), access(), processMiningController.getProcessDiscovery);
router.get('/export', authMiddleware, roleMiddleware(['ADMIN', 'MANAGER']), access(), processMiningController.exportProcessReport);

module.exports = router;
