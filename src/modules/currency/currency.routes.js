const express = require('express');
const router = express.Router();
const currencyController = require('./currency.controller');
const authMiddleware = require('../../middlewares/auth.middleware');
const roleMiddleware = require('../../middlewares/role.middleware');

router.use(authMiddleware);

// Everyone signed in reads the organization currency; only an admin previews or switches it
router.get('/', currencyController.getSettings);
router.get('/preview', roleMiddleware(['ADMIN']), currencyController.preview);
router.post('/switch', roleMiddleware(['ADMIN']), currencyController.switchCurrency);

module.exports = router;
