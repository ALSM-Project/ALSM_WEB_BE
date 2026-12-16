import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  InternalWorkingFileDocument,
  WorkingFileCategory,
} from '../infrastructure/internal-working-file.schema';
import { AuthenticatedUser } from '../../../shared/logging/request-id.middleware';
import { Project, ProjectDocument } from '../../projects/infrastructure/project.schema';

export interface InternalWorkingFileDto {
  name: string;
  category: WorkingFileCategory;
  sizeBytes?: number;
  content?: string;
  notes?: string;
}

@Injectable()
export class InternalWorkingFileService {
  constructor(
    @InjectModel(InternalWorkingFileDocument.name)
    private readonly fileModel: Model<InternalWorkingFileDocument>,
    @Optional()
    @InjectModel(Project.name)
    private readonly projectModel?: Model<ProjectDocument>,
  ) {}

  async listForProject(
    projectId: string,
  ): Promise<InternalWorkingFileDocument[]> {
    if (!Types.ObjectId.isValid(projectId)) {
      return [];
    }
    return this.fileModel
      .find({ projectId: new Types.ObjectId(projectId) })
      .sort({ createdAt: -1 })
      .exec();
  }

  async create(
    projectId: string,
    organizationId: string,
    dto: InternalWorkingFileDto,
    user: AuthenticatedUser,
  ): Promise<InternalWorkingFileDocument> {
    if (!Types.ObjectId.isValid(projectId)) {
      throw new BadRequestException('Invalid projectId');
    }
    let resolvedOrgId = Types.ObjectId.isValid(organizationId) ? organizationId : '';
    if (!resolvedOrgId && this.projectModel) {
      const project = await this.projectModel.findById(projectId).exec();
      if (!project) {
        throw new NotFoundException('Project not found');
      }
      if (project.organizationId) {
        resolvedOrgId = project.organizationId.toString();
      }
    }
    if (!Types.ObjectId.isValid(resolvedOrgId)) {
      throw new BadRequestException('Cannot determine a valid organizationId for working file');
    }

    const doc = new this.fileModel({
      projectId: new Types.ObjectId(projectId),
      organizationId: new Types.ObjectId(resolvedOrgId),
      name: dto.name,
      category: dto.category,
      sizeBytes: dto.sizeBytes || (dto.content ? Buffer.byteLength(dto.content, 'utf8') : 1024),
      content: dto.content,
      uploadedByUserId: user.userId,
      uploadedByName: user.email || 'ALSM Engineer',
      uploadedByRole: (user.roles && user.roles[0]) || 'STAFF',
      notes: dto.notes,
    });
    return doc.save();
  }

  async delete(id: string): Promise<boolean> {
    if (!Types.ObjectId.isValid(id)) {
      throw new NotFoundException('Working file not found');
    }
    const result = await this.fileModel.findByIdAndDelete(id).exec();
    if (!result) {
      throw new NotFoundException('Working file not found');
    }
    return true;
  }
}
