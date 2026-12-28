/**
 * Company holidays. Everything is scoped by organization; only an admin changes them
 * (the controller checks the role). A holiday is one date, paid or unpaid.
 */
const prisma = require('../../config/db');
const { getIO } = require('../../socket/server');
const attendanceLock = require('./attendanceLock.service');

const fail = (message, statusCode) => {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
};

const toDate = (key) => new Date(`${key}T00:00:00Z`);
const keyOf = (value) => new Date(value).toISOString().slice(0, 10);

// Monday ("YYYY-MM-DD") of the week a date falls in
const mondayKey = (key) => {
    const d = toDate(key);
    const shift = (d.getUTCDay() + 6) % 7;
    d.setUTCDate(d.getUTCDate() - shift);
    return d.toISOString().slice(0, 10);
};

const notify = (organizationId, type) => {
    const io = getIO();
    if (io) io.to(`org_${organizationId}`).emit('attendance:update', { type });
};

// An approved timesheet keeps the pay it was approved with, so say when a holiday falls inside one
const approvedTimesheetsOn = async (organizationId, key) => {
    try {
        return await prisma.timesheet.count({
            where: { organizationId, weekStart: mondayKey(key), status: 'APPROVED' }
        });
    } catch {
        return 0;
    }
};

const shape = (holiday) => ({
    id: holiday.id,
    date: keyOf(holiday.date),
    name: holiday.name,
    isPaid: holiday.isPaid,
    createdByName: holiday.createdByName || null
});

const holidaysService = {
    list: async (organizationId, { year, month } = {}) => {
        const where = { organizationId };
        if (/^\d{4}-(0[1-9]|1[0-2])$/.test(String(month || ''))) {
            const [y, m] = month.split('-').map(Number);
            where.date = { gte: new Date(Date.UTC(y, m - 1, 1)), lt: new Date(Date.UTC(y, m, 1)) };
        } else if (/^\d{4}$/.test(String(year || ''))) {
            const y = Number(year);
            where.date = { gte: new Date(Date.UTC(y, 0, 1)), lt: new Date(Date.UTC(y + 1, 0, 1)) };
        }
        const rows = await prisma.holiday.findMany({ where, orderBy: { date: 'asc' } });
        return rows.map(shape);
    },

    create: async (organizationId, data, admin) => {
        await attendanceLock.assertDatesOpen(organizationId, [data.date]);
        const date = toDate(data.date);
        const exists = await prisma.holiday.findFirst({ where: { organizationId, date } });
        if (exists) throw fail(`${data.date} is already marked as a holiday (${exists.name})`, 409);

        const holiday = await prisma.holiday.create({
            data: {
                organizationId,
                date,
                name: data.name.trim(),
                isPaid: data.isPaid !== false,
                createdById: admin.id || null,
                createdByName: admin.name || null
            }
        });
        notify(organizationId, 'holiday-new');
        return { ...shape(holiday), lockedTimesheets: await approvedTimesheetsOn(organizationId, data.date) };
    },

    // Many dates at once (a range, or dates picked one by one) with the same name and pay.
    // A date that is already a holiday is left as it is and reported back as skipped.
    createMany: async (organizationId, data, admin) => {
        const dates = Array.from(new Set(data.dates)).sort();
        await attendanceLock.assertDatesOpen(organizationId, dates);
        const existing = await prisma.holiday.findMany({ where: { organizationId, date: { in: dates.map(toDate) } } });
        const taken = new Set(existing.map(h => keyOf(h.date)));
        const fresh = dates.filter(d => !taken.has(d));

        if (fresh.length) {
            await prisma.holiday.createMany({
                data: fresh.map(d => ({
                    organizationId,
                    date: toDate(d),
                    name: data.name.trim(),
                    isPaid: data.isPaid !== false,
                    createdById: admin.id || null,
                    createdByName: admin.name || null
                })),
                skipDuplicates: true
            });
            notify(organizationId, 'holiday-new');
        }

        let lockedTimesheets = 0;
        for (const week of new Set(fresh.map(mondayKey))) {
            lockedTimesheets += await approvedTimesheetsOn(organizationId, week);
        }
        return { created: fresh.length, skipped: dates.filter(d => taken.has(d)), lockedTimesheets };
    },

    update: async (organizationId, id, data) => {
        const existing = await prisma.holiday.findFirst({ where: { id, organizationId } });
        if (!existing) throw fail('Holiday not found', 404);
        await attendanceLock.assertDatesOpen(organizationId, [existing.date, data.date]);

        const patch = {};
        if (data.name !== undefined) patch.name = data.name.trim();
        if (data.isPaid !== undefined) patch.isPaid = !!data.isPaid;
        if (data.date !== undefined && data.date !== keyOf(existing.date)) {
            const clash = await prisma.holiday.findFirst({ where: { organizationId, date: toDate(data.date), NOT: { id } } });
            if (clash) throw fail(`${data.date} is already marked as a holiday (${clash.name})`, 409);
            patch.date = toDate(data.date);
        }

        const holiday = await prisma.holiday.update({ where: { id }, data: patch });
        notify(organizationId, 'holiday-update');
        return { ...shape(holiday), lockedTimesheets: await approvedTimesheetsOn(organizationId, keyOf(holiday.date)) };
    },

    remove: async (organizationId, id) => {
        const existing = await prisma.holiday.findFirst({ where: { id, organizationId } });
        if (existing) await attendanceLock.assertDatesOpen(organizationId, [existing.date]);
        const removed = await prisma.holiday.deleteMany({ where: { id, organizationId } });
        if (!removed.count) throw fail('Holiday not found', 404);
        notify(organizationId, 'holiday-remove');
        return { id };
    }
};

module.exports = holidaysService;
