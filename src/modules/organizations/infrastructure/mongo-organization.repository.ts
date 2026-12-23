import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Organization, OrganizationDocument } from './organization.schema';
import {
  OrganizationAiProcessingPolicy,
  OrganizationRecord,
  OrganizationRepository,
} from '../domain/organization.repository';
import { OrganizationRole } from '../domain/organization.types';
import { toValidObjectId } from '../../../shared/utils/object-id.util';
import { workspaceServiceMode } from '../../crm/domain/contract-entitlement';

@Injectable()
export class MongoOrganizationRepository implements OrganizationRepository {
  constructor(@InjectModel(Organization.name) private readonly model: Model<Organization>) {}

  async create(
    input: Pick<OrganizationRecord, 'name' | 'type' | 'members'>,
  ): Promise<OrganizationRecord> {
    return this.map(
      await this.model.create({
        ...input,
        members: input.members.map((member) => ({
          ...member,
          userId: toValidObjectId(member.userId),
        })),
      }),
    );
  }

  async findForMember(organizationId: string, userId: string): Promise<OrganizationRecord | null> {
    const orgObjId = toValidObjectId(organizationId);
    const userObjId = toValidObjectId(userId);

    const doc = await this.model
      .findOne({
        $or: [{ _id: orgObjId }, { _id: organizationId }],
        'members.userId': { $in: [userObjId, userId] },
      })
      .exec();

    return doc ? this.map(doc) : null;
  }

  async findById(organizationId: string): Promise<OrganizationRecord | null> {
    const doc = await this.model
      .findOne({ $or: [{ _id: toValidObjectId(organizationId) }, { _id: organizationId }] })
      .exec();
    return doc ? this.map(doc) : null;
  }

  async findFirstForMember(userId: string): Promise<OrganizationRecord | null> {
    const userObjId = toValidObjectId(userId);
    const doc = await this.model
      .findOne({
        'members.userId': { $in: [userObjId, userId] },
      })
      .exec();
    return doc ? this.map(doc) : null;
  }

  async findAll(): Promise<OrganizationRecord[]> {
    const docs = await this.model.find().sort({ name: 1 }).exec();
    return docs.map((doc) => this.map(doc));
  }

  async addMember(
    organizationId: string,
    member: { userId: string; role: OrganizationRole },
  ): Promise<void> {
    const orgObjId = toValidObjectId(organizationId);
    const userObjId = toValidObjectId(member.userId);
    await this.model
      .updateOne(
        { _id: orgObjId, 'members.userId': { $ne: userObjId } },
        { $push: { members: { userId: userObjId, role: member.role } } },
      )
      .exec();
  }

  async updateAiPrivacyPolicy(
    organizationId: string,
    input: {
      aiPrivacyPolicy: OrganizationAiProcessingPolicy;
      aiValidationEnabled: boolean;
      aiSuggestedFixEnabled: boolean;
      updatedBy: string;
      updatedAt: Date;
    },
  ): Promise<OrganizationRecord | null> {
    const orgObjId = toValidObjectId(organizationId);
    const updated = await this.model
      .findOneAndUpdate(
        { $or: [{ _id: orgObjId }, { _id: organizationId }] },
        {
          $set: {
            aiConsent: {
              policy: input.aiPrivacyPolicy, validation: input.aiValidationEnabled,
              suggestedFix: input.aiSuggestedFixEnabled, updatedAt: input.updatedAt, updatedBy: input.updatedBy,
            },
          },
        },
        { new: true },
      )
      .exec();
    return updated ? this.map(updated) : null;
  }

  private map(doc: OrganizationDocument): OrganizationRecord {
    const aiPrivacyPolicy: OrganizationAiProcessingPolicy =
      doc.aiPrivacyPolicy === 'RULE_BASED_ONLY' ? 'RULE_BASED_ONLY' : 'EXTERNAL_AI_ALLOWED';
    // Platform default: AI is enabled for every organization unless an admin explicitly turns it off.
    const aiConsent = doc.aiConsent ?? {
      policy: aiPrivacyPolicy,
      validation: aiPrivacyPolicy === 'EXTERNAL_AI_ALLOWED',
      suggestedFix: aiPrivacyPolicy === 'EXTERNAL_AI_ALLOWED',
      updatedAt: doc.updatedAt ?? new Date(),
      updatedBy: 'platform-default',
    };
    return {
      id: doc.id,
      name: doc.name,
      type: doc.type,
      serviceMode: workspaceServiceMode(doc.serviceMode),
      status: doc.status,
      activeContractNumber: doc.activeContractNumber,
      aiPrivacyPolicy,
      aiConsent,
      aiPolicyUpdatedAt: doc.aiPolicyUpdatedAt,
      aiPolicyUpdatedBy: doc.aiPolicyUpdatedBy,
      limits: {
        maxScreens: doc.limits?.maxScreens,
        maxPrograms: doc.limits?.maxPrograms,
        maxStorageGb: doc.limits?.maxStorageGb,
        maxProjects: doc.limits?.maxProjects,
        maxConversionsPerMonth: doc.limits?.maxConversionsPerMonth,
        aiValidationEnabled: doc.limits?.aiValidationEnabled !== false,
        aiSuggestedFixEnabled: doc.limits?.aiSuggestedFixEnabled !== false,
        trialScreens: doc.limits?.trialScreens,
        trialPrograms: doc.limits?.trialPrograms,
        trialStorageGb: doc.limits?.trialStorageGb,
      },
      members: doc.members.map((member) => ({
        userId: member.userId.toString(),
        role: member.role,
      })),
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    };
  }
}
