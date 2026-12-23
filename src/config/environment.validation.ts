import * as Joi from 'joi';
import { parseCorsOrigins } from './cors-policy';
import {
  DEFAULT_MAX_BULK_CONVERSION_ITEMS,
  MAX_COBOL_BATCH_SIZE,
  DEFAULT_MAX_UPLOAD_FILES_PER_REQUEST,
  DEFAULT_MAX_UPLOAD_FILES_PER_SESSION,
  DEFAULT_MAX_UPLOAD_FILE_SIZE_MB,
} from './conversion-limits';

export const environmentValidationSchema = Joi.object({
  NODE_ENV: Joi.string().valid('development', 'test', 'production').default('development'),
  APP_ENV: Joi.string().valid('development', 'test', 'staging', 'production').default('development'),
  CONTRACT_SIGNING_MODE: Joi.when('NODE_ENV', {
    is: 'production',
    then: Joi.string().valid('DISABLED', 'VNPT').default('DISABLED'),
    otherwise: Joi.string().valid('DISABLED', 'DEMO', 'VNPT').default('DISABLED'),
  }),
  // SMS provider for phone verification OTP delivery.
  SMS_PROVIDER: Joi.string().valid('DISABLED', 'ESMS', 'TWILIO', 'VNPT_SMS').default('DISABLED'),
  SMS_API_KEY: Joi.when('SMS_PROVIDER', { is: Joi.valid('ESMS', 'TWILIO', 'VNPT_SMS'), then: Joi.string().trim().min(1).required(), otherwise: Joi.string().allow('').default('') }),
  SMS_API_SECRET: Joi.when('SMS_PROVIDER', { is: Joi.valid('ESMS', 'TWILIO', 'VNPT_SMS'), then: Joi.string().min(1).required(), otherwise: Joi.string().allow('').default('') }),
  SMS_SENDER_ID: Joi.when('SMS_PROVIDER', { is: Joi.valid('ESMS', 'TWILIO', 'VNPT_SMS'), then: Joi.string().trim().min(1).required(), otherwise: Joi.string().allow('').default('') }),
  PORT: Joi.number().port().default(3000),
  MONGODB_URI: Joi.string()
    .uri({ scheme: ['mongodb', 'mongodb+srv'] })
    .required(),
  REDIS_HOST: Joi.string().required(),
  REDIS_PORT: Joi.number().port().default(6379),
  REDIS_PASSWORD: Joi.string().allow('').default(''),
  JWT_ACCESS_SECRET: Joi.string().min(32).required(),
  JWT_ACCESS_EXPIRES_IN: Joi.string().default('15m'),
  JWT_REFRESH_SECRET: Joi.string().min(32).required(),
  JWT_REFRESH_EXPIRES_IN: Joi.string().default('7d'),
  MFA_ENCRYPTION_KEY: Joi.string()
    .custom((value, helpers) => {
      const key = Buffer.from(value, 'base64');
      return key.length === 32 && key.toString('base64') === value
        ? value
        : helpers.error('any.invalid');
    }, 'Base64-encoded 32-byte encryption key')
    .required(),
  MFA_ISSUER: Joi.string().trim().min(1).default('ALSM'),
  CORS_ORIGINS: Joi.string()
    .required()
    .custom((value: string, helpers) => {
      try {
        parseCorsOrigins(value);
        return value;
      } catch {
        return helpers.error('any.invalid');
      }
    }, 'Explicit CORS origins'),
  GOOGLE_CLIENT_ID: Joi.string().allow('').default(''),
  CONVERSION_WORKER_ENABLED: Joi.boolean().default(false),
  CONVERSION_WORKER_CONCURRENCY: Joi.number().integer().min(1).max(8).default(2),
  READY_TO_RUN_ENABLED: Joi.boolean().default(true),
  READY_TO_RUN_AUTO_PREBUILD: Joi.boolean().default(true),
  READY_TO_RUN_PREBUILD_DELAY_MS: Joi.number().integer().min(1000).max(600000).default(20000),
  BUILD_WORKER_ENABLED: Joi.boolean().default(false),
  BUILD_WORKER_CONCURRENCY: Joi.number().integer().min(1).max(2).default(1),
  BUILD_JOB_TIMEOUT_MS: Joi.number().integer().positive().max(900000).default(300000),
  ARTIFACT_RETENTION_DAYS: Joi.number().integer().min(1).max(365).default(30),
  MAX_ARTIFACTS_PER_ORG: Joi.number().integer().min(1).max(500).default(50),
  COBOL_BATCH_EXECUTION_ENABLED: Joi.boolean().default(false),
  COBOL_CONVERSION_BATCH_SIZE: Joi.number().integer().min(1).max(MAX_COBOL_BATCH_SIZE).default(5),
  MAX_BULK_CONVERSION_ITEMS: Joi.number().integer().positive().default(DEFAULT_MAX_BULK_CONVERSION_ITEMS),
  COBOL_BATCH_PROGRAM_TIMEOUT_MS: Joi.number().integer().positive().max(120000).default(5000),
  DATA_MIGRATION_WORKER_ENABLED: Joi.boolean().optional(),
  DATA_MIGRATION_WORKER_CONCURRENCY: Joi.number().integer().min(1).max(4).default(2),
  STORAGE_ROOT: Joi.string().default('./storage'),
  CONTRACT_EVIDENCE_ENCRYPTION_KEY: Joi.string().allow('').default(''),
  CONTRACT_PDF_FONT_PATH: Joi.string().allow('').default(''),
  CONTRACT_PDF_FONT_BOLD_PATH: Joi.string().allow('').default(''),
  PYTHON_EXECUTABLE: Joi.string().default('python'),
  TOOL_CONVERT_DIR: Joi.string().allow('').default(''),
  CONVERSION_TOOL_TIMEOUT_MS: Joi.number().integer().positive().default(120000),
  JAVA_EXECUTABLE: Joi.string().default('java'),
  TOOL2JAVA_JAR_PATH: Joi.string().allow('').default(''),
  CONVERSION_SOURCE_ENCODING: Joi.string().allow('').default(''),
  CONVERSION_VERIFY_BUILD: Joi.boolean().default(false),
  MAX_UPLOAD_FILE_SIZE_MB: Joi.number().integer().positive().default(DEFAULT_MAX_UPLOAD_FILE_SIZE_MB),
  MAX_UPLOAD_FILES_PER_REQUEST: Joi.number().integer().positive().default(DEFAULT_MAX_UPLOAD_FILES_PER_REQUEST),
  MAX_UPLOAD_FILES_PER_SESSION: Joi.number().integer().positive().default(DEFAULT_MAX_UPLOAD_FILES_PER_SESSION),
  CASSO_API_KEY: Joi.string().allow('').default(''),
  CASSO_WEBHOOK_TOKEN: Joi.string().allow('').default(''),
  CASSO_SYNC_INTERVAL_MS: Joi.number().integer().min(3000).max(600000).default(5000),
  CASSO_SYNC_MIN_GAP_MS: Joi.number().integer().min(2000).max(60000).default(3000),
  CONTRACT_PAYMENT_NEW_TERMS_ENABLED: Joi.boolean().default(true),
  SMTP_HOST: Joi.string().allow('').default(''),
  SMTP_PORT: Joi.number().port().default(587),
  SMTP_SECURE: Joi.boolean().default(false),
  SMTP_USER: Joi.string().allow('').default(''),
  SMTP_PASS: Joi.string().allow('').default(''),
  SMTP_FROM: Joi.string().allow('').default(''),
  GOOGLE_SERVICE_ACCOUNT_JSON: Joi.string().allow('').default(''),
  GOOGLE_CALENDAR_USER_EMAIL: Joi.string().allow('').default(''),
  APP_BASE_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .default('http://localhost:5173'),
  CONTRACT_PORTAL_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .allow('')
    .default(''),
  STAFF_PORTAL_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .allow('')
    .default(''),
  VNPT_ECONTRACT_ENVIRONMENT: Joi.when('NODE_ENV', {
    is: 'production',
    then: Joi.string().valid('DISABLED', 'SANDBOX', 'PRODUCTION').default('DISABLED'),
    otherwise: Joi.string().valid('DISABLED', 'SANDBOX').default('DISABLED'),
  }),
  VNPT_ECONTRACT_CLIENT_ID: Joi.when('VNPT_ECONTRACT_ENVIRONMENT', { is: Joi.valid('SANDBOX', 'PRODUCTION'), then: Joi.string().trim().min(1).required(), otherwise: Joi.string().allow('').default('') }),
  VNPT_ECONTRACT_CLIENT_SECRET: Joi.when('VNPT_ECONTRACT_ENVIRONMENT', { is: Joi.valid('SANDBOX', 'PRODUCTION'), then: Joi.string().min(1).required(), otherwise: Joi.string().allow('').default('') }),
  VNPT_ECONTRACT_USERNAME: Joi.when('VNPT_ECONTRACT_ENVIRONMENT', { is: Joi.valid('SANDBOX', 'PRODUCTION'), then: Joi.string().trim().min(1).required(), otherwise: Joi.string().allow('').default('') }),
  VNPT_ECONTRACT_PASSWORD: Joi.when('VNPT_ECONTRACT_ENVIRONMENT', { is: Joi.valid('SANDBOX', 'PRODUCTION'), then: Joi.string().min(1).required(), otherwise: Joi.string().allow('').default('') }),
  VNPT_ECONTRACT_CALLBACK_KEY: Joi.when('VNPT_ECONTRACT_ENVIRONMENT', { is: Joi.valid('SANDBOX', 'PRODUCTION'), then: Joi.string().min(1).required(), otherwise: Joi.string().allow('').default('') }),
  VNPT_ECONTRACT_CALLBACK_SECRET: Joi.when('VNPT_ECONTRACT_ENVIRONMENT', { is: Joi.valid('SANDBOX', 'PRODUCTION'), then: Joi.string().min(1).required(), otherwise: Joi.string().allow('').default('') }),
  /** Partner Portal origin linked from UC-48 export emails; APP_BASE_URL when unset. */
  PARTNER_PORTAL_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .allow('')
    .default(''),
  AI_VALIDATION_ENABLED: Joi.boolean().default(false),
  AI_PROVIDER: Joi.string().valid('fake', 'openai', 'gemini').default('fake'),
  OPENAI_API_KEY: Joi.when('AI_VALIDATION_ENABLED', {
    is: true,
    then: Joi.when('AI_PROVIDER', {
      is: 'openai',
      then: Joi.string().min(1).required(),
      otherwise: Joi.string().allow('').default(''),
    }),
    otherwise: Joi.string().allow('').default(''),
  }),
  OPENAI_BASE_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .allow('')
    .default(''),
  OPENAI_MODEL: Joi.when('AI_VALIDATION_ENABLED', {
    is: true,
    then: Joi.when('AI_PROVIDER', {
      is: 'openai',
      then: Joi.string().min(1).required(),
      otherwise: Joi.string().allow('').default(''),
    }),
    otherwise: Joi.string().allow('').default(''),
  }),
  OPENAI_FALLBACK_MODELS: Joi.string().allow('').default(''),
  OPENAI_MODEL_POOL: Joi.string().allow('').default(''),
  GEMINI_API_KEY: Joi.when('AI_VALIDATION_ENABLED', {
    is: true,
    then: Joi.when('AI_PROVIDER', {
      is: 'gemini',
      then: Joi.string().min(1).required(),
      otherwise: Joi.string().allow('').default(''),
    }),
    otherwise: Joi.string().allow('').default(''),
  }),
  GEMINI_MODEL: Joi.when('AI_VALIDATION_ENABLED', {
    is: true,
    then: Joi.when('AI_PROVIDER', {
      is: 'gemini',
      then: Joi.string().min(1).required(),
      otherwise: Joi.string().allow('').default(''),
    }),
    otherwise: Joi.string().allow('').default(''),
  }),
  GEMINI_ALLOWED_MODELS: Joi.string()
    .pattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]*(?:\s*,\s*[a-zA-Z0-9][a-zA-Z0-9._-]*)*$/)
    .default('gemini-3.5-flash'),
  AI_PROVIDER_PRIVACY_APPROVED: Joi.boolean().default(false),
  /** Test only: lets every organization use external AI (see ai-dev-access.ts). Must stay off in production. */
  AI_DEV_RELAXED_ACCESS: Joi.when('NODE_ENV', {
    is: 'production',
    then: Joi.boolean().valid(false).default(false),
    otherwise: Joi.boolean().default(false),
  }),
  AI_APPROVED_PROVIDER_PROFILE: Joi.string().allow('').default(''),
  AI_DEMO_MODE: Joi.boolean().default(false),
  AI_USAGE_RETENTION_DAYS: Joi.number().integer().min(2).max(365).default(90),
  AI_SECRET_BLOCK_MODE: Joi.string()
    .valid('BLOCK_HIGH_CONFIDENCE', 'BLOCK_ALL', 'REDACT_ONLY')
    .default('BLOCK_HIGH_CONFIDENCE'),
  AI_RATE_LIMIT_MAX_PER_MIN: Joi.number().integer().min(1).max(600).default(20),
  AI_VALIDATION_ARTIFACT_RETENTION_DAYS: Joi.number().integer().min(1).max(3650).default(30),
  AI_TIMEOUT_MS: Joi.number().integer().min(1_000).max(300_000).default(60_000),
  AI_MAX_RETRIES: Joi.number().integer().min(0).max(5).default(2),
  GEMINI_MIN_REQUEST_INTERVAL_MS: Joi.number().integer().min(0).max(60_000).default(0),
  AI_MAX_FILES: Joi.number().integer().min(2).max(500).default(100),
  AI_MAX_FILE_CHARS: Joi.number().integer().min(1).max(2_000_000).default(300_000),
  AI_MAX_TOTAL_CHARS: Joi.number().integer().min(1).max(5_000_000).default(1_000_000),
  AI_MAX_FINDINGS: Joi.number().integer().min(1).max(200).default(50),
  AI_PROMPT_VERSION: Joi.string()
    .valid('semantic-cobol-java-v1', 'semantic-bms-react-v1')
    .default('semantic-cobol-java-v1'),
  VALIDATION_WORKER_ENABLED: Joi.boolean().default(false),
  VALIDATION_WORKER_CONCURRENCY: Joi.number().integer().min(1).max(32).default(1),
  VALIDATION_GLOBAL_CONCURRENCY: Joi.number().integer().min(1).max(100).default(16),
  VALIDATION_ORG_ACTIVE_LIMIT: Joi.number().integer().min(1).max(100).default(8),
  AI_OUTBOUND_CONCURRENCY: Joi.number().integer().min(1).max(32).default(8),
  AI_INPUT_TPM: Joi.number().integer().min(10_000).max(100_000_000).default(1_000_000),
  AI_MODEL_PRICES: Joi.string().allow('').default(''),
  AI_ORG_DAILY_BUDGET_USD: Joi.number().min(0.01).max(100_000).default(20),
  AI_GLOBAL_DAILY_BUDGET_USD: Joi.number().min(0.01).max(1_000_000).default(100),
  VALIDATION_AUTO_PIPELINE_ENABLED: Joi.boolean().default(false),
  VALIDATION_DISPATCH_RECOVERY_ENABLED: Joi.boolean().default(true),
  VALIDATION_GLOBAL_PENDING_LIMIT: Joi.number().integer().min(1).max(100_000).default(10_000),
  VALIDATION_ORG_PENDING_LIMIT: Joi.number().integer().min(1).max(20_000).default(2_000),
  VALIDATION_FAIR_PROMOTE_AFTER_MS: Joi.number().integer().min(1000).max(3_600_000).default(300_000),
  VALIDATION_MAX_JOB_AGE_MS: Joi.number().integer().min(60_000).max(86_400_000).default(10_800_000),
  VALIDATION_JOB_ATTEMPTS: Joi.number().integer().min(1).max(5).default(2),
  VALIDATION_JOB_BACKOFF_MS: Joi.number().integer().min(0).max(300_000).default(5_000),
});
