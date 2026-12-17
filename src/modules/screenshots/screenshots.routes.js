const express = require('express');
const router = express.Router();
const roleMiddleware = require('../../middlewares/role.middleware');
const { access } = require('../../middlewares/access.middleware');
const screenshotsController = require('./screenshots.controller');
const authMiddleware = require('../../middlewares/auth.middleware');

// All routes require authentication
router.use(authMiddleware);

// POST /api/screenshots - Create new screenshot
const multer = require('multer');
const upload = multer({ storage: multer.memoryStorage() });
router.post('/', upload.single('image'), access(), screenshotsController.createScreenshot);

// GET /api/screenshots - Get all screenshots (role-based)
router.get('/', access(), screenshotsController.getScreenshots);

// GET /api/screenshots/employee/:employeeId - Get screenshots for specific employee
router.get('/employee/:employeeId', access(), screenshotsController.getEmployeeScreenshots);

// PATCH /api/screenshots/:id/blur - Toggle blur
router.patch('/:id/blur', roleMiddleware(['ADMIN', 'MANAGER']), access({ id: 'screenshot' }), screenshotsController.toggleBlur);

// DELETE /api/screenshots/:id - Delete screenshot (role-based)
router.delete('/:id', access({ id: 'screenshot' }), screenshotsController.deleteScreenshot);

// POST /api/screenshots/bulk-delete - Bulk delete screenshots
router.post('/bulk-delete', roleMiddleware(['ADMIN', 'MANAGER']), access({ ids: 'screenshot' }), screenshotsController.bulkDelete);

// GET /api/screenshots/playback/:employeeId - Get chronological screenshots for playback
router.get('/playback/:employeeId', access(), screenshotsController.getPlaybackScreenshots);

// Screenshot Settings
const screenshotSettingsRoutes = require('./screenshotSettings.routes');
router.use('/settings', screenshotSettingsRoutes);

module.exports = router;
