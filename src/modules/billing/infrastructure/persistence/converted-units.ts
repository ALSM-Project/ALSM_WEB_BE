import { Model, Types } from 'mongoose';
import { ConversionJobStatus } from '../../../conversions/domain/conversion-job.types';
import { ConversionType } from '../../../projects/domain/project.types';
import { ConvertedUnits } from '../../domain/billing.repository.interface';

/** CONF-07: retries and re-conversions of the same item are one unit; failed jobs are none. */
export async function countConvertedUnits(
  conversionJobs: Model<any>,
  organizationId: string,
  sinceDate: Date,
): Promise<ConvertedUnits> {
  const rows = await conversionJobs.aggregate<{ _id: string; units: number }>([
    {
      $match: {
        organizationId: new Types.ObjectId(organizationId),
        status: ConversionJobStatus.COMPLETED,
        completedAt: { $gte: sinceDate },
      },
    },
    { $group: { _id: { type: '$conversionType', item: { $ifNull: ['$screenId', '$_id'] } } } },
    { $group: { _id: '$_id.type', units: { $sum: 1 } } },
  ]);
  const programs = rows.find((row) => row._id === ConversionType.COBOL_TO_JAVA)?.units ?? 0;
  return { programs, screens: rows.reduce((sum, row) => sum + row.units, 0) - programs };
}

/** Usage counts from contract activation; a workspace without a contract counts by calendar month. */
export async function usagePeriodStart(conversionJobs: Model<any>, org: { contractId?: unknown }): Promise<Date> {
  const contractId = String(org.contractId ?? '');
  const contract = Types.ObjectId.isValid(contractId)
    ? await conversionJobs.db
        .collection('contracts')
        .findOne({ _id: new Types.ObjectId(contractId) }, { projection: { activatedAt: 1, effectiveDate: 1, createdAt: 1 } })
    : null;
  const start = contract && [contract.activatedAt, contract.effectiveDate, contract.createdAt]
    .map((value) => (value ? new Date(value) : null))
    .find((value) => value && Number.isFinite(value.getTime()));
  const now = new Date();
  return start || new Date(now.getFullYear(), now.getMonth(), 1);
}
