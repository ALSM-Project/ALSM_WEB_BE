import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { ClientSession, Connection, FilterQuery, Model, Types } from 'mongoose';
import { SystemNotification } from './notification.schema';
import {
  inferNotificationCategory,
  ListNotificationsQueryDto,
  MarkAllNotificationsReadDto,
  NotificationCategory,
  NotificationDto,
  NotificationScopeQueryDto,
  sanitizeNotificationMetadata,
} from './notification.dto';
import { User } from '../users/infrastructure/user.schema';

export interface CreateNotificationInput {
  recipientUserIds: string[];
  type: string;
  category?: NotificationCategory;
  title: string;
  message: string;
  eventKey: string;
  organizationId?: string;
  actorId?: string;
  resourceType?: string;
  resourceId?: string;
  actionUrl?: string;
  link?: string;
  metadata?: Record<string, unknown>;
  /** Set true when notifying a user who was just locked or removed */
  includeLockedRecipients?: boolean;
}

export interface CreateOrgNotificationInput
  extends Omit<CreateNotificationInput, 'recipientUserIds'> {
  organizationId: string;
  roles?: string[];
  excludeUserIds?: string[];
}

export interface NotificationListResult {
  items: NotificationDto[];
  unreadCount: number;
  nextCursor: string | null;
  hasMore: boolean;
}

@Injectable()
export class NotificationsService {
  constructor(
    @InjectModel(SystemNotification.name) private readonly model: Model<SystemNotification>,
    @InjectModel(User.name) private readonly users: Model<User>,
    @Optional() @InjectConnection() private readonly connection?: Connection,
  ) {}

  private toDto(item: any): NotificationDto {
    const resolvedUrl = item.actionUrl || item.link || undefined;
    const resolvedCategory =
      item.category || inferNotificationCategory(item.type, item.resourceType);

    return {
      id: String(item._id),
      recipientId: String(item.userId),
      organizationId: item.organizationId ? String(item.organizationId) : undefined,
      type: item.type,
      category: resolvedCategory,
      title: item.title,
      message: item.message,
      isRead: Boolean(item.isRead),
      readAt: item.readAt ?? null,
      actorId: item.actorId ? String(item.actorId) : undefined,
      resourceType: item.resourceType || undefined,
      resourceId: item.resourceId || undefined,
      actionUrl: resolvedUrl,
      link: resolvedUrl,
      metadata: sanitizeNotificationMetadata(item.metadata),
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    };
  }

  private async verifyOrganizationAccessIfScoped(
    userId: string,
    organizationId?: string,
  ): Promise<Types.ObjectId | undefined> {
    if (!organizationId) return undefined;
    if (!Types.ObjectId.isValid(organizationId)) {
      throw new BadRequestException('Invalid organizationId format.');
    }

    const db = this.connection?.db;
    if (db) {
      const userDoc = await this.users
        .findById(userId)
        .select('isPlatformAdmin roles')
        .lean()
        .exec();

      const isPlatformAdmin = Boolean((userDoc as any)?.isPlatformAdmin);
      if (!isPlatformAdmin) {
        const orgDoc = await db.collection('organizations').findOne(
          {
            _id: new Types.ObjectId(organizationId),
            $or: [
              { 'members.userId': new Types.ObjectId(userId) },
              { 'members.userId': userId },
            ],
          },
          { projection: { _id: 1 } },
        );

        if (!orgDoc) {
          // Also allow staff/lead allocated to at least one project in this organization
          const allocatedProject = await db.collection('projects').findOne(
            {
              $or: [
                { organizationId: new Types.ObjectId(organizationId) },
                { organizationId },
              ],
              $and: [
                {
                  $or: [
                    { assignedTeamLeadId: userId },
                    { assignedStaffId: userId },
                    { assignedStaff: userId },
                    { createdBy: userId },
                  ],
                },
              ],
            },
            { projection: { _id: 1 } },
          );
          if (!allocatedProject) {
            throw new ForbiddenException(
              'You do not have permission to access notifications for this organization.',
            );
          }
        }
      }
    }

    return new Types.ObjectId(organizationId);
  }

  async createForEmails(
    input: Omit<CreateNotificationInput, 'recipientUserIds'> & { recipientEmails: string[] },
  ): Promise<number> {
    const emails = [
      ...new Set(
        input.recipientEmails
          .map((email) => email.trim().toLowerCase())
          .filter(Boolean),
      ),
    ];
    if (!emails.length) return 0;

    const filter: FilterQuery<User> = {
      email: { $in: emails },
    };
    if (!input.includeLockedRecipients) {
      filter.isLocked = { $ne: true };
      filter.$or = [{ isActive: true }, { isActive: { $exists: false } }];
    }

    const recipients = await this.users.find(filter).select('_id').lean().exec();
    return this.createForUsers({
      ...input,
      recipientUserIds: recipients.map((user) => String(user._id)),
    });
  }

  async createForOrganizationMembers(input: CreateOrgNotificationInput): Promise<number> {
    const db = this.connection?.db;
    if (!db || !Types.ObjectId.isValid(input.organizationId)) return 0;

    const org = await db
      .collection('organizations')
      .findOne(
        { _id: new Types.ObjectId(input.organizationId) },
        { projection: { members: 1 } },
      );

    if (!org || !Array.isArray(org.members)) return 0;

    const allowedRoles = input.roles?.length
      ? new Set(input.roles.map((r) => r.toUpperCase()))
      : null;
    const excluded = new Set((input.excludeUserIds || []).map((id) => String(id)));

    const recipientIds: string[] = [];
    for (const member of org.members) {
      const mId = member?.userId ? String(member.userId) : '';
      if (!mId || excluded.has(mId)) continue;
      const mRole = String(member?.role || '').toUpperCase();
      if (allowedRoles && !allowedRoles.has(mRole)) continue;
      recipientIds.push(mId);
    }

    if (!recipientIds.length) return 0;

    return this.createForUsers({
      ...input,
      recipientUserIds: recipientIds,
    });
  }

  async createForUsers(
    input: CreateNotificationInput,
    session?: ClientSession,
  ): Promise<number> {
    const candidateIds = [
      ...new Set(input.recipientUserIds.filter((id) => Types.ObjectId.isValid(id))),
    ];
    if (!candidateIds.length) return 0;

    // Filter out inactive / locked accounts unless explicitly allowed (e.g. account lock notice)
    let activeRecipientIds = candidateIds;
    if (!input.includeLockedRecipients && typeof this.users?.find === 'function') {
      const activeUsers = await this.users
        .find({
          _id: { $in: candidateIds.map((id) => new Types.ObjectId(id)) },
          isLocked: { $ne: true },
          $or: [{ isActive: true }, { isActive: { $exists: false } }],
        })
        .select('_id')
        .lean()
        .exec();

      if (Array.isArray(activeUsers)) {
        activeRecipientIds = activeUsers.map((u) => String(u._id));
      }
    }

    if (!activeRecipientIds.length) return 0;

    const resolvedUrl = (input.actionUrl || input.link)?.trim() || undefined;
    const resolvedCategory =
      input.category || inferNotificationCategory(input.type, input.resourceType);
    const sanitizedMetadata = sanitizeNotificationMetadata(input.metadata);
    const organizationObjectId =
      input.organizationId && Types.ObjectId.isValid(input.organizationId)
        ? new Types.ObjectId(input.organizationId)
        : undefined;
    const actorObjectId =
      input.actorId && Types.ObjectId.isValid(input.actorId)
        ? new Types.ObjectId(input.actorId)
        : undefined;

    await this.model.bulkWrite(
      activeRecipientIds.map((userId) => ({
        updateOne: {
          filter: { eventKey: `${input.eventKey}:${userId}` },
          update: {
            $setOnInsert: {
              userId: new Types.ObjectId(userId),
              ...(organizationObjectId ? { organizationId: organizationObjectId } : {}),
              ...(actorObjectId ? { actorId: actorObjectId } : {}),
              type: input.type,
              category: resolvedCategory,
              title: input.title.slice(0, 160),
              message: input.message.slice(0, 600),
              resourceType: input.resourceType,
              resourceId: input.resourceId,
              actionUrl: resolvedUrl,
              link: resolvedUrl,
              ...(sanitizedMetadata ? { metadata: sanitizedMetadata } : {}),
              eventKey: `${input.eventKey}:${userId}`,
              isRead: false,
            },
          },
          upsert: true,
        },
      })),
      { ordered: false, ...(session ? { session } : {}) },
    );
    return activeRecipientIds.length;
  }

  async listForUser(
    userId: string,
    query: ListNotificationsQueryDto = {},
  ): Promise<NotificationListResult> {
    if (!Types.ObjectId.isValid(userId)) {
      throw new BadRequestException('Invalid authenticated user context.');
    }
    const userObjectId = new Types.ObjectId(userId);
    const orgObjectId = await this.verifyOrganizationAccessIfScoped(
      userId,
      query.organizationId,
    );

    const limit = Math.min(50, Math.max(1, Number(query.limit ?? 20)));
    const cursorId = query.cursor || query.afterId;

    const baseFilter: FilterQuery<SystemNotification> = {
      userId: userObjectId,
    };
    if (orgObjectId) {
      baseFilter.organizationId = orgObjectId;
    }

    const listFilter: FilterQuery<SystemNotification> = { ...baseFilter };

    if (query.isRead === 'true') {
      listFilter.isRead = true;
    } else if (query.isRead === 'false') {
      listFilter.isRead = false;
    }

    if (query.category) {
      listFilter.category = query.category;
    }

    if (cursorId) {
      if (!Types.ObjectId.isValid(cursorId)) {
        throw new BadRequestException('Invalid notification cursor format.');
      }
      const cursorObjectId = new Types.ObjectId(cursorId);
      const cursorDoc = await this.model
        .findOne({ _id: cursorObjectId, userId: userObjectId })
        .select('_id createdAt')
        .lean()
        .exec();

      if (cursorDoc?.createdAt) {
        listFilter.$or = [
          { createdAt: { $lt: cursorDoc.createdAt } },
          { createdAt: cursorDoc.createdAt, _id: { $lt: cursorObjectId } },
        ];
      } else {
        listFilter._id = { $lt: cursorObjectId };
      }
    }

    const unreadFilter: FilterQuery<SystemNotification> = {
      ...baseFilter,
      isRead: false,
    };

    const [rows, unreadCount] = await Promise.all([
      this.model
        .find(listFilter)
        .sort({ createdAt: -1, _id: -1 })
        .limit(limit + 1)
        .lean()
        .exec(),
      this.model.countDocuments(unreadFilter).exec(),
    ]);

    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor =
      hasMore && sliced.length > 0 ? String(sliced[sliced.length - 1]._id) : null;

    return {
      items: sliced.map((item) => this.toDto(item)),
      unreadCount,
      nextCursor,
      hasMore,
    };
  }

  async getUnreadCount(
    userId: string,
    query: NotificationScopeQueryDto = {},
  ): Promise<{ unreadCount: number }> {
    if (!Types.ObjectId.isValid(userId)) {
      throw new BadRequestException('Invalid authenticated user context.');
    }
    const orgObjectId = await this.verifyOrganizationAccessIfScoped(
      userId,
      query.organizationId,
    );

    const filter: FilterQuery<SystemNotification> = {
      userId: new Types.ObjectId(userId),
      isRead: false,
    };
    if (orgObjectId) filter.organizationId = orgObjectId;
    if (query.category) filter.category = query.category;

    const unreadCount = await this.model.countDocuments(filter).exec();
    return { unreadCount };
  }

  async markRead(userId: string, notificationId: string) {
    if (!Types.ObjectId.isValid(notificationId)) {
      throw new NotFoundException('Notification not found.');
    }

    const userObjectId = new Types.ObjectId(userId);
    const existing = await this.model
      .findOne({ _id: new Types.ObjectId(notificationId), userId: userObjectId })
      .lean()
      .exec();

    if (!existing) {
      throw new NotFoundException('Notification not found.');
    }

    const now = existing.readAt ?? new Date();
    const updated = existing.isRead
      ? existing
      : await this.model
          .findOneAndUpdate(
            { _id: new Types.ObjectId(notificationId), userId: userObjectId },
            { $set: { isRead: true, readAt: now } },
            { new: true },
          )
          .lean()
          .exec();

    if (!updated) {
      throw new NotFoundException('Notification not found.');
    }

    const unreadCount = await this.model
      .countDocuments({ userId: userObjectId, isRead: false })
      .exec();

    return {
      id: String(updated._id),
      isRead: updated.isRead,
      readAt: updated.readAt ?? now,
      unreadCount,
    };
  }

  async markAllRead(
    userId: string,
    scope: MarkAllNotificationsReadDto = {},
  ): Promise<{ updatedCount: number; unreadCount: number }> {
    if (!Types.ObjectId.isValid(userId)) {
      throw new BadRequestException('Invalid authenticated user context.');
    }
    const userObjectId = new Types.ObjectId(userId);
    const orgObjectId = await this.verifyOrganizationAccessIfScoped(
      userId,
      scope.organizationId,
    );

    const filter: FilterQuery<SystemNotification> = {
      userId: userObjectId,
      isRead: false,
    };
    if (orgObjectId) filter.organizationId = orgObjectId;
    if (scope.category) filter.category = scope.category;

    const now = new Date();
    const result = await this.model
      .updateMany(filter, { $set: { isRead: true, readAt: now } })
      .exec();

    const unreadCount = await this.model
      .countDocuments({ userId: userObjectId, isRead: false })
      .exec();

    return {
      updatedCount: result.modifiedCount ?? 0,
      unreadCount,
    };
  }

  async deleteNotification(
    userId: string,
    notificationId: string,
  ): Promise<{ deleted: boolean; id: string; unreadCount: number }> {
    if (!Types.ObjectId.isValid(notificationId)) {
      throw new NotFoundException('Notification not found.');
    }

    const userObjectId = new Types.ObjectId(userId);
    const deletedDoc = await this.model
      .findOneAndDelete({
        _id: new Types.ObjectId(notificationId),
        userId: userObjectId,
      })
      .lean()
      .exec();

    if (!deletedDoc) {
      throw new NotFoundException('Notification not found.');
    }

    const unreadCount = await this.model
      .countDocuments({ userId: userObjectId, isRead: false })
      .exec();

    return {
      deleted: true,
      id: String(deletedDoc._id),
      unreadCount,
    };
  }
}
