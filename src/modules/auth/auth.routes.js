const express = require('express');
const router = express.Router();
const roleMiddleware = require('../../middlewares/role.middleware');
const { access, protectAccounts } = require('../../middlewares/access.middleware');
const authController = require('./auth.controller');
const invitationController = require('./invitation.controller');
const authMiddleware = require('../../middlewares/auth.middleware');
const requireRegistrationKey = require('../../middlewares/registrationKey.middleware');

router.post('/register', authMiddleware, roleMiddleware(['ADMIN']), protectAccounts(), access(), authController.register);
router.post('/register-admin', requireRegistrationKey, authController.registerAdmin);
router.post('/login', authController.login);
router.post('/logout', authMiddleware, authController.logout);
router.post('/invitations/complete', invitationController.completeInvitation);
router.get('/invitations/validate/:token', invitationController.validateInviteToken);
router.get('/me', authMiddleware, authController.getMe);
router.put('/profile', authMiddleware, authController.updateProfile);
router.put('/change-password', authMiddleware, authController.changePassword);
router.post('/forgot-password', authController.forgotPassword);

module.exports = router;
