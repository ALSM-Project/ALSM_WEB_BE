import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';
import { NotificationsService } from './notifications.service';
import { NotificationsController } from './notifications.controller';
import { ProjectService } from '../projects/application/project.service';
import { DeliverableService } from '../conversions/application/deliverable.service';
import { OrganizationMembersService } from '../organizations/application/organization-members.service';
import { ConversionType, ProjectStatus } from '../projects/domain/project.types';
import { OrganizationRole } from '../organizations/domain/organization.types';

describe('NotificationsService & Business Events', () => {
  const userA = new Types.ObjectId().toHexString();
  const userB = new Types.ObjectId().toHexString();
  const orgA = new Types.ObjectId().toHexString();
  const orgB = new Types.ObjectId().toHexString();

  function createServiceMocks() {
    const leanExec = (val: unknown) => ({
      lean: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(val) }),
      exec: jest.fn().mockResolvedValue(val),
    });

    const queryChain = (rows: any[]) => ({
      sort: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(rows) }),
    });

    const notifModel: any = {
      find: jest.fn().mockImplementation(() => queryChain([])),
      findOne: jest.fn().mockImplementation(() => leanExec(null)),
      findOneAndUpdate: jest.fn().mockImplementation(() => leanExec(null)),
      findOneAndDelete: jest.fn().mockImplementation(() => leanExec(null)),
      countDocuments: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(0) }),
      updateMany: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue({ modifiedCount: 0 }) }),
      bulkWrite: jest.fn().mockResolvedValue({ upsertedCount: 1 }),
    };

    const userModel: any = {
      find: jest.fn().mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockReturnValue({
            exec: jest.fn().mockResolvedValue([{ _id: new Types.ObjectId(userA) }]),
          }),
        }),
      }),
      findById: jest.fn().mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockReturnValue({
            exec: jest.fn().mockResolvedValue({ _id: new Types.ObjectId(userA), isPlatformAdmin: false }),
          }),
        }),
      }),
    };

    const orgsCollection = {
      findOne: jest.fn().mockResolvedValue({ _id: new Types.ObjectId(orgA) }),
    };
    const projectsCollection = {
      findOne: jest.fn().mockResolvedValue(null),
    };

    const connection: any = {
      db: {
        collection: jest.fn((name: string) => {
          if (name === 'organizations') return orgsCollection;
          if (name === 'projects') return projectsCollection;
          return { findOne: jest.fn().mockResolvedValue(null) };
        }),
      },
    };

    const service = new NotificationsService(notifModel, userModel, connection);
    return { service, notifModel, userModel, orgsCollection, projectsCollection };
  }

  it('lists notifications scoped to userId with keyset cursor pagination', async () => {
    const { service, notifModel } = createServiceMocks();
    const id1 = new Types.ObjectId();
    const id2 = new Types.ObjectId();
    const id3 = new Types.ObjectId();
    const now = new Date();

    notifModel.find.mockReturnValueOnce({
      sort: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnValue({
        exec: jest.fn().mockResolvedValue([
          {
            _id: id1,
            userId: new Types.ObjectId(userA),
            type: 'PROJECT_CREATED',
            category: 'PROJECT',
            title: 'Project Created',
            message: 'Created Alpha',
            isRead: false,
            createdAt: now,
            updatedAt: now,
          },
          {
            _id: id2,
            userId: new Types.ObjectId(userA),
            type: 'CONVERSION_COMPLETED',
            category: 'MODERNIZATION',
            title: 'Conversion Done',
            message: 'Done',
            isRead: true,
            createdAt: new Date(now.getTime() - 1000),
            updatedAt: now,
          },
          {
            _id: id3,
            userId: new Types.ObjectId(userA),
            type: 'INVOICE_ISSUED',
            category: 'CONTRACT_BILLING',
            title: 'Invoice Issued',
            message: 'INV-1',
            isRead: false,
            createdAt: new Date(now.getTime() - 2000),
            updatedAt: now,
          },
        ]),
      }),
    });
    notifModel.countDocuments.mockReturnValueOnce({ exec: jest.fn().mockResolvedValue(2) });

    const page = await service.listForUser(userA, { limit: 2, isRead: 'false' });

    expect(page.items).toHaveLength(2);
    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).toBe(id2.toHexString());
    expect(page.unreadCount).toBe(2);
    expect(page.items[0].recipientId).toBe(userA);
    expect(notifModel.find).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: new Types.ObjectId(userA),
        isRead: false,
      }),
    );
  });

  it('rejects invalid cursor format and blocks unauthorized organization scoping', async () => {
    const { service, orgsCollection, projectsCollection } = createServiceMocks();

    await expect(service.listForUser(userA, { cursor: 'not-an-objectid' })).rejects.toThrow(
      BadRequestException,
    );

    orgsCollection.findOne.mockResolvedValueOnce(null);
    projectsCollection.findOne.mockResolvedValueOnce(null);
    await expect(service.listForUser(userA, { organizationId: orgB })).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('returns unreadCount and prevents marking or deleting another user notification', async () => {
    const { service, notifModel } = createServiceMocks();
    const otherNotifId = new Types.ObjectId().toHexString();

    notifModel.countDocuments.mockReturnValueOnce({ exec: jest.fn().mockResolvedValue(4) });
    const count = await service.getUnreadCount(userA);
    expect(count).toEqual({ unreadCount: 4 });

    // Belongs to userB -> querying with userA returns null -> NotFoundException
    notifModel.findOne.mockReturnValueOnce({
      lean: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(null) }),
    });
    await expect(service.markRead(userA, otherNotifId)).rejects.toThrow(NotFoundException);

    notifModel.findOneAndDelete.mockReturnValueOnce({
      lean: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(null) }),
    });
    await expect(service.deleteNotification(userA, otherNotifId)).rejects.toThrow(NotFoundException);
    expect(notifModel.findOneAndDelete).toHaveBeenCalledWith({
      _id: new Types.ObjectId(otherNotifId),
      userId: new Types.ObjectId(userA),
    });
  });

  it('marks one and all notifications as read only for the authenticated owner', async () => {
    const { service, notifModel } = createServiceMocks();
    const notifId = new Types.ObjectId();

    notifModel.findOne.mockReturnValueOnce({
      lean: jest.fn().mockReturnValue({
        exec: jest.fn().mockResolvedValue({
          _id: notifId,
          userId: new Types.ObjectId(userA),
          isRead: false,
        }),
      }),
    });
    notifModel.findOneAndUpdate.mockReturnValueOnce({
      lean: jest.fn().mockReturnValue({
        exec: jest.fn().mockResolvedValue({
          _id: notifId,
          userId: new Types.ObjectId(userA),
          isRead: true,
          readAt: new Date(),
        }),
      }),
    });
    notifModel.countDocuments.mockReturnValueOnce({ exec: jest.fn().mockResolvedValue(1) });

    const singleRes = await service.markRead(userA, notifId.toHexString());
    expect(singleRes.isRead).toBe(true);
    expect(singleRes.unreadCount).toBe(1);

    notifModel.updateMany.mockReturnValueOnce({
      exec: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
    });
    notifModel.countDocuments.mockReturnValueOnce({ exec: jest.fn().mockResolvedValue(0) });

    const allRes = await service.markAllRead(userA, { category: 'PROJECT' });
    expect(allRes).toEqual({ updatedCount: 1, unreadCount: 0 });
    expect(notifModel.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: new Types.ObjectId(userA),
        isRead: false,
        category: 'PROJECT',
      }),
      expect.objectContaining({ $set: expect.objectContaining({ isRead: true }) }),
    );
  });

  it('deduplicates notifications via unique eventKey per user and sanitizes sensitive metadata', async () => {
    const { service, notifModel } = createServiceMocks();

    const count = await service.createForUsers({
      recipientUserIds: [userA, userA],
      type: 'CONVERSION_COMPLETED',
      category: 'MODERNIZATION',
      title: 'Done',
      message: 'Conversion complete',
      eventKey: 'conv-job-123',
      metadata: {
        projectName: 'Core Payroll',
        token: 'secret-token-value',
        passwordHash: 'should-be-stripped',
      },
    });

    expect(count).toBe(1);
    expect(notifModel.bulkWrite).toHaveBeenCalledTimes(1);
    const ops = notifModel.bulkWrite.mock.calls[0][0];
    expect(ops).toHaveLength(1);
    expect(ops[0].updateOne.filter).toEqual({ eventKey: `conv-job-123:${userA}` });
    expect(ops[0].updateOne.update.$setOnInsert.metadata).toEqual({ projectName: 'Core Payroll' });
  });

  it('controller delegates userId from @CurrentUser() instead of request payload', async () => {
    const mockSvc = {
      listForUser: jest.fn().mockResolvedValue({ items: [], unreadCount: 0, nextCursor: null, hasMore: false }),
      getUnreadCount: jest.fn().mockResolvedValue({ unreadCount: 3 }),
      markAllRead: jest.fn().mockResolvedValue({ updatedCount: 3, unreadCount: 0 }),
      markRead: jest.fn().mockResolvedValue({ id: 'n1', isRead: true, unreadCount: 2 }),
      deleteNotification: jest.fn().mockResolvedValue({ deleted: true, id: 'n1', unreadCount: 2 }),
    } as unknown as NotificationsService;

    const controller = new NotificationsController(mockSvc);
    const authUser = { userId: userB, email: 'b@alsm.dev', isPlatformAdmin: false };

    await controller.list(authUser, { limit: 10 });
    expect(mockSvc.listForUser).toHaveBeenCalledWith(userB, { limit: 10 });

    expect(await controller.unreadCount(authUser, {})).toEqual({ unreadCount: 3 });
    expect(mockSvc.getUnreadCount).toHaveBeenCalledWith(userB, {});
  });

  it('emits business event notifications from ProjectService, DeliverableService, and OrganizationMembersService', async () => {
    const notificationsMock = {
      createForUsers: jest.fn().mockResolvedValue(1),
      createForOrganizationMembers: jest.fn().mockResolvedValue(1),
      createForEmails: jest.fn().mockResolvedValue(1),
    } as unknown as NotificationsService;

    // 1. ProjectService.assignTeamLead
    const projectRepo: any = {
      assignTeamLead: jest.fn().mockResolvedValue({
        id: 'proj-1',
        name: 'Payroll COBOL',
        organizationId: orgA,
        status: ProjectStatus.IN_PROGRESS,
        conversionType: ConversionType.COBOL_TO_JAVA,
      }),
    };
    const projectSvc = new ProjectService(
      projectRepo,
      {} as any,
      {} as any,
      { append: jest.fn().mockResolvedValue(undefined) } as any,
      undefined,
      { getAllUsers: jest.fn().mockResolvedValue([{ id: userB, fullName: 'Lead Bob', email: 'lead@alsm.dev' }]) } as any,
      undefined,
      notificationsMock,
    );

    await projectSvc.assignTeamLead(userA, 'proj-1', userB, 'Take over');
    expect(notificationsMock.createForUsers).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientUserIds: [userB],
        type: 'PROJECT_TEAM_LEAD_ASSIGNED',
        category: 'PROJECT',
        eventKey: 'project-lead-proj-1-' + userB,
      }),
    );

    // 2. DeliverableService.publish
    const deliverableId = new Types.ObjectId();
    const projectId = new Types.ObjectId();
    const deliverableDoc: any = {
      _id: deliverableId,
      projectId,
      projectName: 'Payroll COBOL',
      organizationId: new Types.ObjectId(orgA),
      version: 'v1.0.0',
      title: 'Release Package',
      packageType: 'FULL_MODERNIZATION_PACKAGE',
      fileCount: 12,
      totalSizeFormatted: '2.0 MB',
      status: 'APPROVED',
      createdAt: new Date(),
      updatedAt: new Date(),
      save: jest.fn().mockResolvedValue(undefined),
    };
    const deliverableModel: any = {
      findById: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(deliverableDoc) }),
    };
    const deliverableSvc = new DeliverableService(deliverableModel, notificationsMock);
    await deliverableSvc.publish(deliverableId.toHexString(), {
      userId: userA,
      email: 'admin@alsm.dev',
      isPlatformAdmin: true,
    });
    expect(notificationsMock.createForOrganizationMembers).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: orgA,
        type: 'DELIVERABLE_PUBLISHED',
        category: 'DOWNLOAD',
        actionUrl: '/downloads',
      }),
    );

    // 3. OrganizationMembersService.updateMemberRole
    const orgMembersSvc = new OrganizationMembersService(
      {
        resolve: jest.fn().mockResolvedValue({
          id: orgA,
          name: 'Acme Enterprise',
          members: [
            { userId: userA, role: OrganizationRole.OWNER },
            { userId: userB, role: OrganizationRole.VIEWER },
          ],
        }),
      } as any,
      { require: jest.fn() } as any,
      {} as any,
      {
        db: {
          collection: jest.fn((col: string) => ({
            updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
            findOne: jest.fn().mockResolvedValue(
              col === 'users' ? { _id: new Types.ObjectId(userB), email: 'b@alsm.dev', fullName: 'Bob' } : null,
            ),
          })),
        },
      } as any,
      undefined,
      notificationsMock,
    );

    await orgMembersSvc.updateMemberRole(userA, orgA, userB, OrganizationRole.ADMIN);
    expect(notificationsMock.createForUsers).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientUserIds: [userB],
        type: 'ORG_MEMBER_ROLE_UPDATED',
        category: 'ORGANIZATION',
        organizationId: orgA,
      }),
    );
  });
});
