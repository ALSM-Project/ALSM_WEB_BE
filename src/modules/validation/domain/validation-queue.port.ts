import { HttpException, HttpStatus } from '@nestjs/common';

export interface ValidationQueueJob {
  validationRunId: string;
  organizationId: string;
  projectId: string;
  conversionJobId: string;
}

export interface ValidationQueuePort {
  enqueue(job: ValidationQueueJob): Promise<void>;
  assertAdmissionAvailable?(): Promise<void>;
}

export const VALIDATION_QUEUE = Symbol('VALIDATION_QUEUE');

export class ValidationQueueCapacityError extends HttpException {
  constructor() {
    super({ code: 'VALIDATION_QUEUE_AT_CAPACITY', message: 'AI queue is full. Try again after existing jobs finish.' },
      HttpStatus.TOO_MANY_REQUESTS);
  }
}
