const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const path = require('path');
const routes = require('./routes');
const errorMiddleware = require('./middlewares/error.middleware');
const { corsOriginValidator } = require('./config/cors');
const { uploadUrlReplacer, requireSignedUpload } = require('./utils/signedUploads');

const app = express();

// Behind Railway (or any proxy) req.ip must be the real visitor, or every visitor would share one rate limit.
// TRUST_PROXY = the number of proxies in front of the server. Default: 1 in production, none while developing.
const proxyHops = process.env.TRUST_PROXY !== undefined && process.env.TRUST_PROXY !== ''
    ? Number(process.env.TRUST_PROXY)
    : (process.env.NODE_ENV === 'production' ? 1 : 0);
if (proxyHops > 0) app.set('trust proxy', proxyHops);

// Security headers. The frontend runs on another address and shows uploaded pictures from this server,
// so pictures must be allowed across origins.
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));

// Middlewares
const corsOptions = {
    origin: corsOriginValidator,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Origin']
};
// Sign private upload links in every JSON response
app.set('json replacer', uploadUrlReplacer);

app.use(cors(corsOptions));
// Webhook providers sign the exact bytes they send: keep them for the webhook routes
app.use(express.json({
    limit: '10mb',
    verify: (req, res, buf) => {
        if (req.originalUrl.includes('/webhooks/')) req.rawBody = buf;
    }
}));
app.use(express.urlencoded({ limit: '10mb', extended: true }));

// Routes
app.use('/api', routes);

// Serve Static files for uploads
app.use('/uploads', requireSignedUpload, express.static(path.join(__dirname, '../public/uploads')));
app.use('/agent', express.static(path.join(__dirname, '../public/agent')));

// Redirect friendly agent setup URLs directly to agent installer download
app.get(['/setup-agent', '/download-agent', '/download'], (req, res) => {
    res.redirect('/api/agent/download');
});

// 404 handler
app.use((req, res) => {
    res.status(404).json({
        success: false,
        message: `Route ${req.originalUrl} not found`,
    });
});

// Global Error Handler
app.use(errorMiddleware);

module.exports = app;
