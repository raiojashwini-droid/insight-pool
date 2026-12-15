// Centralized CORS allowlist for Express and Socket.IO.
// Configure via ALLOWED_ORIGINS env var (comma-separated) for production.
const DEFAULT_ORIGINS = [
    'http://localhost:5173',
    'http://localhost:5174',
    'http://localhost:3000',
    'http://127.0.0.1:5173',
    'https://insightful-agent.netlify.app',
];

const ALLOWED_ORIGINS = [
    ...DEFAULT_ORIGINS,
    ...(process.env.ALLOWED_ORIGINS?.split(',').map(o => o.trim()).filter(Boolean) || []),
];

const corsOriginValidator = (origin, callback) => {
    // Allow requests with no Origin header (e.g., Desktop Agent, curl, mobile/server-to-server)
    if (!origin) return callback(null, true);

    if (ALLOWED_ORIGINS.includes(origin)) {
        return callback(null, true);
    }

    return callback(new Error(`CORS blocked for origin: ${origin}`), false);
};

module.exports = {
    ALLOWED_ORIGINS,
    corsOriginValidator,
};
