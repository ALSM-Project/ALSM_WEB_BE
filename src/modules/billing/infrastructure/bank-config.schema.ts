import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type BankConfigDocument = BankConfig & Document;

@Schema({ timestamps: true, collection: 'bank_configs' })
export class BankConfig {
  @Prop({ required: true })
  bankId!: string;

  @Prop({ required: true })
  bankName!: string;

  @Prop({ required: true })
  accountNumber!: string;

  @Prop({ required: true })
  accountName!: string;

  @Prop({ default: true })
  isActive!: boolean;

  @Prop() approvedBy?: string;
  @Prop() approvedAt?: Date;
}

export const BankConfigSchema = SchemaFactory.createForClass(BankConfig);
