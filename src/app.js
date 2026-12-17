const express = require('express');
const cors = require('cors');
const path = require('path');
const routes = require('./routes');
const errorMiddleware = require('./middlewares/error.middleware');
const { corsOriginValidator } = require('./config/cors');
const { uploadUrlReplacer, requireSignedUpload } = require('./utils/signedUploads');

const app = express();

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
app.use(express.json({ limit: '10mb' }));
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
