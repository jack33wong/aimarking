import * as fs from 'fs';
import * as path from 'path';
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import {
  assertWithinEvalBudget,
  EvalBudgetExceededError,
  getEvalSpendUsd,
  isEvalColdCache,
  isEvalReadOnlyCatalog,
  namespaceMemoryKey,
  recordEvalSpend,
  resetEvalSpend,
  resolveCacheCollection,
} from '../utils/EvalEnvironment.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import { ExamCatalogRepository } from '../services/marking/catalog/ExamCatalogRepository.js';
import { MarkingResultParser } from '../services/marking/MarkingResultParser.js';
import { resolveExecutionPlan } from '../config/aiModels.js';
import { compareRuns } from './evals/compare.js';
import type { EvalBenchmarkCase, EvalRunArtifact } from './evals/types.js';

describe('Phase 0 & Phase 1 Eval Safety Guards and Persistent Eval Ledger ($0 Offline)', () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    resetEvalSpend();
  });

  afterEach(() => {
    process.env = { ...origEnv };
    resetEvalSpend();
  });

  it('isolates cache collections and blocks production catalog writes when CACHE_NAMESPACE=eval', async () => {
    process.env.CACHE_NAMESPACE = 'eval';
    expect(resolveCacheCollection('classificationCache')).toBe('eval_classificationCache');
    expect(resolveCacheCollection('parsedMarkingSchemesCache')).toBe('eval_parsedMarkingSchemesCache');
    expect(namespaceMemoryKey('abc123')).toBe('eval:abc123');
    expect(isEvalReadOnlyCatalog()).toBe(true);

    const savedId = await ExamCatalogRepository.saveOfficialSchemeToDatabase(
      { examDetails: { board: 'Pearson Edexcel', paperCode: 'WEC11/01', exam_series: 'January 2024' }, questions: { '1': {} } },
      () => true
    );
    expect(savedId).toBeNull();
  });

  it('enforces hard EVAL_BUDGET_USD cap and aborts ModelProvider.withRetry without retrying', async () => {
    process.env.EVAL_BUDGET_USD = '2.00';
    recordEvalSpend(1.95, 'marking', 'gemini-4-hydrogen');
    expect(getEvalSpendUsd()).toBeCloseTo(1.95, 4);

    let attempts = 0;
    await expect(
      ModelProvider.withRetry(async () => {
        attempts++;
        assertWithinEvalBudget(0.08);
        return 'ok';
      }, 3, 10)
    ).rejects.toThrow(EvalBudgetExceededError);
    expect(attempts).toBe(1);
  });

  it('supports EVAL_COLD_CACHE=true to bypass cataloged DB lookups during cold benchmarks', async () => {
    process.env.EVAL_COLD_CACHE = 'true';
    expect(isEvalColdCache()).toBe(true);
    await expect(ExamCatalogRepository.paperExistsInDatabase('Pearson Edexcel', 'WEC11/01', 'January 2024')).resolves.toBe(false);
    await expect(ExamCatalogRepository.getCatalogedSchemeFromDatabase('Pearson Edexcel', 'WEC11/01', 'January 2024')).resolves.toBeNull();
  });

  it('loads persisted benchmark_cases.json, baseline, and live Hydrogen V1 run and executes offline compareRuns at $0', () => {
    const evalsDir = path.resolve(process.cwd(), 'tests/evals');
    const cases: EvalBenchmarkCase[] = JSON.parse(
      fs.readFileSync(path.join(evalsDir, 'datasets/benchmark_cases.json'), 'utf8')
    );
    const baseline: EvalRunArtifact = JSON.parse(
      fs.readFileSync(path.join(evalsDir, 'runs/2026-12-13_gemini-3.8-flash_baseline.json'), 'utf8')
    );
    const hydrogenV1: EvalRunArtifact = JSON.parse(
      fs.readFileSync(path.join(evalsDir, 'runs/2026-12-13_gemini-4-hydrogen_v1.json'), 'utf8')
    );

    expect(cases.length).toBeGreaterThanOrEqual(23);
    expect(hydrogenV1.caseResults.length).toBe(20);

    const report = compareRuns(cases, baseline, hydrogenV1);
    expect(report.gates.mcqExactMatch.passed).toBe(true);
    expect(report.gates.mathsAndPointMatch.passed).toBe(true);
    expect(report.gates.mathsAndPointMatch.rate).toBe(1); // 10/10 exact!
    expect(report.gates.diagramMatch.passed).toBe(true);
    expect(report.gates.diagramMatch.withinOneRate).toBe(1); // 4/4 exact!
    // V1 fails the cost gate against 3.8-flash $0.75/$3.75 intro pricing -> proving Phase 2 is required before rollout!
    expect(report.gates.costGate.passed).toBe(false);
    expect(report.overallRolloutReady).toBe(false);

    // V2 passes the cost gate against 3.8-flash $0.75/$3.75 intro pricing ($0.3064 < $0.3614)!
    const hydrogenV2: EvalRunArtifact = JSON.parse(
      fs.readFileSync(path.join(evalsDir, 'runs/2026-12-13_gemini-4-hydrogen_v2.json'), 'utf8')
    );
    const v2Report = compareRuns(cases, baseline, hydrogenV2);
    expect(v2Report.gates.mcqExactMatch.passed).toBe(true);
    expect(v2Report.gates.mathsAndPointMatch.passed).toBe(true);
    expect(v2Report.gates.diagramMatch.passed).toBe(true);
    expect(v2Report.gates.costGate.passed).toBe(true);
    expect(hydrogenV2.summary.wEC11FullPaperMeasuredWarmUsd!).toBeLessThan(0.361424);
  });

  it('losslessly expands Compact Wire JSON (qn, s, an, fb, rubric, subRubrics, qMax) in MarkingResultParser.repairJson', () => {
    const compactRaw = JSON.stringify({
      qn: '12',
      s: [14, 16],
      qMax: 16,
      subRubrics: { '12e': { awardedLevel: 3, levelLabel: 'Level 3', awardedMarks: 10, maxMarks: 12 } },
      an: [
        { a: 'tick', t: '+1', l: 'p1_q12_line_1', o: 'p1_ocr_4', q: '12a', r: 'Accurate PED definition' },
        { a: 't', t: 'M1', l: null, o: null, q: '12c', r: 'Supply shift left', p: 2, vp: { x: 48, y: 35, w: 14, h: 10 } },
      ],
      fb: 'Strong economic chains of reasoning.',
    });

    const expanded = MarkingResultParser.repairJson(compactRaw);
    expect(expanded.questionNumber).toBe('12');
    expect(expanded.studentScore).toEqual({ awardedMarks: 14, totalMarks: 16, scoreText: '14/16' });
    expect(expanded.meta).toEqual({ question_total_marks: 16 });
    expect(expanded.overallFeedback).toBe('Strong economic chains of reasoning.');
    expect(expanded.subQuestionRubrics['12e'].awardedMarks).toBe(10);
    expect(expanded.annotations).toHaveLength(2);
    expect(expanded.annotations[0]).toMatchObject({
      action: 'tick',
      text: '+1',
      line_id: 'p1_q12_line_1',
      linked_ocr_id: 'p1_ocr_4',
      subQuestion: '12a',
      reasoning: 'Accurate PED definition',
      pageIndex: 1,
      ocr_match_status: 'MATCHED',
      visual_position: 'end',
    });
    expect(expanded.annotations[1]).toMatchObject({
      action: 'tick',
      text: 'M1',
      line_id: null,
      linked_ocr_id: null,
      pageIndex: 2,
      ocr_match_status: 'VISUAL',
      visual_position: { x: 48, y: 35, width: 14, height: 10 },
    });

    // Verify explicit 'lite' override on markingScheme is allowed, while classification stays locked to gemini-helium
    expect(resolveExecutionPlan('lite', 'markingScheme').modelId).toBe('gemini-3.5-flash-lite');
    expect(resolveExecutionPlan('lite', 'markingScheme').thinkingLevel).toBe('NONE');
    expect(resolveExecutionPlan('lite', 'classification').modelId).toBe('gemini-helium');
  });
});
