const express = require('express');
const router = express.Router();
const authMiddleware = require('../../middlewares/auth.middleware');
const roleMiddleware = require('../../middlewares/role.middleware');
const controller = require('./leaveBalance.controller');

router.use(authMiddleware);

router.get('/', controller.getBalances);
router.get('/team', roleMiddleware(['ADMIN', 'MANAGER']), controller.getTeamBalances);
router.post('/check', controller.check);

router.get('/quotas', roleMiddleware(['ADMIN']), controller.listQuotas);
router.put('/quotas', roleMiddleware(['ADMIN']), controller.setQuota);
router.put('/policy', roleMiddleware(['ADMIN']), controller.setPolicy);
router.delete('/policy', roleMiddleware(['ADMIN']), controller.deletePolicy);
router.post('/preview', roleMiddleware(['ADMIN']), controller.preview);
router.delete('/quotas/:id', roleMiddleware(['ADMIN']), controller.deleteQuota);

module.exports = router;
