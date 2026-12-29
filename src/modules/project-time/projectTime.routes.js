const express = require('express');
const router = express.Router();
const { access } = require('../../middlewares/access.middleware');
const authMiddleware = require('../../middlewares/auth.middleware');
const roleMiddleware = require('../../middlewares/role.middleware');
const controller = require('./projectTime.controller');

router.use(authMiddleware);

const admin = roleMiddleware(['ADMIN']);

// Weekly approval: everyone submits their own week, only an admin decides
router.post('/submit', access(), controller.submitWeek);
router.get('/approvals', admin, controller.listApprovals);
router.post('/review', admin, access(), controller.reviewWeek);
router.post('/reopen', admin, access(), controller.reopenWeek);

router.get('/options', access(), controller.options);
router.get('/', access(), controller.list);
router.post('/', access(), controller.create);
router.put('/:id', access({ id: 'projectTime' }), controller.update);
router.delete('/:id', access({ id: 'projectTime' }), controller.remove);

module.exports = router;
