const prisma = require('../../config/db');
const { getOrgCurrency } = require('../../utils/orgCurrency');
const { roundMoney } = require('../../utils/money');
const { addDays } = require('../../utils/timesheetCalc');
const { createAuditLog } = require('../../utils/audit.util');
const { sendMail } = require('../../utils/email.service');
const { notify } = require('../../utils/notify');
const { invoicePage, invoiceEmail } = require('./invoice.template');

const fail = (message, statusCode = 400) => {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
};

// Admin/manager bell (organisation level, no employee target)
const notifyInvoice = (organizationId, invoice, title, description, type) => notify(organizationId, {
    title, description, type, link: '/payroll',
    metadata: { event: 'invoice', invoiceId: invoice.id, status: invoice.status }
});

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
const releaseTime = (invoiceId, client) => client.projectTimeEntry.updateMany({ where: { invoiceId }, data: { invoiceId: null } });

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
 * What can be billed for a project in a period: approved, billable project time (timer, agent and typed by hand).
 * Time already on another invoice is left out, so nothing is billed twice. One line per phase and person.
 */
const buildBilling = async (organizationId, { projectId, periodStart, periodEnd }) => {
    if (!projectId) throw fail('Choose a project');
    if (!KEY.test(periodStart || '') || !KEY.test(periodEnd || '')) throw fail('Choose a valid period (start and end date)');
    if (periodStart > periodEnd) throw fail('The period start must be before the end');
    if (periodEnd > addDays(periodStart, 366)) throw fail('Choose a period of one year or less');

    const project = await prisma.project.findFirst({ where: { id: projectId, organizationId } });
    if (!project) throw fail('Project not found', 404);

    const entries = await prisma.projectTimeEntry.findMany({
        where: { organizationId, projectId, date: { gte: dayDate(periodStart), lte: dayDate(periodEnd) } },
        select: {
            id: true, employeeId: true, phaseId: true, duration: true, billable: true, status: true, invoiceId: true,
            employee: { select: { fullName: true } },
            phase: { select: { name: true, sortOrder: true } }
        }
    });

    const lines = new Map();
    const skipped = { alreadyInvoiced: 0, nonBillable: 0, notApproved: 0 };
    for (const entry of entries) {
        const reason = (entry.invoiceId && 'alreadyInvoiced') || (!entry.billable && 'nonBillable') || (entry.status !== 'APPROVED' && 'notApproved');
        if (reason) { skipped[reason] += entry.duration; continue; }
        const key = `${entry.employeeId}|${entry.phaseId || ''}`;
        const line = lines.get(key) || {
            key,
            employeeId: entry.employeeId,
            employeeName: entry.employee?.fullName || 'Employee',
            phaseName: entry.phase?.name || '',
            phaseOrder: entry.phase ? entry.phase.sortOrder : Infinity, // time without a phase comes last
            seconds: 0,
            entryIds: []
        };
        line.seconds += entry.duration;
        line.entryIds.push(entry.id);
        lines.set(key, line);
    }

    const rate = num(project.billableRate);
    const toHours = (seconds) => Math.round((seconds / 3600) * 100) / 100;
    const items = [...lines.values()]
        .sort((a, b) => a.phaseOrder - b.phaseOrder || a.phaseName.localeCompare(b.phaseName) || a.employeeName.localeCompare(b.employeeName))
        .map(({ phaseOrder, ...line }) => ({ ...line, hours: toHours(line.seconds) }))
        .filter((line) => line.hours > 0); // under 18 seconds: stays free for a later invoice

    return {
        project: { id: project.id, name: project.name, clientName: project.clientName || '', billableRate: rate },
        periodStart,
        periodEnd,
        currency: await getOrgCurrency(organizationId),
        items,
        notApprovedHours: toHours(skipped.notApproved),
        nonBillableHours: toHours(skipped.nonBillable),
        alreadyInvoicedHours: toHours(skipped.alreadyInvoiced)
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
    const removed = new Set(Array.isArray(input.removeKeys) ? input.removeKeys : []);
    const items = billing.items.map(({ entryIds, ...item }) => ({ ...item, rate, amount: roundMoney(item.hours * rate), removed: removed.has(item.key) }));
    return { ...billing, rate, items, totals: totalsOf(items.filter((i) => !i.removed), input.taxPercent, input.discount) };
};

/** Save the invoice (Draft) and mark that time as billed */
const createFromTime = async (organizationId, input, admin, ip) => {
    const billing = await buildBilling(organizationId, input);
    const rate = input.rate !== undefined && input.rate !== null && input.rate !== '' ? Math.max(num(input.rate), 0) : billing.project.billableRate;
    const removed = new Set(Array.isArray(input.removeKeys) ? input.removeKeys : []);
    const kept = billing.items.filter((item) => !removed.has(item.key));
    if (!kept.length) throw fail('There is no approved time to bill for this project and period');
    if (!(rate > 0)) throw fail('This project has no billing rate. Set a rate on the project, or type one here.');

    const lines = kept.map((item) => ({
        employeeId: item.employeeId,
        description: [billing.project.name, item.phaseName, item.employeeName].filter(Boolean).join(' - '),
        hours: item.hours,
        rate,
        amount: roundMoney(item.hours * rate)
    }));
    const totals = totalsOf(lines, input.taxPercent, input.discount);
    if (!(totals.amount > 0)) throw fail('The invoice total must be more than 0');

    const clientName = String(input.clientName || billing.project.clientName || '').trim();
    if (!clientName) throw fail('Client name is required');

    const invoiceNumber = await nextInvoiceNumber();
    const entryIds = kept.flatMap((item) => item.entryIds);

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
        // Every entry must still be free: if another invoice took some of it meanwhile, nothing is saved
        const { count } = await tx.projectTimeEntry.updateMany({
            where: { id: { in: entryIds }, invoiceId: null, status: 'APPROVED', billable: true },
            data: { invoiceId: created.id }
        });
        if (count !== entryIds.length) throw fail('Some of this time was just billed or changed. Please check the invoice again.', 409);
        return created;
    }).catch((error) => {
        if (error.code === 'P2002') throw fail('Another invoice was created at the same moment. Please try again.', 409); // the same invoice number
        throw error;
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
    await notifyInvoice(organizationId, updated, 'Invoice sent', `Invoice ${updated.invoiceNumber} was emailed to ${updated.clientName}.`, 'info');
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
    await notifyInvoice(organizationId, updated, 'Invoice paid', `Invoice ${updated.invoiceNumber} from ${updated.clientName} was marked paid.`, 'success');
    return withDisplayStatus(updated);
};

/** Cancel an unpaid invoice. Its time is free to be billed again. */
const cancelInvoice = async (organizationId, id, admin, ip) => {
    const invoice = await loadInvoice(organizationId, id);
    if (invoice.status === 'PAID') throw fail('A paid invoice cannot be cancelled');
    if (invoice.status === 'CANCELLED') throw fail('This invoice is already cancelled');
    const updated = await prisma.$transaction(async (tx) => {
        await releaseTime(id, tx);
        return tx.invoice.update({ where: { id }, data: { status: 'CANCELLED' }, include: { items: true } });
    });
    await audit(organizationId, admin, ip, 'Invoice cancelled', updated);
    await notifyInvoice(organizationId, updated, 'Invoice cancelled', `Invoice ${updated.invoiceNumber} was cancelled.`, 'warning');
    return withDisplayStatus(updated);
};

/** Draft only. Its time is free again. */
const deleteInvoice = async (organizationId, id, admin, ip) => {
    const invoice = await loadInvoice(organizationId, id);
    if (invoice.status !== 'DRAFT') throw fail('Only a draft invoice can be deleted. Cancel it instead.');
    await prisma.$transaction(async (tx) => {
        await releaseTime(id, tx);
        await tx.invoice.delete({ where: { id } });
    });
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
