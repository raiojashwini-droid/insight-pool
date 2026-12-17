const express = require('express');
const router = express.Router();
const { access } = require('../../middlewares/access.middleware');
const projectsController = require('./projects.controller');
const authMiddleware = require('../../middlewares/auth.middleware');
const roleMiddleware = require('../../middlewares/role.middleware');

// All project routes require authentication
router.use(authMiddleware);

router.post('/', roleMiddleware(['ADMIN', 'MANAGER']), access(), projectsController.createProject);
router.get('/', access(), projectsController.getProjects);
router.post('/assign', roleMiddleware(['ADMIN', 'MANAGER']), access(), projectsController.assignEmployees);
router.post('/log-time', access(), projectsController.logTime);
router.put('/:id', roleMiddleware(['ADMIN', 'MANAGER']), access({ id: 'project' }), projectsController.updateProject);
router.delete('/:id', roleMiddleware(['ADMIN', 'MANAGER']), access({ id: 'project' }), projectsController.deleteProject);

module.exports = router;
