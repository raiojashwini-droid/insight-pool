const { formatMoney } = require('../../utils/money');

const esc = (value) => String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const day = (value) => (value ? new Date(value).toISOString().slice(0, 10) : '');
const hoursText = (hours) => `${Number(hours || 0).toFixed(2)} h`;

/**
 * One invoice as a small HTML block. The same block is the email body and the print page,
 * so what the client reads is what the admin printed.
 */
const invoiceBlock = (invoice, companyName) => {
    const money = (value) => esc(formatMoney(value, invoice.currency));
    const items = Array.isArray(invoice.items) ? invoice.items : [];
    const rows = items.length
        ? items.map((item) => `
            <tr>
                <td style="padding:8px;border-bottom:1px solid #e5e5e5">${esc(item.description)}</td>
                <td style="padding:8px;border-bottom:1px solid #e5e5e5;text-align:right">${hoursText(item.hours)}</td>
                <td style="padding:8px;border-bottom:1px solid #e5e5e5;text-align:right">${money(item.rate)}</td>
                <td style="padding:8px;border-bottom:1px solid #e5e5e5;text-align:right">${money(item.amount)}</td>
            </tr>`).join('')
        : `<tr><td colspan="4" style="padding:8px;border-bottom:1px solid #e5e5e5">${esc(invoice.notes || 'Services')}</td></tr>`;

    const totals = [];
    if (items.length) {
        totals.push(['Subtotal', money(invoice.subtotal)]);
        if (invoice.discount > 0) totals.push(['Discount', `- ${money(invoice.discount)}`]);
        if (invoice.taxAmount > 0) totals.push([`Tax (${esc(invoice.taxPercent)}%)`, money(invoice.taxAmount)]);
    }
    totals.push(['Total', money(invoice.amount)]);
    const totalRows = totals.map(([label, value], i) => `
        <tr><td style="padding:4px 8px;text-align:right;${i === totals.length - 1 ? 'font-weight:bold;font-size:16px' : ''}">${label}</td>
        <td style="padding:4px 8px;text-align:right;width:130px;${i === totals.length - 1 ? 'font-weight:bold;font-size:16px' : ''}">${value}</td></tr>`).join('');

    const period = invoice.periodStart && invoice.periodEnd ? `<p style="margin:2px 0;color:#555">Period: ${day(invoice.periodStart)} to ${day(invoice.periodEnd)}</p>` : '';
    const paid = invoice.status === 'PAID'
        ? `<p style="margin:12px 0 0;color:#1a7f37;font-weight:bold">PAID${invoice.paidAt ? ` on ${day(invoice.paidAt)}` : ''}${invoice.paymentMethod ? ` (${esc(invoice.paymentMethod)})` : ''}</p>`
        : '';

    return `
    <div style="font-family:Arial,Helvetica,sans-serif;color:#222;max-width:720px;margin:0 auto;padding:24px">
        <table style="width:100%"><tr>
            <td><h1 style="margin:0;font-size:24px">INVOICE</h1><p style="margin:2px 0;color:#555">#${esc(invoice.invoiceNumber)}</p></td>
            <td style="text-align:right"><strong>${esc(companyName)}</strong></td>
        </tr></table>
        <hr style="border:0;border-top:2px solid #222;margin:16px 0">
        <p style="margin:2px 0"><strong>Billed to:</strong> ${esc(invoice.clientName)}${invoice.clientEmail ? ` (${esc(invoice.clientEmail)})` : ''}</p>
        <p style="margin:2px 0;color:#555">Issue date: ${day(invoice.issueDate)} &nbsp;|&nbsp; Due date: ${day(invoice.dueDate)}</p>
        ${period}
        <table style="width:100%;border-collapse:collapse;margin-top:18px">
            <thead><tr style="background:#f3f3f3">
                <th style="padding:8px;text-align:left">Description</th>
                <th style="padding:8px;text-align:right">Hours</th>
                <th style="padding:8px;text-align:right">Rate</th>
                <th style="padding:8px;text-align:right">Amount</th>
            </tr></thead>
            <tbody>${rows}</tbody>
        </table>
        <table style="width:100%;margin-top:10px">${totalRows}</table>
        ${paid}
        ${invoice.notes && items.length ? `<p style="margin-top:18px;color:#555;white-space:pre-wrap">${esc(invoice.notes)}</p>` : ''}
    </div>`;
};

const invoicePage = (invoice, companyName) => `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Invoice ${esc(invoice.invoiceNumber)}</title></head>
<body style="margin:0">${invoiceBlock(invoice, companyName)}</body></html>`;

const invoiceEmail = (invoice, companyName) => ({
    subject: `Invoice ${invoice.invoiceNumber} from ${companyName}`,
    html: `<p style="font-family:Arial,sans-serif">Hello ${esc(invoice.clientName)}, please find your invoice below. It is due on ${day(invoice.dueDate)}.</p>${invoiceBlock(invoice, companyName)}`,
    text: `Invoice ${invoice.invoiceNumber} from ${companyName}\nTotal: ${formatMoney(invoice.amount, invoice.currency)}\nDue date: ${day(invoice.dueDate)}`
});

module.exports = { invoicePage, invoiceEmail };
