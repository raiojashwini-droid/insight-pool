const express = require('express');
const router = express.Router();
const { access } = require('../../middlewares/access.middleware');
const teamsController = require('./teams.controller');
const authMiddleware = require('../../middlewares/auth.middleware');
const roleMiddleware = require('../../middlewares/role.middleware');

router.get('/', authMiddleware, teamsController.getTeams);
router.post('/', authMiddleware, roleMiddleware(['ADMIN', 'MANAGER']), access(), teamsController.createTeam);
router.put('/:id', authMiddleware, roleMiddleware(['ADMIN', 'MANAGER']), access({ id: 'team' }), teamsController.updateTeam);
router.delete('/:id', authMiddleware, roleMiddleware(['ADMIN']), access({ id: 'team' }), teamsController.deleteTeam);

module.exports = router;
