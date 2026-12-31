const prisma = require('../../config/db');
const { FALLBACK_CODES, isSupported, orgCurrency, roundMoney, describe } = require('../../utils/money');
const { getIO } = require('../../socket/server');
const { getOrgCurrency } = require('../../utils/orgCurrency');

/**
 * Organization currency.
 *
 * Every stored amount (employee daily rate, project bill rate and budget, timesheet pay,
 * invoice amount) is in organization.currency. Switching converts all of them once, at one
 * exchange rate, inside one transaction, and writes a CurrencyChange row.
 *
 * Exchange rates come from the API in EXCHANGE_RATE_API_URL (in backend/.env). The URL has a
 * {BASE} placeholder for the currency we convert from, and may have {KEY} for EXCHANGE_RATE_API_KEY:
 *   https://open.er-api.com/v6/latest/{BASE}
 * The answer must hold the rates as an object "rates" (or "conversion_rates"), by currency code.
 * The currencies an admin can choose are the codes in that answer: nothing is listed by hand.
 * If the rate cannot be had, the switch is refused: money is never converted with a guessed rate.
 */

const CACHE_MS = 60 * 60 * 1000;
const TIMEOUT_MS = 8000;
const RATE_CHANGE_LIMIT = 0.005; // the rate may move 0.5% between preview and confirm
const cache = new Map(); // base currency -> { at, rates }

const fail = (message, statusCode) => {
    const err = new Error(message);
    err.statusCode = statusCode;
    throw err;
};

const fetchRates = async (base) => {
    const template = process.env.EXCHANGE_RATE_API_URL;
    if (!template) fail('Exchange rate API is not set up. Add EXCHANGE_RATE_API_URL to the backend settings.', 503);
    if (typeof globalThis.fetch !== 'function') fail('Exchange rates cannot be fetched on this server.', 503);

    const url = template.replace('{BASE}', encodeURIComponent(base)).replace('{KEY}', encodeURIComponent(process.env.EXCHANGE_RATE_API_KEY || ''));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let body;
    try {
        const res = await globalThis.fetch(url, { signal: controller.signal });
        if (!res.ok) fail('The exchange rate service did not answer. Try again later.', 503);
        body = await res.json();
    } catch (err) {
        if (err.statusCode) throw err;
        fail('The exchange rate service could not be reached. Try again later.', 503);
    } finally {
        clearTimeout(timer);
    }

    const rates = body && (body.rates || body.conversion_rates);
    if (!rates || typeof rates !== 'object' || body.result === 'error') {
        fail('The exchange rate service sent an answer we could not read.', 503);
    }
    // The currency the rates are measured against. It is the one we asked for only if the URL really uses {BASE}.
    const answeredBase = String(body.base_code || body.base || '').toUpperCase() || null;
    return { rates, base: answeredBase };
};

const getRates = async (from) => {
    let entry = cache.get(from);
    if (!entry || Date.now() - entry.at > CACHE_MS) {
        entry = { at: Date.now(), ...(await fetchRates(from)) };
        cache.set(from, entry);
    }
    return entry;
};

// from -> to, worked out from the rates of the answer itself. It does not matter which currency the
// service measured them against (the one we asked for, or a fixed one such as USD when the URL has no {BASE}):
// 1 FROM = rates[to] / rates[from].
const getRate = async (from, to) => {
    if (from === to) return 1;
    const { rates, base } = await getRates(from);
    const valueOf = (code) => {
        const v = Number(rates[code]);
        if (Number.isFinite(v) && v > 0) return v;
        // the base currency itself may be left out of the list: it is worth 1
        if (code === (base || from)) return 1;
        return NaN;
    };
    const rate = valueOf(to) / valueOf(from);
    if (!Number.isFinite(rate) || rate <= 0) fail(`No exchange rate for ${from} to ${to}.`, 503);
    // Two different currencies are never worth exactly the same: that means the service answered for another base
    if (rate === 1) fail(`The exchange rate for ${from} to ${to} looks wrong (1 to 1). Check the exchange rate service setup.`, 503);
    return rate;
};

// A failed list lookup is not repeated for a minute, so a slow or down service does not slow the panel
let listFailedAt = 0;
const clearRateCache = () => { cache.clear(); listFailedAt = 0; };

// The currencies the rate service knows, with name, symbol and decimals. If it cannot answer, a short default list.
const supportedFor = async (current) => {
    let codes = FALLBACK_CODES.slice();
    let fromService = false;
    if (Date.now() - listFailedAt > 60 * 1000) {
        try {
            const { rates } = await getRates(current);
            const listed = Object.keys(rates).map(c => c.toUpperCase()).filter(isSupported);
            if (listed.length > 1) {
                codes = Array.from(new Set([current, ...listed]));
                fromService = true;
            }
        } catch {
            listFailedAt = Date.now();
        }
    }
    return { fromService, list: codes.sort().map(describe) };
};

// Anyone signed in needs this: every screen formats money with it
const getSettings = async (organizationId) => {
    return {
        currency: await getOrgCurrency(organizationId),
        rateApiConfigured: !!process.env.EXCHANGE_RATE_API_URL
    };
};

const getHistory = async (organizationId) => {
    let rows = [];
    try {
        rows = await prisma.currencyChange.findMany({
            where: { organizationId },
            orderBy: { createdAt: 'desc' },
            take: 10
        });
    } catch {
        // the table is not in the database yet
    }
    return rows.map(r => ({
        id: r.id,
        from: r.fromCurrency,
        to: r.toCurrency,
        rate: r.rate,
        changedByName: r.changedByName,
        createdAt: r.createdAt,
        details: r.details ? JSON.parse(r.details) : null
    }));
};

const target = (to, from) => {
    const code = typeof to === 'string' ? to.toUpperCase() : '';
    if (!isSupported(code)) fail('Choose one of the supported currencies.', 400);
    if (code === from) fail(`The organization already uses ${from}.`, 409);
    return code;
};

// What a switch would do, nothing is changed
const preview = async (organizationId, to) => {
    const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { currency: true } });
    const from = orgCurrency(org);
    const toCode = target(to, from);
    const rate = await getRate(from, toCode);

    const [employees, projects, invoices, timesheets] = await Promise.all([
        prisma.employee.count({ where: { organizationId } }),
        prisma.project.count({ where: { organizationId } }),
        prisma.invoice.count({ where: { organizationId } }),
        prisma.timesheet.count({ where: { organizationId } })
    ]);
    return {
        from,
        to: toCode,
        rate,
        example: { from: 1000, to: roundMoney(1000 * rate, toCode) },
        counts: { employees, projects, invoices, timesheets }
    };
};

// Convert everything once. All or nothing.
const switchCurrency = async (organizationId, to, { expectedRate, admin = {} } = {}) => {
    const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { currency: true } });
    const from = orgCurrency(org);
    const toCode = target(to, from);
    const rate = await getRate(from, toCode);

    if (expectedRate !== undefined && expectedRate !== null) {
        const expected = Number(expectedRate);
        if (!Number.isFinite(expected) || expected <= 0 || Math.abs(rate - expected) / expected > RATE_CHANGE_LIMIT) {
            fail('The exchange rate changed since the preview. Please check the new rate and confirm again.', 409);
        }
    }

    const counts = { employees: 0, projects: 0, invoices: 0, timesheets: 0 };
    const convert = (value) => roundMoney((Number(value) || 0) * rate, toCode);

    await prisma.$transaction(async (tx) => {
        // Another admin may have switched while we fetched the rate
        const current = await tx.organization.findUnique({ where: { id: organizationId }, select: { currency: true } });
        if (orgCurrency(current) !== from) fail('The currency was changed by someone else. Reload and try again.', 409);

        const employees = await tx.employee.findMany({ where: { organizationId }, select: { id: true, dailyRate: true, hourlyRate: true } });
        for (const e of employees) {
            if (!(e.dailyRate > 0) && !(e.hourlyRate > 0)) continue;
            await tx.employee.update({ where: { id: e.id }, data: { dailyRate: convert(e.dailyRate), hourlyRate: convert(e.hourlyRate) } });
            counts.employees++;
        }

        const projects = await tx.project.findMany({ where: { organizationId }, select: { id: true, billableRate: true, budget: true } });
        for (const p of projects) {
            if (!(p.billableRate > 0) && !(p.budget > 0)) continue;
            await tx.project.update({ where: { id: p.id }, data: { billableRate: convert(p.billableRate), budget: convert(p.budget) } });
            counts.projects++;
        }

        // The hourly cost kept with approved project time
        await tx.projectTimeEntry.updateMany({ where: { organizationId, costRate: { not: null } }, data: { costRate: { multiply: rate } } });

        const invoices = await tx.invoice.findMany({ where: { organizationId }, select: { id: true, amount: true, subtotal: true, taxAmount: true, discount: true } });
        for (const i of invoices) {
            await tx.invoice.update({
                where: { id: i.id },
                data: { amount: convert(i.amount), subtotal: convert(i.subtotal), taxAmount: convert(i.taxAmount), discount: convert(i.discount), currency: toCode }
            });
            // The lines of an invoice made from time (hours stay the same, rate and amount are converted)
            const lines = await tx.invoiceItem.findMany({ where: { invoiceId: i.id }, select: { id: true, rate: true, amount: true } });
            for (const line of lines) {
                await tx.invoiceItem.update({ where: { id: line.id }, data: { rate: convert(line.rate), amount: convert(line.amount) } });
            }
            counts.invoices++;
        }

        const timesheets = await tx.timesheet.findMany({ where: { organizationId }, select: { id: true, totalPay: true } });
        for (const t of timesheets) {
            if (!(t.totalPay > 0)) continue;
            await tx.timesheet.update({ where: { id: t.id }, data: { totalPay: convert(t.totalPay) } });
            counts.timesheets++;
        }

        // Monthly salary structures and the payroll ceilings (frozen payslips keep their own currency)
        counts.salaries = 0;
        if (tx.salaryStructure) {
            const money = ['basic', 'hra', 'conveyance', 'medical', 'specialAllowance', 'pfEmployee', 'esicEmployee', 'professionalTax', 'tds'];
            const convertList = (text) => {
                try {
                    const list = JSON.parse(text || '[]');
                    return JSON.stringify((Array.isArray(list) ? list : []).map(item => ({ ...item, amount: convert(item && item.amount) })));
                } catch { return text; }
            };
            const rows = await tx.salaryStructure.findMany({ where: { organizationId } });
            for (const row of rows) {
                const data = {};
                for (const key of money) data[key] = convert(row[key]);
                data.customEarnings = convertList(row.customEarnings);
                data.customDeductions = convertList(row.customDeductions);
                await tx.salaryStructure.update({ where: { id: row.id }, data });
                counts.salaries++;
            }
        }
        if (tx.payrollSetting) {
            const setting = await tx.payrollSetting.findUnique({ where: { organizationId } });
            if (setting) {
                await tx.payrollSetting.update({
                    where: { organizationId },
                    data: { pfWageCeiling: convert(setting.pfWageCeiling), esicGrossLimit: convert(setting.esicGrossLimit) }
                });
            }
        }

        await tx.organization.update({ where: { id: organizationId }, data: { currency: toCode } });
        await tx.currencyChange.create({
            data: {
                organizationId,
                fromCurrency: from,
                toCurrency: toCode,
                rate,
                changedById: admin.id || null,
                changedByName: admin.name || null,
                details: JSON.stringify(counts)
            }
        });
    }, { timeout: 120000, maxWait: 10000 });

    const io = getIO();
    if (io) io.to(`org_${organizationId}`).emit('currency:update', { currency: toCode });

    return { from, to: toCode, rate, counts };
};

module.exports = { getSettings, getHistory, supportedFor, preview, switchCurrency, getRate, clearRateCache };
