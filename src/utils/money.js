// Money for emails, notifications, CSV and the currency switch.
// Every stored amount is in the organization's currency (organization.currency).
// Any real ISO currency works; its decimals, symbol and name come from the runtime (Intl).

const DEFAULT_CURRENCY = 'INR';

// Shown only when the exchange rate service cannot give its own list
const FALLBACK_CODES = Object.freeze(['INR', 'USD', 'EUR', 'GBP', 'AED', 'SGD']);

const known = new Set(typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('currency') : FALLBACK_CODES);
FALLBACK_CODES.forEach(code => known.add(code));

const isSupported = (code) => typeof code === 'string' && /^[A-Za-z]{3}$/.test(code) && known.has(code.toUpperCase());

const normalize = (code) => (isSupported(code) ? code.toUpperCase() : DEFAULT_CURRENCY);

// The currency of an organization row (an old row without the column is INR)
const orgCurrency = (org) => normalize(org && org.currency);

const decimalsCache = {};
const decimalsOf = (code) => {
    const c = normalize(code);
    if (decimalsCache[c] === undefined) {
        decimalsCache[c] = new Intl.NumberFormat('en-US', { style: 'currency', currency: c }).resolvedOptions().maximumFractionDigits;
    }
    return decimalsCache[c];
};

const symbolOf = (code) => {
    const c = normalize(code);
    const part = new Intl.NumberFormat('en', { style: 'currency', currency: c, currencyDisplay: 'narrowSymbol' })
        .formatToParts(0).find(p => p.type === 'currency');
    return part ? part.value : c;
};

let names;
const nameOf = (code) => {
    const c = normalize(code);
    try {
        names = names || new Intl.DisplayNames(['en'], { type: 'currency' });
        return names.of(c) || c;
    } catch {
        return c;
    }
};

const describe = (code) => {
    const c = normalize(code);
    return { code: c, name: nameOf(c), symbol: symbolOf(c), decimals: decimalsOf(c) };
};

const roundMoney = (value, currency = DEFAULT_CURRENCY) => {
    const factor = 10 ** decimalsOf(currency);
    return Math.round((Number(value) || 0) * factor) / factor;
};

const formatters = {};
const formatMoney = (value, currency = DEFAULT_CURRENCY) => {
    const code = normalize(currency);
    if (!formatters[code]) {
        formatters[code] = new Intl.NumberFormat(code === 'INR' ? 'en-IN' : 'en-US', {
            style: 'currency',
            currency: code,
            currencyDisplay: 'narrowSymbol',
            minimumFractionDigits: 0,
            maximumFractionDigits: decimalsOf(code)
        });
    }
    return formatters[code].format(Number(value) || 0);
};

// Kept for the code that still says rupees
const formatINR = (value) => formatMoney(value, 'INR');

module.exports = {
    DEFAULT_CURRENCY, FALLBACK_CODES, isSupported, normalize, orgCurrency,
    decimalsOf, symbolOf, nameOf, describe, roundMoney, formatMoney, formatINR
};
