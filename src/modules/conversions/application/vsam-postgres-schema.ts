import type { ExcludedExportItem } from '../domain/export.types';

export interface VsamColumnSpec {
  name: string;
  sqlType: string;
  nullable?: boolean;
  defaultExpr?: string;
}

export interface VsamTableMapping {
  id: string;
  tableName: string;
  ddNames: string[];
  recordHints: string[];
  cobolCopybook: string;
  primaryKeyColumns: string[];
  keyRoute?: string;
  indexes: { name: string; columns: string[] }[];
  apiPath: string;
  entityPath: string;
  repositoryPath: string;
  controllerPath: string;
  columns: VsamColumnSpec[];
  notes?: string;
}

export interface DetectedDatasetRef {
  ddName: string;
  recordLength?: number;
  program: string;
}

export interface VsamAnalysisResult {
  mappedTables: VsamTableMapping[];
  detectedDatasets: DetectedDatasetRef[];
  unmappedDatasets: DetectedDatasetRef[];
  complexFeatures: string[];
}

/**
 * Supported VSAM-to-PostgreSQL mappings aligned 1:1 with the JPA entities in ALSM_RUNTIME_SOURCES.
 * Tables are only emitted when the converted Java programs actually reference their DD or record layout.
 */
export const SUPPORTED_VSAM_MAPPINGS: VsamTableMapping[] = [
  {
    id: 'accounts',
    tableName: 'accounts',
    ddNames: ['ACCTFILE'],
    recordHints: ['AccountRecord', 'FdAcctfileRec'],
    cobolCopybook: 'CVACT01Y',
    primaryKeyColumns: ['acct_id'],
    indexes: [
      { name: 'idx_accounts_active_status', columns: ['active_status'] },
      { name: 'idx_accounts_group_id', columns: ['group_id'] },
    ],
    apiPath: '/api/accounts',
    entityPath: 'jp/co/alsm/entity/AccountEntity.java',
    repositoryPath: 'jp/co/alsm/repository/AccountRepository.java',
    controllerPath: 'jp/co/alsm/controller/AccountController.java',
    columns: [
      { name: 'acct_id', sqlType: 'BIGINT', nullable: false },
      { name: 'active_status', sqlType: 'VARCHAR(1)', nullable: false },
      { name: 'curr_bal', sqlType: 'NUMERIC(12, 2)' },
      { name: 'credit_limit', sqlType: 'NUMERIC(12, 2)' },
      { name: 'cash_credit_limit', sqlType: 'NUMERIC(12, 2)' },
      { name: 'open_date', sqlType: 'DATE' },
      { name: 'expiration_date', sqlType: 'DATE' },
      { name: 'reissue_date', sqlType: 'DATE' },
      { name: 'curr_cyc_credit', sqlType: 'NUMERIC(12, 2)' },
      { name: 'curr_cyc_debit', sqlType: 'NUMERIC(12, 2)' },
      { name: 'addr_zip', sqlType: 'VARCHAR(10)' },
      { name: 'group_id', sqlType: 'VARCHAR(10)' },
      { name: 'created_at', sqlType: 'TIMESTAMP', defaultExpr: 'CURRENT_TIMESTAMP' },
    ],
  },
  {
    id: 'customers',
    tableName: 'customers',
    ddNames: ['CUSTFILE'],
    recordHints: ['CustomerRecord', 'FdCustfileRec'],
    cobolCopybook: 'CVCUS01Y',
    primaryKeyColumns: ['cust_id'],
    indexes: [
      { name: 'idx_customers_last_name', columns: ['last_name'] },
      { name: 'idx_customers_ssn', columns: ['ssn'] },
    ],
    apiPath: '/api/customers',
    entityPath: 'jp/co/alsm/entity/CustomerEntity.java',
    repositoryPath: 'jp/co/alsm/repository/CustomerRepository.java',
    controllerPath: 'jp/co/alsm/controller/CustomerController.java',
    columns: [
      { name: 'cust_id', sqlType: 'BIGINT', nullable: false },
      { name: 'first_name', sqlType: 'VARCHAR(255)' },
      { name: 'middle_name', sqlType: 'VARCHAR(255)' },
      { name: 'last_name', sqlType: 'VARCHAR(255)' },
      { name: 'addr_line_1', sqlType: 'VARCHAR(255)' },
      { name: 'addr_line_2', sqlType: 'VARCHAR(255)' },
      { name: 'addr_line_3', sqlType: 'VARCHAR(255)' },
      { name: 'addr_state_cd', sqlType: 'VARCHAR(255)' },
      { name: 'addr_country_cd', sqlType: 'VARCHAR(255)' },
      { name: 'addr_zip', sqlType: 'VARCHAR(255)' },
      { name: 'phone_num_1', sqlType: 'VARCHAR(255)' },
      { name: 'phone_num_2', sqlType: 'VARCHAR(255)' },
      { name: 'ssn', sqlType: 'BIGINT' },
      { name: 'govt_issued_id', sqlType: 'VARCHAR(255)' },
      { name: 'dob', sqlType: 'DATE' },
      { name: 'eft_account_id', sqlType: 'VARCHAR(255)' },
      { name: 'pri_card_holder_ind', sqlType: 'VARCHAR(255)' },
      { name: 'fico_credit_score', sqlType: 'INTEGER' },
      { name: 'created_at', sqlType: 'TIMESTAMP', defaultExpr: 'CURRENT_TIMESTAMP' },
    ],
  },
  {
    id: 'credit_cards',
    tableName: 'credit_cards',
    ddNames: ['CARDFILE'],
    recordHints: ['CardRecord', 'FdCardfileRec'],
    cobolCopybook: 'CVACT02Y',
    primaryKeyColumns: ['card_num'],
    indexes: [{ name: 'idx_credit_cards_acct_id', columns: ['acct_id'] }],
    apiPath: '/api/credit-cards',
    entityPath: 'jp/co/alsm/entity/CreditCardEntity.java',
    repositoryPath: 'jp/co/alsm/repository/CreditCardRepository.java',
    controllerPath: 'jp/co/alsm/controller/CreditCardController.java',
    columns: [
      { name: 'card_num', sqlType: 'VARCHAR(255)', nullable: false },
      { name: 'acct_id', sqlType: 'BIGINT' },
      { name: 'cvv_cd', sqlType: 'INTEGER' },
      { name: 'embossed_name', sqlType: 'VARCHAR(255)' },
      { name: 'expiration_date', sqlType: 'DATE' },
      { name: 'active_status', sqlType: 'VARCHAR(255)' },
      { name: 'created_at', sqlType: 'TIMESTAMP', defaultExpr: 'CURRENT_TIMESTAMP' },
    ],
  },
  {
    id: 'card_cross_references',
    tableName: 'card_cross_references',
    ddNames: ['XREFFILE', 'CARDXREF'],
    recordHints: ['CardXrefRecord', 'FdXreffileRec'],
    cobolCopybook: 'CVACT03Y',
    primaryKeyColumns: ['card_num'],
    indexes: [
      { name: 'idx_card_xref_cust_id', columns: ['cust_id'] },
      { name: 'idx_card_xref_acct_id', columns: ['acct_id'] },
    ],
    apiPath: '/api/card-cross-references',
    entityPath: 'jp/co/alsm/entity/CardCrossReferenceEntity.java',
    repositoryPath: 'jp/co/alsm/repository/CardCrossReferenceRepository.java',
    controllerPath: 'jp/co/alsm/controller/CardCrossReferenceController.java',
    columns: [
      { name: 'card_num', sqlType: 'VARCHAR(255)', nullable: false },
      { name: 'cust_id', sqlType: 'BIGINT' },
      { name: 'acct_id', sqlType: 'BIGINT' },
    ],
  },
  {
    id: 'daily_transactions',
    tableName: 'daily_transactions',
    ddNames: ['DALYTRAN', 'TRANSACT', 'TRANFILE', 'TRNXFILE'],
    recordHints: ['TranRecord', 'DalytranRecord', 'FdTranfileRec'],
    cobolCopybook: 'CVTRA05Y / CVTRA06Y',
    primaryKeyColumns: ['tran_id'],
    indexes: [
      { name: 'idx_daily_transactions_card_num', columns: ['card_num'] },
      { name: 'idx_daily_transactions_type_cat', columns: ['tran_type_cd', 'tran_cat_cd'] },
    ],
    apiPath: '/api/daily-transactions',
    entityPath: 'jp/co/alsm/entity/DailyTransactionEntity.java',
    repositoryPath: 'jp/co/alsm/repository/DailyTransactionRepository.java',
    controllerPath: 'jp/co/alsm/controller/DailyTransactionController.java',
    columns: [
      { name: 'tran_id', sqlType: 'VARCHAR(255)', nullable: false },
      { name: 'tran_type_cd', sqlType: 'VARCHAR(255)' },
      { name: 'tran_cat_cd', sqlType: 'INTEGER' },
      { name: 'tran_source', sqlType: 'VARCHAR(255)' },
      { name: 'tran_desc', sqlType: 'VARCHAR(255)' },
      { name: 'tran_amt', sqlType: 'NUMERIC(19, 2)' },
      { name: 'merchant_id', sqlType: 'BIGINT' },
      { name: 'merchant_name', sqlType: 'VARCHAR(255)' },
      { name: 'merchant_city', sqlType: 'VARCHAR(255)' },
      { name: 'merchant_zip', sqlType: 'VARCHAR(255)' },
      { name: 'card_num', sqlType: 'VARCHAR(255)' },
      { name: 'orig_ts', sqlType: 'VARCHAR(255)' },
      { name: 'proc_ts', sqlType: 'VARCHAR(255)' },
      { name: 'created_at', sqlType: 'TIMESTAMP', defaultExpr: 'CURRENT_TIMESTAMP' },
    ],
  },
  {
    id: 'disclosure_groups',
    tableName: 'disclosure_groups',
    ddNames: ['DISCGRP'],
    recordHints: ['DisGroupRecord', 'FdDiscgrpRec'],
    cobolCopybook: 'CVTRA02Y',
    primaryKeyColumns: ['acct_group_id', 'tran_type_cd', 'tran_cat_cd'],
    keyRoute: '{acctGroupId}/{tranTypeCd}/{tranCatCd}',
    indexes: [{ name: 'idx_disclosure_groups_type_cat', columns: ['tran_type_cd', 'tran_cat_cd'] }],
    apiPath: '/api/disclosure-groups',
    entityPath: 'jp/co/alsm/entity/DisclosureGroupEntity.java',
    repositoryPath: 'jp/co/alsm/repository/DisclosureGroupRepository.java',
    controllerPath: 'jp/co/alsm/controller/DisclosureGroupController.java',
    columns: [
      { name: 'acct_group_id', sqlType: 'VARCHAR(255)', nullable: false },
      { name: 'tran_type_cd', sqlType: 'VARCHAR(255)' },
      { name: 'tran_cat_cd', sqlType: 'INTEGER' },
      { name: 'interest_rate', sqlType: 'NUMERIC(19, 2)' },
    ],
  },
  {
    id: 'transaction_category_balances',
    tableName: 'transaction_category_balances',
    ddNames: ['TCATBALF'],
    recordHints: ['TranCatBalRecord', 'FdTranCatBalRecord'],
    cobolCopybook: 'CVTRA01Y',
    primaryKeyColumns: ['acct_id', 'tran_type_cd', 'tran_cat_cd'],
    keyRoute: '{acctId}/{tranTypeCd}/{tranCatCd}',
    indexes: [{ name: 'idx_tran_cat_bal_type_cat', columns: ['tran_type_cd', 'tran_cat_cd'] }],
    apiPath: '/api/transaction-category-balances',
    entityPath: 'jp/co/alsm/entity/TransactionCategoryBalanceEntity.java',
    repositoryPath: 'jp/co/alsm/repository/TransactionCategoryBalanceRepository.java',
    controllerPath: 'jp/co/alsm/controller/TransactionCategoryBalanceController.java',
    columns: [
      { name: 'acct_id', sqlType: 'BIGINT', nullable: false },
      { name: 'tran_type_cd', sqlType: 'VARCHAR(255)' },
      { name: 'tran_cat_cd', sqlType: 'INTEGER' },
      { name: 'tran_cat_bal', sqlType: 'NUMERIC(19, 2)' },
    ],
  },
  {
    id: 'transaction_categories',
    tableName: 'transaction_categories',
    ddNames: ['TRANCATG'],
    recordHints: ['TranCatRecord', 'FdTranCatRecord'],
    cobolCopybook: 'CVTRA04Y',
    primaryKeyColumns: ['tran_type_cd', 'tran_cat_cd'],
    keyRoute: '{tranTypeCd}/{tranCatCd}',
    indexes: [],
    apiPath: '/api/transaction-categories',
    entityPath: 'jp/co/alsm/entity/TransactionCategoryEntity.java',
    repositoryPath: 'jp/co/alsm/repository/TransactionCategoryRepository.java',
    controllerPath: 'jp/co/alsm/controller/TransactionCategoryController.java',
    columns: [
      { name: 'tran_type_cd', sqlType: 'VARCHAR(255)', nullable: false },
      { name: 'tran_cat_cd', sqlType: 'INTEGER' },
      { name: 'tran_cat_desc', sqlType: 'VARCHAR(255)' },
    ],
  },
  {
    id: 'transaction_types',
    tableName: 'transaction_types',
    ddNames: ['TRANTYPE'],
    recordHints: ['TranTypeRecord', 'FdTranTypeRecord'],
    cobolCopybook: 'CVTRA03Y',
    primaryKeyColumns: ['tran_type_cd'],
    indexes: [],
    apiPath: '/api/transaction-types',
    entityPath: 'jp/co/alsm/entity/TransactionTypeEntity.java',
    repositoryPath: 'jp/co/alsm/repository/TransactionTypeRepository.java',
    controllerPath: 'jp/co/alsm/controller/TransactionTypeController.java',
    columns: [
      { name: 'tran_type_cd', sqlType: 'VARCHAR(255)', nullable: false },
      { name: 'tran_type_desc', sqlType: 'VARCHAR(255)' },
    ],
  },
  {
    id: 'system_users',
    tableName: 'system_users',
    ddNames: ['USRSEC', 'SECFILE'],
    recordHints: ['SecUserData', 'SecUserRecord'],
    cobolCopybook: 'CSUSR01Y',
    primaryKeyColumns: ['user_id'],
    indexes: [],
    apiPath: '/api/system-users',
    entityPath: 'jp/co/alsm/entity/SystemUserEntity.java',
    repositoryPath: 'jp/co/alsm/repository/SystemUserRepository.java',
    controllerPath: 'jp/co/alsm/controller/SystemUserController.java',
    columns: [
      { name: 'user_id', sqlType: 'VARCHAR(255)', nullable: false },
      { name: 'first_name', sqlType: 'VARCHAR(255)' },
      { name: 'last_name', sqlType: 'VARCHAR(255)' },
      { name: 'password_hash', sqlType: 'VARCHAR(255)' },
      { name: 'user_type', sqlType: 'VARCHAR(255)' },
      { name: 'created_at', sqlType: 'TIMESTAMP', defaultExpr: 'CURRENT_TIMESTAMP' },
    ],
  },
];

const SUPPORTED_ENTITY_SET = new Set(SUPPORTED_VSAM_MAPPINGS.map((m) => m.entityPath));
const SUPPORTED_REPO_SET = new Set(SUPPORTED_VSAM_MAPPINGS.map((m) => m.repositoryPath));
const SUPPORTED_CTRL_SET = new Set(SUPPORTED_VSAM_MAPPINGS.map((m) => m.controllerPath));

export function isDomainRuntimeArtifact(relativePath: string): boolean {
  return (
    SUPPORTED_ENTITY_SET.has(relativePath) ||
    SUPPORTED_REPO_SET.has(relativePath) ||
    SUPPORTED_CTRL_SET.has(relativePath)
  );
}

/**
 * Inspects actual converted Java sources to determine which VSAM datasets, record layouts,
 * unmapped sequential/report DD files, and complex COBOL structures exist in the project.
 */
export function analyzeConvertedVsamMetadata(
  programs: { name: string; files: { relativePath: string; content: string }[] }[],
): VsamAnalysisResult {
  const detectedDatasets: DetectedDatasetRef[] = [];
  const seenDataset = new Set<string>();
  const allDdNames = new Set<string>();
  const allContent = programs.flatMap((p) => p.files).map((f) => f.content).join('\n');

  for (const program of programs) {
    const progContent = program.files.map((f) => f.content).join('\n');
    const recLens = new Map<string, number>();
    for (const m of progContent.matchAll(/(\w+)\s*=\s*\(?new\s+FileRecord\s*\(\s*\)\)?\.withRecLen\(\s*(\d+)\s*\)/g)) {
      recLens.set(m[1], Number(m[2]));
    }
    for (const m of progContent.matchAll(/(\w+)\.withDdName\(\s*"([A-Z0-9_-]+)"\s*\)/g)) {
      const varName = m[1];
      const ddName = m[2].toUpperCase();
      allDdNames.add(ddName);
      const key = `${program.name}:${ddName}`;
      if (!seenDataset.has(key)) {
        seenDataset.add(key);
        detectedDatasets.push({
          ddName,
          recordLength: recLens.get(varName),
          program: program.name,
        });
      }
    }
  }

  const mappedTables = SUPPORTED_VSAM_MAPPINGS.filter((mapping) => {
    const hasDd = mapping.ddNames.some((dd) => allDdNames.has(dd));
    const hasRecord = mapping.recordHints.some((hint) => new RegExp(`\\b${hint}\\b`).test(allContent));
    return hasDd || hasRecord;
  });

  const mappedDdSet = new Set(mappedTables.flatMap((m) => m.ddNames));
  const unmappedDatasets = detectedDatasets.filter((d) => !mappedDdSet.has(d.ddName));

  const complexFeatures: string[] = [];
  if (/\.withOption\(\s*"COMP-3"\s*\)/.test(allContent)) {
    complexFeatures.push('Packed-decimal fields (`COMP-3`) detected in COBOL record layouts.');
  }
  if (/\.withOption\(\s*"COMP"\s*\)/.test(allContent)) {
    complexFeatures.push('Binary fields (`COMP`) detected in COBOL record layouts.');
  }
  if (/subSequence\(/.test(allContent)) {
    complexFeatures.push('Fixed-offset byte-slice `Record.subSequence(...)` / `REDEFINES`-style overlays detected.');
  }
  if (/\[idx\d*\]|\(int\s+idx\d*/.test(allContent)) {
    complexFeatures.push('Indexed `OCCURS` table arrays detected in COBOL data models.');
  }
  if (/startEq\(|startGe\(|startGt\(/.test(allContent)) {
    complexFeatures.push('VSAM KSDS keyed positioning (`START` / `READ NEXT`) detected in batch tasklets.');
  }

  return {
    mappedTables,
    detectedDatasets,
    unmappedDatasets,
    complexFeatures,
  };
}

/**
 * Generates Flyway V1 migration for Spring Batch metadata tables on PostgreSQL.
 * Spring Batch 4 (Boot 2.7) and Spring Batch 5 (Boot 3.3) use slightly different schemas.
 */
export function springBatchMetadataSql(legacySpringBatch4: boolean): string {
  if (legacySpringBatch4) {
    return `-- Spring Batch 4.3 PostgreSQL metadata schema (owned by Flyway; spring.batch.jdbc.initialize-schema=never)
CREATE TABLE IF NOT EXISTS BATCH_JOB_INSTANCE (
  JOB_INSTANCE_ID BIGINT NOT NULL PRIMARY KEY,
  VERSION BIGINT,
  JOB_NAME VARCHAR(100) NOT NULL,
  JOB_KEY VARCHAR(32) NOT NULL,
  CONSTRAINT JOB_INST_UN UNIQUE (JOB_NAME, JOB_KEY)
);

CREATE TABLE IF NOT EXISTS BATCH_JOB_EXECUTION (
  JOB_EXECUTION_ID BIGINT NOT NULL PRIMARY KEY,
  VERSION BIGINT,
  JOB_INSTANCE_ID BIGINT NOT NULL,
  CREATE_TIME TIMESTAMP NOT NULL,
  START_TIME TIMESTAMP DEFAULT NULL,
  END_TIME TIMESTAMP DEFAULT NULL,
  STATUS VARCHAR(10),
  EXIT_CODE VARCHAR(2500),
  EXIT_MESSAGE VARCHAR(2500),
  LAST_UPDATED TIMESTAMP,
  JOB_CONFIGURATION_LOCATION VARCHAR(2500) NULL,
  CONSTRAINT JOB_INST_EXEC_FK FOREIGN KEY (JOB_INSTANCE_ID)
    REFERENCES BATCH_JOB_INSTANCE (JOB_INSTANCE_ID)
);

CREATE TABLE IF NOT EXISTS BATCH_JOB_EXECUTION_PARAMS (
  JOB_EXECUTION_ID BIGINT NOT NULL,
  TYPE_CD VARCHAR(6) NOT NULL,
  KEY_NAME VARCHAR(100) NOT NULL,
  STRING_VAL VARCHAR(250),
  DATE_VAL TIMESTAMP DEFAULT NULL,
  LONG_VAL BIGINT,
  DOUBLE_VAL DOUBLE PRECISION,
  IDENTIFYING CHAR(1) NOT NULL,
  CONSTRAINT JOB_EXEC_PARAMS_FK FOREIGN KEY (JOB_EXECUTION_ID)
    REFERENCES BATCH_JOB_EXECUTION (JOB_EXECUTION_ID)
);

CREATE TABLE IF NOT EXISTS BATCH_STEP_EXECUTION (
  STEP_EXECUTION_ID BIGINT NOT NULL PRIMARY KEY,
  VERSION BIGINT NOT NULL,
  STEP_NAME VARCHAR(100) NOT NULL,
  JOB_EXECUTION_ID BIGINT NOT NULL,
  START_TIME TIMESTAMP NOT NULL,
  END_TIME TIMESTAMP DEFAULT NULL,
  STATUS VARCHAR(10),
  COMMIT_COUNT BIGINT,
  READ_COUNT BIGINT,
  FILTER_COUNT BIGINT,
  WRITE_COUNT BIGINT,
  READ_SKIP_COUNT BIGINT,
  WRITE_SKIP_COUNT BIGINT,
  PROCESS_SKIP_COUNT BIGINT,
  ROLLBACK_COUNT BIGINT,
  EXIT_CODE VARCHAR(2500),
  EXIT_MESSAGE VARCHAR(2500),
  LAST_UPDATED TIMESTAMP,
  CONSTRAINT JOB_EXEC_STEP_FK FOREIGN KEY (JOB_EXECUTION_ID)
    REFERENCES BATCH_JOB_EXECUTION (JOB_EXECUTION_ID)
);

CREATE TABLE IF NOT EXISTS BATCH_STEP_EXECUTION_CONTEXT (
  STEP_EXECUTION_ID BIGINT NOT NULL PRIMARY KEY,
  SHORT_CONTEXT VARCHAR(2500) NOT NULL,
  SERIALIZED_CONTEXT TEXT,
  CONSTRAINT STEP_EXEC_CTX_FK FOREIGN KEY (STEP_EXECUTION_ID)
    REFERENCES BATCH_STEP_EXECUTION (STEP_EXECUTION_ID)
);

CREATE TABLE IF NOT EXISTS BATCH_JOB_EXECUTION_CONTEXT (
  JOB_EXECUTION_ID BIGINT NOT NULL PRIMARY KEY,
  SHORT_CONTEXT VARCHAR(2500) NOT NULL,
  SERIALIZED_CONTEXT TEXT,
  CONSTRAINT JOB_EXEC_CTX_FK FOREIGN KEY (JOB_EXECUTION_ID)
    REFERENCES BATCH_JOB_EXECUTION (JOB_EXECUTION_ID)
);

CREATE SEQUENCE IF NOT EXISTS BATCH_STEP_EXECUTION_SEQ MAXVALUE 9223372036854775807 NO CYCLE;
CREATE SEQUENCE IF NOT EXISTS BATCH_JOB_EXECUTION_SEQ MAXVALUE 9223372036854775807 NO CYCLE;
CREATE SEQUENCE IF NOT EXISTS BATCH_JOB_SEQ MAXVALUE 9223372036854775807 NO CYCLE;
`;
  }

  return `-- Spring Batch 5.1 PostgreSQL metadata schema (owned by Flyway; spring.batch.jdbc.initialize-schema=never)
CREATE TABLE IF NOT EXISTS BATCH_JOB_INSTANCE (
  JOB_INSTANCE_ID BIGINT NOT NULL PRIMARY KEY,
  VERSION BIGINT,
  JOB_NAME VARCHAR(100) NOT NULL,
  JOB_KEY VARCHAR(32) NOT NULL,
  CONSTRAINT JOB_INST_UN UNIQUE (JOB_NAME, JOB_KEY)
);

CREATE TABLE IF NOT EXISTS BATCH_JOB_EXECUTION (
  JOB_EXECUTION_ID BIGINT NOT NULL PRIMARY KEY,
  VERSION BIGINT,
  JOB_INSTANCE_ID BIGINT NOT NULL,
  CREATE_TIME TIMESTAMP NOT NULL,
  START_TIME TIMESTAMP DEFAULT NULL,
  END_TIME TIMESTAMP DEFAULT NULL,
  STATUS VARCHAR(10),
  EXIT_CODE VARCHAR(2500),
  EXIT_MESSAGE VARCHAR(2500),
  LAST_UPDATED TIMESTAMP,
  CONSTRAINT JOB_INST_EXEC_FK FOREIGN KEY (JOB_INSTANCE_ID)
    REFERENCES BATCH_JOB_INSTANCE (JOB_INSTANCE_ID)
);

CREATE TABLE IF NOT EXISTS BATCH_JOB_EXECUTION_PARAMS (
  JOB_EXECUTION_ID BIGINT NOT NULL,
  PARAMETER_NAME VARCHAR(100) NOT NULL,
  PARAMETER_TYPE VARCHAR(100) NOT NULL,
  PARAMETER_VALUE VARCHAR(2500),
  IDENTIFYING CHAR(1) NOT NULL,
  CONSTRAINT JOB_EXEC_PARAMS_FK FOREIGN KEY (JOB_EXECUTION_ID)
    REFERENCES BATCH_JOB_EXECUTION (JOB_EXECUTION_ID)
);

CREATE TABLE IF NOT EXISTS BATCH_STEP_EXECUTION (
  STEP_EXECUTION_ID BIGINT NOT NULL PRIMARY KEY,
  VERSION BIGINT NOT NULL,
  STEP_NAME VARCHAR(100) NOT NULL,
  JOB_EXECUTION_ID BIGINT NOT NULL,
  CREATE_TIME TIMESTAMP NOT NULL,
  START_TIME TIMESTAMP DEFAULT NULL,
  END_TIME TIMESTAMP DEFAULT NULL,
  STATUS VARCHAR(10),
  COMMIT_COUNT BIGINT,
  READ_COUNT BIGINT,
  FILTER_COUNT BIGINT,
  WRITE_COUNT BIGINT,
  READ_SKIP_COUNT BIGINT,
  WRITE_SKIP_COUNT BIGINT,
  PROCESS_SKIP_COUNT BIGINT,
  ROLLBACK_COUNT BIGINT,
  EXIT_CODE VARCHAR(2500),
  EXIT_MESSAGE VARCHAR(2500),
  LAST_UPDATED TIMESTAMP,
  CONSTRAINT JOB_EXEC_STEP_FK FOREIGN KEY (JOB_EXECUTION_ID)
    REFERENCES BATCH_JOB_EXECUTION (JOB_EXECUTION_ID)
);

CREATE TABLE IF NOT EXISTS BATCH_STEP_EXECUTION_CONTEXT (
  STEP_EXECUTION_ID BIGINT NOT NULL PRIMARY KEY,
  SHORT_CONTEXT VARCHAR(2500) NOT NULL,
  SERIALIZED_CONTEXT TEXT,
  CONSTRAINT STEP_EXEC_CTX_FK FOREIGN KEY (STEP_EXECUTION_ID)
    REFERENCES BATCH_STEP_EXECUTION (STEP_EXECUTION_ID)
);

CREATE TABLE IF NOT EXISTS BATCH_JOB_EXECUTION_CONTEXT (
  JOB_EXECUTION_ID BIGINT NOT NULL PRIMARY KEY,
  SHORT_CONTEXT VARCHAR(2500) NOT NULL,
  SERIALIZED_CONTEXT TEXT,
  CONSTRAINT JOB_EXEC_CTX_FK FOREIGN KEY (JOB_EXECUTION_ID)
    REFERENCES BATCH_JOB_EXECUTION (JOB_EXECUTION_ID)
);

CREATE SEQUENCE IF NOT EXISTS BATCH_STEP_EXECUTION_SEQ MAXVALUE 9223372036854775807 NO CYCLE;
CREATE SEQUENCE IF NOT EXISTS BATCH_JOB_EXECUTION_SEQ MAXVALUE 9223372036854775807 NO CYCLE;
CREATE SEQUENCE IF NOT EXISTS BATCH_JOB_SEQ MAXVALUE 9223372036854775807 NO CYCLE;
`;
}

/**
 * Generates Flyway V2 migration SQL strictly for the VSAM tables detected in this project.
 */
export function vsamDomainSchemaSql(tables: VsamTableMapping[]): string {
  const statements: string[] = [
    '-- Project-specific PostgreSQL schema generated from detected VSAM dataset mappings.',
    '-- Schema creation is separate from legacy VSAM data migration; load/reconcile data explicitly.',
    '',
  ];

  for (const table of tables) {
    const colLines = table.columns.map((col) => {
      const parts = [`  ${col.name} ${col.sqlType}`];
      if (col.nullable === false || table.primaryKeyColumns.includes(col.name)) parts.push('NOT NULL');
      if (col.defaultExpr) parts.push(`DEFAULT ${col.defaultExpr}`);
      return parts.join(' ');
    });
    colLines.push(`  CONSTRAINT pk_${table.tableName} PRIMARY KEY (${table.primaryKeyColumns.join(', ')})`);

    statements.push(`-- Source DD(s): ${table.ddNames.join(', ')} (Copybook: ${table.cobolCopybook})`);
    statements.push(`CREATE TABLE IF NOT EXISTS ${table.tableName} (`);
    statements.push(colLines.join(',\n'));
    statements.push(');');
    for (const idx of table.indexes) {
      statements.push(
        `CREATE INDEX IF NOT EXISTS ${idx.name} ON ${table.tableName} (${idx.columns.join(', ')});`,
      );
    }
    statements.push('');
  }

  return statements.join('\n');
}

export function buildMigrationReport(
  projectName: string,
  programs: { name: string }[],
  excludedItems: ExcludedExportItem[],
  analysis: VsamAnalysisResult,
  calledPrograms: { programName: string; packageName: string; className: string }[],
): string {
  const lines: string[] = [
    `# ${projectName} - Conversion & Database Migration Report`,
    '',
    '> **Important:** This bundle generates the **PostgreSQL database schema** via Flyway (`src/main/resources/db/migration/`).',
    '> It does **not** automatically extract, convert, or load legacy VSAM/EBCDIC data files into PostgreSQL.',
    '> Legacy data migration and record-count/checksum reconciliation must be executed separately before production cutover.',
    '',
    '## 1. Conversion Scope',
    '',
    `- **Converted programs included:** ${programs.length}`,
    ...programs.map((p) => `  - \`${p.name}\``),
  ];

  if (excludedItems.length) {
    lines.push('', `- **Excluded items:** ${excludedItems.length}`, ...excludedItems.map((e) => `  - \`${e.name}\`: ${e.reason}`));
  }
  if (calledPrograms.length) {
    lines.push(
      '',
      `- **Called programs replaced with stubs (not converted yet):** ${calledPrograms.length}`,
      ...calledPrograms.map((c) => `  - \`${c.programName}\` -> \`${c.packageName}.${c.className}\``),
    );
  }

  lines.push('', '## 2. Schema Initialization Strategy', '');
  lines.push('- **Migration Engine:** Flyway (`spring.flyway.enabled=true`) owns all DDL.');
  lines.push('- **Spring Batch Metadata:** Initialized via `V1__spring_batch_metadata.sql` (`spring.batch.jdbc.initialize-schema=never`).');
  lines.push('- **Hibernate Verification:** Configured with `spring.jpa.hibernate.ddl-auto=validate` (non-destructive; validates entities against migrated tables).');

  lines.push('', '## 3. Supported VSAM-to-PostgreSQL Tables Generated', '');
  if (analysis.mappedTables.length === 0) {
    lines.push('No supported VSAM dataset mappings were detected in the converted programs for this project. Only Spring Batch metadata tables (`V1__spring_batch_metadata.sql`) are migrated.');
  } else {
    lines.push('| Table | Source DD(s) | Copybook | Primary Key | Indexes | REST Endpoint |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const t of analysis.mappedTables) {
      const idxs = t.indexes.length ? t.indexes.map((i) => `\`${i.name}\``).join(', ') : 'none';
      lines.push(`| \`${t.tableName}\` | ${t.ddNames.map((d) => `\`${d}\``).join(', ')} | \`${t.cobolCopybook}\` | \`${t.primaryKeyColumns.join(', ')}\` | ${idxs} | \`${t.apiPath}\` |`);
    }

    lines.push('', '### Column Data Types', '');
    for (const t of analysis.mappedTables) {
      lines.push(`#### \`${t.tableName}\``);
      if (t.notes) lines.push(`- **Mapping Note:** ${t.notes}`);
      for (const c of t.columns) {
        const nullLabel = c.nullable === false ? 'NOT NULL' : 'NULL';
        lines.push(`- \`${c.name}\`: \`${c.sqlType}\` (${nullLabel}${c.defaultExpr ? `, DEFAULT ${c.defaultExpr}` : ''})`);
      }
      lines.push('');
    }
  }

  lines.push('## 4. Unmapped / Sequential / Report DD Datasets', '');
  if (analysis.unmappedDatasets.length === 0) {
    lines.push('None detected.');
  } else {
    lines.push('These DD names were detected in `FileRecord.withDdName(...)` calls but represent sequential, report, parameter, or project-specific files without an automatic relational table mapping:');
    lines.push('');
    for (const d of analysis.unmappedDatasets) {
      lines.push(`- \`${d.ddName}\` (Program: \`${d.program}\`${d.recordLength ? `, Record length: ${d.recordLength} bytes` : ''})`);
    }
  }

  lines.push('', '## 5. Unsupported Record Structures & Manual Migration Requirements', '');
  if (analysis.complexFeatures.length) {
    lines.push(...analysis.complexFeatures.map((f) => `- ${f}`));
  } else {
    lines.push('- No complex binary/packed/indexed COBOL record constructs were detected in the scanned Java sources.');
  }
  lines.push(
    '- Converted `Tasklet` programs currently read/write line-sequential/indexed files via `FileRecord` (`DDNAME=path`); switching batch I/O directly to PostgreSQL repositories requires tasklet-level refactoring where desired.',
    '- Legacy VSAM data must be unloaded (e.g., IDCAMS REPRO / fixed-width export), decoded from EBCDIC/COMP-3 if applicable, loaded into the Flyway-created PostgreSQL tables, and reconciled by row count and key totals.',
  );

  return lines.join('\n') + '\n';
}

export function buildApiDocumentation(
  projectName: string,
  hasBatchJobs: boolean,
  jobNames: string[],
  mappedTables: VsamTableMapping[],
): string {
  const lines: string[] = [
    `# ${projectName} - REST API Reference`,
    '',
    'This document lists **only** the HTTP endpoints actually compiled into this exported application.',
    '',
    '## Health & Diagnostics',
    '',
    '- `GET /api/health` — Application health check (includes database connectivity check).',
    '- `GET /actuator/health` — Spring Boot Actuator health probe (used by Docker Compose healthcheck).',
    '',
  ];

  if (hasBatchJobs) {
    lines.push(
      '## Batch Jobs',
      '',
      '- `GET /api/jobs` — Lists all registered Spring Batch jobs.',
      '- `POST /api/jobs/run/{jobName}` — Executes a job asynchronously/synchronously with optional JSON string parameters (`{"CARDFILE": "/data/carddata.txt"}`).',
      '',
      'Registered jobs in this bundle:',
      ...(jobNames.length ? jobNames.map((j) => `- \`${j}\``) : ['- (none detected)']),
      '',
    );
  }

  if (mappedTables.length > 0) {
    lines.push('## Domain Resource Endpoints (Mapped VSAM Tables)', '');
    for (const table of mappedTables) {
      lines.push(`### \`${table.tableName}\` (\`${table.apiPath}\`)`);
      lines.push(`- \`GET ${table.apiPath}\` — List all records`);
      lines.push(`- \`GET ${table.apiPath}/${table.keyRoute ?? '{id}'}\` — Get record by primary key (\`${table.primaryKeyColumns.join(', ')}\`)`);
      lines.push(`- \`GET ${table.apiPath}/count\` — Get total record count`);
      lines.push(`- \`POST ${table.apiPath}\` — Create record`);
      if (table.tableName !== 'accounts') {
        lines.push(`- \`PUT ${table.apiPath}/${table.keyRoute ?? '{id}'}\` — Update record`);
        lines.push(`- \`DELETE ${table.apiPath}/${table.keyRoute ?? '{id}'}\` — Delete record`);
      }
      lines.push('');
    }
  } else {
    lines.push(
      '## Domain Resource Endpoints',
      '',
      'No domain CRUD endpoints were generated because no supported VSAM table mappings were detected in this project.',
      '',
    );
  }

  return lines.join('\n');
}
