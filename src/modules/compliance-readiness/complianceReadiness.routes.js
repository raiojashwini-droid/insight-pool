const express = require('express');
const router = express.Router();
const roleMiddleware = require('../../middlewares/role.middleware');
const { access } = require('../../middlewares/access.middleware');
const complianceReadinessController = require('./complianceReadiness.controller');
const authMiddleware = require('../../middlewares/auth.middleware');

router.get('/assessment', authMiddleware, roleMiddleware(['ADMIN']), access(), complianceReadinessController.getAssessment);
router.get('/evidence-package', authMiddleware, roleMiddleware(['ADMIN']), access(), complianceReadinessController.downloadEvidencePackage);

module.exports = router;
