const express = require('express');
const router = express.Router();
const { access } = require('../../middlewares/access.middleware');
const payrollController = require('./payroll.controller');
const invoiceController = require('./invoice.controller');
const cloudPayrollController = require('./cloudPayroll.controller');
const authMiddleware = require('../../middlewares/auth.middleware');
const roleMiddleware = require('../../middlewares/role.middleware');

router.use(authMiddleware);
router.use(roleMiddleware(['ADMIN', 'MANAGER']));

router.get('/summary', access(), payrollController.getPayrollSummary);
router.get('/records', access(), payrollController.getPayrollRecords);
router.post('/email-slip', access(), payrollController.emailPayslip);

// Direct Cloud Payroll Integrations (Gusto, ADP, QuickBooks)
router.get('/integrations/status', roleMiddleware(['ADMIN']), cloudPayrollController.getAllStatus);
router.get('/integrations/:provider/status', roleMiddleware(['ADMIN']), cloudPayrollController.getProviderStatus);
router.post('/integrations/:provider/config', roleMiddleware(['ADMIN']), cloudPayrollController.saveConfig);
router.post('/integrations/:provider/test', roleMiddleware(['ADMIN']), cloudPayrollController.testConnection);
router.post('/integrations/:provider/sync', roleMiddleware(['ADMIN']), cloudPayrollController.syncPayroll);

// Invoice Routes
// Client invoices are the company's income: admin only (a manager uses Payroll for the team's pay)
router.get('/invoices', roleMiddleware(['ADMIN']), invoiceController.getInvoices);
router.post('/invoices', roleMiddleware(['ADMIN']), invoiceController.createInvoice);
router.post('/invoices/preview', roleMiddleware(['ADMIN']), invoiceController.previewFromTime);
router.post('/invoices/from-time', roleMiddleware(['ADMIN']), invoiceController.createFromTime);
router.get('/invoices/:id', roleMiddleware(['ADMIN']), invoiceController.getInvoice);
router.get('/invoices/:id/html', roleMiddleware(['ADMIN']), invoiceController.getInvoiceHtml);
router.put('/invoices/:id', roleMiddleware(['ADMIN']), invoiceController.updateInvoice);
router.post('/invoices/:id/send', roleMiddleware(['ADMIN']), invoiceController.sendInvoice);
router.post('/invoices/:id/mark-paid', roleMiddleware(['ADMIN']), invoiceController.markPaid);
router.post('/invoices/:id/cancel', roleMiddleware(['ADMIN']), invoiceController.cancelInvoice);
router.delete('/invoices/:id', roleMiddleware(['ADMIN']), invoiceController.deleteInvoice);

module.exports = router;
