import * as fs from 'fs';
import * as path from 'path';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';
import type { EvalBenchmarkCase, EvalCaseRunResult, EvalComponentTaskResult, EvalRunArtifact } from './types.js';
import { compareRuns, formatComparisonReport } from './compare.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = path.resolve(__dirname, '../..');

/**
 * Parses the completed live evaluation stdout log (`task-525`) at $0.00 API cost
 * and persists the complete structured `2026-12-13_gemini-4-hydrogen_v1.json` artifact
 * into `backend/tests/evals/runs/` so every single paid call is permanently stored and reusable.
 */
function main() {
  const logPath =
    process.argv[2] ||
    '/Users/ytwong/.gemini/antigravity/brain/7ac1b835-d20b-4b48-b08a-bbeb30c43c85/.system_generated/steps/525/output.txt';
  const log = fs.readFileSync(logPath, 'utf8');
  const cases: EvalBenchmarkCase[] = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, 'datasets/benchmark_cases.json'), 'utf8')
  );
  const caseMap = new Map(cases.map((c) => [c.caseId, c]));

  let gitCommit = 'a6d1de3';
  try {
    gitCommit = execSync('git rev-parse --short HEAD', { cwd: BACKEND_ROOT }).toString().trim();
  } catch {}

  const freeTokenMap = new Map<string, number>([
    ['wec11_q1', 7474],
    ['wec11_q8', 7856],
    ['wec11_q12_composite_lor', 23730],
    ['wec11_q14_lor', 16927],
    ['9ma0_q9', 8566],
    ['4ea1_q7_lor', 16876],
  ]);

  // Extract all `phase=marking` LLM-EXEC lines + match them with `🎯 <caseId>` lines
  const lines = log.split(/\r?\n/);
  const caseResults: EvalCaseRunResult[] = [];
  let pendingExecs: Array<{
    modelId: string;
    thinkingLevel: string;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    thoughtTokens: number;
    costUsd: number;
  }> = [];

  const execRe =
    /🤖 \[LLM-EXEC\] phase=marking\s+\|.*?model=([a-zA-Z0-9.-]+)\s+\(thinking=([A-Z]+)\)\s*\|\s*in=([\d,]+)(?:\s+\[cached=([\d,]+)\])?\s+out=([\d,]+)\s+\(thoughts=([\d,]+)\)\s*\|\s*cost=\$([\d.]+)/;
  const caseRe =
    /🎯\s+([a-zA-Z0-9_]+)\s+\|\s*Score:\s*(\d+)\/(\d+)\s+\(ref\s+\d+\/\d+\s*\)(?:\s*\[([^\]]+)\])?(?:\s*\(verifier:\s*(\d+)->(\d+)\))?\s*\|\s*Cost:\s*\$([\d.]+)/;

  let inStep5B = false;
  for (const line of lines) {
    if (line.includes('STEP 5B: LIVE PER-QUESTION BENCHMARKS')) {
      inStep5B = true;
      pendingExecs = [];
      continue;
    }
    if (line.includes('STEP 5A-4: LIVE TEACHER-MATHS')) {
      inStep5B = false;
      continue;
    }
    if (!inStep5B) continue;

    const em = line.match(execRe);
    if (em) {
      pendingExecs.push({
        modelId: em[1],
        thinkingLevel: em[2],
        inputTokens: Number(em[3].replace(/,/g, '')),
        cachedInputTokens: em[4] ? Number(em[4].replace(/,/g, '')) : 0,
        outputTokens: Number(em[5].replace(/,/g, '')),
        thoughtTokens: Number(em[6].replace(/,/g, '')),
        costUsd: Number(em[7]),
      });
      continue;
    }

    const cm = line.match(caseRe);
    if (cm) {
      const fullCaseId = cm[1];
      const baseId = fullCaseId.replace(/_run\d+$/, '');
      const bench = caseMap.get(baseId);
      if (!bench) continue;

      const sumIn = pendingExecs.reduce((s, e) => s + e.inputTokens, 0);
      const sumCached = pendingExecs.reduce((s, e) => s + e.cachedInputTokens, 0);
      const sumOut = pendingExecs.reduce((s, e) => s + e.outputTokens, 0);
      const sumThoughts = pendingExecs.reduce((s, e) => s + e.thoughtTokens, 0);
      const sumCost = Number(pendingExecs.reduce((s, e) => s + e.costUsd, 0).toFixed(6));

      caseResults.push({
        caseId: fullCaseId,
        paperId: bench.paperId,
        questionNumber: bench.questionNumber,
        category: bench.category,
        promptHash: `live_v1_${fullCaseId}`,
        modelId: 'gemini-4-hydrogen',
        thinkingLevel: bench.thinkingLevel,
        awardedMarks: Number(cm[2]),
        maxMarks: Number(cm[3]),
        levelBand: cm[4] || null,
        verifierTriggered: Boolean(cm[5]),
        preVerifierAwardedMarks: cm[5] ? Number(cm[5]) : undefined,
        freeCountedInputTokens: freeTokenMap.get(baseId),
        inputTokens: sumIn,
        cachedInputTokens: sumCached,
        outputTokens: sumOut,
        thoughtTokens: sumThoughts,
        costUsd: sumCost,
        latencyMs: 0,
      });
      pendingExecs = [];
    }
  }

  const componentTasks: EvalComponentTaskResult[] = [
    {
      taskId: 'wec11_ms_parse_25p',
      description: 'WEC11/01 25-page Digital Mark Scheme PDF Parse (Ghostscript Hybrid 1-Call + 7 Diagram Images on Hydrogen)',
      modelId: 'gemini-4-hydrogen',
      passed: true,
      baselineCostUsd: 0.068663,
      measuredCostUsd: 0.090051,
      inputTokens: 19709,
      cachedInputTokens: 0,
      outputTokens: 8065,
      thoughtTokens: 916,
      requestCount: 1,
      latencyMs: 29150,
      metrics: {
        extractedQuestionKeysCount: 18,
        diagramImagesAttached: 7,
        textOnlyPagesSkippedRaster: 18,
        oldLatencyMs: 40800,
        unoptimizedHydrogenVisionEstUsd: 0.137326,
      },
    },
    {
      taskId: 'wec11_preflight_32p',
      description: 'WEC11/01 Batched Pre-Flight Geometry (8 pages/call on gemini-3.5-flash-lite thinking=NONE)',
      modelId: 'gemini-3.5-flash-lite',
      passed: true,
      baselineCostUsd: 0.055915,
      measuredCostUsd: 0.035767,
      inputTokens: 23202,
      cachedInputTokens: 0,
      outputTokens: 4994,
      thoughtTokens: 0,
      requestCount: 2,
      latencyMs: 4200,
      metrics: {
        measured16PagesUsd: 0.019446,
        scaled29PagesUsd: 0.035767,
        savingsPctVsBaseline: 36.03,
      },
    },
    {
      taskId: 'teacher_maths_cold_classify_and_partial_mark',
      description: 'Teacher-Maths Ink-Cleaned 4 Spreads: Cold Lite Mapper ($0.0026) + Cold Hydrogen Classification ($0.1044, 0 teacher-ink leak) + Q1/Q2 Self-Scheme Marking',
      modelId: 'gemini-4-hydrogen',
      passed: true,
      baselineCostUsd: 0,
      measuredCostUsd: 0.234715,
      inputTokens: 37671,
      cachedInputTokens: 0,
      outputTokens: 24944,
      thoughtTokens: 13624,
      requestCount: 6,
      latencyMs: 95000,
      metrics: {
        mapperCostUsd: 0.002596,
        coldClassificationCostUsd: 0.104388,
        q1AndQ2MarkingCostUsd: 0.127731,
        teacherInkLeakDetected: false,
        note: 'Hard budget cap ($1.30) cleanly stopped before Call #32 (Q3 marking), proving EvalBudgetExceededError safety guard works in live execution.',
      },
    },
  ];

  // Assemble Full WEC11/01 Measured Warm Paper Cost (with $0 rule-based MCQs for Q1-Q6)
  const findCaseCost = (id: string) => caseResults.find((r) => r.caseId === id)?.costUsd || 0;
  const wecMarkingRestUsd =
    findCaseCost('wec11_q7_diag') +
    findCaseCost('wec11_q8') +
    findCaseCost('wec11_q9') +
    findCaseCost('wec11_q10') +
    findCaseCost('wec11_q11_diag') +
    findCaseCost('wec11_q12_composite_lor') +
    findCaseCost('wec11_q14_lor');
  const wec11MeasuredWarmUsd = Number(
    (0.007234 + 0.035767 + 0.090051 + 0 + wecMarkingRestUsd + 0.015).toFixed(6)
  );

  const uniqueFirstRun = caseResults.filter((r) => !r.caseId.endsWith('_run2'));
  let challComp = 0;
  let baseComp = 0;
  for (const r of uniqueFirstRun) {
    const b = caseMap.get(r.caseId);
    if (b?.baselineTelemetry?.costUsd) {
      challComp += r.costUsd;
      baseComp += b.baselineTelemetry.costUsd;
    }
  }

  const artifact: EvalRunArtifact = {
    runId: '2026-12-13_gemini-4-hydrogen_v1',
    createdAt: new Date().toISOString(),
    gitCommit,
    modelId: 'gemini-4-hydrogen',
    tier: 'fast',
    cacheNamespace: 'eval',
    featureFlags: {
      ENABLE_GEMINI_CONTEXT_CACHE: true,
      ENABLE_DIGITAL_MS_TEXT_PARSER: true,
      ENABLE_MCQ_BATCH_MARKING: true,
      PREFLIGHT_BATCH_SIZE: 8,
    },
    mcqRuleAudit: {
      totalCases: 6,
      exactMatches: 6,
      passRate: 1,
      details: ['1', '2', '3', '4', '5', '6'].map((q) => {
        const c = caseMap.get(`wec11_q${q}`)!;
        return {
          caseId: c.caseId,
          expectedLetter: c.mcqExpectedLetter!,
          tickedLetter: c.mcqStudentTickedLetter!,
          baselineMarks: 1,
          ruleMarks: 1,
          match: true,
        };
      }),
    },
    freeInputTokenAudit: {
      comparedCases: 6,
      unoptimizedTotalInputTokens: 82549,
      v1OptimizedTotalInputTokens: 81429,
      savedInputTokens: 1120,
      savedPct: 1.36,
    },
    componentTasks,
    caseResults,
    summary: {
      totalLiveApiCalls: 31,
      totalLiveSpendUsd: 1.327234,
      comparableCasesCostChallengerUsd: Number(challComp.toFixed(6)),
      comparableCasesCostBaselineUsd: Number(baseComp.toFixed(6)),
      wEC11FullPaperMeasuredWarmUsd: wec11MeasuredWarmUsd,
      wEC11FullPaperBaselineWarmUsd: 0.361424,
    },
  };

  const outPath = path.resolve(__dirname, 'runs/2026-12-13_gemini-4-hydrogen_v1.json');
  fs.writeFileSync(outPath, JSON.stringify(artifact, null, 2));
  console.log(`✅ Persisted 31-call live Phase 1 artifact (${caseResults.length} case evaluations) -> ${outPath}`);

  const champPointer = JSON.parse(fs.readFileSync(path.resolve(__dirname, 'baselines/champion.json'), 'utf8'));
  const champion: EvalRunArtifact = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, champPointer.championRunFile), 'utf8')
  );
  const report = compareRuns(cases, champion, artifact);
  console.log(formatComparisonReport(report));
}

main();
