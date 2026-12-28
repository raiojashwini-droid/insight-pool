const express = require('express');
const router = express.Router();
const salaryController = require('./salary.controller');
const authMiddleware = require('../../middlewares/auth.middleware');
const roleMiddleware = require('../../middlewares/role.middleware');

router.use(authMiddleware);

// Any logged-in person: their OWN finalized payslips (the person comes from the login, not from the request)
router.get('/my-payslips', salaryController.myPayslips);
router.get('/my-payslips/:month', salaryController.myPayslip);

// Admin and manager (a manager only for their own team, checked in the service): finalized payslips
router.get('/payslips', roleMiddleware(['ADMIN', 'MANAGER']), salaryController.listPayslips);
router.get('/payslips/:employeeId/:month', roleMiddleware(['ADMIN', 'MANAGER']), salaryController.getPayslip);

// Everything below is for an admin only: salary is sensitive
router.use(roleMiddleware(['ADMIN']));

router.get('/rules', salaryController.getRules);
router.put('/rules', salaryController.saveRules);
router.get('/employees/:employeeId', salaryController.getEmployeeSalary);
router.put('/employees/:employeeId', salaryController.saveStructure);
router.put('/employees/:employeeId/mode', salaryController.setMode);
router.get('/employees/:employeeId/preview', salaryController.previewPayslip);
router.post('/payslips/finalize', salaryController.finalizePayslip);
router.post('/payslips/reopen', salaryController.reopenPayslip);

module.exports = router;
