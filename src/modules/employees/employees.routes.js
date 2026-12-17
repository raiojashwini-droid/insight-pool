const express = require('express');
const router = express.Router();
const { access, protectAccounts } = require('../../middlewares/access.middleware');
const employeesController = require('./employees.controller');
const authMiddleware = require('../../middlewares/auth.middleware');
const roleMiddleware = require('../../middlewares/role.middleware');

router.get('/', authMiddleware, access(), employeesController.getEmployees);
router.get('/:id', authMiddleware, access({ id: 'employee' }), employeesController.getEmployeeById);
router.post('/', authMiddleware, roleMiddleware(['ADMIN', 'MANAGER']), protectAccounts(), access(), employeesController.inviteEmployee);
router.post('/invite', authMiddleware, roleMiddleware(['ADMIN', 'MANAGER']), protectAccounts(), access(), employeesController.inviteEmployee);
router.put('/:id', authMiddleware, roleMiddleware(['ADMIN', 'MANAGER']), access({ id: 'employee' }), protectAccounts('employee'), employeesController.updateEmployee);
router.delete('/:id', authMiddleware, roleMiddleware(['ADMIN']), access({ id: 'employee' }), employeesController.deleteEmployee);

module.exports = router;
