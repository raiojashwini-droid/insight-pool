const express = require('express');
const router = express.Router();
const authMiddleware = require('../../middlewares/auth.middleware');
const roleMiddleware = require('../../middlewares/role.middleware');
const rosterController = require('./roster.controller');

router.use(authMiddleware);

router.get('/templates', rosterController.listTemplates);
router.post('/templates', roleMiddleware(['ADMIN']), rosterController.createTemplate);
router.put('/templates/:id', roleMiddleware(['ADMIN']), rosterController.updateTemplate);
router.delete('/templates/:id', roleMiddleware(['ADMIN']), rosterController.deleteTemplate);

router.get('/week', rosterController.getWeek);
router.put('/cell', roleMiddleware(['ADMIN', 'MANAGER']), rosterController.setCell);
router.put('/employee-week', roleMiddleware(['ADMIN', 'MANAGER']), rosterController.fillWeek);
router.post('/copy-week', roleMiddleware(['ADMIN', 'MANAGER']), rosterController.copyWeek);

module.exports = router;
