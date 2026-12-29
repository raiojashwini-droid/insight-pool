const express = require('express');
const router = express.Router();
const timesheetsController = require('./timesheets.controller');
const authMiddleware = require('../../middlewares/auth.middleware');
const roleMiddleware = require('../../middlewares/role.middleware');

// All timesheets routes require authentication
router.use(authMiddleware);

router.get('/week', timesheetsController.getWeek);
router.post('/submit', timesheetsController.submit);

// Admin and manager (a manager only for their own team, checked in the service)
router.use(roleMiddleware(['ADMIN', 'MANAGER']));
router.get('/approvals/queue', timesheetsController.getApprovalQueue);
router.post('/:id/approve', timesheetsController.approve);
router.post('/:id/reject', timesheetsController.reject);
router.post('/:id/reopen', timesheetsController.reopen);
router.post('/bulk-approve', timesheetsController.bulkApprove);
router.get('/export-csv', timesheetsController.exportPayrollCsv);

module.exports = router;
