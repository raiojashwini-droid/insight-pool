const express = require('express');
const router = express.Router();
const { access } = require('../../middlewares/access.middleware');
const controller = require('./phases.controller');
const authMiddleware = require('../../middlewares/auth.middleware');
const roleMiddleware = require('../../middlewares/role.middleware');

const staff = roleMiddleware(['ADMIN', 'MANAGER']);
const admin = roleMiddleware(['ADMIN']);

router.use(authMiddleware);

// Templates (declared before /:id). Everyone on the staff can use one; only an admin changes them.
router.get('/templates', staff, controller.listTemplates);
router.post('/templates', admin, controller.createTemplate);
router.put('/templates/:id', admin, access({ id: 'phaseTemplate' }), controller.updateTemplate);
router.delete('/templates/:id', admin, access({ id: 'phaseTemplate' }), controller.deleteTemplate);
router.post('/apply-template', staff, access(), controller.applyTemplate);

// Phases of a project
router.post('/reorder', staff, access(), controller.reorder);
router.get('/', access(), controller.list);
router.post('/', staff, access(), controller.create);
router.put('/:id', staff, access({ id: 'phase' }), controller.update);
router.delete('/:id', staff, access({ id: 'phase' }), controller.remove);

module.exports = router;
