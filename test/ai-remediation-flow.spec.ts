import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ConfigService } from '@nestjs/config';
import { ConversionJobService } from '../src/modules/conversions/application/conversion-job.service';
import { computeSourceHash } from '../src/modules/conversions/application/cobol-remediation-helpers';
import { ConversionJobStatus } from '../src/modules/conversions/domain/conversion-job.types';
import { ConversionType, ProjectStatus } from '../src/modules/projects/domain/project.types';

const ORIGINAL = ['       IDENTIFICATION DIVISION.', '       PROGRAM-ID. FLOWTEST.', '       PROCEDURE DIVISION.', '           BAD.', '           STOP RUN.', ''].join('\n');
const PATCH_A = ORIGINAL.replace('BAD.', 'STILL-BAD.');
const PATCH_B = ORIGINAL.replace('BAD.', 'DISPLAY "OK".');

describe('AI remediation flow', () => {
  let tmpRoot: string;
  let previousRoot: string | undefined;
  let sourcePath: string;
  const jobs = { create: jest.fn(), findById: jest.fn(), listByScreen: jest.fn() };
  const queue = { enqueue: jest.fn() };
  const projects = { getForOrganization: jest.fn() };
  const context = { resolve: jest.fn() };
  const audit = { append: jest.fn() };
  const screens = { findById: jest.fn() };

  const build = (extra: Record<string, unknown> = {}, model?: unknown) => {
    const service = new ConversionJobService(
      jobs as any, queue as any, projects as any, context as any, { require: jest.fn() } as any, audit as any, screens as any,
      { requireAssignment: jest.fn() } as any, undefined, undefined, new ConfigService(extra), undefined,
      undefined, undefined, model as any,
    );
    const verify = jest.spyOn(service as any, 'verifyPatchedCobolWithEngine');
    const llm = jest.spyOn(service as any, 'remediateSourceWithLlm');
    return { service, verify, llm };
  };
  const outcome = (fixedSource: string, requiresReview = false) => ({
    fixedSource,
    summary: 'fix',
    provider: 'openai',
    model: 'm',
    deterministicApplied: false,
    requiresReview,
    semanticWarnings: requiresReview ? ['touches COMPUTE'] : [],
    patches: [{ search: 'BAD.', replace: 'X.' }],
  });
  const settle = async (run: { status: string }) => {
    for (let i = 0; i < 500 && !['COMPLETED', 'FAILED', 'AWAITING_APPROVAL'].includes(run.status); i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  beforeEach(() => {
    jest.clearAllMocks();
    previousRoot = process.env.STORAGE_ROOT;
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'alsm-flow-'));
    process.env.STORAGE_ROOT = tmpRoot;
    const dir = path.join(tmpRoot, 'sources', 'p1');
    fs.mkdirSync(dir, { recursive: true });
    sourcePath = path.join(dir, 'FLOWTEST.cbl');
    fs.writeFileSync(sourcePath, ORIGINAL, 'utf8');
    context.resolve.mockResolvedValue({ id: 'org-a', members: [] });
    projects.getForOrganization.mockResolvedValue({ id: 'p1', conversionType: ConversionType.COBOL_TO_JAVA, status: ProjectStatus.DRAFT });
    screens.findById.mockResolvedValue({ id: 's1', projectId: 'p1', organizationId: 'org-a', name: 'FLOWTEST.cbl' });
    jobs.listByScreen.mockResolvedValue([
      { id: 'job-failed', status: ConversionJobStatus.FAILED, errorCode: 'COBOL_SYNTAX_ERROR', errorMessage: 'ParseException: Encountered "x" at line 4, column 12.' },
    ]);
    jobs.create.mockResolvedValue({ id: 'job-new' });
    queue.enqueue.mockResolvedValue(undefined);
  });
  afterEach(() => {
    if (previousRoot === undefined) delete process.env.STORAGE_ROOT;
    else process.env.STORAGE_ROOT = previousRoot;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('does not call the AI when the untouched source already parses', async () => {
    const { service, verify, llm } = build();
    verify.mockResolvedValue({ executed: true, passed: true });
    const run = await service.aiRemediate('u1', 'org-a', 'p1', 's1');
    await settle(run);
    expect(run).toMatchObject({ status: 'FAILED', errorCode: 'AI_REMEDIATION_NOT_REPRODUCIBLE', attempts: 0 });
    expect(llm).not.toHaveBeenCalled();
    expect(jobs.create).not.toHaveBeenCalled();
    expect(fs.readFileSync(sourcePath, 'utf8')).toBe(ORIGINAL);
  });

  it('feeds the parser error back to the AI for a second round and applies the verified patch', async () => {
    const { service, verify, llm } = build();
    verify
      .mockResolvedValueOnce({ executed: true, passed: false, errorMessage: 'original' })
      .mockResolvedValueOnce({ executed: true, passed: false, errorMessage: 'ParseException at line 4, column 22' })
      .mockResolvedValueOnce({ executed: true, passed: true });
    llm.mockResolvedValueOnce(outcome(PATCH_A)).mockResolvedValueOnce(outcome(PATCH_B));
    const run = await service.aiRemediate('u1', 'org-a', 'p1', 's1');
    await settle(run);
    expect(llm).toHaveBeenCalledTimes(2);
    expect(llm.mock.calls[1][0]).toMatchObject({ sourceContent: PATCH_A, errorMessage: 'ParseException at line 4, column 22' });
    expect(run).toMatchObject({ status: 'COMPLETED', attempts: 2, parserVerified: true, conversionJobId: 'job-new' });
    expect(run.patches).toHaveLength(2);
    expect(fs.readFileSync(sourcePath, 'utf8')).toBe(PATCH_B);
  });

  it('stops after one round when the parser reports the same error again', async () => {
    const { service, verify, llm } = build({ AI_REMEDIATION_MAX_ATTEMPTS: 3 });
    verify
      .mockResolvedValueOnce({ executed: true, passed: false, errorMessage: 'same' })
      .mockResolvedValue({ executed: true, passed: false, errorMessage: 'ParseException: Encountered "x" at line 4, column 12.' });
    llm.mockResolvedValue(outcome(PATCH_A));
    const run = await service.aiRemediate('u1', 'org-a', 'p1', 's1');
    await settle(run);
    expect(run).toMatchObject({ status: 'FAILED', errorCode: 'AI_PATCH_FAILED_PARSER_VALIDATION', attempts: 1 });
    expect(llm).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(sourcePath, 'utf8')).toBe(ORIGINAL);
  });

  it('refuses to repeat AI Fix on identical source that already failed, but allows it once the source changes', async () => {
    const failed = {
      runId: 'old', organizationId: 'org-a', projectId: 'p1', screenId: 's1', status: 'FAILED',
      errorCode: 'AI_PATCH_FAILED_PARSER_VALIDATION', sourceHash: computeSourceHash(ORIGINAL), createdAt: new Date(),
    };
    const model = {
      create: jest.fn(async () => undefined),
      updateOne: jest.fn(() => ({ exec: async () => undefined })),
      findOne: jest.fn((filter: Record<string, any>) => {
        const q: any = { sort: () => q, lean: () => q, exec: async () => (filter.errorCode ? failed : null) };
        return q;
      }),
    };
    const { service, verify, llm } = build({}, model);
    verify.mockResolvedValue({ executed: true, passed: true });
    await expect(service.aiRemediate('u1', 'org-a', 'p1', 's1')).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'AI_REMEDIATION_ALREADY_ATTEMPTED', runId: 'old' }),
    });
    expect(llm).not.toHaveBeenCalled();

    fs.writeFileSync(sourcePath, ORIGINAL + '      * edited\n', 'utf8');
    const rerun = await service.aiRemediate('u1', 'org-a', 'p1', 's1');
    expect(rerun.runId).toEqual(expect.any(String));
    await settle(rerun);
  });

  it('keeps a numeric-sensitive patch as a proposal until it is approved', async () => {
    const { service, verify, llm } = build();
    verify.mockResolvedValue({ executed: true, passed: false, errorMessage: 'original' });
    verify.mockResolvedValueOnce({ executed: true, passed: false, errorMessage: 'original' });
    verify.mockResolvedValueOnce({ executed: true, passed: true });
    llm.mockResolvedValue(outcome(PATCH_B, true));
    const run = await service.aiRemediate('u1', 'org-a', 'p1', 's1');
    await settle(run);
    expect(run.status).toBe('AWAITING_APPROVAL');
    expect(fs.readFileSync(sourcePath, 'utf8')).toBe(ORIGINAL);
    expect(jobs.create).not.toHaveBeenCalled();

    const applied = await service.applyAiRemediation('u1', 'org-a', 'p1', 's1', run.runId);
    expect(applied).toMatchObject({ status: 'COMPLETED', conversionJobId: 'job-new', approvedBy: 'u1' });
    expect(fs.readFileSync(sourcePath, 'utf8')).toBe(PATCH_B);
    await expect(service.applyAiRemediation('u1', 'org-a', 'p1', 's1', run.runId)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'AI_REMEDIATION_NOT_AWAITING_APPROVAL' }),
    });
  });

  it('refuses to apply a proposal when the source changed after it was made', async () => {
    const { service, verify, llm } = build();
    verify.mockResolvedValueOnce({ executed: true, passed: false, errorMessage: 'original' });
    verify.mockResolvedValueOnce({ executed: true, passed: true });
    llm.mockResolvedValue(outcome(PATCH_B, true));
    const run = await service.aiRemediate('u1', 'org-a', 'p1', 's1');
    await settle(run);
    fs.writeFileSync(sourcePath, ORIGINAL + '      * someone edited\n', 'utf8');
    await expect(service.applyAiRemediation('u1', 'org-a', 'p1', 's1', run.runId)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'SOURCE_VERSION_CONFLICT' }),
    });
    expect(fs.readFileSync(sourcePath, 'utf8')).toContain('someone edited');
    expect(jobs.create).not.toHaveBeenCalled();
  });
});
