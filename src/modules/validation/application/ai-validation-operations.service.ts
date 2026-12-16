import { Injectable } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import { ConversionProjectAccessService } from '../../conversions/application/conversion-project-access.service';

@Injectable()
export class AiValidationOperationsService {
  constructor(
    @InjectConnection() private readonly database: Connection,
    private readonly access: ConversionProjectAccessService,
  ) {}

  async snapshot(userId: string, organizationHeader?: string) {
    const scope = await this.access.resolveMonitoringScope(userId, organizationHeader);
    const projects = scope.projects.map(({ id }) => id).filter((id) => Types.ObjectId.isValid(id));
    const since = new Date(Date.now() - 24 * 60 * 60_000);
    const [runs, attempts] = await Promise.all([
      this.database.collection('validation_runs').aggregate([
        { $match: { projectId: { $in: projects.map((id) => new Types.ObjectId(id)) },
          $or: [{ createdAt: { $gte: since } }, { status: { $in: ['QUEUED', 'PROCESSING'] } }] } },
        { $group: { _id: { status: '$status', wait: '$waitReason' }, count: { $sum: 1 } } },
      ]).toArray(),
      this.database.collection('aioutboundattempts').aggregate([
        { $match: { projectId: { $in: projects }, requestAt: { $gte: since } } },
        { $group: {
          _id: null, recordedAttempts: { $sum: 1 },
          responses: { $sum: { $cond: [{ $regexMatch: {
            input: { $ifNull: ['$outcome', ''] }, regex: '^HTTP_',
          } }, 1, 0] } },
          unconfirmed: { $sum: { $cond: [{ $in: [
            { $ifNull: ['$outcome', 'RESERVED'] }, ['UNCONFIRMED', 'RESERVED'],
          ] }, 1, 0] } },
          retries: { $sum: { $cond: [{ $eq: ['$retry', true] }, 1, 0] } },
          inputTokens: { $sum: '$inputTokens' }, outputTokens: { $sum: '$outputTokens' },
          reportedCostEstimateMicroUsd: { $sum: '$reportedCostEstimateMicroUsd' },
        } },
        { $project: { _id: 0 } },
      ]).toArray(),
    ]);
    const count = (status: string) => runs.filter((row) => row._id.status === status)
      .reduce((sum, row) => sum + Number(row.count), 0);
    return {
      since,
      queued: count('QUEUED'),
      waitingForQuota: runs.find((row) => row._id.status === 'QUEUED' && row._id.wait === 'AI_QUOTA')?.count ?? 0,
      processing: count('PROCESSING'),
      completed: count('COMPLETED'),
      failed: count('FAILED'),
      usage: attempts[0] ?? null,
    };
  }
}
