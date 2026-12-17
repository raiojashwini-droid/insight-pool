const prisma = require('../../config/db');

const DEFAULTS = {
    enabled: false,
    dailyQuestionLimit: 50,
    allowProductivity: true,
    allowAttendance: true,
    allowAppUsage: true,
    allowProjectsTasks: true,
    allowPayroll: false,
    allowLocation: false
};

const fail = (message, statusCode) => Object.assign(new Error(message), { statusCode });

// Until the AI SQL file has been run, only the AI endpoints are unavailable
const withTables = async (work) => {
    try {
        if (!prisma.aiSetting || !prisma.aiUsageLog) throw fail('missing', 'P2021');
        return await work();
    } catch (error) {
        if (error.code === 'P2021' || error.statusCode === 'P2021') {
            throw fail('AI is not set up yet: run prisma/sql/phase3_ai_control.sql and then npx prisma generate.', 503);
        }
        throw error;
    }
};

const publicSettings = (row) => Object.fromEntries(
    Object.keys(DEFAULTS).map(key => [key, row?.[key] ?? DEFAULTS[key]])
);

// The key stays on the server; callers only learn whether one is configured
const hasApiKey = () => Boolean(process.env.OPENAI_API_KEY);

const getSettings = (organizationId) => withTables(async () => {
    const row = await prisma.aiSetting.findUnique({ where: { organizationId } });
    return { ...publicSettings(row), apiKeyConfigured: hasApiKey() };
});

const updateSettings = (organizationId, changes) => withTables(async () => {
    const row = await prisma.aiSetting.upsert({
        where: { organizationId },
        update: changes,
        create: { ...changes, organizationId }
    });
    return { ...publicSettings(row), apiKeyConfigured: hasApiKey() };
});

const startOfToday = () => {
    const day = new Date();
    day.setHours(0, 0, 0, 0);
    return day;
};

const countToday = (organizationId) => prisma.aiUsageLog.count({
    where: { organizationId, createdAt: { gte: startOfToday() }, status: { not: 'FAILED' } }
});

const getUsage = (organizationId) => withTables(async () => {
    const [settings, usedToday, recent] = await Promise.all([
        prisma.aiSetting.findUnique({ where: { organizationId } }),
        countToday(organizationId),
        prisma.aiUsageLog.findMany({
            where: { organizationId },
            orderBy: { createdAt: 'desc' },
            take: 20,
            select: { id: true, question: true, status: true, inputTokens: true, outputTokens: true, createdAt: true }
        })
    ]);
    return { usedToday, dailyQuestionLimit: publicSettings(settings).dailyQuestionLimit, recent };
});

// The chatbot must call this before every question
const assertCanAsk = (organizationId) => withTables(async () => {
    const settings = publicSettings(await prisma.aiSetting.findUnique({ where: { organizationId } }));
    if (!settings.enabled) throw fail('The AI assistant is turned off.', 403);
    if (await countToday(organizationId) >= settings.dailyQuestionLimit) {
        throw fail('The daily AI question limit has been reached.', 429);
    }
    return settings;
});

module.exports = { DEFAULTS, getSettings, updateSettings, getUsage, assertCanAsk };
