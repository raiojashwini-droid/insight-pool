const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const organizationService = require('./organization.service');
const { organizationSchema, officeSchema } = require('./organization.validation');
const { getOrganizationId } = require('../../utils/orgId');

const ALLOWED_LOGO_EXT = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/webp': '.webp',
};

const getOrganization = async (req, res, next) => {
    try {
        const orgId = req.user?.organizationId || await getOrganizationId(req);
        const org = await organizationService.getOrganization(orgId);
        res.status(200).json({
            success: true,
            data: org,
        });
    } catch (error) {
        next(error);
    }
};

const updateOrganization = async (req, res, next) => {
    try {
        const { id } = req.params;
        const userOrgId = req.user?.organizationId || await getOrganizationId(req);
        if (id !== userOrgId) {
            return res.status(403).json({
                success: false,
                message: 'Access denied: Cannot modify another organization',
            });
        }

        const parsed = organizationSchema.safeParse(req.body);
        if (!parsed.success) {
            const msg = parsed.error.errors.map((e) => e.message).join(', ');
            return res.status(400).json({ success: false, message: msg });
        }

        const org = await organizationService.updateOrganization(id, parsed.data);
        res.status(200).json({
            success: true,
            message: 'Organization updated successfully',
            data: org,
        });
    } catch (error) {
        next(error);
    }
};

const createOrganization = async (req, res, next) => {
    try {
        const parsed = organizationSchema.safeParse(req.body);
        if (!parsed.success) {
            const msg = parsed.error.errors.map((e) => e.message).join(', ');
            return res.status(400).json({ success: false, message: msg });
        }
        const org = await organizationService.createOrganization(parsed.data);
        res.status(201).json({
            success: true,
            message: 'Organization created successfully',
            data: org,
        });
    } catch (error) {
        next(error);
    }
};

const uploadLogo = async (req, res, next) => {
    try {
        if (!req.file) {
            return res.status(400).json({
                success: false,
                message: 'Logo file is required (PNG, JPG, or WEBP, max 2MB)',
            });
        }

        const ext = ALLOWED_LOGO_EXT[req.file.mimetype];
        if (!ext) {
            return res.status(400).json({
                success: false,
                message: 'Invalid file type. Only PNG, JPG, and WEBP logos are allowed.',
            });
        }

        if (req.file.size > 2 * 1024 * 1024) {
            return res.status(400).json({
                success: false,
                message: 'Logo file size must not exceed 2MB.',
            });
        }

        const orgId = req.user?.organizationId || await getOrganizationId(req);
        const logosDir = path.join(__dirname, '../../../public/uploads/logos');
        fs.mkdirSync(logosDir, { recursive: true });

        const filename = `org-${orgId}-${crypto.randomUUID().slice(0, 8)}${ext}`;
        const filepath = path.join(logosDir, filename);
        fs.writeFileSync(filepath, req.file.buffer);

        const logoUrl = `/uploads/logos/${filename}`;
        const org = await organizationService.updateLogo(orgId, logoUrl);

        res.status(200).json({
            success: true,
            message: 'Company logo uploaded successfully',
            data: { logoUrl, organization: org },
        });
    } catch (error) {
        next(error);
    }
};

const deleteLogo = async (req, res, next) => {
    try {
        const orgId = req.user?.organizationId || await getOrganizationId(req);
        const existing = await organizationService.getOrganization(orgId);
        if (existing?.logoUrl && existing.logoUrl.startsWith('/uploads/logos/')) {
            const filePath = path.join(__dirname, '../../../public', existing.logoUrl.replace(/^\//, ''));
            if (fs.existsSync(filePath)) {
                fs.unlinkSync(filePath);
            }
        }
        const org = await organizationService.updateLogo(orgId, null);
        res.status(200).json({
            success: true,
            message: 'Company logo deleted successfully',
            data: { logoUrl: null, organization: org },
        });
    } catch (error) {
        next(error);
    }
};

const getOffices = async (req, res, next) => {
    try {
        const orgId = req.user?.organizationId || await getOrganizationId(req);
        const offices = await organizationService.listOffices(orgId);
        res.status(200).json({
            success: true,
            data: offices,
        });
    } catch (error) {
        next(error);
    }
};

const createOffice = async (req, res, next) => {
    try {
        const parsed = officeSchema.safeParse(req.body);
        if (!parsed.success) {
            const msg = parsed.error.errors.map((e) => e.message).join(', ');
            return res.status(400).json({ success: false, message: msg });
        }

        const orgId = req.user?.organizationId || await getOrganizationId(req);
        const office = await organizationService.createOffice(orgId, parsed.data);
        res.status(201).json({
            success: true,
            message: 'Office location added successfully',
            data: office,
        });
    } catch (error) {
        next(error);
    }
};

const updateOffice = async (req, res, next) => {
    try {
        const { officeId } = req.params;
        const parsed = officeSchema.safeParse(req.body);
        if (!parsed.success) {
            const msg = parsed.error.errors.map((e) => e.message).join(', ');
            return res.status(400).json({ success: false, message: msg });
        }

        const orgId = req.user?.organizationId || await getOrganizationId(req);
        const office = await organizationService.updateOffice(officeId, orgId, parsed.data);
        res.status(200).json({
            success: true,
            message: 'Office location updated successfully',
            data: office,
        });
    } catch (error) {
        if (error.statusCode === 404) {
            return res.status(404).json({ success: false, message: error.message });
        }
        next(error);
    }
};

const deleteOffice = async (req, res, next) => {
    try {
        const { officeId } = req.params;
        const orgId = req.user?.organizationId || await getOrganizationId(req);
        const result = await organizationService.deleteOffice(officeId, orgId);
        res.status(200).json({
            success: true,
            message: 'Office location deleted successfully',
            data: result,
        });
    } catch (error) {
        if (error.statusCode === 404) {
            return res.status(404).json({ success: false, message: error.message });
        }
        next(error);
    }
};

module.exports = {
    getOrganization,
    updateOrganization,
    createOrganization,
    uploadLogo,
    deleteLogo,
    getOffices,
    createOffice,
    updateOffice,
    deleteOffice,
};
