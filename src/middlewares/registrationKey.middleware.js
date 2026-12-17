const crypto = require('crypto');
const { errorResponse } = require('../utils/response');

const digest = (value) => crypto.createHash('sha256').update(String(value)).digest();

/**
 * Creating a new company is closed unless ADMIN_REGISTRATION_KEY is set and the
 * request sends the same value in the x-admin-registration-key header.
 */
module.exports = (req, res, next) => {
    const expected = (process.env.ADMIN_REGISTRATION_KEY || '').trim();
    const given = req.get('x-admin-registration-key') || '';
    if (!expected || !crypto.timingSafeEqual(digest(given), digest(expected))) {
        return errorResponse(res, 'Admin registration is disabled', 403);
    }
    next();
};
