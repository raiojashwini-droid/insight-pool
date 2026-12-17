const express = require('express');
const router = express.Router();
const { access } = require('../../middlewares/access.middleware');
const productivityController = require('./productivity.controller');
const authMiddleware = require('../../middlewares/auth.middleware');
const roleMiddleware = require('../../middlewares/role.middleware');

router.use(authMiddleware);

// Apps & Usage
router.get('/apps', access(), productivityController.getApps);

// Tags Management
router.get('/tags', productivityController.getTags);
router.post('/tags', roleMiddleware(['ADMIN', 'MANAGER']), productivityController.createTag);
router.put('/tags/:id', roleMiddleware(['ADMIN', 'MANAGER']), access({ id: 'productivityTag' }), productivityController.updateTag);
router.delete('/tags/:id', roleMiddleware(['ADMIN', 'MANAGER']), access({ id: 'productivityTag' }), productivityController.deleteTag);

// Rules Management
router.get('/rules', access(), productivityController.getRules);
router.post('/rules', roleMiddleware(['ADMIN', 'MANAGER']), access(), productivityController.updateRule);
router.post('/auto-label', roleMiddleware(['ADMIN', 'MANAGER']), productivityController.autoLabel);

module.exports = router;
