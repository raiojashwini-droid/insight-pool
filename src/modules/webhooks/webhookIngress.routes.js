const express = require('express');
const router = express.Router();
const roleMiddleware = require('../../middlewares/role.middleware');
const webhookIngressController = require('./webhookIngress.controller');
const authMiddleware = require('../../middlewares/auth.middleware');
const { webhookLimiter } = require('../../middlewares/rateLimit.middleware');

// Public Webhook Ingress (Authenticated via signature/token check)
router.post('/ingress/:provider', webhookLimiter, webhookIngressController.handleIngress);

// Protected Webhook Management Routes (Require JWT)
router.get('/logs', authMiddleware, roleMiddleware(['ADMIN']), webhookIngressController.getLogs);
router.get('/config', authMiddleware, roleMiddleware(['ADMIN']), webhookIngressController.getConfig);
router.post('/secret', authMiddleware, roleMiddleware(['ADMIN']), webhookIngressController.createSecret);

module.exports = router;
