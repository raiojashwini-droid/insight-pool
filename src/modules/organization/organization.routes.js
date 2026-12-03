const express = require('express');
const multer = require('multer');
const router = express.Router();
const organizationController = require('./organization.controller');
const authMiddleware = require('../../middlewares/auth.middleware');
const roleMiddleware = require('../../middlewares/role.middleware');

const logoUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 2 * 1024 * 1024 },
});

// Org-scoped read access for authenticated users
router.get('/', authMiddleware, organizationController.getOrganization);
router.get('/offices', authMiddleware, organizationController.getOffices);

// Only ADMIN can modify company profile, logo, or office premises
router.post('/', authMiddleware, roleMiddleware('ADMIN'), organizationController.createOrganization);
router.post('/logo', authMiddleware, roleMiddleware('ADMIN'), logoUpload.single('logo'), organizationController.uploadLogo);
router.delete('/logo', authMiddleware, roleMiddleware('ADMIN'), organizationController.deleteLogo);

router.post('/offices', authMiddleware, roleMiddleware('ADMIN'), organizationController.createOffice);
router.put('/offices/:officeId', authMiddleware, roleMiddleware('ADMIN'), organizationController.updateOffice);
router.delete('/offices/:officeId', authMiddleware, roleMiddleware('ADMIN'), organizationController.deleteOffice);
router.put('/:id', authMiddleware, roleMiddleware('ADMIN'), organizationController.updateOrganization);

module.exports = router;
