import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { DeliverableDocument } from '../infrastructure/deliverable.schema';
import { DeliverableRecord } from '../domain/deliverable.types';
import { AuthenticatedUser } from '../../../shared/logging/request-id.middleware';
import { CreateDeliverableCandidateDto } from '../presentation/deliverable.dto';
import { NotificationsService } from '../../notifications/notifications.service';
import { OrganizationRole } from '../../organizations/domain/organization.types';
import { Project, ProjectDocument } from '../../projects/infrastructure/project.schema';
import { ContractBillingService } from '../../crm/application/contract-billing.service';

@Injectable()
export class DeliverableService {
  constructor(
    @InjectModel(DeliverableDocument.name)
    private readonly deliverableModel: Model<DeliverableDocument>,
    @Optional() private readonly notifications?: NotificationsService,
    @Optional()
    @InjectModel(Project.name)
    private readonly projectModel?: Model<ProjectDocument>,
    @Optional() private readonly contractBilling?: ContractBillingService,
  ) {}

  private map(doc: DeliverableDocument): DeliverableRecord {
    return {
      id: doc._id.toString(),
      projectId: doc.projectId.toString(),
      projectName: doc.projectName,
      organizationId: doc.organizationId.toString(),
      version: doc.version,
      title: doc.title,
      description: doc.description,
      packageType: doc.packageType,
      fileCount: doc.fileCount,
      totalSizeFormatted: doc.totalSizeFormatted,
      downloadUrl:
        doc.downloadUrl ||
        `/api/v1/projects/${doc.projectId.toString()}/partner-export/download`,
      status: doc.status,
      uploadedByUserId: doc.uploadedByUserId,
      uploadedByName: doc.uploadedByName,
      uploadedByRole: doc.uploadedByRole,
      teamLeadReview: doc.teamLeadReview,
      publishedAt: doc.publishedAt,
      publishedBy: doc.publishedBy,
      publishedByName: doc.publishedByName,
      customerReview: doc.customerReview,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    };
  }

  async listForOrganization(
    organizationId: string,
    projectId?: string,
    isInternalStaff = false,
  ): Promise<DeliverableRecord[]> {
    if (!isInternalStaff && (!organizationId || !Types.ObjectId.isValid(organizationId))) {
      return [];
    }
    const filter: any = {};
    if (organizationId && Types.ObjectId.isValid(organizationId)) {
      filter.organizationId = new Types.ObjectId(organizationId);
    }
    if (projectId && Types.ObjectId.isValid(projectId)) {
      filter.projectId = new Types.ObjectId(projectId);
    }

    // Role-based visibility rule:
    // Web3 Customer only sees PUBLISHED, READY_FOR_REVIEW, APPROVED, or REVISION_REQUESTED deliverables.
    // DRAFT and IN_REVIEW internal candidates remain private to ALSM engineers.
    if (!isInternalStaff) {
      filter.status = {
        $in: ['PUBLISHED', 'READY_FOR_REVIEW', 'APPROVED', 'REVISION_REQUESTED'],
      };
    }

    const docs = await this.deliverableModel
      .find(filter)
      .sort({ createdAt: -1 })
      .exec();
    return docs.map((d) => this.map(d));
  }

  async getById(
    id: string,
    organizationId?: string,
    isInternalStaff = false,
  ): Promise<DeliverableRecord> {
    if (!Types.ObjectId.isValid(id)) {
      throw new NotFoundException('Deliverable not found');
    }
    if (!isInternalStaff && (!organizationId || !Types.ObjectId.isValid(organizationId))) {
      throw new NotFoundException('Deliverable not found');
    }
    const filter: any = { _id: new Types.ObjectId(id) };
    if (organizationId && Types.ObjectId.isValid(organizationId)) {
      filter.organizationId = new Types.ObjectId(organizationId);
    }
    if (!isInternalStaff) {
      filter.status = {
        $in: ['PUBLISHED', 'READY_FOR_REVIEW', 'APPROVED', 'REVISION_REQUESTED'],
      };
    }

    const doc = await this.deliverableModel.findOne(filter).exec();
    if (!doc) {
      throw new NotFoundException('Deliverable not found');
    }
    return this.map(doc);
  }

  async createCandidate(
    dto: CreateDeliverableCandidateDto,
    user: AuthenticatedUser,
    organizationId: string,
    projectName = 'Enterprise Modernization Project',
  ): Promise<DeliverableRecord> {
    if (!Types.ObjectId.isValid(dto.projectId)) {
      throw new BadRequestException('Invalid projectId');
    }
    let resolvedOrgId = Types.ObjectId.isValid(organizationId) ? organizationId : '';
    let resolvedProjectName = projectName;
    if (this.projectModel) {
      const project = await this.projectModel.findById(dto.projectId).exec();
      if (!project) {
        throw new NotFoundException('Project not found');
      }
      if (!resolvedOrgId && project.organizationId) {
        resolvedOrgId = project.organizationId.toString();
      }
      if (project.name) {
        resolvedProjectName = project.name;
      }
    }
    if (!Types.ObjectId.isValid(resolvedOrgId)) {
      throw new BadRequestException('Cannot determine a valid organizationId for deliverable');
    }

    const doc = new this.deliverableModel({
      projectId: new Types.ObjectId(dto.projectId),
      projectName: resolvedProjectName,
      organizationId: new Types.ObjectId(resolvedOrgId),
      version: dto.version,
      title: dto.title,
      description: dto.description,
      packageType: dto.packageType,
      fileCount: dto.fileCount || 0,
      totalSizeFormatted: dto.totalSizeFormatted || '1.5 MB',
      downloadUrl:
        dto.downloadUrl ||
        `/api/v1/projects/${dto.projectId}/partner-export/download`,
      status: dto.initialStatus || 'IN_REVIEW',
      uploadedByUserId: user.userId,
      uploadedByName: user.email || 'ALSM Engineer',
      uploadedByRole: (user.roles && user.roles[0]) || 'STAFF',
    });

    await doc.save();
    return this.map(doc);
  }

  async teamLeadReview(
    id: string,
    user: AuthenticatedUser,
    decision: 'APPROVED' | 'REVISION_REQUESTED',
    notes?: string,
  ): Promise<DeliverableRecord> {
    if (!Types.ObjectId.isValid(id)) {
      throw new NotFoundException('Deliverable not found');
    }

    const doc = await this.deliverableModel.findById(id).exec();
    if (!doc) {
      throw new NotFoundException('Deliverable not found');
    }
    if (doc.status === 'PUBLISHED') {
      throw new BadRequestException({
        code: 'DELIVERABLE_ALREADY_PUBLISHED',
        message: 'A published deliverable cannot be returned for internal review',
      });
    }

    doc.status = decision === 'APPROVED' ? 'APPROVED' : 'REVISION_REQUESTED';
    doc.teamLeadReview = {
      decision,
      reviewedByUserId: user.userId,
      reviewedByUserName: user.email || 'Team Lead',
      reviewedAt: new Date(),
      feedbackNotes: notes?.trim(),
    };

    await doc.save();
    if (this.notifications && doc.uploadedByUserId && doc.uploadedByUserId !== user.userId) {
      await this.notifications
        .createForUsers({
          recipientUserIds: [doc.uploadedByUserId],
          type: 'DELIVERABLE_TEAM_LEAD_REVIEWED',
          category: 'DOWNLOAD',
          organizationId: doc.organizationId.toString(),
          actorId: user.userId,
          title:
            decision === 'APPROVED'
              ? 'Deliverable Candidate Approved'
              : 'Deliverable Revision Requested',
          message: `Deliverable "${doc.title}" (${doc.version}) was ${decision === 'APPROVED' ? 'approved' : 'returned for revision'} by Team Lead.`,
          resourceType: 'DELIVERABLE',
          resourceId: doc._id.toString(),
          actionUrl: `/partners/projects/${doc.projectId.toString()}/workspace`,
          eventKey: `deliverable-tl-review-${doc._id.toString()}-${decision}-${Date.now()}`,
          metadata: { projectId: doc.projectId.toString(), version: doc.version, decision },
        })
        .catch(() => {});
    }
    return this.map(doc);
  }

  async publish(
    id: string,
    user: AuthenticatedUser,
  ): Promise<DeliverableRecord> {
    if (!Types.ObjectId.isValid(id)) {
      throw new NotFoundException('Deliverable not found');
    }

    const doc = await this.deliverableModel.findById(id).exec();
    if (!doc) {
      throw new NotFoundException('Deliverable not found');
    }
    if (doc.status === 'PUBLISHED') {
      throw new BadRequestException({
        code: 'DELIVERABLE_ALREADY_PUBLISHED',
        message: 'Deliverable has already been published',
      });
    }
    if (doc.status !== 'APPROVED') {
      throw new BadRequestException({
        code: 'DELIVERABLE_NOT_APPROVED',
        message: 'Deliverable must be approved by a Team Lead before publishing',
      });
    }

    await this.contractBilling?.assertProjectAction(doc.projectId.toString(), doc.organizationId.toString(), 'DELIVERABLE_RELEASE');
    doc.status = 'PUBLISHED';
    doc.publishedAt = new Date();
    doc.publishedBy = user.userId;
    doc.publishedByName = user.email || 'ALSM Admin';

    await doc.save();
    if (this.notifications) {
      await this.notifications
        .createForOrganizationMembers({
          organizationId: doc.organizationId.toString(),
          roles: [OrganizationRole.OWNER, OrganizationRole.ADMIN, OrganizationRole.MEMBER],
          excludeUserIds: [user.userId],
          type: 'DELIVERABLE_PUBLISHED',
          category: 'DOWNLOAD',
          actorId: user.userId,
          title: 'Package Ready for Download',
          message: `"${doc.title}" (${doc.version}) for ${doc.projectName} has been published and is ready to download.`,
          resourceType: 'DELIVERABLE',
          resourceId: doc._id.toString(),
          actionUrl: '/downloads',
          eventKey: `deliverable-published-${doc._id.toString()}`,
          metadata: {
            projectId: doc.projectId.toString(),
            projectName: doc.projectName,
            version: doc.version,
          },
        })
        .catch(() => {});
    }
    return this.map(doc);
  }

  async reviewDeliverable(
    id: string,
    organizationId: string,
    user: AuthenticatedUser,
    decision: 'APPROVED' | 'REVISION_REQUESTED',
    feedbackNotes?: string,
  ): Promise<DeliverableRecord> {
    if (!Types.ObjectId.isValid(id)) {
      throw new NotFoundException('Deliverable not found');
    }
    if (
      decision === 'REVISION_REQUESTED' &&
      (!feedbackNotes || feedbackNotes.trim().length < 5)
    ) {
      throw new BadRequestException(
        'A revision explanation of at least 5 characters is required.',
      );
    }

    const doc = await this.deliverableModel
      .findOne({
        _id: new Types.ObjectId(id),
        organizationId: new Types.ObjectId(organizationId),
      })
      .exec();
    if (!doc) {
      throw new NotFoundException('Deliverable not found');
    }
    if (doc.status === 'DRAFT' || doc.status === 'IN_REVIEW') {
      throw new BadRequestException({
        code: 'DELIVERABLE_NOT_READY_FOR_CUSTOMER_REVIEW',
        message: 'Deliverable is not yet published or ready for customer review',
      });
    }

    doc.status = decision === 'APPROVED' ? 'APPROVED' : 'REVISION_REQUESTED';
    doc.customerReview = {
      decision,
      reviewedByUserId: user.userId,
      reviewedByUserName: user.email || 'Customer Partner',
      reviewedAt: new Date(),
      feedbackNotes: feedbackNotes?.trim(),
    };

    await doc.save();
    if (this.notifications) {
      const staffRecipients = [doc.publishedBy, doc.uploadedByUserId].filter(
        (uid): uid is string => Boolean(uid && uid !== user.userId),
      );
      if (staffRecipients.length) {
        await this.notifications
          .createForUsers({
            recipientUserIds: staffRecipients,
            type: 'DELIVERABLE_CUSTOMER_REVIEWED',
            category: 'DOWNLOAD',
            organizationId,
            actorId: user.userId,
            title:
              decision === 'APPROVED'
                ? 'Deliverable Approved by Customer'
                : 'Deliverable Revision Requested by Customer',
            message: `Customer ${decision === 'APPROVED' ? 'approved' : 'requested revisions for'} "${doc.title}" (${doc.version}).`,
            resourceType: 'DELIVERABLE',
            resourceId: doc._id.toString(),
            actionUrl: `/partners/projects/${doc.projectId.toString()}/workspace`,
            eventKey: `deliverable-cust-review-${doc._id.toString()}-${decision}-${Date.now()}`,
            metadata: { projectId: doc.projectId.toString(), version: doc.version, decision },
          })
          .catch(() => {});
      }
    }
    return this.map(doc);
  }

  async create(data: Partial<DeliverableDocument>): Promise<DeliverableRecord> {
    const doc = new this.deliverableModel(data);
    await doc.save();
    return this.map(doc);
  }
}
