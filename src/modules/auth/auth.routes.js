const express = require('express');
const router = express.Router();
const roleMiddleware = require('../../middlewares/role.middleware');
const { access, protectAccounts } = require('../../middlewares/access.middleware');
const authController = require('./auth.controller');
const invitationController = require('./invitation.controller');
const authMiddleware = require('../../middlewares/auth.middleware');
const requireRegistrationKey = require('../../middlewares/registrationKey.middleware');
const { loginLimiter, accountLimiter } = require('../../middlewares/rateLimit.middleware');

router.post('/register', authMiddleware, roleMiddleware(['ADMIN']), protectAccounts(), access(), authController.register);
router.post('/register-admin', accountLimiter, requireRegistrationKey, authController.registerAdmin);
router.post('/login', loginLimiter, authController.login);
router.post('/logout', authMiddleware.withoutCompany, authController.logout);
router.post('/invitations/complete', accountLimiter, invitationController.completeInvitation);
router.get('/invitations/validate/:token', invitationController.validateInviteToken);
router.get('/me', authMiddleware, authController.getMe);
router.put('/profile', authMiddleware, authController.updateProfile);
router.put('/change-password', authMiddleware, authController.changePassword);
router.post('/forgot-password', accountLimiter, authController.forgotPassword);

module.exports = router;
