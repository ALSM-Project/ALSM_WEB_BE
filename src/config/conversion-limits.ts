import { ConfigService } from '@nestjs/config';

export const DEFAULT_MAX_BULK_CONVERSION_ITEMS = 200;
/** Programs of one COBOL engine run (one queue delivery). The batch size setting, the queue and the worker must agree on it. */
export const MAX_COBOL_BATCH_SIZE = 50;
export const DEFAULT_MAX_UPLOAD_FILES_PER_REQUEST = 300;
export const DEFAULT_MAX_UPLOAD_FILES_PER_SESSION = 1000;
export const DEFAULT_MAX_UPLOAD_FILE_SIZE_MB = 50;

export function getConversionUploadLimits(config?: ConfigService) {
  return {
    maxFilesPerRequest:
      config?.get<number>('MAX_UPLOAD_FILES_PER_REQUEST') ?? DEFAULT_MAX_UPLOAD_FILES_PER_REQUEST,
    maxFilesPerSession:
      config?.get<number>('MAX_UPLOAD_FILES_PER_SESSION') ?? DEFAULT_MAX_UPLOAD_FILES_PER_SESSION,
    maxFileBytes:
      (config?.get<number>('MAX_UPLOAD_FILE_SIZE_MB') ?? DEFAULT_MAX_UPLOAD_FILE_SIZE_MB) *
      1024 * 1024,
  };
}
