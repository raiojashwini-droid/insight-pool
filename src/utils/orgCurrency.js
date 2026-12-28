const prisma = require('../config/db');
const { orgCurrency, DEFAULT_CURRENCY } = require('./money');

/**
 * The organization's currency code. Never throws: if it cannot be read
 * (for example the column is not in the database yet) the answer is INR,
 * so the screens that only show money keep working.
 */
const getOrgCurrency = async (organizationId) => {
    try {
        const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { currency: true } });
        return orgCurrency(org);
    } catch {
        return DEFAULT_CURRENCY;
    }
};

module.exports = { getOrgCurrency };
