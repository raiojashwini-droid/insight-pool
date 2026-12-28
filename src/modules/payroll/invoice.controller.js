const invoiceService = require('./invoice.service');
const { getOrganizationId } = require('../../utils/orgId');
const { successResponse, errorResponse } = require('../../utils/response');

// Runs one invoice action and answers in the usual shape
const handle = (fallback, okMessage, status, action) => async (req, res) => {
    try {
        const organizationId = await getOrganizationId(req);
        const data = await action(organizationId, req, { employeeId: req.user && req.user.employeeId }, req.ip);
        return successResponse(res, data, okMessage, status);
    } catch (error) {
        if (!error.statusCode) console.error(`${fallback}:`, error);
        return errorResponse(res, error.message || 'Internal server error', error.statusCode || 500);
    }
};

const body = (req) => req.body || {};

const getInvoices = handle('Error fetching invoices', 'Invoices retrieved successfully', 200,
    (org) => invoiceService.getInvoices(org));

const getInvoice = handle('Error fetching invoice', 'Invoice retrieved successfully', 200,
    (org, req) => invoiceService.getInvoice(org, req.params.id));

const createInvoice = handle('Error creating invoice', 'Invoice created successfully', 201, async (org, req, admin, ip) => {
    const data = body(req);
    if (!data.clientName || !data.amount) {
        const err = new Error('Client name and amount are required');
        err.statusCode = 400;
        throw err;
    }
    return invoiceService.createInvoice(org, data, admin, ip);
});

const previewFromTime = handle('Error building invoice preview', 'Invoice preview ready', 200,
    (org, req) => invoiceService.previewFromTime(org, body(req)));

const createFromTime = handle('Error creating invoice from time', 'Invoice created successfully', 201,
    (org, req, admin, ip) => invoiceService.createFromTime(org, body(req), admin, ip));

const updateInvoice = handle('Error updating invoice', 'Invoice updated successfully', 200,
    (org, req, admin, ip) => invoiceService.updateInvoice(org, req.params.id, body(req), admin, ip));

const sendInvoice = handle('Error sending invoice', 'Invoice sent', 200,
    (org, req, admin, ip) => invoiceService.sendInvoice(org, req.params.id, admin, ip));

const markPaid = handle('Error marking invoice paid', 'Invoice marked as paid', 200,
    (org, req, admin, ip) => invoiceService.markPaid(org, req.params.id, body(req), admin, ip));

const cancelInvoice = handle('Error cancelling invoice', 'Invoice cancelled', 200,
    (org, req, admin, ip) => invoiceService.cancelInvoice(org, req.params.id, admin, ip));

const deleteInvoice = handle('Error deleting invoice', 'Invoice deleted', 200,
    (org, req, admin, ip) => invoiceService.deleteInvoice(org, req.params.id, admin, ip));

const getInvoiceHtml = handle('Error building invoice page', 'Invoice page ready', 200,
    async (org, req) => ({ html: await invoiceService.getInvoiceHtml(org, req.params.id) }));

module.exports = {
    getInvoices, getInvoice, createInvoice, previewFromTime, createFromTime, updateInvoice,
    sendInvoice, markPaid, cancelInvoice, deleteInvoice, getInvoiceHtml
};
