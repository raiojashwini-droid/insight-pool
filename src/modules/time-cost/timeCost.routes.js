const express = require('express');
const router = express.Router();
const { access } = require('../../middlewares/access.middleware');
const authMiddleware = require('../../middlewares/auth.middleware');
const roleMiddleware = require('../../middlewares/role.middleware');
const controller = require('./timeCost.controller');

// Cost and profit are for the admin only
router.use(authMiddleware);
router.use(roleMiddleware(['ADMIN']));

router.get('/summary', controller.summary);
router.get('/project', access(), controller.project);
router.get('/export', access(), controller.exportCsv);

module.exports = router;
