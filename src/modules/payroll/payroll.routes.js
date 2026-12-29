const express = require('express');
const router = express.Router();
const { access } = require('../../middlewares/access.middleware');
const payrollController = require('./payroll.controller');
const invoiceController = require('./invoice.controller');
const cloudPayrollController = require('./cloudPayroll.controller');
const authMiddleware = require('../../middlewares/auth.middleware');
const roleMiddleware = require('../../middlewares/role.middleware');

router.use(authMiddleware);
// Pay, payslips and invoices are for the admin only (a person reads their own payslip through /salary/my-payslips)
router.use(roleMiddleware(['ADMIN']));

router.get('/summary', access(), payrollController.getPayrollSummary);
router.get('/records', access(), payrollController.getPayrollRecords);
router.post('/email-slip', access(), payrollController.emailPayslip);

// Direct Cloud Payroll Integrations (Gusto, ADP, QuickBooks)
router.get('/integrations/status', cloudPayrollController.getAllStatus);
router.get('/integrations/:provider/status', cloudPayrollController.getProviderStatus);
router.post('/integrations/:provider/config', cloudPayrollController.saveConfig);
router.post('/integrations/:provider/test', cloudPayrollController.testConnection);
router.post('/integrations/:provider/sync', cloudPayrollController.syncPayroll);

// Invoice Routes
router.get('/invoices', invoiceController.getInvoices);
router.post('/invoices', invoiceController.createInvoice);
router.post('/invoices/preview', invoiceController.previewFromTime);
router.post('/invoices/from-time', invoiceController.createFromTime);
router.get('/invoices/:id', invoiceController.getInvoice);
router.get('/invoices/:id/html', invoiceController.getInvoiceHtml);
router.put('/invoices/:id', invoiceController.updateInvoice);
router.post('/invoices/:id/send', invoiceController.sendInvoice);
router.post('/invoices/:id/mark-paid', invoiceController.markPaid);
router.post('/invoices/:id/cancel', invoiceController.cancelInvoice);
router.delete('/invoices/:id', invoiceController.deleteInvoice);

module.exports = router;
