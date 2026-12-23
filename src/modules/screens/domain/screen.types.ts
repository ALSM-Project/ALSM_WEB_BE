import type {
  DependencyEntry,
  ProgramDependencyStatus,
} from '../../conversions/domain/copybook-dependency.types';

export enum ScreenSourceType {
  BMS = 'BMS',
  DSPF = 'DSPF',
  COBOL = 'COBOL',
}

export enum ScreenStatus {
  READY = 'READY',
  PROCESSING = 'PROCESSING',
  COMPLETED = 'COMPLETED',
  REVIEW_REQUIRED = 'REVIEW_REQUIRED',
  FAILED = 'FAILED',
}

export interface ScreenDependencyDiagnostics {
  status: ProgramDependencyStatus;
  dependencies: DependencyEntry[];
  analyzedAt: Date;
}

export interface ScreenRecord {
  id: string;
  organizationId: string;
  projectId: string;
  name: string;
  normalizedName?: string;
  clientFileId?: string;
  uploadSessionId?: string;
  sourceType: ScreenSourceType;
  status: ScreenStatus;
  inputReference: string;
  sizeBytes?: number;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
  dependencyStatus?: ProgramDependencyStatus;
  dependencies?: DependencyEntry[];
  dependencyAnalyzedAt?: Date;
}

export interface BulkScreenUpsertInput {
  organizationId: string;
  projectId: string;
  name: string;
  sourceType: ScreenSourceType;
  inputReference: string;
  sizeBytes?: number;
  createdBy: string;
  clientFileId?: string;
  uploadSessionId?: string;
}

export interface BulkScreenUpsertResult {
  screens: ScreenRecord[];
  createdCount: number;
  failedNames: { name: string; reason: string }[];
}

export interface ScreenRepository {
  create(input: Omit<ScreenRecord, 'id' | 'createdAt' | 'updatedAt'>): Promise<ScreenRecord>;
  bulkUpsertForUpload?(inputs: BulkScreenUpsertInput[]): Promise<BulkScreenUpsertResult>;
  findById(id: string, organizationId?: string): Promise<ScreenRecord | null>;
  findByProjectIds?(
    ids: string[],
    projectId: string,
    organizationId: string,
  ): Promise<ScreenRecord[]>;
  listByProject(projectId: string, organizationId: string): Promise<ScreenRecord[]>;
  /** Id and name of every screen of the project (internal use, e.g. upload processing). */
  listNamesByProject(projectId: string, organizationId: string): Promise<Array<{ id: string; name: string }>>;
  /** Workspace list view: every screen of the project without the per-screen dependency diagnostics. */
  listSummaryByProject(
    projectId: string,
    organizationId: string,
    updatedAfter?: Date,
  ): Promise<ScreenRecord[]>;
  updateStatus(id: string, organizationId: string, status: ScreenStatus): Promise<void>;
  /** Screens left in PROCESSING since before `updatedBefore`, oldest id first, paged by id. */
  listStuckProcessing(updatedBefore: Date, afterId?: string, limit?: number): Promise<ScreenRecord[]>;
  updateDependencyDiagnostics(
    id: string,
    organizationId: string,
    diagnostics: ScreenDependencyDiagnostics,
  ): Promise<void>;
  bulkUpdateDependencyDiagnostics?(
    updates: Array<{ id: string; organizationId: string; diagnostics: ScreenDependencyDiagnostics }>,
  ): Promise<void>;
  delete(id: string, organizationId?: string): Promise<void>;
}

export const SCREEN_REPOSITORY = Symbol('SCREEN_REPOSITORY');
