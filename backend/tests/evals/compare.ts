import * as fs from 'fs';
import * as path from 'path';
import type { EvalBenchmarkCase, EvalRunArtifact } from './types.js';

const EVALS_DIR = fs.existsSync(path.resolve(process.cwd(), 'tests/evals'))
  ? path.resolve(process.cwd(), 'tests/evals')
  : path.resolve(process.cwd(), 'backend/tests/evals');

export interface ComparisonGateReport {
  championRunId: string;
  challengerRunId: string;
  gates: {
    mcqExactMatch: { passed: boolean; rate: number; matched: number; total: number };
    mathsAndPointMatch: { passed: boolean; rate: number; matched: number; total: number; diffs: string[] };
    diagramMatch: { passed: boolean; withinOneRate: number; diffs: string[] };
    essayBandAndScore: { passed: boolean; diffs: string[] };
    teacherMathsGate: { passed: boolean; awarded: number | null; expected: number; tolerance: number };
    costGate: {
      passed: boolean;
      challengerComparableUsd: number;
      championComparableUsd: number;
      deltaPct: number;
      wec11MeasuredWarmUsd?: number;
      wec11BaselineWarmUsd?: number;
    };
  };
  overallRolloutReady: boolean;
}

export function compareRuns(
  cases: EvalBenchmarkCase[],
  champion: EvalRunArtifact,
  challenger: EvalRunArtifact
): ComparisonGateReport {
  const caseMap = new Map(cases.map((c) => [c.caseId, c]));
  const champByCase = new Map<string, number>();
  const champCostByCase = new Map<string, number>();

  for (const r of champion.caseResults) {
    // If multiple runs of same case exist, average them
    const prev = champByCase.get(r.caseId);
    champByCase.set(r.caseId, prev === undefined ? r.awardedMarks : (prev + r.awardedMarks) / 2);
    champCostByCase.set(r.caseId, r.costUsd);
  }

  // Group challenger results by base caseId (strip `_run2` suffix for multi-run variance checks)
  const challGrouped = new Map<string, typeof challenger.caseResults>();
  for (const r of challenger.caseResults) {
    const baseId = r.caseId.replace(/_run\d+$/, '');
    const arr = challGrouped.get(baseId) || [];
    arr.push(r);
    challGrouped.set(baseId, arr);
  }

  let mcqTotal = 0;
  let mcqMatched = 0;

  let pointTotal = 0;
  let pointMatched = 0;
  const pointDiffs: string[] = [];

  let diagTotal = 0;
  let diagWithinOne = 0;
  const diagDiffs: string[] = [];

  const essayDiffs: string[] = [];
  let essayAllPassed = true;

  let challengerComparableUsd = 0;
  let championComparableUsd = 0;

  for (const [baseId, runs] of challGrouped.entries()) {
    const bench = caseMap.get(baseId);
    if (!bench) continue;
    const avgAwarded = runs.reduce((s, r) => s + r.awardedMarks, 0) / runs.length;
    const avgCost = runs.reduce((s, r) => s + r.costUsd, 0) / runs.length;
    const refMarks = champByCase.get(baseId) ?? bench.baselineAwardedMarks;
    const refCost = champCostByCase.get(baseId) ?? bench.baselineTelemetry?.costUsd ?? 0;

    if (refCost > 0) {
      challengerComparableUsd += avgCost;
      championComparableUsd += refCost;
    }

    if (bench.category === 'mcq') {
      mcqTotal++;
      if (Math.round(avgAwarded) === Math.round(refMarks)) mcqMatched++;
    } else if (bench.category === 'maths_point') {
      pointTotal++;
      const diff = Math.abs(avgAwarded - refMarks);
      // Exact match on <=6m questions, <=1m tolerance on >=7m multi-part maths questions
      const tol = bench.maxMarks >= 7 ? 1 : 0;
      if (diff <= tol) {
        pointMatched++;
      } else {
        pointDiffs.push(`${baseId}: ${avgAwarded}/${bench.maxMarks} vs ref ${refMarks}/${bench.maxMarks}`);
      }
    } else if (bench.category === 'diagram') {
      diagTotal++;
      const diff = Math.abs(avgAwarded - refMarks);
      if (diff <= 1) {
        diagWithinOne++;
      } else {
        diagDiffs.push(`${baseId}: ${avgAwarded}/${bench.maxMarks} vs ref ${refMarks}/${bench.maxMarks}`);
      }
    } else if (bench.category === 'essay_lor' || bench.category === 'composite_lor') {
      const tol = bench.maxMarks >= 25 ? 3 : bench.maxMarks >= 15 ? 2 : 1.5;
      const diff = Math.abs(avgAwarded - refMarks);
      if (diff > tol) {
        essayAllPassed = false;
        essayDiffs.push(
          `${baseId}: avg ${avgAwarded.toFixed(1)}/${bench.maxMarks} vs ref ${refMarks}/${bench.maxMarks} (diff ${diff.toFixed(1)} > tol ±${tol})`
        );
      }
    }
  }

  // Also include rule-based + batched MCQ task checks
  if (challenger.mcqRuleAudit) {
    mcqTotal += challenger.mcqRuleAudit.totalCases;
    mcqMatched += challenger.mcqRuleAudit.exactMatches;
  }
  const batchedMcqTask = challenger.componentTasks.find((t) => t.taskId === 'wec11_batched_mcq_q1_q6');
  if (batchedMcqTask) {
    mcqTotal += Number(batchedMcqTask.metrics?.totalQuestions || 6);
    mcqMatched += Number(batchedMcqTask.metrics?.exactMatches || 0);
  }

  const teacherTask = challenger.componentTasks.find((t) => t.taskId === 'teacher_maths_full_paper');
  const teacherAwarded = teacherTask ? Number(teacherTask.metrics?.awardedMarks ?? NaN) : null;
  const teacherPassed =
    teacherAwarded === null || Number.isNaN(teacherAwarded) ? true : Math.abs(teacherAwarded - 44) <= 2;

  const wec11Warm = challenger.summary.wEC11FullPaperMeasuredWarmUsd;
  const wec11Base = challenger.summary.wEC11FullPaperBaselineWarmUsd ?? 0.361424;

  const costPassed =
    wec11Warm !== undefined
      ? wec11Warm <= wec11Base
      : championComparableUsd > 0
        ? challengerComparableUsd <= championComparableUsd
        : true;

  const mcqRate = mcqTotal > 0 ? mcqMatched / mcqTotal : 1;
  const pointRate = pointTotal > 0 ? pointMatched / pointTotal : 1;
  const diagRate = diagTotal > 0 ? diagWithinOne / diagTotal : 1;

  const gates: ComparisonGateReport['gates'] = {
    mcqExactMatch: {
      passed: mcqRate === 1,
      rate: mcqRate,
      matched: mcqMatched,
      total: mcqTotal,
    },
    mathsAndPointMatch: {
      passed: pointRate >= 0.85,
      rate: pointRate,
      matched: pointMatched,
      total: pointTotal,
      diffs: pointDiffs,
    },
    diagramMatch: {
      passed: diagRate >= 0.75,
      withinOneRate: diagRate,
      diffs: diagDiffs,
    },
    essayBandAndScore: {
      passed: essayAllPassed,
      diffs: essayDiffs,
    },
    teacherMathsGate: {
      passed: teacherPassed,
      awarded: teacherAwarded,
      expected: 44,
      tolerance: 2,
    },
    costGate: {
      passed: costPassed,
      challengerComparableUsd: Number(challengerComparableUsd.toFixed(6)),
      championComparableUsd: Number(championComparableUsd.toFixed(6)),
      deltaPct:
        championComparableUsd > 0
          ? Number((((challengerComparableUsd - championComparableUsd) / championComparableUsd) * 100).toFixed(2))
          : 0,
      wec11MeasuredWarmUsd: wec11Warm,
      wec11BaselineWarmUsd: wec11Base,
    },
  };

  const overallRolloutReady =
    gates.mcqExactMatch.passed &&
    gates.mathsAndPointMatch.passed &&
    gates.diagramMatch.passed &&
    gates.essayBandAndScore.passed &&
    gates.teacherMathsGate.passed &&
    gates.costGate.passed;

  return {
    championRunId: champion.runId,
    challengerRunId: challenger.runId,
    gates,
    overallRolloutReady,
  };
}

export function formatComparisonReport(report: ComparisonGateReport): string {
  const g = report.gates;
  const lines: string[] = [];
  lines.push('================================================================================');
  lines.push(`📊 OFFLINE EVAL GATE COMPARISON ($0.00 API COST)`);
  lines.push(`   Champion  : ${report.championRunId}`);
  lines.push(`   Challenger: ${report.challengerRunId}`);
  lines.push('--------------------------------------------------------------------------------');
  lines.push(
    ` 1. MCQ Exact Match Gate    : ${g.mcqExactMatch.passed ? '✅ PASS' : '❌ FAIL'} (${g.mcqExactMatch.matched}/${g.mcqExactMatch.total} = ${(g.mcqExactMatch.rate * 100).toFixed(1)}%)`
  );
  lines.push(
    ` 2. Maths / Point-Based Gate: ${g.mathsAndPointMatch.passed ? '✅ PASS' : '❌ FAIL'} (${g.mathsAndPointMatch.matched}/${g.mathsAndPointMatch.total} = ${(g.mathsAndPointMatch.rate * 100).toFixed(1)}%)` +
      (g.mathsAndPointMatch.diffs.length ? ` | Diffs: ${g.mathsAndPointMatch.diffs.join('; ')}` : '')
  );
  lines.push(
    ` 3. Diagram Vision Gate     : ${g.diagramMatch.passed ? '✅ PASS' : '❌ FAIL'} (${(g.diagramMatch.withinOneRate * 100).toFixed(1)}% within ±1m)` +
      (g.diagramMatch.diffs.length ? ` | Diffs: ${g.diagramMatch.diffs.join('; ')}` : '')
  );
  lines.push(
    ` 4. LoR Essay Band & Score  : ${g.essayBandAndScore.passed ? '✅ PASS' : '❌ FAIL'}` +
      (g.essayBandAndScore.diffs.length ? ` | Diffs: ${g.essayBandAndScore.diffs.join('; ')}` : ' (All essays within band & variance tolerance)')
  );
  lines.push(
    ` 5. Teacher-Maths Paper Gate: ${g.teacherMathsGate.passed ? '✅ PASS' : '❌ FAIL'} (${g.teacherMathsGate.awarded ?? 'N/A'}/45 vs Teacher ${g.teacherMathsGate.expected}/45)`
  );
  const wecLine =
    g.costGate.wec11MeasuredWarmUsd !== undefined
      ? ` | WEC11 Warm Total: $${g.costGate.wec11MeasuredWarmUsd.toFixed(4)} vs Old $${(g.costGate.wec11BaselineWarmUsd || 0.3614).toFixed(4)}`
      : '';
  lines.push(
    ` 6. LLM Cost Reduction Gate : ${g.costGate.passed ? '✅ PASS' : '❌ FAIL'} (Sampled Marking: $${g.costGate.challengerComparableUsd.toFixed(4)} vs $${g.costGate.championComparableUsd.toFixed(4)} [${g.costGate.deltaPct >= 0 ? '+' : ''}${g.costGate.deltaPct}%]${wecLine})`
  );
  lines.push('--------------------------------------------------------------------------------');
  lines.push(` 🚀 PRODUCTION ROLLOUT VERDICT: ${report.overallRolloutReady ? '✅ READY TO ROLL OUT' : '⚠️ HOLD — FIX FAILING GATE FIRST'}`);
  lines.push('================================================================================');
  return lines.join('\n');
}

function cliMain() {
  const datasetPath = path.resolve(EVALS_DIR, 'datasets/benchmark_cases.json');
  const championPointerPath = path.resolve(EVALS_DIR, 'baselines/champion.json');
  const challengerArg = process.argv[2];

  if (!fs.existsSync(datasetPath) || !fs.existsSync(championPointerPath)) {
    console.error('Missing datasets/benchmark_cases.json or baselines/champion.json. Run buildDataset.ts first.');
    process.exit(1);
  }

  const cases: EvalBenchmarkCase[] = JSON.parse(fs.readFileSync(datasetPath, 'utf8'));
  const pointer = JSON.parse(fs.readFileSync(championPointerPath, 'utf8'));
  const championPath = path.resolve(EVALS_DIR, pointer.championRunFile);
  const champion: EvalRunArtifact = JSON.parse(fs.readFileSync(championPath, 'utf8'));

  let challengerPath: string;
  if (challengerArg) {
    challengerPath = path.isAbsolute(challengerArg) ? challengerArg : path.resolve(process.cwd(), challengerArg);
  } else {
    const runsDir = path.resolve(EVALS_DIR, 'runs');
    const files = fs
      .readdirSync(runsDir)
      .filter((f) => f.endsWith('.json') && path.resolve(runsDir, f) !== championPath)
      .sort();
    if (files.length === 0) {
      console.log('No challenger run found yet; comparing champion against itself as sanity check:');
      challengerPath = championPath;
    } else {
      challengerPath = path.resolve(runsDir, files[files.length - 1]);
    }
  }

  const challenger: EvalRunArtifact = JSON.parse(fs.readFileSync(challengerPath, 'utf8'));
  const report = compareRuns(cases, champion, challenger);
  console.log(formatComparisonReport(report));
}

const isDirectRun = process.argv[1] && process.argv[1].includes('compare');
if (isDirectRun) {
  cliMain();
}
