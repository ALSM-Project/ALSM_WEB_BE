import { Injectable } from '@nestjs/common';
import { ConversionEnginePort } from '../domain/conversion-job.types';

@Injectable()
export class UnconfiguredConversionEngineAdapter implements ConversionEnginePort {
  async execute(): Promise<never> {
    throw new Error('Conversion engine is not configured.');
  }
}
