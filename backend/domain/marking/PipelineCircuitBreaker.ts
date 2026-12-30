/**
 * Runtime Pipeline Circuit Breakers & Post-Run Health Telemetry
 *
 * Prevents runaway LLM bills and silent mark/annotation explosions even if a future
 * planner or scoping bug slips past unit tests:
 *   - Per-question chunk cap (reverts any single question expanding beyond MAX_CHUNKS_PER_QUESTION)
 *   - Global marking-call cap (reverts all chunking if total expanded tasks exceed budget)
 *   - Per-submission SecondPassVerifier cap (prevents verifier cascades on duplicate chunks)
 *   - Denominator sanity warning (flags duplicate-scoping blowups like 205m on an 80m paper)
 *   - End-of-run `[PIPELINE-HEALTH]` anomaly summary line
 */

import type { MarkingTask } from '../../types/index.js';

export const MAX_CHUNKS_PER_QUESTION = 6;
export const MAX_SECOND_PASS_CALLS_PER_SUBMISSION = 4;

export interface GuardExpandedTasksParams {
  parentTasks: MarkingTask[];
  expandedTasks: MarkingTask[];
  parentTasksByNumber: Map<string, MarkingTask>;
  expectedPaperTotalMarks?: number;
}

export interface GuardExpandedTasksResult {
  tasks: MarkingTask[];
  tripped: boolean;
  reasons: string[];
  warnings: string[];
}

export function guardExpandedMarkingTasks(params: GuardExpandedTasksParams): GuardExpandedTasksResult {
  const { parentTasks, expandedTasks, parentTasksByNumber, expectedPaperTotalMarks } = params;
  const reasons: string[] = [];
  const warnings: string[] = [];
  let tripped = false;

  // 1. Per-question chunk cap: revert any parent question that exploded past MAX_CHUNKS_PER_QUESTION
  const countsByParent = new Map<string, number>();
  for (const t of expandedTasks) {
    const parentKey = String((t as any)?._parentQuestionNumber || t.questionNumber);
    countsByParent.set(parentKey, (countsByParent.get(parentKey) || 0) + 1);
  }

  const revertedParents = new Set<string>();
  for (const [parentKey, count] of countsByParent.entries()) {
    if (count > MAX_CHUNKS_PER_QUESTION && parentTasksByNumber.has(parentKey)) {
      revertedParents.add(parentKey);
      tripped = true;
      const reason = `PER_QUESTION_CHUNK_CAP(Q${parentKey}: ${count}>${MAX_CHUNKS_PER_QUESTION})`;
      reasons.push(reason);
      console.warn(
        `🚨 [CIRCUIT-BREAKER] ${reason} — reverting Q${parentKey} back to 1 unchunked marking call.`
      );
    }
  }

  let tasks: MarkingTask[] = [];
  if (revertedParents.size > 0) {
    const emittedReverted = new Set<string>();
    for (const t of expandedTasks) {
      const parentKey = String((t as any)?._parentQuestionNumber || t.questionNumber);
      if (revertedParents.has(parentKey)) {
        if (!emittedReverted.has(parentKey)) {
          emittedReverted.add(parentKey);
          const original = parentTasksByNumber.get(parentKey);
          if (original) tasks.push(original);
          parentTasksByNumber.delete(parentKey);
        }
        continue;
      }
      tasks.push(t);
    }
  } else {
    tasks = [...expandedTasks];
  }

  // 2. Global marking-call cap: revert ALL chunking if total expanded tasks exceed budget
  const maxAllowed = Math.max(parentTasks.length * 2 + 4, 24);
  if (tasks.length > maxAllowed) {
    const reason = `GLOBAL_MARKING_CALL_CAP(${tasks.length}>${maxAllowed})`;
    reasons.push(reason);
    tripped = true;
    console.warn(
      `🚨 [CIRCUIT-BREAKER] ${reason} — reverting all questions back to unchunked marking calls (${parentTasks.length}).`
    );
    tasks = [...parentTasks];
    parentTasksByNumber.clear();
  }

  // 3. Denominator sanity warning (non-destructive)
  const plannedTotalMarks = parentTasks.reduce(
    (s, t) => s + Number(t.markingScheme?.totalMarks || 0),
    0
  );
  if (
    expectedPaperTotalMarks &&
    expectedPaperTotalMarks > 0 &&
    plannedTotalMarks > expectedPaperTotalMarks * 1.45
  ) {
    const warning = `DENOMINATOR_ANOMALY(${plannedTotalMarks}m vs expected ${expectedPaperTotalMarks}m)`;
    warnings.push(warning);
    console.warn(`🚨 [CIRCUIT-BREAKER] ${warning} — possible duplicate question scoping blowup.`);
  }

  return { tasks, tripped, reasons, warnings };
}

export interface EvaluatePipelineHealthParams {
  questionResults: Array<{
    questionNumber?: string | number;
    score?: { totalMarks?: number };
    annotations?: Array<{ pageIndex?: number }>;
  }>;
  totalPossibleScore?: number;
  expectedPaperTotalMarks?: number;
  leakedMarkSchemePageCount?: number;
  classificationFailedPages?: number[];
  budgetAuditReport?: { status?: 'OK' | 'MISMATCH'; paperTotal?: number | null; sumOfTasks?: number };
  usageSnapshot: {
    totalCostUsd: number;
    phases?: { marking?: { requestCount?: number; costUsd?: number } };
  };
}

export interface PipelineHealthReport {
  healthy: boolean;
  flags: string[];
  metrics: {
    totalCostUsd: number;
    markingCalls: number;
    totalMarksDenominator: number;
    maxAnnotationsPerPage: number;
    leakedMarkSchemePageCount: number;
    classificationFailedPageCount: number;
  };
  summaryLine: string;
}

export function evaluatePipelineHealth(params: EvaluatePipelineHealthParams): PipelineHealthReport {
  const {
    questionResults,
    totalPossibleScore,
    expectedPaperTotalMarks,
    leakedMarkSchemePageCount = 0,
    classificationFailedPages = [],
    budgetAuditReport,
    usageSnapshot,
  } = params;
  const classificationFailedPageCount = Array.isArray(classificationFailedPages)
    ? classificationFailedPages.length
    : 0;
  const totalCostUsd = Number(usageSnapshot?.totalCostUsd || 0);
  const markingCalls = Number(usageSnapshot?.phases?.marking?.requestCount || 0);
  const questionCount = Array.isArray(questionResults) ? questionResults.length : 0;
  const totalMarksDenominator = Number(
    totalPossibleScore ??
      (questionResults || []).reduce((s, q) => s + Number(q?.score?.totalMarks || 0), 0)
  );

  const annosByPage = new Map<number, number>();
  for (const q of questionResults || []) {
    if (!Array.isArray(q?.annotations)) continue;
    for (const a of q.annotations) {
      const pIdx = Number(a?.pageIndex ?? 0);
      annosByPage.set(pIdx, (annosByPage.get(pIdx) || 0) + 1);
    }
  }
  const maxAnnotationsPerPage =
    annosByPage.size > 0 ? Math.max(...Array.from(annosByPage.values())) : 0;

  const flags: string[] = [];
  if (totalCostUsd > 0.50) {
    flags.push('HIGH_COST');
  }
  if (markingCalls > Math.max(Math.ceil(questionCount * 1.8) + 3, 18)) {
    flags.push('EXCESSIVE_MARKING_CALLS');
  }
  if (
    expectedPaperTotalMarks &&
    expectedPaperTotalMarks > 0 &&
    totalMarksDenominator > expectedPaperTotalMarks * 1.45
  ) {
    flags.push('DENOMINATOR_ANOMALY');
  }
  if (maxAnnotationsPerPage > 40) {
    flags.push('ANNOTATION_FLOOD');
  }
  if (leakedMarkSchemePageCount > 0) {
    flags.push('LEAKED_MARK_SCHEME_IN_STUDENT_WORK');
  }
  if (classificationFailedPageCount > 0) {
    flags.push('CLASSIFICATION_FAILED');
  }
  if (budgetAuditReport?.status === 'MISMATCH') {
    flags.push('BUDGET_MISMATCH');
  }

  const healthy = flags.length === 0;
  const leakedPart = leakedMarkSchemePageCount > 0 ? ` | leakedMsPages=${leakedMarkSchemePageCount}` : '';
  const clsFailedPart = classificationFailedPageCount > 0 ? ` | clsFailedPages=${classificationFailedPageCount}` : '';
  const stats = `cost=$${totalCostUsd.toFixed(4)} | markingCalls=${markingCalls} | totalMarks=${totalMarksDenominator} | maxAnnosPerPage=${maxAnnotationsPerPage}${leakedPart}${clsFailedPart}`;
  const summaryLine = healthy
    ? `💚 [PIPELINE-HEALTH] OK | ${stats}`
    : `🚨 [PIPELINE-HEALTH] ANOMALY [${flags.join(', ')}] | ${stats}`;

  return {
    healthy,
    flags,
    metrics: {
      totalCostUsd,
      markingCalls,
      totalMarksDenominator,
      maxAnnotationsPerPage,
      leakedMarkSchemePageCount,
      classificationFailedPageCount,
    },
    summaryLine,
  };
}
