import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Meeting, MeetingDocument } from './meeting.schema';
import {
  CreateMeetingInput,
  MeetingRecord,
  MeetingRepository,
  MeetingStatus,
} from '../domain/meeting.types';
import { toValidObjectId } from '../../../shared/utils/object-id.util';
import {
  computeQueryFingerprint,
  KeysetPaginationMeta,
} from '../../../shared/pagination/keyset-pagination';
import { executeMongooseKeyset } from '../../../shared/database/mongo-keyset-pagination';

@Injectable()
export class MongoMeetingRepository implements MeetingRepository {
  constructor(@InjectModel(Meeting.name) private readonly model: Model<Meeting>) {}

  async create(input: CreateMeetingInput): Promise<MeetingRecord> {
    const doc = await this.model.create({
      title: input.title,
      description: input.description,
      meetingUrl: input.meetingUrl,
      meetingCode: input.meetingCode,
      calendarEventId: input.calendarEventId,
      hostUserId: toValidObjectId(input.hostUserId),
      hostEmail: input.hostEmail.toLowerCase(),
      projectId: input.projectId,
      attendeeEmails: input.attendeeEmails.map((e) => e.toLowerCase()),
      scheduledStartTime: input.scheduledStartTime,
      scheduledEndTime: input.scheduledEndTime,
      status: MeetingStatus.SCHEDULED,
    });
    return this.map(doc);
  }

  async findById(id: string): Promise<MeetingRecord | null> {
    if (!id) return null;
    let doc: MeetingDocument | null = null;
    if (id.match(/^[a-f\d]{24}$/i)) {
      doc = await this.model.findById(id).exec();
    }
    if (!doc) {
      doc = await this.model.findOne({ _id: id }).exec();
    }
    return doc ? this.map(doc) : null;
  }

  async findDuplicate(hostUserId: string, title: string, scheduledStartTime: Date): Promise<MeetingRecord | null> {
    const doc = await this.model.findOne({
      hostUserId: toValidObjectId(hostUserId),
      title,
      scheduledStartTime,
    }).exec();
    return doc ? this.map(doc) : null;
  }

  async listByHost(hostUserId: string): Promise<MeetingRecord[]> {
    const docs = await this.model
      .find({ hostUserId: toValidObjectId(hostUserId) })
      .sort({ scheduledStartTime: 1 })
      .exec();
    return docs.map((d) => this.map(d));
  }

  async list(params?: {
    status?: MeetingStatus;
    cursor?: string;
    limit?: number;
  }): Promise<{ items: MeetingRecord[]; pagination: KeysetPaginationMeta; limit: number }> {
    const filter: Record<string, unknown> = {};
    if (params?.status) filter['status'] = params.status;

    const filterHash = computeQueryFingerprint({ status: params?.status });
    const { docs, pagination, limit } = await executeMongooseKeyset({
      model: this.model,
      baseFilter: filter,
      sortSpecs: [{ field: 'scheduledStartTime', direction: 1, nullable: false }],
      sortBy: 'scheduledStartTime',
      sortOrder: 'asc',
      cursor: params?.cursor,
      limit: params?.limit,
      defaultLimit: 20,
      maxLimit: 100,
      filterHash,
    });

    return { items: docs.map((d) => this.map(d)), pagination, limit };
  }

  async update(id: string, input: any): Promise<MeetingRecord | null> {
    if (!id) return null;
    const filter = id.match(/^[a-f\d]{24}$/i) ? { _id: id } : { _id: id };
    const updateData: Record<string, unknown> = {};
    if (input.title !== undefined) updateData.title = input.title;
    if (input.description !== undefined) updateData.description = input.description;
    if (input.meetingUrl !== undefined) updateData.meetingUrl = input.meetingUrl;
    if (input.meetingCode !== undefined) updateData.meetingCode = input.meetingCode;
    if (input.calendarEventId !== undefined) updateData.calendarEventId = input.calendarEventId;
    if (input.projectId !== undefined) updateData.projectId = input.projectId;
    if (input.attendeeEmails !== undefined) {
      updateData.attendeeEmails = (input.attendeeEmails as string[]).map((e) => e.toLowerCase());
    }
    if (input.scheduledStartTime !== undefined) updateData.scheduledStartTime = input.scheduledStartTime;
    if (input.scheduledEndTime !== undefined) updateData.scheduledEndTime = input.scheduledEndTime;
    if (input.status !== undefined) updateData.status = input.status;

    const doc = await this.model.findOneAndUpdate(filter, { $set: updateData }, { new: true }).exec();
    return doc ? this.map(doc) : null;
  }

  async delete(id: string): Promise<boolean> {
    if (!id) return false;
    const filter = id.match(/^[a-f\d]{24}$/i) ? { _id: id } : { _id: id };
    const res = await this.model.findOneAndDelete(filter).exec();
    return Boolean(res);
  }

  private map(doc: MeetingDocument): MeetingRecord {
    return {
      id: doc.id as string,
      title: doc.title,
      description: doc.description,
      meetingUrl: doc.meetingUrl,
      meetingCode: doc.meetingCode,
      calendarEventId: (doc as MeetingDocument & { calendarEventId?: string }).calendarEventId,
      hostUserId: doc.hostUserId.toString(),
      hostEmail: doc.hostEmail,
      projectId: doc.projectId,
      attendeeEmails: doc.attendeeEmails,
      scheduledStartTime: doc.scheduledStartTime,
      scheduledEndTime: doc.scheduledEndTime,
      status: doc.status,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    };
  }
}
