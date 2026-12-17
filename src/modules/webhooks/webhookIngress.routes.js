const express = require('express');
const router = express.Router();
const roleMiddleware = require('../../middlewares/role.middleware');
const webhookIngressController = require('./webhookIngress.controller');
const authMiddleware = require('../../middlewares/auth.middleware');

// Public Webhook Ingress (Authenticated via signature/token check)
router.post('/ingress/:provider', webhookIngressController.handleIngress);

// Protected Webhook Management Routes (Require JWT)
router.get('/logs', authMiddleware, roleMiddleware(['ADMIN']), webhookIngressController.getLogs);
router.get('/config', authMiddleware, roleMiddleware(['ADMIN']), webhookIngressController.getConfig);

module.exports = router;
