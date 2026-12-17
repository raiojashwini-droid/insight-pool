// Automatic daily or weekly summary, written by the same assistant as the chat,
// so the admin's on/off switch, data switches and daily limit all apply.
const cron = require('node-cron');
const prisma = require('../../config/db');
const aiChat = require('./ai.chat');

const AUTHOR = 'auto-summary';
const SEND_HOUR = 8;

const fail = (message, statusCode) => Object.assign(new Error(message), { statusCode });

const withTable = async (work) => {
    const missing = () => fail('Auto summary is not set up yet: run "npx prisma db push" (or prisma/sql/phase4_ai_summary.sql) and then npx prisma generate.', 503);
    if (!prisma.aiSummarySetting) throw missing();
    try {
        return await work();
    } catch (error) {
        if (error.code === 'P2021') throw missing();
        throw error;
    }
};

const dayText = (date) => date.toISOString().slice(0, 10);
const addDays = (day, count) => {
    const date = new Date(`${day}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + count);
    return dayText(date);
};

// Today's date and hour in the organization's time zone (server time if it is not a valid zone)
const localNow = (timeZone, now = new Date()) => {
    let parts;
    const options = { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' };
    try {
        parts = new Intl.DateTimeFormat('en-CA', { ...options, timeZone }).formatToParts(now);
    } catch {
        parts = new Intl.DateTimeFormat('en-CA', options).formatToParts(now);
    }
    const get = (type) => parts.find(p => p.type === type).value;
    return { today: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) };
};

// Daily covers yesterday; weekly covers Monday to Sunday of last week
const periodFor = (frequency, today) => {
    if (frequency !== 'WEEKLY') {
        const day = addDays(today, -1);
        return { key: `D:${today}`, startDate: day, endDate: day };
    }
    const monday = addDays(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7));
    return { key: `W:${monday}`, startDate: addDays(monday, -7), endDate: addDays(monday, -1) };
};

const generate = (organizationId, frequency, period, client) => {
    const weekly = frequency === 'WEEKLY';
    const dates = weekly ? `${period.startDate} to ${period.endDate}` : period.startDate;
    return aiChat.ask({
        organizationId,
        employeeId: AUTHOR,
        label: `${weekly ? 'Weekly' : 'Daily'} summary: ${dates}`,
        message: `Write the company summary for ${dates} (startDate ${period.startDate}, endDate ${period.endDate}). `
            + 'Cover productivity and hours, the most and least productive employees, attendance including late days, and overdue tasks. '
            + 'Skip any part you cannot read. Keep it under 150 words, in simple English.'
    }, client);
};

const readSummary = async (organizationId) => {
    const [setting, latest] = await Promise.all([
        prisma.aiSummarySetting.findUnique({ where: { organizationId } }),
        prisma.aiUsageLog.findFirst({
            where: { organizationId, employeeId: AUTHOR, status: 'SUCCESS' },
            orderBy: { createdAt: 'desc' },
            select: { question: true, answer: true, createdAt: true }
        })
    ]);
    return {
        frequency: setting?.frequency || 'OFF',
        latest: latest && { title: latest.question, text: latest.answer, createdAt: latest.createdAt }
    };
};

const getSummary = (organizationId) => withTable(() => readSummary(organizationId));

const setFrequency = (organizationId, frequency) => withTable(async () => {
    await prisma.aiSummarySetting.upsert({
        where: { organizationId },
        update: { frequency },
        create: { organizationId, frequency }
    });
    return readSummary(organizationId);
});

const generateNow = (organizationId, client) => withTable(async () => {
    const setting = await prisma.aiSummarySetting.findUnique({ where: { organizationId } });
    const organization = await prisma.organization.findUnique({ where: { id: organizationId }, select: { timeZone: true } });
    const frequency = setting?.frequency === 'WEEKLY' ? 'WEEKLY' : 'DAILY';
    await generate(organizationId, frequency, periodFor(frequency, localNow(organization?.timeZone).today), client);
    return readSummary(organizationId);
});

// Runs every hour. Never throws: a failure here must not affect the server.
const runDue = async (now = new Date(), client) => {
    try {
        if (!prisma.aiSummarySetting || (!client && !process.env.OPENAI_API_KEY)) return;
        const settings = await prisma.aiSummarySetting.findMany({ where: { frequency: { in: ['DAILY', 'WEEKLY'] } } });
        for (const setting of settings) {
            const { organizationId, frequency } = setting;
            try {
                const ai = await prisma.aiSetting.findUnique({ where: { organizationId } });
                if (!ai?.enabled) continue;
                const organization = await prisma.organization.findUnique({ where: { id: organizationId }, select: { timeZone: true } });
                const local = localNow(organization?.timeZone, now);
                if (local.hour < SEND_HOUR) continue;
                const period = periodFor(frequency, local.today);
                // Claim the period first: one attempt only, even with two server instances
                const claim = await prisma.aiSummarySetting.updateMany({
                    where: { organizationId, lastRunKey: { not: period.key } },
                    data: { lastRunKey: period.key }
                });
                if (claim.count) await generate(organizationId, frequency, period, client);
            } catch (error) {
                console.error('[AI summary]', error.message);
            }
        }
    } catch (error) {
        if (error.code !== 'P2021') console.error('[AI summary]', error.message);
    }
};

const init = () => cron.schedule('5 * * * *', () => runDue());

module.exports = { init, runDue, getSummary, setFrequency, generateNow, periodFor, localNow };
