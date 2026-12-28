const prisma = require('../config/db');

/**
 * Company holidays between two dates (inclusive). Never throws: if the holidays table
 * is not there yet (database not updated), there are simply no holidays.
 */
const loadHolidays = async (organizationId, from, to) => {
    try {
        return await prisma.holiday.findMany({
            where: { organizationId, date: { gte: from, lte: to } },
            orderBy: { date: 'asc' }
        });
    } catch {
        return [];
    }
};

module.exports = { loadHolidays };
