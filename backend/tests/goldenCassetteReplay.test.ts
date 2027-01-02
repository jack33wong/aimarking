import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, afterEach } from '@jest/globals';
import { GOLDEN_FOLDER_MANIFEST, type GoldenFolderSpec } from './fixtures/golden/manifest.js';
import { MarkingPipelineService } from '../services/marking/MarkingPipelineService.js';
import { UsageTracker } from '../utils/UsageTracker.js';
import { validateAndAuditPaperScoringInvariants } from '../domain/marking/ScoringContract.js';
import { calculateQuestionFirstPageScores } from '../services/marking/MarkingHelpers.js';
import {
  installGoldenCassette,
  stubPipelineSideEffects,
  type CapturedPipelinePersistence,
} from './helpers/goldenCassette.js';

const GOLDEN_ROOT = path.resolve(process.cwd(), 'tests/fixtures/golden');
const IS_RECORD_MODE = process.env.RECORD_GOLDEN_CASSETTE === 'true';

function cassettePathFor(spec: GoldenFolderSpec): string {
  return path.join(GOLDEN_ROOT, spec.dir, 'cassette.json');
}

function allFixtureFilesExist(spec: GoldenFolderSpec): boolean {
  const folderPath = path.join(GOLDEN_ROOT, spec.dir);
  return spec.files.every((f) => fs.existsSync(path.join(folderPath, f.diskName)));
}

function loadMulterFiles(spec: GoldenFolderSpec): Express.Multer.File[] {
  const folderPath = path.join(GOLDEN_ROOT, spec.dir);
  return spec.files.map((f) => {
    const fullPath = path.join(folderPath, f.diskName);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`Missing golden fixture file: ${fullPath}`);
    }
    const buffer = fs.readFileSync(fullPath);
    const name = f.originalName || f.diskName;
    return {
      fieldname: 'files',
      originalname: name,
      encoding: '7bit',
      mimetype: f.mimetype,
      size: buffer.length,
      buffer,
      stream: null as any,
      destination: '',
      filename: name,
      path: fullPath,
    };
  });
}

function resolveRecordSpecs(): GoldenFolderSpec[] {
  const target = String(process.env.GOLDEN_CASE || '').trim();
  if (!target) {
    throw new Error(
      'RECORD_GOLDEN_CASSETTE=true requires an explicit GOLDEN_CASE=<id> to avoid accidental multi-folder spend.'
    );
  }
  if (target === 'all') {
    if (process.env.ALLOW_RECORD_ALL !== 'true') {
      throw new Error(
        'Recording GOLDEN_CASE=all is blocked by default. Pass ALLOW_RECORD_ALL=true if you really intend to record all folders.'
      );
    }
    return GOLDEN_FOLDER_MANIFEST;
  }
  const matched = GOLDEN_FOLDER_MANIFEST.filter((s) => s.id === target);
  if (matched.length === 0) {
    throw new Error(`Unknown GOLDEN_CASE="${target}".`);
  }
  return matched;
}

function resolveReplaySpecs(): GoldenFolderSpec[] {
  return GOLDEN_FOLDER_MANIFEST.filter(
    (spec) => fs.existsSync(cassettePathFor(spec)) && allFixtureFilesExist(spec)
  );
}

function assertSpecInvariants(
  spec: GoldenFolderSpec,
  result: any,
  captured: CapturedPipelinePersistence,
  capturedLogs: string[]
): void {
  const results = result?.results || captured.allQuestionResults || [];
  expect(results.length).toBeGreaterThan(0);

  const presentQuestions = new Set(
    results.map((r: any) => String(r?.questionNumber ?? '').trim())
  );

  if (spec.expectedQuestions && spec.expectedQuestions.length > 0) {
    for (const qn of spec.expectedQuestions) {
      expect(presentQuestions.has(String(qn))).toBe(true);
    }
  }

  if (spec.forbiddenPhantomQuestions && spec.forbiddenPhantomQuestions.length > 0) {
    for (const forbidden of spec.forbiddenPhantomQuestions) {
      expect(presentQuestions.has(String(forbidden))).toBe(false);
    }
  }

  if (spec.expectedFullPaperTotalMarks !== undefined) {
    const computedMax =
      Number(captured.totalPossibleScore || 0) > 0
        ? Number(captured.totalPossibleScore)
        : results.reduce((sum: number, r: any) => sum + Number(r?.score?.totalMarks || 0), 0);
    expect(computedMax).toBe(spec.expectedFullPaperTotalMarks);
  }

  const zeroZeroAnnotations = results
    .flatMap((r: any) => r?.annotations || [])
    .filter(
      (a: any) =>
        Number(a?.x ?? a?.position?.x) === 0 &&
        Number(a?.y ?? a?.position?.y) === 0
    );
  expect(zeroZeroAnnotations).toHaveLength(0);

  if (spec.id === 'edexcel-econ-ms-screenshots') {
    const q13 = results.find((r: any) => String(r?.questionNumber) === '13');
    expect(q13).toBeDefined();
    expect(Number(q13?.score?.totalMarks)).toBe(20);

    const schemeSource =
      captured.resolvedMarkingSource ||
      result?.aiMessage?.schemeResolution ||
      result?.schemeResolution;
    expect(schemeSource?.type).toBe('user_uploaded');
    expect(String(schemeSource?.fileName || '')).toContain('+1 more');

    const studentPages = captured.standardizedPages || [];
    expect(studentPages.length).toBe(4);
    const orderedNames = studentPages.map((p: any) =>
      String(p?.originalFileName || p?.originalName || p?.fileName || p?.originalname || p?.name || '')
    );
    expect(orderedNames[0]).toContain('IMG_7072');
    expect(orderedNames[1]).toContain('IMG_7073');
    expect(orderedNames[2]).toContain('IMG_7074');
    expect(orderedNames[3]).toContain('IMG_7075');
  }

  if (spec.id === 'edexcel-wec11-econ' || spec.id === 'maths') {
    const schemeSource =
      captured.resolvedMarkingSource ||
      result?.aiMessage?.schemeResolution ||
      result?.schemeResolution;
    expect(schemeSource?.type).toBe('user_uploaded');
  }

  const healthLines = capturedLogs.filter((line) => line.includes('[PIPELINE-HEALTH]'));
  const latestHealthLine = healthLines[healthLines.length - 1] || '';

  if (spec.id === 'computer') {
    expect(captured.resolvedMarkingSource?.type).toBe('general');
    expect(latestHealthLine).not.toContain('BUDGET_MISMATCH');
  }

  if (spec.id === 'edexcel-wec11-econ') {
    expect(presentQuestions.has('14')).toBe(false);
    expect(latestHealthLine).not.toContain('BUDGET_MISMATCH');
  }

  if (spec.id === 'maths') {
    expect(latestHealthLine).not.toContain('DENOMINATOR_ANOMALY');
  }

  // Universal cross-layer scoring invariants enforced on EVERY cassette replay
  const pageScores = calculateQuestionFirstPageScores(captured.allQuestionResults, null);

  if (spec.id === 'edexcel-wph11-physics-separate-answer') {
    const schemeSource =
      captured.resolvedMarkingSource ||
      result?.aiMessage?.schemeResolution ||
      result?.schemeResolution;
    expect(schemeSource?.type).toBe('user_uploaded');
    expect(captured.overallScore).toBe(26);
    expect(captured.totalPossibleScore).toBe(80);

    for (const omittedQ of ['13', '14']) {
      const q = results.find((r: any) => String(r?.questionNumber) === omittedQ);
      expect(q).toBeDefined();
      expect(Number(q?.score?.awardedMarks)).toBe(0);
      expect(Number(q?.score?.totalMarks)).toBe(6);
      expect(Number(q?.pageIndex)).toBe(-1);
      expect(q?.isOmittedFromSeparateAnswer).toBe(true);
    }

    expect(latestHealthLine).not.toContain('BUDGET_MISMATCH');

    // Off-page omitted Q13/Q14 must NOT pollute Page 0's top-right circle (14/21)
    expect(pageScores.get(0)?.[0]?.awarded).toBe(14);
    expect(pageScores.get(0)?.[0]?.total).toBe(21);

    // Q6's annotation on Page 0 must NOT land on Q12b's Stokes' law equation near y=1735
    const q6 = results.find((r: any) => String(r?.questionNumber) === '6');
    const q6Annos = Array.isArray(q6?.annotations) ? q6.annotations : [];
    for (const a of q6Annos) {
      const yCoord = Number(a?.snappedBbox?.[1] ?? a?.bbox?.[1] ?? a?.y ?? a?.position?.y);
      if (Number.isFinite(yCoord) && yCoord > 0) {
        expect(yCoord).toBeLessThan(1200);
      }
    }
  }

  if (spec.id === 'edexcel-9ec0-econ-reverse-separate-pdf') {
    const schemeSource =
      captured.resolvedMarkingSource ||
      result?.aiMessage?.schemeResolution ||
      result?.schemeResolution;
    expect(schemeSource?.type).toBe('user_uploaded');
    expect(captured.totalPossibleScore).toBe(100);
    expect(captured.overallScore).toBe(59);
    expect((captured.standardizedPages || []).length).toBe(17);

    // No duplicate S2-/S3-/S4- or unattempted optional Q8
    expect(presentQuestions.has('8')).toBe(false);
    for (const qn of presentQuestions) {
      expect(/^S[234]-/i.test(String(qn))).toBe(false);
    }

    expect(latestHealthLine).not.toContain('BUDGET_MISMATCH');
    expect(latestHealthLine).not.toContain('DENOMINATOR_ANOMALY');

    const joinedLogs = capturedLogs.join('\n');
    expect(joinedLogs).toContain('[EARLY-REVERSE-FIX]');
    expect(joinedLogs).toContain('[BLANK-QP-RECONCILE]');
    expect(joinedLogs).toContain('[SEPARATE-ANSWER DEMUX]');
    expect(joinedLogs).toContain('[PDF INTEGRITY]');
    expect(joinedLogs).not.toContain('### RefPage_18:');
    expect(joinedLogs).not.toContain(
      'Sub-question 6d: Page 1 (image index 0), Page 2 (image index 1), Page 3 (image index 2), Page 4 (image index 3), Page 5'
    );
  }

  const inv = validateAndAuditPaperScoringInvariants({
    allQuestionResults: captured.allQuestionResults,
    overallScore: captured.overallScore,
    totalPossibleScore: captured.totalPossibleScore,
    pageScoresMap: pageScores,
  });
  expect(inv.violations).toEqual([]);
  expect(inv.ok).toBe(true);
}

const activeSpecs = IS_RECORD_MODE ? resolveRecordSpecs() : resolveReplaySpecs();

describe(
  IS_RECORD_MODE
    ? 'Golden Cassette RECORD Mode (live LLM/OCR capture with hard budget cap)'
    : 'Golden Cassette E2E Replay ($0.00 Offline Full Pipeline)',
  () => {
    jest.setTimeout(IS_RECORD_MODE ? 420_000 : 120_000);

    afterEach(() => {
      // Nothing global to restore — each test restores its own handle in finally
    });

    if (!IS_RECORD_MODE && activeSpecs.length === 0) {
      it('has no recorded cassette.json files on disk yet (0 live calls made)', () => {
        expect(GOLDEN_FOLDER_MANIFEST.length).toBe(16);
      });
      return;
    }

    for (const spec of activeSpecs) {
      it(`${IS_RECORD_MODE ? 'records' : 'replays'} ${spec.id} end-to-end against manifest invariants`, async () => {
        const files = loadMulterFiles(spec);
        const cassettePath = cassettePathFor(spec);
        const budgetUsd =
          Number(process.env.EVAL_BUDGET_USD) || spec.liveCostCapUsd || 0.25;

        const sideEffects = stubPipelineSideEffects();
        const cassette = installGoldenCassette({
          goldenId: spec.id,
          cassettePath,
          mode: IS_RECORD_MODE ? 'record' : 'replay',
          budgetUsd,
          maxCalls: Number(process.env.CASSETTE_MAX_CALLS) || 200,
        });

        const capturedLogs: string[] = [];
        const origConsoleLog = console.log;
        console.log = (...args: any[]) => {
          capturedLogs.push(args.map((a) => String(a ?? '')).join(' '));
          origConsoleLog(...args);
        };
        const prevForceMapperHolistic = process.env.FORCE_MAPPER_HOLISTIC_BUCKET;
        const prevForceClassPacking = process.env.FORCE_CLASSIFICATION_PACKING;
        if (spec.id === 'edexcel-9ec0-econ-reverse-separate-pdf') {
          process.env.FORCE_MAPPER_HOLISTIC_BUCKET = 'true';
          process.env.FORCE_CLASSIFICATION_PACKING = 'true';
        }
        try {
          const usageTracker = new UsageTracker();
          const submissionId = `golden-cassette-${spec.id}`;
          const result = await MarkingPipelineService.executePipeline(
            { body: {}, user: { uid: 'golden-cassette-user' }, userPlan: 'pro', headers: {} } as any,
            files,
            submissionId,
            {
              model: 'fast',
              userId: 'golden-cassette-user',
              userPlan: 'pro',
            } as any,
            () => {},
            usageTracker
          );

          assertSpecInvariants(spec, result, sideEffects.captured, capturedLogs);

          const stats = cassette.getStats();
          if (IS_RECORD_MODE) {
            expect(stats.recordedCount).toBeGreaterThan(0);
            expect(stats.costUsd).toBeLessThanOrEqual(budgetUsd);
            console.log(
              `✅ [CASSETTE-RECORD] ${spec.id}: recorded=${stats.recordedCount} calls | cost=$${stats.costUsd.toFixed(6)} / $${budgetUsd.toFixed(2)} | services=${JSON.stringify(stats.serviceCounts)}`
            );
          } else {
            expect(stats.replayedCount).toBeGreaterThan(0);
            expect(stats.costUsd).toBe(0);
            console.log(
              `✅ [CASSETTE-REPLAY] ${spec.id}: replayed=${stats.replayedCount} calls | cost=$0.00 | services=${JSON.stringify(stats.serviceCounts)}`
            );
          }
        } finally {
          if (spec.id === 'edexcel-9ec0-econ-reverse-separate-pdf') {
            if (prevForceMapperHolistic === undefined) delete process.env.FORCE_MAPPER_HOLISTIC_BUCKET;
            else process.env.FORCE_MAPPER_HOLISTIC_BUCKET = prevForceMapperHolistic;
            if (prevForceClassPacking === undefined) delete process.env.FORCE_CLASSIFICATION_PACKING;
            else process.env.FORCE_CLASSIFICATION_PACKING = prevForceClassPacking;
          }
          console.log = origConsoleLog;
          cassette.restore();
          sideEffects.restore();
        }
      });
    }
  }
);
