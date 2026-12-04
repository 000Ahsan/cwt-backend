import { Injectable, BadRequestException, NotFoundException, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../common/prisma/prisma.service';
import { WorkLogStatus } from '@prisma/client';
import { StoredFile } from '../common/file/file.service';

@Injectable()
export class WorkLogsService {
    constructor(private prisma: PrismaService) { }

    async createLog(
        workerId: string,
        data: { sessionId: string; description: string; photos?: StoredFile[] },
    ): Promise<any> {
        // Verify session belongs to worker and is active
        const session = await this.prisma.workSession.findUnique({
            where: { id: data.sessionId },
        });
        if (!session || session.workerId !== workerId) throw new BadRequestException('Invalid session');
        if (session.endTime) throw new BadRequestException('Cannot add logs to a closed session');

        const workLog = await this.prisma.workLog.create({
            data: {
                workSessionId: data.sessionId,
                description: data.description,
            },
        });

        if (data.photos && data.photos.length > 0) {
            for (const photo of data.photos) {
                await this.prisma.workPhoto.create({
                    data: {
                        workLogId: workLog.id,
                        filePath: photo.filePath,
                        mimeType: photo.mimeType,
                        size: photo.size,
                    },
                });
            }
        }
        const logsWithPhotos = await this.prisma.workLog.findUnique({
            where: { id: workLog.id },
            include: { photos: true },
        });

        if (!logsWithPhotos) return workLog;

        return {
            ...logsWithPhotos,
            photos: logsWithPhotos.photos.map(photo => ({
                ...photo,
                url: photo.filePath,
            })),
        };
    }

    async getWorkerLogs(
        workerId: string,
        filters: {
            projectId?: string;
            category?: string;
            startDate?: string;
            endDate?: string;
            page?: number;
            limit?: number;
        } = {},
    ) {
        const { projectId, category, startDate, endDate } = filters;
        const page = Math.max(1, filters.page ?? 1);
        const limit = Math.min(100, Math.max(1, filters.limit ?? 20));
        const skip = (page - 1) * limit;

        const where: any = {
            workSession: {
                workerId: workerId,
                ...(projectId && { projectId }),
                ...(category && { category }),
                ...(startDate || endDate
                    ? {
                        date: {
                            ...(startDate && { gte: new Date(startDate) }),
                            ...(endDate && { lte: new Date(endDate) }),
                        },
                    }
                    : {}),
            },
        };

        const [total, logs] = await Promise.all([
            this.prisma.workLog.count({ where }),
            this.prisma.workLog.findMany({
                where,
                skip,
                take: limit,
                orderBy: { createdAt: 'desc' },
                include: {
                    workSession: {
                        include: {
                            project: {
                                select: {
                                    name: true,
                                },
                            },
                            workCategory: {
                                select: {
                                    name: true,
                                },
                            },
                        },
                    },
                    photos: true,
                },
            }),
        ]);

        return {
            total,
            page,
            limit,
            totalPages: Math.ceil(total / limit),
            data: logs.map(log => ({
                ...log,
                photos: log.photos.map(photo => ({
                    ...photo,
                    url: photo.filePath,
                })),
            })),
        };
    }

    async getContractorLogs(
        contractorId: string,
        filters: {
            workerId?: string;
            projectId?: string;
            category?: string;
            startDate?: string;
            endDate?: string;
            status?: string;
            page?: number;
            limit?: number;
        },
    ) {
        const { workerId, projectId, category, startDate, endDate } = filters;
        // Ignore unknown values instead of failing the query
        const status = Object.values(WorkLogStatus).includes(filters.status as WorkLogStatus)
            ? (filters.status as WorkLogStatus)
            : undefined;
        const page = Math.max(1, filters.page ?? 1);
        const limit = Math.min(100, Math.max(1, filters.limit ?? 20));
        const skip = (page - 1) * limit;

        const where: any = {
            ...(status && { status }),
            workSession: {
                project: { contractorId },
                ...(workerId && { workerId }),
                ...(projectId && { projectId }),
                ...(category && { category }),
                ...(startDate || endDate
                    ? {
                        date: {
                            ...(startDate && { gte: new Date(startDate) }),
                            ...(endDate && { lte: new Date(endDate) }),
                        },
                    }
                    : {}),
            },
        };

        const [total, logs] = await Promise.all([
            this.prisma.workLog.count({ where }),
            this.prisma.workLog.findMany({
                where,
                skip,
                take: limit,
                orderBy: { createdAt: 'desc' },
                include: {
                    photos: true,
                    workSession: {
                        include: {
                            workCategory: { select: { id: true, name: true } },
                            worker: { select: { id: true, name: true, email: true } },
                            project: { select: { id: true, name: true, address: true } },
                        },
                    },
                },
            }),
        ]);

        return {
            total,
            page,
            limit,
            totalPages: Math.ceil(total / limit),
            data: logs.map(log => ({
                ...log,
                photos: log.photos.map(photo => ({
                    ...photo,
                    url: photo.filePath,
                })),
            })),
        };
    }
    async updateLogTime(contractorId: string, logId: string, data: { startTime: string; endTime: string; date?: string }) {
        const log = await this.prisma.workLog.findUnique({
            where: { id: logId },
            include: {
                workSession: {
                    include: {
                        project: true,
                    },
                },
                billing: true,
            },
        });

        if (!log) throw new NotFoundException('Work log not found');
        if (log.workSession.project.contractorId !== contractorId) {
            throw new ForbiddenException('You do not have permission to edit this work log');
        }

        const start = new Date(data.startTime);
        const end = new Date(data.endTime);

        if (end <= start) {
            throw new BadRequestException('End time must be after start time');
        }

        const totalMinutes = Math.round((end.getTime() - start.getTime()) / (1000 * 60));

        // Update the work session
        await this.prisma.workSession.update({
            where: { id: log.workSessionId },
            data: {
                startTime: start,
                endTime: end,
                totalMinutes,
                ...(data.date && { date: new Date(data.date) }),
            },
        });

        // Note: Automatic billing update removed as billings are now generated manually/collectively.
        // If we want to support updating collective billing records, we'd need to recalculate the whole billing.
        // For now, if a log is already linked to a billing, we might want to warn or prevent edit,
        // but the prompt implies contractor edits BEFORE generating monthly billing.

        return this.prisma.workLog.findUnique({
            where: { id: logId },
            include: {
                workSession: {
                    include: {
                        workCategory: { select: { id: true, name: true } },
                        worker: { select: { id: true, name: true, email: true } },
                        project: { select: { id: true, name: true, address: true } },
                    },
                },
            },
        });
    }

    async signOffLog(contractorId: string, logId: string, data: { status: WorkLogStatus; comment?: string }) {
        const log = await this.prisma.workLog.findUnique({
            where: { id: logId },
            include: {
                workSession: {
                    include: {
                        project: true,
                    },
                },
            },
        });

        if (!log) throw new NotFoundException('Work log not found');
        if (log.workSession.project.contractorId !== contractorId) {
            throw new ForbiddenException('You do not have permission to sign off this work log');
        }

        const updatedLog = await this.prisma.workLog.update({
            where: { id: logId },
            data: {
                status: data.status,
                contractorComment: data.comment,
            },
        });

        // NOTE: Automatic billing creation has been removed. 
        // Billings are now generated manually from the billing page.

        return updatedLog;
    }
}
