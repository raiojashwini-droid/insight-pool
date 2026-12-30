const express = require('express');
const router = express.Router();
const { access } = require('../../middlewares/access.middleware');
const tasksController = require('./tasks.controller');
const detailsController = require('./tasks.details.controller');
const authMiddleware = require('../../middlewares/auth.middleware');
const roleMiddleware = require('../../middlewares/role.middleware');

router.use(authMiddleware);

// Task Timer Routes (Declared before generic /:id routes)
router.get('/timer/active', access(), tasksController.getActiveTimer);
router.post('/timer/start', access(), tasksController.startTimer);
router.post('/timer/stop', access(), tasksController.stopTimer);
router.post('/:id/timer/start', access({ id: 'task' }), tasksController.startTimer);
router.post('/:id/timer/stop', access({ id: 'task' }), tasksController.stopTimer);
router.get('/:id/time-logs', access({ id: 'task' }), tasksController.getTaskTimeLogs);

// Task details, subtasks, comments and review
router.get('/:id/details', access({ id: 'task' }), detailsController.getDetails);
router.post('/:id/subtasks', roleMiddleware(['ADMIN', 'MANAGER']), access({ id: 'task' }), detailsController.addSubtask);
router.patch('/:id/subtasks/:subtaskId', access({ id: 'task' }), detailsController.setSubtaskDone);
router.delete('/:id/subtasks/:subtaskId', roleMiddleware(['ADMIN', 'MANAGER']), access({ id: 'task' }), detailsController.deleteSubtask);
router.post('/:id/comments', access({ id: 'task' }), detailsController.addComment);
router.post('/:id/mark-done', access({ id: 'task' }), detailsController.markDone);
router.post('/:id/review', roleMiddleware(['ADMIN', 'MANAGER']), access({ id: 'task' }), detailsController.review);

router.post('/', roleMiddleware(['ADMIN', 'MANAGER']), access(), tasksController.createTask);
router.get('/', access(), tasksController.getTasks);
router.get('/board', access(), tasksController.getBoardTasks);
router.get('/analytics/cycle-time', access(), tasksController.getCycleTimeAnalytics);
router.patch('/:id/status', access({ id: 'task' }), tasksController.updateTaskStatus);
router.patch('/:id', roleMiddleware(['ADMIN', 'MANAGER']), access({ id: 'task' }), tasksController.updateTask);
router.delete('/:id', roleMiddleware(['ADMIN', 'MANAGER']), access({ id: 'task' }), tasksController.deleteTask);

module.exports = router;
