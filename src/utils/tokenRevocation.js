/**
 * Takes login tokens back.
 *   revoke(decoded)         logout: stops this one token (its jti). Other devices stay logged in.
 *   revokeAllBefore(userId) password change: stops every token made before now (all devices).
 *   isRevoked(decoded)      true when the token was stopped by either of the two.
 *
 * Tokens made before this feature have no jti: a logout cannot stop them, they end by themselves
 * (or by a password change). If the tables of phase22_token_revoke.sql are not there yet, nothing is
 * stopped and the app works as before; a warning is written once.
 */
const prisma = require('../config/db');

const CACHE_MS = 5000;
const validAfterCache = new Map(); // userId -> { at, value } (a short cache: one request = one lookup)
let warned = false;

// The table or column does not exist yet (SQL not run, or `prisma generate` not run)
const schemaMissing = (error) => {
    if (!error) return false;
    if (['P2021', 'P2022'].includes(error.code)) return true;
    return error.name === 'PrismaClientValidationError' || /Unknown (arg|field)|does not exist/i.test(error.message || '');
};
const warnOnce = () => {
    if (warned) return;
    warned = true;
    console.warn('[TokenRevocation] phase22_token_revoke.sql is not applied yet: logout and password change do not stop old tokens.');
};

const validAfterOf = async (userId) => {
    const hit = validAfterCache.get(userId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { tokensValidAfter: true } });
    const value = user && user.tokensValidAfter ? new Date(user.tokensValidAfter).getTime() : null;
    validAfterCache.set(userId, { at: Date.now(), value });
    return value;
};

const isRevoked = async (decoded) => {
    if (!decoded) return false;
    try {
        if (decoded.jti && prisma.revokedToken) {
            const row = await prisma.revokedToken.findUnique({ where: { jti: decoded.jti }, select: { jti: true } });
            if (row) return true;
        }
        if (decoded.userId && decoded.iat && prisma.user) {
            const validAfter = await validAfterOf(decoded.userId);
            // iat counts whole seconds, so compare in seconds: a token made in the same second as the change stays valid
            if (validAfter && decoded.iat < Math.floor(validAfter / 1000)) return true;
        }
        return false;
    } catch (error) {
        if (schemaMissing(error)) { warnOnce(); return false; }
        throw error;
    }
};

const revoke = async (decoded) => {
    if (!decoded || !decoded.jti || !prisma.revokedToken) return false;
    try {
        const expiresAt = decoded.exp ? new Date(decoded.exp * 1000) : new Date(Date.now() + 7 * 86400000);
        await prisma.revokedToken.upsert({
            where: { jti: decoded.jti },
            update: {},
            create: { jti: decoded.jti, userId: decoded.userId || null, expiresAt },
        });
        // Expired tokens are rejected anyway: their rows are not needed
        await prisma.revokedToken.deleteMany({ where: { expiresAt: { lt: new Date() } } });
        return true;
    } catch (error) {
        if (schemaMissing(error)) { warnOnce(); return false; }
        throw error;
    }
};

const revokeAllBefore = async (userId, moment = new Date()) => {
    if (!userId) return false;
    validAfterCache.delete(userId);
    try {
        await prisma.user.update({ where: { id: userId }, data: { tokensValidAfter: moment } });
        validAfterCache.delete(userId);
        return true;
    } catch (error) {
        if (schemaMissing(error)) { warnOnce(); return false; }
        throw error;
    }
};

const clearCache = () => { validAfterCache.clear(); warned = false; };

module.exports = { isRevoked, revoke, revokeAllBefore, clearCache };
