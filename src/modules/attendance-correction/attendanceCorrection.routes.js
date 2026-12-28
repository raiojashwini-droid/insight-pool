const express = require('express');
const router = express.Router();
const { access } = require('../../middlewares/access.middleware');
const authMiddleware = require('../../middlewares/auth.middleware');
const roleMiddleware = require('../../middlewares/role.middleware');
const controller = require('./attendanceCorrection.controller');

router.use(authMiddleware);

router.get('/', access(), controller.list);
router.post('/', controller.create);
router.post('/admin-edit', roleMiddleware(['ADMIN']), access(), controller.adminEdit);
router.put('/:id', roleMiddleware(['ADMIN']), controller.edit);
router.patch('/:id/review', roleMiddleware(['ADMIN', 'MANAGER']), controller.review);
router.delete('/:id', controller.cancel);

module.exports = router;
