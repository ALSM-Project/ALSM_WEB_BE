import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MongoSchema, Types } from 'mongoose';
import { NOTIFICATION_CATEGORIES, NotificationCategory } from './notification.dto';

export type NotificationDocument = HydratedDocument<SystemNotification>;

@Schema({ collection: 'notifications', timestamps: true })
export class SystemNotification {
  @Prop({ type: MongoSchema.Types.ObjectId, required: true })
  userId!: Types.ObjectId;

  @Prop({ type: MongoSchema.Types.ObjectId, required: false })
  organizationId?: Types.ObjectId;

  @Prop({ required: true, trim: true, maxlength: 80 })
  type!: string;

  @Prop({
    required: true,
    trim: true,
    enum: NOTIFICATION_CATEGORIES,
    default: 'SYSTEM',
  })
  category!: NotificationCategory;

  @Prop({ required: true, trim: true, maxlength: 160 })
  title!: string;

  @Prop({ required: true, trim: true, maxlength: 600 })
  message!: string;

  @Prop({ type: MongoSchema.Types.ObjectId, required: false })
  actorId?: Types.ObjectId;

  @Prop({ trim: true, maxlength: 80 })
  resourceType?: string;

  @Prop({ trim: true, maxlength: 120 })
  resourceId?: string;

  @Prop({ trim: true, maxlength: 500 })
  actionUrl?: string;

  /** Legacy field preserved for backward compatibility with existing records */
  @Prop({ trim: true, maxlength: 500 })
  link?: string;

  @Prop({ required: true, default: false })
  isRead!: boolean;

  @Prop({ type: Date, required: false })
  readAt?: Date;

  @Prop({ type: MongoSchema.Types.Mixed, required: false })
  metadata?: Record<string, unknown>;

  @Prop({ required: true, trim: true, maxlength: 220, unique: true })
  eventKey!: string;

  createdAt!: Date;
  updatedAt!: Date;
}

export const SystemNotificationSchema = SchemaFactory.createForClass(SystemNotification);

// Compound indexes tailored to recipient queries, unread counts, category filtering, org scoping, and descending keyset pagination
SystemNotificationSchema.index({ userId: 1, createdAt: -1, _id: -1 });
SystemNotificationSchema.index({ userId: 1, isRead: 1, createdAt: -1, _id: -1 });
SystemNotificationSchema.index({ userId: 1, category: 1, createdAt: -1, _id: -1 });
SystemNotificationSchema.index({ userId: 1, organizationId: 1, createdAt: -1, _id: -1 });
