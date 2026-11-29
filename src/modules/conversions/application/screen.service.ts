import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import * as fs from 'fs';
import * as path from 'path';
import { ScreenDocument, ScreenSourceType, ScreenStatus } from '../infrastructure/screen.schema';
import { ConversionJob, ConversionJobDocument } from '../infrastructure/conversion-job.schema';
import { OrganizationContextService } from '../../organizations/application/organization-context.service';
import { ProjectService } from '../../projects/application/project.service';

export interface UploadedFileItem {
  originalname: string;
  size: number;
  buffer?: Buffer;
}

@Injectable()
export class ScreenService {
  constructor(
    @InjectModel(ScreenDocument.name)
    private readonly screenModel: Model<ScreenDocument>,
    @InjectModel(ConversionJob.name)
    private readonly conversionJobModel: Model<ConversionJobDocument>,
    private readonly organizationContext: OrganizationContextService,
    private readonly projects: ProjectService,
  ) {}

  private async assertProjectAccess(
    projectId: string,
    userId?: string,
    organizationHeader?: string,
  ): Promise<void> {
    if (!userId) return;
    const organization = await this.organizationContext.resolve(userId, organizationHeader, projectId);
    await this.projects.getForOrganization(projectId, organization.id);
  }

  async getScreensByProject(projectId: string, userId?: string, organizationHeader?: string) {
    await this.assertProjectAccess(projectId, userId, organizationHeader);
    const screens = await this.screenModel.find({ projectId }).sort({ createdAt: -1 }).exec();

    // Check completed conversion jobs
    const completedJobs = await this.conversionJobModel.find({ status: 'COMPLETED' }).exec();
    const completedIdentifiers = new Set<string>();
    for (const job of completedJobs) {
      if (job.screenId) {
        const raw = job.screenId.toString();
        completedIdentifiers.add(raw);
        const clean = raw.replace(/\.(bms|dspf|cob|cbl|cpy)$/i, '');
        completedIdentifiers.add(clean);
        completedIdentifiers.add(`${clean}.bms`);
        completedIdentifiers.add(`${clean}.dspf`);
        completedIdentifiers.add(`${clean}.cob`);
        completedIdentifiers.add(`${clean}.cbl`);
      }
      if (job.inputReference) completedIdentifiers.add(job.inputReference.toString());
    }

    return Promise.all(
      screens.map(async (doc) => {
        const dto = this.toResponseDto(doc);
        const docCleanName = doc.name ? doc.name.replace(/\.(bms|dspf|cob|cbl|cpy)$/i, '') : '';
        const isCompleted =
          completedIdentifiers.has(doc._id.toString()) ||
          completedIdentifiers.has(doc.name) ||
          completedIdentifiers.has(docCleanName) ||
          (doc.inputReference && completedIdentifiers.has(doc.inputReference));
        if (isCompleted && doc.status !== 'COMPLETED') {
          await this.screenModel.updateOne({ _id: doc._id }, { status: 'COMPLETED' }).exec();
          dto.status = 'COMPLETED';
        }
        return dto;
      }),
    );
  }

  async updateScreenStatus(screenId: string, status: ScreenStatus) {
    if (!screenId) return;
    if (Types.ObjectId.isValid(screenId)) {
      await this.screenModel.updateOne({ _id: screenId }, { status }).exec();
    }
    const clean = screenId.replace(/\.(bms|dspf|cob|cbl|cpy)$/i, '');
    const nameRegex = new RegExp(`^${clean}(\\.(bms|dspf|cob|cbl|cpy))?$`, 'i');
    await this.screenModel
      .updateMany(
        {
          $or: [{ name: screenId }, { name: nameRegex }, { inputReference: screenId }],
        },
        { status },
      )
      .exec();
  }

  async getScreenById(screenId: string, userId?: string, organizationHeader?: string) {
    let screen: ScreenDocument | null = null;
    if (Types.ObjectId.isValid(screenId)) {
      screen = await this.screenModel.findById(screenId).exec();
    }
    if (!screen) {
      const clean = screenId.replace(/\.(bms|dspf|cob|cbl|cpy)$/i, '');
      const nameRegex = new RegExp(`^${clean}(\\.(bms|dspf|cob|cbl|cpy))?$`, 'i');
      screen = await this.screenModel
        .findOne({
          $or: [{ name: screenId }, { name: nameRegex }, { inputReference: screenId }],
        })
        .exec();
    }
    if (!screen) {
      throw new NotFoundException({
        code: 'SCREEN_NOT_FOUND',
        message: `Screen with identifier ${screenId} was not found`,
      });
    }
    if (screen.projectId) {
      await this.assertProjectAccess(screen.projectId, userId, organizationHeader);
    }

    const docCleanName = screen.name ? screen.name.replace(/\.(bms|dspf|cob|cbl|cpy)$/i, '') : '';
    const completedJob = await this.conversionJobModel
      .findOne({
        status: 'COMPLETED',
        $or: [
          { screenId: screen._id.toString() },
          { screenId: screen.name },
          { screenId: docCleanName },
          { inputReference: screen.inputReference },
        ],
      })
      .exec();

    if (completedJob && screen.status !== 'COMPLETED') {
      await this.screenModel.updateOne({ _id: screen._id }, { status: 'COMPLETED' }).exec();
      screen.status = 'COMPLETED';
    }

    return this.toResponseDto(screen);
  }

  async getScreenSource(screenId: string, userId?: string, organizationHeader?: string) {
    let screen: ScreenDocument | null = null;
    if (Types.ObjectId.isValid(screenId)) {
      screen = await this.screenModel.findById(screenId).exec();
    }
    if (!screen) {
      const clean = screenId.replace(/\.(bms|dspf|cob|cbl|cpy)$/i, '');
      const nameRegex = new RegExp(`^${clean}(\\.(bms|dspf|cob|cbl|cpy))?$`, 'i');
      screen = await this.screenModel
        .findOne({
          $or: [{ name: screenId }, { name: nameRegex }, { inputReference: screenId }],
        })
        .exec();
    }
    if (!screen) {
      throw new NotFoundException({
        code: 'SCREEN_NOT_FOUND',
        message: `Screen with identifier ${screenId} was not found`,
      });
    }
    if (screen.projectId) {
      await this.assertProjectAccess(screen.projectId, userId, organizationHeader);
    }

    let sourceContent = (screen as any).content || '';
    if (!sourceContent) {
      const storageRoot = path.resolve(process.env.STORAGE_ROOT || './storage');
      if (screen.inputReference) {
        const directPath = path.join(storageRoot, screen.inputReference, screen.name);
        if (fs.existsSync(directPath)) {
          sourceContent = fs.readFileSync(directPath, 'utf8');
        }
      }
      if (!sourceContent && screen.projectId) {
        const projDir = path.join(storageRoot, 'sources', screen.projectId);
        if (fs.existsSync(projDir)) {
          const findFile = (dir: string): string | null => {
            const entries = fs.readdirSync(dir, { withFileTypes: true });
            for (const entry of entries) {
              const full = path.join(dir, entry.name);
              if (entry.isDirectory()) {
                const found = findFile(full);
                if (found) return found;
              } else if (entry.isFile() && entry.name.toLowerCase() === screen.name.toLowerCase()) {
                return fs.readFileSync(full, 'utf8');
              }
            }
            return null;
          };
          sourceContent = findFile(projDir) || '';
        }
      }
    }

    return {
      screenId: screen._id.toString(),
      name: screen.name,
      sourceType: screen.sourceType,
      content: sourceContent,
      linesOfCode: sourceContent ? sourceContent.split('\n').length : 0,
    };
  }

  async uploadConversionSources(projectId: string, files: UploadedFileItem[]) {
    const inputReference = `ref-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
    const savedScreens = [];

    for (const file of files) {
      const ext = file.originalname.split('.').pop()?.toLowerCase();
      let sourceType: ScreenSourceType = 'BMS';
      if (ext === 'dspf') sourceType = 'DSPF';
      else if (['cob', 'cbl', 'cpy'].includes(ext ?? '')) sourceType = 'COBOL';

      const content = file.buffer ? file.buffer.toString('utf-8') : '';

      const doc = await this.screenModel.create({
        projectId,
        name: file.originalname,
        sourceType,
        status: 'READY',
        inputReference,
        sizeBytes: file.size,
        content,
      });

      savedScreens.push(this.toResponseDto(doc));
    }

    return {
      inputReference,
      files: files.map((f) => ({ name: f.originalname, sizeBytes: f.size })),
      screens: savedScreens,
    };
  }

  async deleteScreen(
    projectId: string,
    screenId: string,
    userId?: string,
    organizationHeader?: string,
  ) {
    await this.assertProjectAccess(projectId, userId, organizationHeader);
    let screen: ScreenDocument | null = null;
    if (Types.ObjectId.isValid(screenId)) {
      screen = await this.screenModel.findOne({ _id: screenId, projectId }).exec();
    }
    if (!screen) {
      screen = await this.screenModel
        .findOne({
          projectId,
          $or: [{ name: screenId }, { inputReference: screenId }],
        })
        .exec();
    }

    if (screen) {
      // Purge all matching records scoped to this projectId only
      await this.screenModel
        .deleteMany({
          projectId,
          $or: [
            { _id: screen._id },
            { name: screen.name },
            { inputReference: screen.inputReference },
          ],
        })
        .exec();
    } else {
      const deleteConditions: Record<string, unknown>[] = [
        { name: screenId },
        { inputReference: screenId },
      ];
      if (Types.ObjectId.isValid(screenId)) {
        deleteConditions.push({ _id: screenId });
      }
      await this.screenModel.deleteMany({ projectId, $or: deleteConditions }).exec();
    }
    return { deleted: true, id: screenId };
  }

  private toResponseDto(doc: ScreenDocument) {
    const rawDoc = doc as unknown as { createdAt?: Date; updatedAt?: Date };
    return {
      id: doc._id.toString(),
      projectId: doc.projectId,
      name: doc.name,
      sourceType: doc.sourceType,
      status: doc.status,
      inputReference: doc.inputReference,
      sizeBytes: doc.sizeBytes,
      createdAt: rawDoc.createdAt
        ? new Date(rawDoc.createdAt).toISOString()
        : new Date().toISOString(),
      updatedAt: rawDoc.updatedAt
        ? new Date(rawDoc.updatedAt).toISOString()
        : new Date().toISOString(),
    };
  }
}
