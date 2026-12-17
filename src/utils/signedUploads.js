const crypto = require('crypto');
const { JWT_SECRET } = require('../config/env');

/**
 * Screenshots and recordings stored on local disk are only served through signed,
 * expiring links (<img> and <video> tags cannot send a login header).
 * The database keeps the plain path; links are signed when sent to the client,
 * after the normal permission checks. Company logos stay public.
 */
const KEY = crypto.createHmac('sha256', JWT_SECRET).update('uploads').digest('hex');
const LIFETIME_SECONDS = 24 * 60 * 60;

// Only these response fields are signed
const URL_FIELDS = new Set(['imageUrl', 'fileUrl', 'screenshotUrl', 'finalScreenshotUrl', 'metadata']);
const PRIVATE_PATH = /\/uploads\/(?:screenshots|videos)\/[\w.\-]+(?![\w.\-?])/g;

const signature = (pathname, expires) =>
    crypto.createHmac('sha256', KEY).update(`${pathname}:${expires}`).digest('hex');

const signPath = (pathname) => {
    // Rounded to the hour so the same file keeps the same URL and stays cacheable
    const expires = Math.ceil(Date.now() / 3600000) * 3600 + LIFETIME_SECONDS;
    return `${pathname}?expires=${expires}&sig=${signature(pathname, expires)}`;
};

/** JSON.stringify replacer */
const uploadUrlReplacer = (key, value) =>
    (URL_FIELDS.has(key) && typeof value === 'string') ? value.replace(PRIVATE_PATH, signPath) : value;

/** For socket payloads, which do not go through res.json */
const signUploadUrls = (payload) =>
    payload === undefined ? payload : JSON.parse(JSON.stringify(payload, uploadUrlReplacer));

/** True when a client tries to submit a private upload path of its own */
const containsPrivateUploadPath = (value) => {
    if (typeof value === 'string') return /uploads[\\/]+(?:screenshots|videos)/i.test(value);
    if (value && typeof value === 'object') return Object.values(value).some(containsPrivateUploadPath);
    return false;
};

/** Express middleware mounted on /uploads, in front of express.static */
const requireSignedUpload = (req, res, next) => {
    const forbidden = () => res.status(403).json({ success: false, message: 'Link is invalid or has expired' });

    let pathname;
    try {
        pathname = decodeURIComponent(req.path);
    } catch (e) {
        return forbidden();
    }
    if (pathname.includes('..') || pathname.includes('\\')) return forbidden();
    if (pathname.startsWith('/logos/')) return next();

    const expires = Number(req.query.expires);
    const given = Buffer.from(String(req.query.sig || ''));
    const expected = Buffer.from(signature(`/uploads${pathname}`, expires));

    if (!expires || expires * 1000 < Date.now()) return forbidden();
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return forbidden();
    return next();
};

module.exports = { uploadUrlReplacer, signUploadUrls, containsPrivateUploadPath, requireSignedUpload };
