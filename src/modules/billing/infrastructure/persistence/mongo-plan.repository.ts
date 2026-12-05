import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { IPlanRepository, PlanProps } from '../../domain/billing.repository.interface';
import { PlanTier } from '../../domain/billing.types';
import { Plan, PlanDocument } from '../plan.schema';

@Injectable()
export class MongoPlanRepository implements IPlanRepository {
  constructor(
    @InjectModel(Plan.name)
    private readonly model: Model<PlanDocument>,
  ) {}

  private toDomain(doc: PlanDocument): PlanProps {
    return {
      id: doc._id.toString(),
      tier: doc.tier,
      name: doc.name,
      description: doc.description,
      monthlyPriceVnd: doc.monthlyPriceVnd,
      annualPriceVnd: doc.annualPriceVnd,
      isPopular: doc.isPopular,
      maxProjects: doc.maxProjects,
      maxScreensPerMonth: doc.maxScreensPerMonth,
      storageGb: doc.storageGb,
      features: doc.features,
      sortOrder: doc.sortOrder,
      isActive: doc.isActive,
    };
  }

  async findAllActive(): Promise<PlanProps[]> {
    const docs = await this.model
      .find({ isActive: { $ne: false } })
      .sort({ sortOrder: 1, monthlyPriceVnd: 1 })
      .exec();
    return docs.map((d) => this.toDomain(d));
  }

  async findByTier(tier: PlanTier): Promise<PlanProps | null> {
    const doc = await this.model.findOne({ tier }).exec();
    return doc ? this.toDomain(doc) : null;
  }

  async seedDefaults(defaults: PlanProps[]): Promise<void> {
    await this.model.init();
    for (const [index, plan] of defaults.entries()) {
      const { id: _id, ...fields } = plan;
      const filter = { tier: plan.tier };
      try {
        await this.model
          .updateOne(
            filter,
            { $setOnInsert: { ...fields, sortOrder: index + 1, isActive: true } },
            { upsert: true },
          )
          .exec();
      } catch (error) {
        if ((error as { code?: number }).code !== 11000 || !(await this.model.exists(filter)))
          throw error;
      }
    }
  }

  async createOrUpdate(plan: Omit<PlanProps, 'id'>): Promise<PlanProps> {
    const doc = await this.model
      .findOneAndUpdate({ tier: plan.tier }, { $set: plan }, { new: true, upsert: true })
      .exec();
    return this.toDomain(doc);
  }
}
