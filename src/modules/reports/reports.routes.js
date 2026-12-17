const express = require('express');
const router = express.Router();
const roleMiddleware = require('../../middlewares/role.middleware');
const { access } = require('../../middlewares/access.middleware');
const reportsController = require('./reports.controller');
const authMiddleware = require('../../middlewares/auth.middleware');

router.get('/', authMiddleware, roleMiddleware(['ADMIN', 'MANAGER']), access(), reportsController.getReportData);

module.exports = router;
