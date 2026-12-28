const prisma = require('../../config/db');
const { getOrgCurrency } = require('../../utils/orgCurrency');
const { roundMoney } = require('../../utils/money');
const { mondayOf, addDays } = require('../../utils/timesheetCalc');
const { tzOffsetMinutes } = require('../../utils/orgTime');
const { createAuditLog } = require('../../utils/audit.util');
const { sendMail } = require('../../utils/email.service');
const { invoicePage, invoiceEmail } = require('./invoice.template');

const fail = (message, statusCode = 400) => {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
};

const KEY = /^\d{4}-\d{2}-\d{2}$/;
const dayDate = (key) => new Date(`${key}T00:00:00Z`);
const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
const PAY_METHODS = ['BANK_TRANSFER', 'UPI', 'CASH', 'CHEQUE', 'CARD', 'OTHER'];

// "Sent but past the due date" is worked out when read, so no job has to run at night
const withDisplayStatus = (invoice) => {
    if (!invoice) return invoice;
    const late = ['SENT', 'PENDING'].includes(invoice.status) && new Date(invoice.dueDate).getTime() < Date.now();
    return { ...invoice, displayStatus: late ? 'OVERDUE' : invoice.status };
};

const getOrg = async (organizationId) => {
    const org = await prisma.organization.findUnique({
        where: { id: organizationId },
        select: { legalName: true, timeZone: true, currency: true }
    });
    return org || {};
};

const loadInvoice = async (organizationId, id) => {
    const invoice = await prisma.invoice.findFirst({ where: { id, organizationId }, include: { items: true } });
    if (!invoice) throw fail('Invoice not found', 404);
    return invoice;
};

const audit = (organizationId, admin, ip, action, invoice, extra = {}) => createAuditLog({
    organizationId,
    userId: admin && admin.employeeId,
    action,
    status: 'Success',
    ipAddress: ip,
    metadata: { invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, amount: invoice.amount, ...extra }
});

// Frees the time of an invoice, so it can be billed again
const releaseTime = (invoiceId) => prisma.projectTimeLog.updateMany({ where: { invoiceId }, data: { invoiceId: null } });

/** The next INV-001 style number (numbers are unique across the system, so the highest one anywhere is used) */
const nextInvoiceNumber = async () => {
    const all = await prisma.invoice.findMany({ select: { invoiceNumber: true } });
    let max = 0;
    for (const row of all) {
        const m = /^INV-(\d+)$/.exec(row.invoiceNumber || '');
        if (m) max = Math.max(max, parseInt(m[1], 10));
    }
    return `INV-${String(max + 1).padStart(3, '0')}`;
};

const defaultDue = () => { const d = new Date(); d.setDate(d.getDate() + 30); return d; };
const parseDue = (value) => {
    if (!value) return defaultDue();
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? defaultDue() : d;
};

const getInvoices = async (organizationId) => {
    const rows = await prisma.invoice.findMany({
        where: { organizationId },
        include: { items: true },
        orderBy: { createdAt: 'desc' }
    });
    return rows.map(withDisplayStatus);
};

const getInvoice = async (organizationId, id) => withDisplayStatus(await loadInvoice(organizationId, id));

/** Manual invoice (the old form): the admin types the amount */
const createInvoice = async (organizationId, data, admin, ip) => {
    const invoiceNumber = await nextInvoiceNumber();
    const amount = roundMoney(num(data.amount));
    if (!(amount > 0)) throw fail('Amount must be more than 0');
    const created = await prisma.invoice.create({
        data: {
            clientName: String(data.clientName).trim(),
            clientEmail: data.clientEmail ? String(data.clientEmail).trim() : null,
            notes: data.notes || null,
            amount,
            subtotal: amount,
            currency: await getOrgCurrency(organizationId),
            invoiceNumber,
            organizationId,
            dueDate: parseDue(data.dueDate)
        }
    });
    await audit(organizationId, admin, ip, 'Invoice created', created);
    return withDisplayStatus(created);
};

/**
 * What can be billed for a project in a period.
 * Only time of a person whose timesheet for that week is APPROVED counts.
 * Time already on another invoice is left out, so nothing is billed twice.
 */
const buildBilling = async (organizationId, { projectId, periodStart, periodEnd }) => {
    if (!projectId) throw fail('Choose a project');
    if (!KEY.test(periodStart || '') || !KEY.test(periodEnd || '')) throw fail('Choose a valid period (start and end date)');
    if (periodStart > periodEnd) throw fail('The period start must be before the end');
    if (periodEnd > addDays(periodStart, 366)) throw fail('Choose a period of one year or less');

    const project = await prisma.project.findFirst({ where: { id: projectId, organizationId } });
    if (!project) throw fail('Project not found', 404);

    const org = await getOrg(organizationId);
    const offsetMin = tzOffsetMinutes(org.timeZone, dayDate(periodStart));
    const from = new Date(dayDate(periodStart).getTime() - offsetMin * 60000);
    const to = new Date(dayDate(addDays(periodEnd, 1)).getTime() - offsetMin * 60000);

    const logs = await prisma.projectTimeLog.findMany({
        where: { projectId, loggedAt: { gte: from, lt: to } },
        select: { id: true, employeeId: true, duration: true, loggedAt: true, invoiceId: true }
    });

    const weekOf = (log) => mondayOf(new Date(new Date(log.loggedAt).getTime() + offsetMin * 60000).toISOString().slice(0, 10));
    const employeeIds = [...new Set(logs.map((l) => l.employeeId))];
    const approvedWeeks = new Set();
    if (employeeIds.length) {
        const sheets = await prisma.timesheet.findMany({
            where: { organizationId, employeeId: { in: employeeIds }, status: 'APPROVED' },
            select: { employeeId: true, weekStart: true }
        });
        sheets.forEach((s) => approvedWeeks.add(`${s.employeeId}|${s.weekStart}`));
    }
    const people = employeeIds.length
        ? await prisma.employee.findMany({ where: { id: { in: employeeIds } }, select: { id: true, fullName: true } })
        : [];
    const nameOf = Object.fromEntries(people.map((p) => [p.id, p.fullName]));

    const byPerson = new Map();
    let notApprovedSeconds = 0;
    let alreadyInvoicedSeconds = 0;
    for (const log of logs) {
        const seconds = Math.max(0, num(log.duration));
        if (log.invoiceId) { alreadyInvoicedSeconds += seconds; continue; }
        if (!approvedWeeks.has(`${log.employeeId}|${weekOf(log)}`)) { notApprovedSeconds += seconds; continue; }
        const row = byPerson.get(log.employeeId) || { employeeId: log.employeeId, seconds: 0, logIds: [] };
        row.seconds += seconds;
        row.logIds.push(log.id);
        byPerson.set(log.employeeId, row);
    }

    const rate = num(project.billableRate);
    const items = [...byPerson.values()]
        .filter((row) => row.seconds > 0)
        .map((row) => ({
            employeeId: row.employeeId,
            employeeName: nameOf[row.employeeId] || 'Employee',
            seconds: row.seconds,
            hours: Math.round((row.seconds / 3600) * 100) / 100,
            logIds: row.logIds
        }))
        .sort((a, b) => a.employeeName.localeCompare(b.employeeName));

    return {
        project: { id: project.id, name: project.name, clientName: project.clientName || '', billableRate: rate },
        periodStart,
        periodEnd,
        currency: await getOrgCurrency(organizationId),
        items,
        notApprovedHours: Math.round((notApprovedSeconds / 3600) * 100) / 100,
        alreadyInvoicedHours: Math.round((alreadyInvoicedSeconds / 3600) * 100) / 100
    };
};

/** Totals from the lines: subtotal - discount, then tax on what is left */
const totalsOf = (lines, taxPercent, discount) => {
    const subtotal = roundMoney(lines.reduce((sum, l) => sum + l.amount, 0));
    const disc = Math.min(Math.max(num(discount), 0), subtotal);
    const pct = Math.min(Math.max(num(taxPercent), 0), 100);
    const taxAmount = roundMoney(((subtotal - disc) * pct) / 100);
    return { subtotal, discount: roundMoney(disc), taxPercent: pct, taxAmount, amount: roundMoney(subtotal - disc + taxAmount) };
};

/** Preview for the admin: the billing lines with amounts, nothing is saved */
const previewFromTime = async (organizationId, input) => {
    const billing = await buildBilling(organizationId, input);
    const rate = input.rate !== undefined && input.rate !== null && input.rate !== '' ? Math.max(num(input.rate), 0) : billing.project.billableRate;
    const removed = new Set(Array.isArray(input.removeEmployeeIds) ? input.removeEmployeeIds : []);
    const items = billing.items.map(({ logIds, ...item }) => ({ ...item, rate, amount: roundMoney(item.hours * rate), removed: removed.has(item.employeeId) }));
    return { ...billing, rate, items, totals: totalsOf(items.filter((i) => !i.removed), input.taxPercent, input.discount) };
};

/** Save the invoice (Draft) and mark that time as billed */
const createFromTime = async (organizationId, input, admin, ip) => {
    const billing = await buildBilling(organizationId, input);
    const rate = input.rate !== undefined && input.rate !== null && input.rate !== '' ? Math.max(num(input.rate), 0) : billing.project.billableRate;
    const removed = new Set(Array.isArray(input.removeEmployeeIds) ? input.removeEmployeeIds : []);
    const kept = billing.items.filter((item) => !removed.has(item.employeeId));
    if (!kept.length) throw fail('There is no approved time to bill for this project and period');
    if (!(rate > 0)) throw fail('This project has no billing rate. Set a rate on the project, or type one here.');

    const lines = kept.map((item) => ({
        employeeId: item.employeeId,
        description: `${billing.project.name} - ${item.employeeName}`,
        hours: item.hours,
        rate,
        amount: roundMoney(item.hours * rate)
    }));
    const totals = totalsOf(lines, input.taxPercent, input.discount);
    if (!(totals.amount > 0)) throw fail('The invoice total must be more than 0');

    const clientName = String(input.clientName || billing.project.clientName || '').trim();
    if (!clientName) throw fail('Client name is required');

    const invoiceNumber = await nextInvoiceNumber();
    const logIds = kept.flatMap((item) => item.logIds);

    const invoice = await prisma.$transaction(async (tx) => {
        const created = await tx.invoice.create({
            data: {
                invoiceNumber,
                clientName,
                clientEmail: input.clientEmail ? String(input.clientEmail).trim() : null,
                notes: input.notes || null,
                currency: billing.currency,
                organizationId,
                dueDate: parseDue(input.dueDate),
                projectId: billing.project.id,
                periodStart: dayDate(billing.periodStart),
                periodEnd: dayDate(billing.periodEnd),
                subtotal: totals.subtotal,
                taxPercent: totals.taxPercent,
                taxAmount: totals.taxAmount,
                discount: totals.discount,
                amount: totals.amount,
                items: { create: lines }
            },
            include: { items: true }
        });
        // Only time that is still free is taken, so two invoices cannot grab the same time
        await tx.projectTimeLog.updateMany({ where: { id: { in: logIds }, invoiceId: null }, data: { invoiceId: created.id } });
        return created;
    });

    await audit(organizationId, admin, ip, 'Invoice created from approved time', invoice, { projectId: billing.project.id, period: `${billing.periodStart} to ${billing.periodEnd}`, hours: kept.reduce((s, i) => s + i.hours, 0) });
    return withDisplayStatus(invoice);
};

/** Draft only: details and tax / discount. A time-based invoice gets its total worked out again. */
const updateInvoice = async (organizationId, id, data, admin, ip) => {
    const invoice = await loadInvoice(organizationId, id);
    if (invoice.status !== 'DRAFT') throw fail('Only a draft invoice can be edited');

    const patch = {};
    if (data.clientName !== undefined) {
        if (!String(data.clientName).trim()) throw fail('Client name is required');
        patch.clientName = String(data.clientName).trim();
    }
    if (data.clientEmail !== undefined) patch.clientEmail = data.clientEmail ? String(data.clientEmail).trim() : null;
    if (data.notes !== undefined) patch.notes = data.notes || null;
    if (data.dueDate !== undefined) patch.dueDate = parseDue(data.dueDate);

    if (invoice.items.length) {
        if (data.taxPercent !== undefined || data.discount !== undefined) {
            const totals = totalsOf(invoice.items, data.taxPercent !== undefined ? data.taxPercent : invoice.taxPercent, data.discount !== undefined ? data.discount : invoice.discount);
            Object.assign(patch, { subtotal: totals.subtotal, discount: totals.discount, taxPercent: totals.taxPercent, taxAmount: totals.taxAmount, amount: totals.amount });
        }
    } else if (data.amount !== undefined) {
        const amount = roundMoney(num(data.amount));
        if (!(amount > 0)) throw fail('Amount must be more than 0');
        Object.assign(patch, { amount, subtotal: amount });
    }

    const updated = await prisma.invoice.update({ where: { id }, data: patch, include: { items: true } });
    await audit(organizationId, admin, ip, 'Invoice edited', updated);
    return withDisplayStatus(updated);
};

/** Mail the invoice to the client. Draft becomes Sent; sending again just mails it again. */
const sendInvoice = async (organizationId, id, admin, ip) => {
    const invoice = await loadInvoice(organizationId, id);
    if (!['DRAFT', 'SENT', 'PENDING'].includes(invoice.status)) throw fail(`A ${invoice.status.toLowerCase()} invoice cannot be sent`);
    if (!invoice.clientEmail) throw fail("Add the client's email to the invoice first");

    const org = await getOrg(organizationId);
    const company = org.legalName || 'Your company';
    const mail = invoiceEmail(invoice, company);
    const result = await sendMail({ to: invoice.clientEmail, subject: mail.subject, html: mail.html, text: mail.text });
    if (!result.sent && !result.simulated) throw fail(`The email could not be sent: ${result.error || 'unknown error'}`, 502);

    const updated = await prisma.invoice.update({ where: { id }, data: { status: 'SENT', sentAt: new Date() }, include: { items: true } });
    await audit(organizationId, admin, ip, 'Invoice sent', updated, { to: invoice.clientEmail, simulated: !!result.simulated });
    return { invoice: withDisplayStatus(updated), emailSimulated: !!result.simulated };
};

const markPaid = async (organizationId, id, data, admin, ip) => {
    const invoice = await loadInvoice(organizationId, id);
    if (invoice.status === 'PAID') throw fail('This invoice is already paid');
    if (invoice.status === 'CANCELLED') throw fail('A cancelled invoice cannot be paid');

    const method = data.paymentMethod ? String(data.paymentMethod).toUpperCase() : null;
    if (method && !PAY_METHODS.includes(method)) throw fail('Choose a valid payment method');
    const paidAt = data.paidAt ? new Date(data.paidAt) : new Date();
    if (Number.isNaN(paidAt.getTime())) throw fail('Choose a valid payment date');
    if (paidAt.getTime() > Date.now() + 24 * 3600 * 1000) throw fail('The payment date cannot be in the future');

    const updated = await prisma.invoice.update({
        where: { id },
        data: { status: 'PAID', paidAt, paymentMethod: method, paymentRef: data.paymentRef ? String(data.paymentRef).trim() : null },
        include: { items: true }
    });
    await audit(organizationId, admin, ip, 'Invoice marked paid', updated, { method, reference: data.paymentRef || null });
    return withDisplayStatus(updated);
};

/** Cancel an unpaid invoice. Its time is free to be billed again. */
const cancelInvoice = async (organizationId, id, admin, ip) => {
    const invoice = await loadInvoice(organizationId, id);
    if (invoice.status === 'PAID') throw fail('A paid invoice cannot be cancelled');
    if (invoice.status === 'CANCELLED') throw fail('This invoice is already cancelled');
    const updated = await prisma.invoice.update({ where: { id }, data: { status: 'CANCELLED' }, include: { items: true } });
    await releaseTime(id);
    await audit(organizationId, admin, ip, 'Invoice cancelled', updated);
    return withDisplayStatus(updated);
};

/** Draft only. Its time is free again. */
const deleteInvoice = async (organizationId, id, admin, ip) => {
    const invoice = await loadInvoice(organizationId, id);
    if (invoice.status !== 'DRAFT') throw fail('Only a draft invoice can be deleted. Cancel it instead.');
    await releaseTime(id);
    await prisma.invoice.delete({ where: { id } });
    await audit(organizationId, admin, ip, 'Invoice deleted', invoice);
    return { id };
};

/** The printable page (also what the client gets by email) */
const getInvoiceHtml = async (organizationId, id) => {
    const invoice = await loadInvoice(organizationId, id);
    const org = await getOrg(organizationId);
    return invoicePage(invoice, org.legalName || 'Your company');
};

module.exports = {
    getInvoices, getInvoice, createInvoice, previewFromTime, createFromTime, updateInvoice,
    sendInvoice, markPaid, cancelInvoice, deleteInvoice, getInvoiceHtml,
    // for tests
    totalsOf, withDisplayStatus
};
