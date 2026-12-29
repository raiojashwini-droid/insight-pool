/**
 * Limits how often one address may try the sensitive public routes.
 * Counts are kept in memory (they start again when the server restarts).
 * The address is req.ip; behind Railway / a proxy, app.js sets `trust proxy` so it is the real visitor, not the proxy.
 */
const rateLimit = require('express-rate-limit');
const { errorResponse } = require('../utils/response');

const make = ({ windowMs, limit, message, skipSuccessfulRequests = false }) => rateLimit({
    windowMs,
    limit,
    skipSuccessfulRequests,
    standardHeaders: 'draft-7', // RateLimit and Retry-After headers
    legacyHeaders: false,
    handler: (req, res) => errorResponse(res, message, 429),
});

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

module.exports = {
    // Only failed logins count, so many people on one office address can still sign in every morning
    loginLimiter: make({ windowMs: 15 * MINUTE, limit: 10, skipSuccessfulRequests: true, message: 'Too many sign-in attempts. Please wait 15 minutes and try again.' }),
    // Forgot password, invitation links, creating a company
    accountLimiter: make({ windowMs: HOUR, limit: 10, message: 'Too many requests. Please try again in an hour.' }),
    // Public webhooks: a real provider sends far fewer than this
    webhookLimiter: make({ windowMs: MINUTE, limit: 120, message: 'Too many webhook requests. Please slow down.' }),
};
