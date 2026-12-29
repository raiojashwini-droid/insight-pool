/** Checks for webhook secrets and signatures. Every comparison is constant-time. */
const crypto = require('crypto');

const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest();

/** Equal text, without leaking where it differs (and without a length error: both sides are hashed first) */
const safeEqual = (a, b) => {
    if (a === undefined || a === null || b === undefined || b === null) return false;
    return crypto.timingSafeEqual(sha256(a), sha256(b));
};

/** The bytes the provider signed. app.js keeps them in req.rawBody for webhook routes. */
const rawBodyOf = (req) => {
    if (Buffer.isBuffer(req.rawBody)) return req.rawBody;
    if (typeof req.body === 'string') return Buffer.from(req.body);
    return Buffer.from(JSON.stringify(req.body || {}));
};

/** HMAC-SHA256 of the raw body, as hex */
const hmacHex = (secret, req) => crypto.createHmac('sha256', secret).update(rawBodyOf(req)).digest('hex');

/** The secret a sender put in the headers: X-Webhook-Secret, or Authorization: Bearer <secret>. Never the URL. */
const headerSecret = (req) => {
    const direct = req.headers['x-webhook-secret'];
    if (direct) return String(direct);
    const auth = String(req.headers.authorization || '');
    return /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '') : '';
};

module.exports = { safeEqual, rawBodyOf, hmacHex, headerSecret };
