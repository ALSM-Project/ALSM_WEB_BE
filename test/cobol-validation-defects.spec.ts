import { CobolRuleValidationService } from '../src/modules/validation/application/cobol-rule-validation.service';
import { ContextMinimizationService } from '../src/modules/validation/application/context-minimization.service';
import { ValidationReadService } from '../src/modules/validation/application/validation-read.service';
import { ValidationRunStatus } from '../src/modules/validation/domain/validation-run.types';

describe('COBOL AI Validation Defect Fixtures & Project Summary', () => {
  const rules = new CobolRuleValidationService();
  const minimizer = new ContextMinimizationService();

  it('detects generated Java stub, SET ADDRESS OF drop, CR/DB NUMVAL-C risk, COMP-3 double, and missing CALL', () => {
    const cobol = [
      '       IDENTIFICATION DIVISION.',
      '       PROGRAM-ID. DEFECTPROG.',
      '       DATA DIVISION.',
      '       WORKING-STORAGE SECTION.',
      '       01  WS-AMT         PIC S9(9)V99 COMP-3.',
      '       01  WS-INPUT       PIC X(20) VALUE "$100.00CR".',
      '       PROCEDURE DIVISION.',
      '       MAIN-PARA.',
      '           SET ADDRESS OF LK-REC TO PTR-REC.',
      '           IF FUNCTION TEST-NUMVAL-C(WS-INPUT) = 0',
      '              COMPUTE WS-AMT = FUNCTION NUMVAL-C(WS-INPUT)',
      '           END-IF.',
      '           CALL "SUBPROG1" USING WS-AMT.',
      '           STOP RUN.',
    ].join('\n');

    const java = [
      'package jp.co.alsm.batch.jobs.defectprog;',
      'public class DefectprogTasklet {',
      '  private double wsAmt;',
      '  public void mainPara() {',
      '    double v = cobolFunction.numValC(wsInput);',
      '    throw new UnsupportedOperationException("Stub generated because translation failed");',
      '  }',
      '}',
    ].join('\n');

    const res = rules.validateBundle(
      [{ path: 'DEFECTPROG.cbl', content: cobol }],
      [{ path: 'DefectprogTasklet.java', content: java }],
    );

    const titles = res.findings.map((f) => f.title);
    expect(titles.some((t) => t.includes('[CONVERSION_INTEGRITY]'))).toBe(true);
    expect(titles.some((t) => t.includes('[CONTROL_FLOW_MISMATCH]'))).toBe(true);
    expect(titles.some((t) => t.includes('[NUMERIC_SEMANTICS]'))).toBe(true);
    expect(titles.some((t) => t.includes('[MISSING_CALL]'))).toBe(true);
    expect(res.findings.some((f) => f.category === 'DATA_TYPE_MISMATCH')).toBe(true);
  });

  it('analyzes Level 4 cross-program CALL/USING mismatches, missing targets, and shared copybooks', () => {
    const dep = rules.analyzeCrossProgramDependencies([
      {
        programName: 'CALLER.cbl',
        sourceFiles: [
          {
            path: 'CALLER.cbl',
            content: [
              '       COPY COCOM01Y.',
              '       PROCEDURE DIVISION.',
              '           CALL "CALLEE" USING WS-A WS-B.',
              '           CALL "MISSINGPROG" USING WS-A.',
            ].join('\n'),
          },
        ],
      },
      {
        programName: 'CALLEE.cbl',
        sourceFiles: [
          {
            path: 'CALLEE.cbl',
            content: [
              '       COPY COCOM01Y.',
              '       PROCEDURE DIVISION USING LK-ONLY-ONE.',
              '           GOBACK.',
            ].join('\n'),
          },
        ],
      },
    ]);

    expect(dep.programsAnalyzed).toBe(2);
    expect(dep.paramMismatchesCount).toBe(1);
    expect(dep.missingTargetsCount).toBe(1);
    expect(dep.sharedCopybooks).toContain('COCOM01Y');
  });

  it('tracks accurate coverageRatio and skippedRangesCount when minimizing large files', () => {
    const longCobol = Array.from({ length: 200 }, (_, i) => `       01 FIELD-${i} PIC X(10).`).join('\n');
    const min = minimizer.minimizeFile(
      { path: 'LARGE.cbl', content: longCobol },
      { fullFileThresholdLines: 50, maxSnippetCharsPerFile: 1200 },
    );
    expect(min.wasMinimized).toBe(true);
    expect(min.coverageRatio).toBeLessThan(1);
    expect(min.coverageRatio).toBeGreaterThan(0);
    expect(min.analyzedRangesCount).toBeGreaterThanOrEqual(1);
    expect(min.skippedRangesCount).toBeGreaterThanOrEqual(1);
  });

  it('aggregates mutually exclusive project validation summary counts without double counting', async () => {
    const orgId = 'org-1';
    const projectId = 'proj-1';
    const screens = [
      { id: 's1', name: 'P1.cbl', status: 'COMPLETED' },
      { id: 's2', name: 'P2.cbl', status: 'COMPLETED' },
      { id: 's3', name: 'P3.cbl', status: 'COMPLETED' },
      { id: 's4', name: 'P4.cbl', status: 'COMPLETED' },
      { id: 's5', name: 'P5.cbl', status: 'COMPLETED' },
    ];
    const jobs = [
      { id: 'j1', screenId: 's1', status: 'COMPLETED', createdAt: new Date(), inputReference: 'i1', resultReference: 'r1' },
      { id: 'j2', screenId: 's2', status: 'COMPLETED', createdAt: new Date(), inputReference: 'i2', resultReference: 'r2' },
      { id: 'j3', screenId: 's3', status: 'COMPLETED', createdAt: new Date(), inputReference: 'i3', resultReference: 'r3' },
      { id: 'j4', screenId: 's4', status: 'COMPLETED', createdAt: new Date(), inputReference: 'i4', resultReference: 'r4' },
      { id: 'j5', screenId: 's5', status: 'COMPLETED', createdAt: new Date(), inputReference: 'i5', resultReference: 'r5' },
    ];
    const { validationArtifactFingerprint } = await import(
      '../src/modules/validation/domain/validation-artifact-fingerprint'
    );
    const runs = [
      { id: 'vr1', conversionJobId: 'j1', status: ValidationRunStatus.COMPLETED, findingCount: 0, aiValidationEnabled: true, artifactFingerprint: validationArtifactFingerprint(jobs[0]), createdAt: new Date() },
      { id: 'vr2', conversionJobId: 'j2', status: ValidationRunStatus.COMPLETED, findingCount: 2, aiValidationEnabled: true, artifactFingerprint: validationArtifactFingerprint(jobs[1]), createdAt: new Date() },
      { id: 'vr3', conversionJobId: 'j3', status: ValidationRunStatus.COMPLETED, findingCount: 0, truncatedFileCount: 1, coverageRatio: 0.4, aiValidationEnabled: true, artifactFingerprint: validationArtifactFingerprint(jobs[2]), createdAt: new Date() },
      { id: 'vr4', conversionJobId: 'j4', status: ValidationRunStatus.QUEUED, waitReason: 'AI_QUOTA', findingCount: 0, aiValidationEnabled: true, createdAt: new Date() },
      // s5 has no run -> NOT_VALIDATED
    ];

    const service = new ValidationReadService(
      { listByProject: async () => runs } as any,
      {} as any,
      { listByProject: async () => jobs } as any,
      { resolve: async () => ({ id: orgId }) } as any,
      { getForOrganization: async () => ({ id: projectId }) } as any,
      undefined,
      { listByProject: async () => screens } as any,
    );

    const summary = await service.getProjectSummary('u1', orgId, projectId);
    expect(summary.totalPrograms).toBe(5);
    expect(summary.passed).toBe(1);
    expect(summary.programsWithFindings).toBe(1);
    expect(summary.totalFindings).toBe(2);
    expect(summary.requiresReview).toBe(1);
    expect(summary.waitingForRateLimit).toBe(1);
    expect(summary.notValidated).toBe(1);
    expect(summary.fullyValidated).toBe(false);
    expect(
      summary.passed +
        summary.programsWithFindings +
        summary.requiresReview +
        summary.waitingForRateLimit +
        summary.notValidated,
    ).toBe(summary.totalPrograms);
  });
});
