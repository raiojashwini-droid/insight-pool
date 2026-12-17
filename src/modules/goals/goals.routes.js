const express = require('express');
const router = express.Router();
const roleMiddleware = require('../../middlewares/role.middleware');
const { access } = require('../../middlewares/access.middleware');
const prisma = require('../../config/db');

// Admins and managers, or an employee who is a stakeholder of the goal
const stakeholderOnly = async (req, res, next) => {
    try {
        if (['ADMIN', 'MANAGER'].includes(req.user.role)) return next();
        const link = await prisma.goalStakeholder.findFirst({
            where: { goalId: req.params.id, employeeId: req.user.employeeId || '' }
        });
        if (!link) return res.status(403).json({ success: false, message: 'Access denied' });
        return next();
    } catch (err) {
        return next(err);
    }
};
const goalsController = require('./goals.controller');
const authMiddleware = require('../../middlewares/auth');

// Apply auth middleware to all goal routes
router.use(authMiddleware);

router.post('/', roleMiddleware(['ADMIN', 'MANAGER']), access(), goalsController.createGoal);
router.get('/', goalsController.getGoals);
router.put('/:id', roleMiddleware(['ADMIN', 'MANAGER']), access({ id: 'goal' }), goalsController.updateGoal);
router.delete('/:id', roleMiddleware(['ADMIN', 'MANAGER']), access({ id: 'goal' }), goalsController.deleteGoal);
router.post('/:id/activities', access({ id: 'goal' }), stakeholderOnly, goalsController.addActivity);

module.exports = router;
