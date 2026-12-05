// Data migration components are wired directly alongside Conversions inside AppModule
// to match the repository's existing Mongoose & BullMQ dependency graph cleanly.
export * from './domain/data-migration.types';
export * from './application/cobol-copybook-parser.service';
export * from './application/target-schema-introspector.service';
export * from './application/record-parser-validator.service';
export * from './application/data-migration-transformer.service';
export * from './application/postgres-import-reconcile.service';
export * from './application/data-migration.service';
export * from './infrastructure/data-migration.schema';
export * from './infrastructure/mongo-data-migration.repository';
export * from './infrastructure/bullmq-data-migration.queue';
export * from './infrastructure/data-migration-worker.runner';
export * from './presentation/data-migration.controller';
