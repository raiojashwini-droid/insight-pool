const prisma = require('../../config/db');

class OrganizationService {
    async getOrganization(orgId) {
        let org = null;
        if (orgId) {
            org = await prisma.organization.findUnique({
                where: { id: orgId },
                include: {
                    complianceSetting: true,
                    workZones: {
                        orderBy: { createdAt: 'asc' },
                        include: { _count: { select: { employees: true } } },
                    },
                },
            });
        }

        if (!org) {
            org = await prisma.organization.findFirst({
                include: {
                    complianceSetting: true,
                    workZones: {
                        orderBy: { createdAt: 'asc' },
                        include: { _count: { select: { employees: true } } },
                    },
                },
            });
        }

        if (!org) {
            org = await prisma.organization.create({
                data: {
                    legalName: "Insightful Corp",
                    timeZone: "UTC+5:30 (IST)",
                    workStartTime: "09:00",
                    workEndTime: "18:00",
                    workDays: "Monday,Tuesday,Wednesday,Thursday,Friday",
                },
                include: {
                    complianceSetting: true,
                    workZones: true,
                },
            });
        }

        return org;
    }

    async updateOrganization(id, data) {
        const updateData = {
            legalName: data.legalName,
            companyEmail: data.companyEmail === '' ? null : data.companyEmail,
            companyFunction: data.companyFunction === '' ? null : data.companyFunction,
            industry: data.industry ?? undefined,
            organizationSize: data.organizationSize ?? undefined,
            timeZone: data.timeZone,
            workStartTime: data.workStartTime,
            workEndTime: data.workEndTime,
            workDays: Array.isArray(data.workDays) ? data.workDays.join(',') : data.workDays,
        };
        if (data.logoUrl !== undefined) {
            updateData.logoUrl = data.logoUrl;
        }

        return await prisma.organization.update({
            where: { id },
            data: updateData,
            include: {
                complianceSetting: true,
                workZones: {
                    orderBy: { createdAt: 'asc' },
                    include: { _count: { select: { employees: true } } },
                },
            },
        });
    }

    async updateLogo(orgId, logoUrl) {
        return await prisma.organization.update({
            where: { id: orgId },
            data: { logoUrl },
            include: {
                complianceSetting: true,
                workZones: {
                    orderBy: { createdAt: 'asc' },
                    include: { _count: { select: { employees: true } } },
                },
            },
        });
    }

    async createOrganization(data) {
        return await prisma.organization.create({
            data: {
                ...data,
                workDays: Array.isArray(data.workDays) ? data.workDays.join(',') : data.workDays,
            },
        });
    }

    async listOffices(organizationId) {
        return await prisma.workZone.findMany({
            where: { organizationId },
            include: { _count: { select: { employees: true } } },
            orderBy: { createdAt: 'asc' },
        });
    }

    async createOffice(organizationId, data) {
        return await prisma.workZone.create({
            data: {
                organizationId,
                name: data.name,
                type: data.type || 'Office',
                address: data.address || null,
                latitude: Number(data.latitude),
                longitude: Number(data.longitude),
                radius: Number(data.radius ?? 100),
            },
            include: { _count: { select: { employees: true } } },
        });
    }

    async updateOffice(officeId, organizationId, data) {
        const existing = await prisma.workZone.findUnique({ where: { id: officeId } });
        if (!existing || existing.organizationId !== organizationId) {
            const err = new Error('Office location not found in your organization');
            err.statusCode = 404;
            throw err;
        }

        const updated = await prisma.workZone.update({
            where: { id: officeId },
            data: {
                name: data.name,
                type: data.type || existing.type,
                address: data.address !== undefined ? (data.address || null) : existing.address,
                latitude: Number(data.latitude),
                longitude: Number(data.longitude),
                radius: Number(data.radius ?? existing.radius ?? 100),
            },
            include: { _count: { select: { employees: true } } },
        });

        // Keep assigned employees' display location label in sync
        await prisma.employee.updateMany({
            where: { workZoneId: officeId, organizationId },
            data: { location: updated.name, workMode: updated.type },
        });

        return updated;
    }

    async deleteOffice(officeId, organizationId) {
        const existing = await prisma.workZone.findUnique({ where: { id: officeId } });
        if (!existing || existing.organizationId !== organizationId) {
            const err = new Error('Office location not found in your organization');
            err.statusCode = 404;
            throw err;
        }

        await prisma.employee.updateMany({
            where: { workZoneId: officeId, organizationId },
            data: { workZoneId: null },
        });

        await prisma.workZone.delete({ where: { id: officeId } });
        return { deleted: true, id: officeId };
    }
}

module.exports = new OrganizationService();
