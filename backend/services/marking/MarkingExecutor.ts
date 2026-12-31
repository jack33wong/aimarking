import { MarkingInstructionService, normalizeMarkingScheme } from './MarkingInstructionService.js';
import { sendSseUpdate } from '../../utils/sseUtils.js';
import { MarkingTask, ModelType } from "../../types/index.js";
import type { QuestionResult } from '../../types/marking.js';
import UsageTracker from '../../utils/UsageTracker.js';

// Core Service Imports
import { MarkingTaskFactory } from './core/MarkingTaskFactory.js';
import { ZoneArchitect } from './core/ZoneArchitect.js';
import { MarkingZoneService } from './MarkingZoneService.js';
import { buildHandwritingOcrLinks, buildVisionHandwritingRisks } from './HandwritingQualityService.js';
import { CoordinateAuditLogger } from '../../utils/LoggerUtils.js';
import { AnnotationLinker } from './core/AnnotationLinker.js';
import { ScoreAuditor } from './core/ScoreAuditor.js';
import {
  resolveQuestionScoringMode,
  synthesizeHolisticRubricEvaluation
} from '../../domain/marking/ScoringContract.js';

// Utils
import { enrichAnnotationsWithPositions } from './AnnotationEnrichmentService.js';
import {
  sanitizeAiLineId,
  getQuestionSortValue,
  isGenericVisualDiagramMcq,
  extractStudentSelectedMcqLetter,
} from './MarkingHelpers.js';
import {
  combineQuestionAndPart,
  extractQuestionScopePrefix,
  getScopedBaseQuestionNumber,
  stripQuestionScopePrefix
} from '../../utils/TextNormalizationUtils.js';
import { resolveAnnotationSubQuestionLabel, parseAwardedMarkValue } from '../../domain/curriculum/index.js';
import { SecondPassVerifier } from './verification/SecondPassVerifier.js';
import { extractPrintedTotalMarksFromQuestionText } from './stages/PipelineQuotaHelpers.js';
import { sanitizeStudentInstructionText } from './MarkingPromptService.js';
import type { UserInstructionProfile } from './MarkingScopeUtils.js';

export interface StudentInstructionOpts {
  isMultiPaperDeferred?: boolean;
  markedFileName?: string;
  profile?: UserInstructionProfile | null;
}

/**
 * Sums explicit printed mark allocations (e.g. `(3)`, `[4 marks]`, `(2 marks)`) in question text,
 * ignoring `(Total for Question X = N marks)` banners so totals are never double-counted.
 */
export function extractPrintedMarksTotal(questionText: string): number {
  const raw = String(questionText || '').trim();
  if (!raw) return 0;

  let total = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (/\btotal\s+for\s+(?:question|section|paper)\b/i.test(line)) continue;

    // 1. Explicit [N mark(s)] / (N mark(s)) anywhere on the line
    let lineMatchedExplicit = false;
    for (const m of line.matchAll(/[\[(]\s*(\d{1,2})\s*marks?\s*[\])]/gi)) {
      const val = Number(m[1]);
      if (val >= 1 && val <= 30) {
        total += val;
        lineMatchedExplicit = true;
      }
    }
    if (lineMatchedExplicit) continue;

    // 2. Trailing parenthesized mark count at end of line, e.g. "... evolution. (4)"
    const trailing = line.match(/(?:^|\s)\((\d{1,2})\)\s*$/);
    if (trailing) {
      const val = Number(trailing[1]);
      if (val >= 1 && val <= 30) {
        total += val;
      }
    }
  }
  return total;
}

/**
 * Filters a (potentially whole-paper) `subQuestionMaxScores` map strictly to entries belonging
 * to `questionId` (either bare sub-part keys like `a`/`bi`/`(ii)`, matching scoped base keys, or
 * unscoped keys matching the unscoped base when `questionId` carries a scope prefix like `S2-4`).
 */
export function filterSubQuestionMaxScoresForQuestion(
  rawSubMaxScores: Record<string, number>,
  questionId: string | number
): Array<{ rawKey: string; key: string; maxVal: number }> {
  const normKey = (k: string | number) =>
    String(k || '').replace(/^q/i, '').replace(/[().\s]/g, '').toLowerCase();
  const qRaw = String(questionId || '').trim();
  const qPrefix = normKey(qRaw);
  const targetBase = normKey(getScopedBaseQuestionNumber(qRaw) || qRaw);
  const unscopedQ = stripQuestionScopePrefix(qRaw);
  const unscopedTargetBase = normKey(getScopedBaseQuestionNumber(unscopedQ) || unscopedQ);
  const withPrefix = (nk: string) =>
    qPrefix && nk && !nk.startsWith(qPrefix) ? `${qPrefix}${nk}` : nk;

  return Object.entries(rawSubMaxScores || {})
    .filter(([rawKey]) => {
      const cleanedRaw = String(rawKey || '').trim().replace(/^q/i, '').trim();
      if (!cleanedRaw) return false;
      const keyPrefix = extractQuestionScopePrefix(cleanedRaw);
      const isBareSubPart = !keyPrefix && /^[(\[]?[a-z]/i.test(cleanedRaw);
      if (isBareSubPart) return true;
      const keyScopedBase = normKey(getScopedBaseQuestionNumber(cleanedRaw));
      if (targetBase && keyScopedBase === targetBase) return true;
      if (!keyPrefix && unscopedTargetBase && keyScopedBase === unscopedTargetBase) return true;
      return false;
    })
    .map(([rawKey, rawVal]) => {
      const cleanedRaw = String(rawKey || '').trim();
      const unscopedNorm = normKey(stripQuestionScopePrefix(cleanedRaw));
      const fullNorm = normKey(cleanedRaw);
      const qScopePrefix = extractQuestionScopePrefix(qRaw);
      const keyScopePrefix = extractQuestionScopePrefix(cleanedRaw);
      const normalized =
        qScopePrefix && !keyScopePrefix && unscopedTargetBase && unscopedNorm.startsWith(unscopedTargetBase)
          ? `${normKey(qScopePrefix)}${unscopedNorm}`
          : withPrefix(fullNorm);
      return {
        rawKey: cleanedRaw,
        key: normalized,
        maxVal: Number(rawVal) || 0
      };
    })
    .filter(e => e.key && e.key !== qPrefix && e.maxVal > 0);
}

/**
 * Decides whether AI `schemeMismatchOverride` (`smo=true`) should relax a question's scheme clamp.
 * Under a locked user-uploaded scheme, ALWAYS respects the custom scheme unless `rawSmo` is
 * corroborated by printed marks that match the AI total and contradict the scheme total
 * (preserving commit 66089cb2 protection against accidental wrong-file uploads).
 */
export function resolveSchemeMismatchOverride(params: {
  isLockedUserUploadedScheme: boolean;
  rawSmo: boolean;
  printedMarksTotal: number;
  parsedTotalMarks: number;
  schemeTotalMarks: number;
}): { isSchemeMismatchOverride: boolean; hasVerifiedPrintedMismatch: boolean } {
  const { isLockedUserUploadedScheme, rawSmo, printedMarksTotal, parsedTotalMarks, schemeTotalMarks } = params;
  const hasVerifiedPrintedMismatch = Boolean(
    rawSmo &&
    isLockedUserUploadedScheme &&
    printedMarksTotal > 0 &&
    parsedTotalMarks > 0 &&
    printedMarksTotal === parsedTotalMarks &&
    schemeTotalMarks > 0 &&
    printedMarksTotal !== schemeTotalMarks
  );
  const isSchemeMismatchOverride =
    (!isLockedUserUploadedScheme && rawSmo) || hasVerifiedPrintedMismatch;
  return { isSchemeMismatchOverride, hasVerifiedPrintedMismatch };
}

/**
 * Excludes skipped/unattempted sub-questions from a question's denominator (and scoreText)
 * under scoped marking (`attempted_only`, page range, or question range) for BOTH
 * point-based and composite/LoR questions.
 */
export function applyScopedSubQuestionDenominatorReduction(params: {
  task: any;
  questionId: string | number;
  parsedScore: { awardedMarks: number; totalMarks: number; scoreText?: string };
  finalAnnotations: any[];
  skippedSubQuestionsInScopedMode: Set<string>;
  excludedSubQuestionsInScopedMode: Array<{ subQuestion: string; reason: string; maxMarks?: number }>;
  seenExcludedKeys: Set<string>;
  subQuestionRubrics?: Record<string, any>;
  reconciledRubricEval?: any;
  isLoRQuestion?: boolean;
}): {
  parsedScore: { awardedMarks: number; totalMarks: number; scoreText?: string };
  subQuestionRubrics?: Record<string, any>;
  reconciledRubricEval?: any;
} {
  const {
    task,
    questionId,
    parsedScore,
    finalAnnotations,
    skippedSubQuestionsInScopedMode,
    excludedSubQuestionsInScopedMode,
    seenExcludedKeys,
    reconciledRubricEval,
  } = params;
  const nextSubRubrics = params.subQuestionRubrics ? { ...params.subQuestionRubrics } : params.subQuestionRubrics;

  if (!(task as any)?.isScopedMarking || !task?.markingScheme) {
    return { parsedScore, subQuestionRubrics: nextSubRubrics, reconciledRubricEval };
  }

  const rawSubMaxScores: Record<string, number> =
    (task.markingScheme as any).subQuestionMaxScores ||
    (task.markingScheme as any).questionMarks?.subQuestionMaxScores ||
    {};
  const normKey = (k: string | number) =>
    String(k || '').replace(/^q/i, '').replace(/[().\s]/g, '').toLowerCase();
  const qPrefix = normKey(questionId);
  const withPrefix = (nk: string) =>
    qPrefix && nk && !nk.startsWith(qPrefix) ? `${qPrefix}${nk}` : nk;

  const allSubEntries = filterSubQuestionMaxScoresForQuestion(rawSubMaxScores, questionId);

  // Ignore container keys (e.g. "5a" when "5ai"/"5aii" are also present) to avoid double-counting
  const schemeSubEntries = allSubEntries.filter(
    e => !allSubEntries.some(other => other.key !== e.key && other.key.startsWith(e.key))
  );

  const effectiveSkippedSubQuestions = new Set<string>();
  skippedSubQuestionsInScopedMode.forEach(k => {
    const nk = withPrefix(normKey(k));
    if (nk && nk !== qPrefix) effectiveSkippedSubQuestions.add(nk);
  });

  if (schemeSubEntries.length > 0) {
    const markedSubQuestions = new Set<string>();
    let hasParentLevelAnnotation = false;
    (finalAnnotations || []).forEach((anno: any) => {
      const nk = withPrefix(normKey(anno.subQuestion || ''));
      if (!nk || nk === qPrefix) {
        hasParentLevelAnnotation = true;
      } else {
        markedSubQuestions.add(nk);
      }
    });

    const pageMapSubQuestions = new Set<string>();
    Object.keys(task.subQuestionPageMap || {}).forEach(k => {
      const nk = withPrefix(normKey(k));
      if (nk && nk !== qPrefix) pageMapSubQuestions.add(nk);
    });

    for (const entry of schemeSubEntries) {
      if (effectiveSkippedSubQuestions.has(entry.key)) continue;
      const isMarked =
        markedSubQuestions.has(entry.key) ||
        Array.from(markedSubQuestions).some(mk => mk.startsWith(entry.key));
      if (isMarked) continue;
      const excludedUpstream = pageMapSubQuestions.size > 0 && !pageMapSubQuestions.has(entry.key);
      const unannotatedSibling = !hasParentLevelAnnotation && markedSubQuestions.size > 0;
      if (excludedUpstream || unannotatedSibling) {
        effectiveSkippedSubQuestions.add(entry.key);
        if (!seenExcludedKeys.has(entry.key)) {
          seenExcludedKeys.add(entry.key);
          excludedSubQuestionsInScopedMode.push({
            subQuestion: entry.rawKey,
            reason: excludedUpstream ? 'Skipped / not detected in scope' : 'Not attempted',
            maxMarks: entry.maxVal
          });
        }
      }
    }
  }

  // Prune unattempted entries from subQuestionRubrics in scoped mode
  if (nextSubRubrics && typeof nextSubRubrics === 'object') {
    for (const [rk, rv] of Object.entries(nextSubRubrics)) {
      const nk = withPrefix(normKey(rk));
      const isSkippedKey = nk && effectiveSkippedSubQuestions.has(nk);
      const isMarkedUnattempted = Boolean(
        rv && typeof rv === 'object' &&
        (rv as any).isUnattempted === true &&
        Number((rv as any).awardedMarks || 0) === 0
      );
      if (isSkippedKey || isMarkedUnattempted) {
        if (nk && nk !== qPrefix) effectiveSkippedSubQuestions.add(nk);
        delete nextSubRubrics[rk];
      }
    }
  }

  if (effectiveSkippedSubQuestions.size > 0) {
    let deductedSkippedMarks = 0;
    let schemeFullSubSum = 0;
    const countedKeys = new Set<string>();
    const countedLabels: string[] = [];
    const entryByNormKey = new Map<string, { rawKey: string; key: string; maxVal: number }>();

    for (const entry of schemeSubEntries) {
      schemeFullSubSum += entry.maxVal;
      entryByNormKey.set(entry.key, entry);
      if (effectiveSkippedSubQuestions.has(entry.key) && !countedKeys.has(entry.key)) {
        countedKeys.add(entry.key);
        countedLabels.push(entry.rawKey);
        deductedSkippedMarks += entry.maxVal;
      }
    }

    // Account for separate SPaG max marks on included LoR sub-questions when scheme maxVal is content-only
    let extraIncludedSpagMax = 0;
    if (nextSubRubrics && typeof nextSubRubrics === 'object') {
      for (const [rk, rv] of Object.entries(nextSubRubrics)) {
        const nk = withPrefix(normKey(rk));
        if (!nk || countedKeys.has(nk)) continue;
        const spagMax = Number((rv as any)?.spag?.maxMarks || 0);
        const contentMax = Number((rv as any)?.maxMarks || 0);
        const schemeEntry = entryByNormKey.get(nk);
        if (spagMax > 0 && contentMax > 0 && schemeEntry && schemeEntry.maxVal === contentMax) {
          extraIncludedSpagMax += spagMax;
        }
      }
    }

    // Enrich excludedSubQuestionsInScopedMode with maxMarks where matched
    for (const ex of excludedSubQuestionsInScopedMode) {
      const nk = withPrefix(normKey(ex.subQuestion));
      const matchEntry = entryByNormKey.get(nk);
      if (matchEntry && !ex.maxMarks) {
        ex.maxMarks = matchEntry.maxVal;
      }
    }

    // Fallback for Generic-mode questions with incomplete subQuestionMaxScores (e.g. Q10 where 10ai+10aii
    // share (3) and 10b prints (2)): extract the skipped sub-question's printed mark budget from subQuestionTexts.
    const rawSubTexts: Record<string, string> = {
      ...((task.markingScheme as any)?.questionMarks?.subQuestionTexts || {}),
      ...((task.markingScheme as any)?.subQuestionTexts || {}),
    };
    const printedFallbackDeductedLabels: string[] = [];
    let printedFallbackDeductedMarks = 0;
    if (Object.keys(rawSubTexts).length > 0) {
      for (const skippedKey of effectiveSkippedSubQuestions) {
        if (countedKeys.has(skippedKey)) continue;
        for (const [rawTextKey, rawTextVal] of Object.entries(rawSubTexts)) {
          if (withPrefix(normKey(rawTextKey)) !== skippedKey) continue;
          const extractedMarks = extractPrintedMarksTotal(String(rawTextVal || ''));
          if (extractedMarks > 0 && extractedMarks < parsedScore.totalMarks) {
            countedKeys.add(skippedKey);
            countedLabels.push(rawTextKey);
            printedFallbackDeductedLabels.push(rawTextKey);
            printedFallbackDeductedMarks += extractedMarks;
            deductedSkippedMarks += extractedMarks;
            const existingEx = excludedSubQuestionsInScopedMode.find(
              ex => withPrefix(normKey(ex.subQuestion)) === skippedKey
            );
            if (existingEx) {
              existingEx.maxMarks = extractedMarks;
            } else if (!seenExcludedKeys.has(skippedKey)) {
              seenExcludedKeys.add(skippedKey);
              excludedSubQuestionsInScopedMode.push({
                subQuestion: rawTextKey,
                reason: 'Not attempted',
                maxMarks: extractedMarks,
              });
            }
          }
          break;
        }
      }
    }

    if (schemeSubEntries.length > 0 && schemeFullSubSum > 0) {
      const expectedIncludedTotal = schemeFullSubSum - deductedSkippedMarks + extraIncludedSpagMax;
      if (deductedSkippedMarks > 0 && expectedIncludedTotal > 0 && parsedScore.totalMarks > expectedIncludedTotal) {
        const adjustedTotal = Math.max(parsedScore.awardedMarks, expectedIncludedTotal);
        const actualDelta = parsedScore.totalMarks - adjustedTotal;
        console.log(
          `✂️ [SCOPED-DENOMINATOR] Q${questionId}: Excluded ${countedKeys.size} skipped/out-of-scope sub-question(s) [${countedLabels.join(', ')}] (-${actualDelta} marks). Adjusted denominator: ${parsedScore.awardedMarks}/${adjustedTotal} (was ${parsedScore.awardedMarks}/${parsedScore.totalMarks}).`
        );
        parsedScore.totalMarks = adjustedTotal;
        parsedScore.scoreText = `${parsedScore.awardedMarks}/${adjustedTotal}`;
        if (task.markingScheme) {
          (task.markingScheme as any).totalMarks = adjustedTotal;
          (task.markingScheme as any).parentQuestionMarks = adjustedTotal;
        }
        if (reconciledRubricEval && typeof reconciledRubricEval === 'object') {
          reconciledRubricEval.maxMarks = adjustedTotal;
        }
      }
    } else if (printedFallbackDeductedMarks > 0 && printedFallbackDeductedMarks < parsedScore.totalMarks) {
      const prevTotal = parsedScore.totalMarks;
      const adjustedTotal = Math.max(parsedScore.awardedMarks, prevTotal - printedFallbackDeductedMarks);
      console.log(
        `✂️ [SCOPED-DENOMINATOR] Q${questionId}: Excluded ${printedFallbackDeductedLabels.length} skipped/out-of-scope sub-question(s) [${printedFallbackDeductedLabels.join(', ')}] (-${printedFallbackDeductedMarks} marks, via printed sub-question text). Adjusted denominator: ${parsedScore.awardedMarks}/${adjustedTotal} (was ${parsedScore.awardedMarks}/${prevTotal}).`
      );
      parsedScore.totalMarks = adjustedTotal;
      parsedScore.scoreText = `${parsedScore.awardedMarks}/${adjustedTotal}`;
      if (task.markingScheme) {
        (task.markingScheme as any).totalMarks = adjustedTotal;
        (task.markingScheme as any).parentQuestionMarks = adjustedTotal;
      }
      if (reconciledRubricEval && typeof reconciledRubricEval === 'object') {
        reconciledRubricEval.maxMarks = adjustedTotal;
      }
    }
  }

  return { parsedScore, subQuestionRubrics: nextSubRubrics, reconciledRubricEval };
}

/**
 * Reconciles point-based annotations after `SecondPassVerifier` adjusts `awardedMarks`
 * so the rendered ticks on the page stay consistent with the verified score.
 */
export function reconcileAnnotationsWithVerifiedScore(
  finalAnnotations: any[],
  preCapAnnotations: any[],
  verifiedAwardedMarks: number
): any[] {
  const target = Math.max(0, Number(verifiedAwardedMarks) || 0);
  const result = Array.isArray(finalAnnotations) ? [...finalAnnotations] : [];
  const candidates = Array.isArray(preCapAnnotations) ? preCapAnnotations : [];

  const tickValue = (a: any): number => {
    if (!a || a.action !== 'tick' || a.isUnattempted) return 0;
    const v = Number(parseAwardedMarkValue(a.text || '0', a.action));
    return Number.isFinite(v) && v > 0 ? v : 0;
  };
  const annoKey = (a: any): string =>
    a?.id
      ? `id:${a.id}`
      : `pos:${String(a?.line_id || a?.step_id || '')}|${String(a?.subQuestion || '')}|${String(a?.reasoning || '')}`;

  const existingKeys = new Set(result.map(annoKey));
  let currentTickSum = result.reduce((sum, a) => sum + tickValue(a), 0);

  if (target > currentTickSum) {
    for (const cand of candidates) {
      if (currentTickSum >= target) break;
      const val = tickValue(cand);
      if (val <= 0) continue;
      const key = annoKey(cand);
      if (existingKeys.has(key)) continue;
      if (currentTickSum + val <= target) {
        result.push(cand);
        existingKeys.add(key);
        currentTickSum += val;
      }
    }
  } else if (target < currentTickSum) {
    for (let i = result.length - 1; i >= 0 && currentTickSum > target; i--) {
      const val = tickValue(result[i]);
      if (val <= 0) continue;
      result.splice(i, 1);
      currentTickSum -= val;
    }
  }

  return result;
}

/**
 * Detects blatant prompt-anchoring anomalies in a single question's marking output:
 * 1) False "not solved" / "unattempted" verdict (0 marks) on a visibly attempted answer or drawing.
 * 2) MCQ self-contradiction where a 0-mark cross cites the exact same option letter + keyword
 *    written by the student without naming a different correct option.
 */
export function detectPromptAnchoringAnomaly(
  markingResult: any,
  task: any,
  stepsDataForMapping: any[] = []
): string | null {
  if (!markingResult) return null;

  const annotations: any[] = Array.isArray(markingResult.annotations) ? markingResult.annotations : [];
  const awardedMarks = Number(markingResult?.studentScore?.awardedMarks ?? -1);
  const notSolvedRe = /\b(?:not\s+solved|unattempted|no\s+attempt|left\s+blank|not\s+attempted)\b/i;

  // Check 1: False "not solved" verdict on visibly attempted work or [DRAWING]
  if (awardedMarks === 0) {
    const claimsNotSolved =
      notSolvedRe.test(String(markingResult.overallFeedback || markingResult.overallPerformanceSummary || '')) ||
      annotations.some((a: any) => notSolvedRe.test(String(a?.reasoning || '')));
    if (claimsNotSolved) {
      const hasDrawingStep = (stepsDataForMapping || []).some((s: any) => {
        const text = String(s?.text || s?.content || '');
        const lineId = String(s?.line_id || s?.lineId || s?.id || '');
        return text.includes('[DRAWING]') || /visual_drawing_/i.test(lineId);
      });
      const cleanedWork = String(task?.classificationStudentWork || '')
        .replace(/^Student's Work:\s*/i, '')
        .replace(/\[SUB-QUESTION[^\]]*\]/gi, '')
        .replace(/\[ID:[^\]]+\]/gi, '')
        .replace(/\s+/g, '')
        .trim();
      if (hasDrawingStep || cleanedWork.length >= 30) {
        return 'False "not solved" verdict on visibly attempted work/diagram';
      }
    }
  }

  // Check 2: MCQ self-contradiction (student answer matches the option letter + term cited as correct)
  const findStepByLine = (lineId: string): any | null => {
    const cleanTarget = String(lineId || '').trim();
    if (!cleanTarget) return null;
    const suffixTarget = cleanTarget.replace(/^p\d+_/i, '');
    return (
      (stepsDataForMapping || []).find((s: any) => {
        const sid = String(s?.line_id || s?.lineId || s?.id || '').trim();
        return sid === cleanTarget || (suffixTarget && sid.replace(/^p\d+_/i, '') === suffixTarget);
      }) || null
    );
  };

  for (const a of annotations) {
    const isZeroCross = a?.action === 'cross' || String(a?.text ?? '').trim() === '0';
    if (!isZeroCross) continue;
    const reasoning = String(a?.reasoning || '').trim();
    if (!reasoning) continue;
    const step = findStepByLine(String(a?.line_id || a?.lineId || ''));
    const stepText = String(step?.text || step?.content || a?.student_text || '').trim();
    const mcqMatch = stepText.match(/^([A-E])\s*[\)\.\:]\s*([A-Za-z][A-Za-z0-9\s\-]{2,})$/i);
    if (!mcqMatch) continue;

    const studentLetter = mcqMatch[1].toUpperCase();
    const normTerm = mcqMatch[2]
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
    if (normTerm.length < 3) continue;

    const normReasoning = reasoning
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
    const letterInReasoning = new RegExp(`(?:^|[^a-z0-9])${studentLetter.toLowerCase()}(?:[^a-z0-9]|$)`, 'i').test(reasoning);
    const termInReasoning = normReasoning.includes(normTerm);

    const diffLetterMatch = reasoning.match(
      /\b(?:correct(?:\s+answer)?|should\s+be|answer\s+is)\s*(?:[:\-]|is)?\s*\(?([A-E])\)?(?:\b|[\)\.,:])/i
    );
    const namesDifferentCorrectLetter = Boolean(
      diffLetterMatch && diffLetterMatch[1].toUpperCase() !== studentLetter
    );

    if (letterInReasoning && termInReasoning && !namesDifferentCorrectLetter) {
      return `MCQ self-contradiction: student answer (${studentLetter}: ${mcqMatch[2].trim()}) matches cited answer`;
    }
  }

  return null;
}

/**
 * Returns `true` when an apparently OCR-blank task must NOT be short-circuited at $0.00
 * as `Not attempted`, because:
 *  - The user explicitly requested a targeted remark on this question (`isTargetedUserRemark`), OR
 *  - It is a low-mark visual-selection MCQ / tick-box / cross-box question (`<= 2m`), where
 *    Google Vision OCR routinely misses a small pen/pencil `X` inside a printed `☒` box.
 * Normal blank text/essay questions still return `false` so $0.00 short-circuit savings remain intact.
 */
export function shouldBypassUnattemptedShortCircuitForVisualTask(task: any): boolean {
  if (!task || typeof task !== 'object') return false;
  if (task.isTargetedUserRemark === true) return true;
  if (task.hasClassificationFailure === true) return true;
  if (task.hasUnexplainedPreFlightHandwriting === true) return true;

  const qText = String(task.questionText || '');
  const subText = Object.values(task.markingScheme?.subQuestionTexts || {})
    .filter(Boolean)
    .join(' ');
  const combinedText = `${qText} ${subText}`;

  const declaredMarks = Number(
    task.markingScheme?.totalMarks ||
      task.markingScheme?.parentQuestionMarks ||
      extractPrintedTotalMarksFromQuestionText(qText) ||
      0
  );
  if (declaredMarks > 2) return false;

  const schemeAnswer = String(
    task.markingScheme?.questionMarks?.answer || task.markingScheme?.answer || ''
  ).trim();
  const markEntries: any[] = [
    ...(Array.isArray(task.markingScheme?.marks) ? task.markingScheme.marks : []),
    ...(Array.isArray(task.markingScheme?.questionMarks?.marks) ? task.markingScheme.questionMarks.marks : []),
    ...Object.values(task.markingScheme?.questionMarks?.subQuestionMarks || {}).flat(),
  ];

  const hasMcqOrCheckboxCue =
    /\b(?:which\s+(?:one\s+)?of\s+the\s+following|choose\s+(?:one|two|the\s+correct)|tick\s+(?:one|two|the)\s+box|mark\s+a\s+cross\s+in\s+the\s+box|cross\s+in\s+(?:a|the)\s+box|shade\s+(?:one|the)\s+(?:circle|lozenge|oval|box)|circle\s+the\s+(?:correct|letter))\b/i.test(
      combinedText
    ) ||
    /(?:^|[\s(])A\s*[:.)][\s\S]{1,220}\bB\s*[:.)][\s\S]{1,220}\bC\s*[:.)][\s\S]{1,220}\bD\s*[:.)]/i.test(
      combinedText
    ) ||
    /^[A-H]$/i.test(schemeAnswer) ||
    markEntries.some((m: any) =>
      /\b(?:only\s+correct\s+answer\s+is|correct\s+(?:answer|option|choice)\s+is)\s+[*_]*[A-H][*_]*\b/i.test(
        `${m?.answer || ''} ${m?.comments || ''}`
      )
    );

  return hasMcqOrCheckboxCue;
}

export async function executeMarkingForQuestion(
  task: MarkingTask,
  res: any,
  submissionId: string,
  model: ModelType = 'auto',
  allPagesOcrData?: any[],
  tracker?: UsageTracker,
  customText?: string,
  precomputedRawAiResponse?: string,
  studentInstructionOpts?: StudentInstructionOpts
): Promise<QuestionResult> {

  const questionId = task.questionNumber;
  const { createProgressData } = await import('../../utils/sseUtils.js');
  const MULTI_IMAGE_STEPS = ["Input Validation", "Standardization", "Preprocessing", "OCR & Classification", "Question Detection", "Segmentation", "Marking", "Output Generation"];

  sendSseUpdate(res, createProgressData(6, `Marking Question ${questionId}...`, MULTI_IMAGE_STEPS));

  try {
    let stepsDataForMapping: any[] = [];

    // --- 1. DATA MAPPING (TYPE-SANITIZED) ---
    if (task.aiSegmentationResults && task.aiSegmentationResults.length > 0) {
      stepsDataForMapping = task.aiSegmentationResults.map((result, stepIndex) => {
        let bbox: [number, number, number, number] = [0, 0, 0, 0];

        // BBox Recovery
        const rawSource = (result as any).bbox || (result as any).position || (result as any).p || (result as any).lineData?.coordinates || (result as any).lineData?.box || (result as any).lineData?.region;
        if (rawSource) {
          if (Array.isArray(rawSource) && rawSource.length === 4) {
            bbox = rawSource as [number, number, number, number];
          } else if (typeof rawSource.x === 'number') {
            bbox = [rawSource.x, rawSource.y, rawSource.width, rawSource.height];
          }
        } else {
          // Fallback BBox
          let matchingBlock = task.mathBlocks.find(block => block.globalBlockId === result.blockId);
          if (!matchingBlock && result.content && result.content.length > 2) {
            const cleanTarget = result.content.replace(/\s/g, '').toLowerCase();
            matchingBlock = task.mathBlocks.find(block => {
              const raw = block.mathpixLatex || (block as any).googleVisionText || '';
              const cleanRaw = raw.replace(/\s/g, '').toLowerCase();
              return cleanRaw.includes(cleanTarget) || cleanTarget.includes(cleanRaw);
            });
          }
          if (matchingBlock && matchingBlock.coordinates) {
            bbox = [matchingBlock.coordinates.x, matchingBlock.coordinates.y, matchingBlock.coordinates.width, matchingBlock.coordinates.height];
          }
        }

        // ---------------------------------------------------------
        // 🛡️ PAGE MAPPING (STRICT TYPE SAFETY)
        // ---------------------------------------------------------
        const aiPageNum = Number((result as any).pageIndex ?? 0);
        const sourcePagesNum = (task.sourcePages || []).map(p => Number(p));
        let globalPage = aiPageNum;

        // 1. TRUST-FIRST MAPPING: Extract physical page from Global ID prefix
        const idToCheck = (result as any).line_id || (result as any).id || (result as any).lineId;
        if (idToCheck && typeof idToCheck === 'string' && idToCheck.match(/^p(\d+)_/)) {
          const match = idToCheck.match(/^p(\d+)_/);
          if (match) globalPage = parseInt(match[1], 10);
        }
        // 2. FALLBACK: If ID isn't fixed yet but pageIndex is in sourcePages, trust it.
        else if (sourcePagesNum.includes(aiPageNum)) {
          globalPage = aiPageNum;
        }

        const finalId = (result as any).line_id || (result as any).lineId || (result as any).id || (result as any).sequentialId || `p${globalPage}_q${questionId}_line_${stepIndex + 1}`;

        if (globalPage !== aiPageNum) {
          console.log(` 🕵️ [STEP-PAGE-FIX] Step "${finalId}" re-mapped P${aiPageNum} -> P${globalPage}`);
        }

        return {
          line_id: finalId,
          relative_line_id: (result as any).relative_line_id,
          pageIndex: globalPage,
          globalBlockId: result.blockId || finalId,
          text: result.content,
          lineId: finalId,
          cleanedText: (result.content || '').trim(),
          bbox: bbox,
          ocrSource: result.source || 'classification',
          isHandwritten: true,
          unit: (result as any).unit || ((result as any).source === 'classification' ? 'percentage' : 'pixels'),
          subQuestionLabel: (result as any).subQuestionLabel
        };
      }).filter(step => {
        if (step.text.includes('[VISUAL WORKSPACE]') || step.text.includes('[DRAWING]')) return true;
        if (step.line_id && step.text && step.text.trim().length > 0) return true;
        return !(step.bbox[0] === 0 && step.bbox[1] === 0 && step.bbox[2] === 0 && step.bbox[3] === 0);
      });

      // OCR Steps Mapping (Same Strict Logic)
      const ocrSteps = task.mathBlocks.filter(b => b.isHandwritten !== false).map((b, i) => {
        const rawPage = Number((b as any).pageIndex ?? 0);
        const sourcePagesNum = (task.sourcePages || []).map(p => Number(p));
        let gPage = rawPage;

        if (sourcePagesNum.includes(rawPage)) {
          gPage = rawPage;
        } else if (sourcePagesNum.length > 0) {
          if (rawPage < sourcePagesNum.length) {
            gPage = sourcePagesNum[rawPage];
          } else {
            gPage = sourcePagesNum[sourcePagesNum.length - 1];
          }
        }

        const bId = (b as any).id || (b as any).globalBlockId || `p${gPage}_ocr_GEN_${i}`;
        return {
          line_id: bId,
          pageIndex: gPage,
          globalBlockId: (b as any).globalBlockId,
          text: (b as any).text || (b as any).mathpixLatex || '',
          cleanedText: (b as any).text || (b as any).mathpixLatex || '',
          bbox: b.coordinates ? [b.coordinates.x, b.coordinates.y, b.coordinates.width, b.coordinates.height] : [0, 0, 0, 0],
          ocrSource: (b as any).ocrSource,
          isHandwritten: b.isHandwritten,
          unit: 'pixels',
          hasLineData: (b as any).hasLineData,
          isSplitBlock: (b as any).isSplitBlock
        };
      });
      stepsDataForMapping = [...stepsDataForMapping, ...ocrSteps as any];

    } else {
      stepsDataForMapping = task.mathBlocks.map((b, i) => {
        const rawPage = Number((b as any).pageIndex ?? 0);
        const sourcePagesNum = (task.sourcePages || []).map(p => Number(p));
        let gPage = rawPage;
        if (sourcePagesNum.includes(rawPage)) gPage = rawPage;
        else if (sourcePagesNum.length > 0) {
          if (rawPage < sourcePagesNum.length) gPage = sourcePagesNum[rawPage];
          else gPage = sourcePagesNum[sourcePagesNum.length - 1];
        }
        return {
          line_id: `p${gPage}_q${questionId}_line_${i}`, pageIndex: gPage, globalBlockId: (b as any).globalBlockId, text: (b as any).text || (b as any).mathpixLatex || '', cleanedText: (b as any).mathpixLatex || '', bbox: b.coordinates ? [b.coordinates.x, b.coordinates.y, b.coordinates.width, b.coordinates.height] : [0, 0, 0, 0], ocrSource: (b as any).ocrSource, isHandwritten: b.isHandwritten, unit: 'pixels',
          hasLineData: (b as any).hasLineData,
          isSplitBlock: (b as any).isSplitBlock
        };
      }) as any;
    }

    // Generate Prompt
    let ocrTextForPrompt = task.classificationStudentWork || "Student's Work:\n";
    if (ocrTextForPrompt.includes('MANUAL_REVIEW_REQUIRED_TOO_DENSE')) {
      throw new Error("MANUAL_REVIEW_REQUIRED_TOO_DENSE: The student's work or table layout is too dense for auto-marking.");
    }
    if (ocrTextForPrompt.length < 15 && task.aiSegmentationResults?.length > 0) {
      task.aiSegmentationResults.forEach((result, index) => {
        const clean = result.content.replace(/\s+/g, ' ').trim();
        if (clean && clean !== '--') {
          // [TRUTH-FIRST]: Only use the physical ID or the sequential ID.
          const id = (result as any).id || (result as any).lineId || (result as any).sequentialId || `${index + 1}`;
          const idTag = `[ID: ${id}] `;
          ocrTextForPrompt += `${idTag}${clean}\n`;
        }
      });
    }

    // --- 2. ZONE ARCHITECTURE ---
    const semanticZones = task.semanticZones || ZoneArchitect.detectAndRefineZones(task, task.pageDimensions as any);
    MarkingZoneService.backfillInjectedZones(semanticZones, stepsDataForMapping, task.pageDimensions as any);
    const allLabels = Object.keys(semanticZones);

    // --- 2.5 SHORT-CIRCUIT COMPLETELY UNATTEMPTED QUESTIONS TO 0/max ---
    // If a question has zero student work (no handwritten lines, no drawings, no handwritten OCR blocks)
    // and we know its authoritative totalMarks from the DB mark scheme (or printed mark total),
    // short-circuit to 0/max with neutral "Not attempted" pill(s) instead of calling the LLM or stamping red crosses.
    const hasClassificationWork = (task.aiSegmentationResults || []).some(r => {
      const content = (r.content || '').trim();
      return content.length > 0 && content !== '--';
    });
    // Zone-aware handwritten OCR check: on shared pages (e.g. Q12 + blank Q13 on the same page),
    // only count handwritten OCR blocks that actually fall inside THIS question's own semantic zone(s).
    const qIdStr = String(questionId).trim();
    const qKeyRegex = new RegExp(`^${qIdStr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[a-z.(])`, 'i');
    const questionZonesFlat = Object.entries(semanticZones || {})
      .filter(([key]) => qKeyRegex.test(String(key).trim()))
      .flatMap(([, list]) => (Array.isArray(list) ? list : []))
      .filter(Boolean);
    const hasHandwrittenOcr = (task.mathBlocks || []).some(b => {
      if (b.isHandwritten !== true) return false;
      const txt = ((b as any).text || (b as any).mathpixLatex || '').trim();
      if (txt.length === 0) return false;
      const bPage = Number((b as any).pageIndex ?? task.sourcePages?.[0] ?? 0);
      // Ignore printed exam footer/barcode/QT tokens occasionally flagged as handwritten on blank prompt pages
      // (e.g. "[QT Q14]", "P 72 1 4", "A 020 2 8", or standalone page number matching PDF pageIndex + 1).
      const isFooterOrBarcodeNoise =
        /^\[QT\b|^P\s*\d{2,}|^[A-Z]\s*0\d/i.test(txt) ||
        (/^\d{1,2}$/.test(txt) && Number(txt) === bPage + 1);
      if (isFooterOrBarcodeNoise) return false;
      if (questionZonesFlat.length === 0) return true;
      const bY = b.coordinates?.y ?? (Array.isArray((b as any).bbox) ? (b as any).bbox[1] : undefined);
      if (bY === undefined) return true;
      return questionZonesFlat.some((z: any) =>
        (z.pageIndex === undefined || Number(z.pageIndex) === bPage) &&
        typeof z.startY === 'number' && typeof z.endY === 'number' &&
        bY >= z.startY - 15 && bY <= z.endY + 15
      );
    });
    const hasCleanedWorkText = (task.classificationStudentWork || '')
      .replace(/^Student's Work:\s*/i, '')
      .replace(/\[SUB-QUESTION[^\]]*\]/gi, '')
      .trim().length > 0;
    const isTaskCompletelyUnattempted = !hasClassificationWork && !hasHandwrittenOcr && !hasCleanedWorkText;

    const subScoresSum = Object.entries(task.markingScheme?.subQuestionMaxScores || {})
      .filter(([k]) => k !== qIdStr && k.startsWith(qIdStr))
      .reduce((sum, [, v]) => sum + (Number(v) || 0), 0);
    const metaSubScoresSum =
      subScoresSum === 0 && Array.isArray(task.subQuestionMetadata?.subQuestions)
        ? task.subQuestionMetadata!.subQuestions.reduce((sum: number, sq: any) => {
            const m = extractPrintedTotalMarksFromQuestionText(sq?.text);
            return sum + (m > 0 ? m : 0);
          }, 0)
        : 0;
    const schemeTotalMarks =
      Number(task.markingScheme?.totalMarks || 0) ||
      subScoresSum ||
      metaSubScoresSum ||
      extractPrintedTotalMarksFromQuestionText(task.questionText);
    const bypassShortCircuitForVisualOrRemark = shouldBypassUnattemptedShortCircuitForVisualTask(task);
    if (isTaskCompletelyUnattempted && !bypassShortCircuitForVisualOrRemark && (schemeTotalMarks > 0 || task.markingScheme?.isGeneric)) {
      const safeTotal = Math.max(0, Number(schemeTotalMarks || 0));
      console.log(
        `⚪ [UNATTEMPTED-SHORTCIRCUIT] Q${questionId}: Zero student work detected (${safeTotal > 0 ? `0/${safeTotal}` : 'generic-unmarked'}). Short-circuiting with $0.00 LLM cost.`
      );
      return buildUnattemptedQuestionResult(task, semanticZones, safeTotal);
    }

    // --- 3. AI EXECUTION ---
    // [FIXED] OCR Mapping (Same Logic)
    const rawOcrBlocks = task.mathBlocks.map((block, idx) => {
      const rawPage = Number((block as any).pageIndex ?? 0);
      const sourcePagesNum = (task.sourcePages || []).map(p => Number(p));
      let globalPage = rawPage;

      if (sourcePagesNum.includes(rawPage)) {
        globalPage = rawPage;
      } else if (sourcePagesNum.length > 0) {
        if (rawPage < sourcePagesNum.length) {
          globalPage = sourcePagesNum[rawPage];
        } else {
          globalPage = sourcePagesNum[sourcePagesNum.length - 1];
        }
      }

      // [TRUTH-FIRST]: Prioritize globalBlockId (Physical) over others.
      const id = (block as any).globalBlockId || (block as any).id || `p${globalPage}_ocr_${idx}`;
      const text = block.text || (block as any).mathpixLatex || (block as any).latex || (block as any).content || "";
      const bbox = block.coordinates ? [block.coordinates.x, block.coordinates.y, block.coordinates.width, block.coordinates.height] : (block as any).bbox;

      return { ...block, id: id, pageIndex: globalPage, text: text, bbox: bbox };
    });

    const rawOcrText = rawOcrBlocks.map(b => `[${b.id}]: "${b.text}"`).join('\n');
    sendSseUpdate(res, createProgressData(6, `Generating annotations for Question ${questionId}...`, MULTI_IMAGE_STEPS));

    // 🛑 AGGRESSIVE SANITIZER: Nuke stale IDs and tags from the Question Text
    let sanitizedQuestionText = task.markingScheme?.databaseQuestionText || task.questionText || '';
    if (sanitizedQuestionText) {
        sanitizedQuestionText = sanitizedQuestionText
            .replace(/\[ID:\s*[^\]]+\]\s*/g, '')
            .replace(/\[SUB-QUESTION[^\]]+\]\s*/g, '');
    }

    const referenceStimulusImages: string[] = Array.isArray((task as any).referenceStimulusImages)
      ? (task as any).referenceStimulusImages.filter((img: any) => typeof img === 'string' && img.trim().length > 0).slice(0, 2)
      : [];
    const baseTaskImages = Array.isArray(task.images) && task.images.length > 0
      ? task.images
      : (task.imageData ? [task.imageData] : []);
    const imagesWithStimulus = referenceStimulusImages.length > 0
      ? [...baseTaskImages, ...referenceStimulusImages]
      : task.images;

    const markingInputs: any = {
      imageData: task.imageData || '', images: imagesWithStimulus, model: model,
      ...(referenceStimulusImages.length > 0 ? { referenceStimulusImageCount: referenceStimulusImages.length } : {}),
      processedImage: { ocrText: rawOcrText, cleanDataForMarking: { steps: stepsDataForMapping }, rawOcrBlocks: rawOcrBlocks, classificationStudentWork: ocrTextForPrompt } as any,
      questionDetection: task.markingScheme, questionText: sanitizedQuestionText, questionNumber: String(questionId),
      sourceImageIndices: task.sourcePages, subQuestionPageMap: task.subQuestionPageMap, tracker: tracker,
      customText,
      ...(studentInstructionOpts ? { studentInstructionOpts } : {}),
      ...(precomputedRawAiResponse ? { precomputedRawAiResponse } : {})
    };

    let markingResult: any;
    if (precomputedRawAiResponse) {
      try {
        markingResult = await MarkingInstructionService.executeMarking(markingInputs);
      } catch (precompErr) {
        console.warn(
          `⚠️ [MCQ-BATCH FALLBACK] Q${questionId} precomputed payload failed validation; falling back to single-question marking:`,
          precompErr instanceof Error ? precompErr.message : String(precompErr)
        );
        delete markingInputs.precomputedRawAiResponse;
        markingResult = await MarkingInstructionService.executeMarking(markingInputs);
      }
    } else {
      markingResult = await MarkingInstructionService.executeMarking(markingInputs);
    }

    // Post-marking prompt-anchoring sanity retry (false "not solved" or MCQ self-contradiction)
    // Preserve legitimate non-score user instructions (strictness, language, focus, ignoring teacher ink)
    const anomaly = detectPromptAnchoringAnomaly(markingResult, task, stepsDataForMapping);
    if (anomaly && ((customText && customText.trim().length > 0) || Boolean(precomputedRawAiResponse))) {
      const sanitized = sanitizeStudentInstructionText(customText || '', studentInstructionOpts);
      const hasStructuredInstruction = Boolean(
        studentInstructionOpts?.profile?.responseLanguage ||
        studentInstructionOpts?.profile?.strictness ||
        studentInstructionOpts?.profile?.ignoreTeacherMarkings ||
        studentInstructionOpts?.profile?.detailLevel ||
        studentInstructionOpts?.profile?.customRubricText ||
        (studentInstructionOpts?.profile?.focusAreas && studentInstructionOpts.profile.focusAreas.length > 0)
      );
      const keepInstruction = sanitized.strippedScoreSheet
        ? sanitized.sanitizedText
        : (hasStructuredInstruction ? sanitized.sanitizedText : '');
      console.warn(`🛡️ [MARKING-SANITY-RETRY] Q${questionId}: ${anomaly} — retrying solo (${keepInstruction ? 'preserving non-score user instructions' : 'stripping anchoring text'}).`);
      try {
        const retryInputs = {
          ...markingInputs,
          customText: keepInstruction
        };
        delete retryInputs.precomputedRawAiResponse;
        if (!keepInstruction) {
          delete retryInputs.studentInstructionOpts;
        }
        const retriedResult = await MarkingInstructionService.executeMarking(retryInputs);
        if (retriedResult && retriedResult.annotations && retriedResult.studentScore) {
          markingResult = retriedResult;
        }
      } catch (retryErr) {
        console.warn(
          `⚠️ [MARKING-SANITY-RETRY] Q${questionId} retry failed; keeping original result:`,
          retryErr instanceof Error ? retryErr.message : String(retryErr)
        );
      }
    }

    // 🕵️ [DEBUG-ID-SYNC]: Inspect IDs for Q23
    if (String(questionId).includes("23")) {
      console.log(`🕵️ [DEBUG-ID-SYNC] Q23 Prompt Raw Annotations:`, JSON.stringify(markingResult.annotations.map((a: any) => ({ t: a.text, l: a.line_id, o: a.linked_ocr_id, p: a.pageIndex })), null, 2));
      const sampleBlock17 = rawOcrBlocks.find(b => b.id?.includes('ocr_17'));
      if (sampleBlock17) {
        console.log(`🕵️ [DEBUG-ID-SYNC] Q23 OCR Block 17 Raw:`, JSON.stringify(sampleBlock17));
      }
    }

    if (!markingResult || !markingResult.annotations || !markingResult.studentScore) {
      throw new Error(`MarkingInstructionService returned invalid data for Q${questionId}`);
    }

    // ========================= 🛡️ CLEAN OUTPUT =========================
    // Translation is no longer needed because IDs are Global-by-Design.
    if (markingResult.annotations) {
      const qNumStr = String(questionId);
      markingResult.annotations.forEach((anno: any) => {
        // Safe mapping of sub-question labels (Maintenance)
        // 🛡️ [LABEL-HARMONY]: Preserve the full sub-question label (e.g. "3a", "1.1")
        // We ensure canonical question.part format without leading zeroes or duplicated base prefixes.
        if (anno.subQuestion) {
          const rawSub = String(anno.subQuestion).trim().replace(/^0+(?=\d)/, '');
          anno.subQuestion = resolveAnnotationSubQuestionLabel(qNumStr, rawSub, {
            subQuestionMaxScores: (task.markingScheme as any)?.subQuestionMaxScores,
            subQuestionMarks: (task.markingScheme as any)?.subQuestionMarks,
            subQuestionTexts: (task.markingScheme as any)?.subQuestionTexts,
            subQuestionNumbers: (task.markingScheme as any)?.subQuestionNumbers,
            subQuestionPageMap: task.subQuestionPageMap,
          });
        }

        // Sync pageIndex from the Global ID (Ground Truth)
        // [TRUTH-FIRST]: Check all possible ID fields for the physical page prefix p{N}_
        const probeIds = [anno.line_id, (anno as any).id, (anno as any).linked_ocr_id, (anno as any).lineId];
        for (const probeId of probeIds) {
          if (typeof probeId === 'string' && probeId.match(/^p(\d+)_/)) {
            const match = probeId.match(/^p(\d+)_/);
            if (match) {
              const extractedPageIndex = parseInt(match[1], 10);

              // 🛑 DO NOT DOUBLE-TRANSLATE: If restorePhysicalTruth already converted IDs to physical page numbers
              // (anno.isPhysicalPage === true), extractedPageIndex IS ALREADY the physical page index!
              if (anno.isPhysicalPage) {
                anno.pageIndex = extractedPageIndex;
              } else {
                anno.pageIndex = (task.sourcePages && task.sourcePages[extractedPageIndex] !== undefined)
                                 ? Number(task.sourcePages[extractedPageIndex])
                                 : extractedPageIndex;
                anno.isPhysicalPage = true;
              }
              break;
            }
          }
        }
      });
    }

    // Detect if this task lives on a separate handwritten answer sheet (where donated questionText is NOT physically printed on the page)
    const isSeparateAnswerSheetTask = Boolean((task as any).isSeparateAnswerSheet);

    // If on a separate handwritten answer sheet, strip false-positive [PRINTED_INSTRUCTION ...] tags
    // that SpatialShield added to student-written question numbers (e.g. "1. e^5", "2. 0.75", "10a. 24,000")
    if (isSeparateAnswerSheetTask) {
      const stripPrintedTag = (str?: string) =>
        typeof str === 'string' ? str.replace(/\s*\[PRINTED_INSTRUCTION[^\]]*\]\s*/gi, '').trim() : str;

      rawOcrBlocks.forEach((b: any) => {
        if (b.text) b.text = stripPrintedTag(b.text);
        if (b.cleanedText) b.cleanedText = stripPrintedTag(b.cleanedText);
        if (b.mathpixLatex) b.mathpixLatex = stripPrintedTag(b.mathpixLatex);
        b.isHandwritten = true;
        b.isPrinted = false;
      });

      if (Array.isArray((markingResult as any).taggedOcrBlocks)) {
        (markingResult as any).taggedOcrBlocks.forEach((b: any) => {
          if (b.text) b.text = stripPrintedTag(b.text);
          if (b.cleanedText) b.cleanedText = stripPrintedTag(b.cleanedText);
          if (b.mathpixLatex) b.mathpixLatex = stripPrintedTag(b.mathpixLatex);
          b.isHandwritten = true;
          b.isPrinted = false;
        });
      }
    }

    // --- 4. VETO LIST ---
    // Only veto printed question text if the printed text actually exists physically on the page!
    const vetoList: string[] = [];
    if (!isSeparateAnswerSheetTask) {
      if (task.questionText) vetoList.push(AnnotationLinker.normalizeForMatching(task.questionText));
      if (task.classificationBlocks) task.classificationBlocks.forEach(cb => cb.text && cb.text.length > 2 && vetoList.push(AnnotationLinker.normalizeForMatching(cb.text)));
      if (task.subQuestionMetadata?.subQuestions) task.subQuestionMetadata.subQuestions.forEach((sq: any) => sq.text && vetoList.push(AnnotationLinker.normalizeForMatching(sq.text)));
    }

    // --- 5. LINKING ---
    if (markingResult.annotations) {
      markingResult.annotations = AnnotationLinker.resolveLinksWithZones(
        markingResult.annotations,
        semanticZones,
        (markingResult as any).taggedOcrBlocks || rawOcrBlocks as any[],
        vetoList,
        String(questionId),
        stepsDataForMapping,
        task.pageDimensions,
        allLabels
      );
    }

    (markingResult.annotations || []).forEach((anno: any) => {
      // 🛡️ [AUDIT-2] AI Raw Response
      CoordinateAuditLogger.audit(2, `AI Marking Q${questionId}`, `Action: ${anno.action} | SubQ: ${anno.subQuestion} | Text: "${anno.text}" | Box: ${JSON.stringify(anno.bbox)}`);

      if (!anno.line_id && (anno.visual_position || anno.ai_visual_position || anno.bbox)) {
        // 🛡️ [AUDIT-3] AI Visual Intent
        CoordinateAuditLogger.audit(3, `AI Visual Q${anno.subQuestion}`, `Text: "${anno.text}" | Pos: ${JSON.stringify(anno.visual_position || anno.ai_visual_position || anno.bbox)}`);
      }
    });

    const rawAnnotationsFromAI = JSON.parse(JSON.stringify(markingResult.annotations || []));

    // --- 6. MARK SPLITTING ---
    markingResult.annotations = AnnotationLinker.preProcess(markingResult.annotations || []);

    // --- 7. POST-PROCESSING ---
    markingResult.annotations = AnnotationLinker.postProcess(
      markingResult.annotations,
      stepsDataForMapping,
      task,
      semanticZones,
      task.pageDimensions
    );

    // --- 8. ENRICHMENT ---
    const defaultPageIndex = (task.sourcePages && task.sourcePages.find(p => p !== 0)) ?? task.sourcePages?.[0] ?? 0;

    const combinedLookupBlocks = [
      ...stepsDataForMapping.map(s => {
        const isClassification = s.ocrSource === 'classification' || (s.line_id && s.line_id.includes('_line_'));
        const detectedUnit = isClassification ? 'percentage' : 'pixels';
        return {
          ...s,
          unit: s.unit || detectedUnit,
          _source: isClassification ? 'CLASSIFICATION' : 'SEGMENTED',
          hasLineData: s.hasLineData ?? !isClassification,
          isSplitBlock: s.isSplitBlock ?? false
        };
      }),
      ...rawOcrBlocks.map(block => ({
        line_id: (block as any).id,
        pageIndex: (block as any).pageIndex ?? 0,
        text: block.text,
        cleanedText: block.text,
        bbox: [
          block.coordinates?.x || 0,
          block.coordinates?.y || 0,
          block.coordinates?.width || 0,
          block.coordinates?.height || 0
        ] as [number, number, number, number],
        unit: 'pixels',
        _source: 'RESCUE_RAW',
        isHandwritten: block.isHandwritten,
        hasLineData: (block as any).hasLineData,
        isSplitBlock: (block as any).isSplitBlock
      }))
    ];

    /*
    // 🕵️ [COORDS-IDENTITY]: Print all OCR blocks to verify IDs vs Coordinates
    if (combinedLookupBlocks.length > 0) {
      console.log(`🕵️ [COORDS-IDENTITY] Q${questionId} OCR Pool Sample (Block 0):`, JSON.stringify(combinedLookupBlocks[0]));
      console.log(`🕵️ [COORDS-IDENTITY] Q${questionId} OCR Pool (${combinedLookupBlocks.length} blocks):`);
      combinedLookupBlocks.forEach(b => {
        if (b.line_id?.includes('ocr') || b.line_id?.includes('_line_')) {
          console.log(`   - ID: ${b.line_id.padEnd(12)} | Coords: ${JSON.stringify(b.bbox).padEnd(25)} | Text: "${(b.text || '').substring(0, 30)}" | S:${b.isSplitBlock} L:${b.hasLineData}`);
        }
      });
    }
    */

    const enrichedAnnotationsRaw = enrichAnnotationsWithPositions(
      markingResult.annotations,
      combinedLookupBlocks,
      String(questionId),
      defaultPageIndex,
      task.pageDimensions,
      task.classificationBlocks,
      task,
      (markingResult as any).visualObservation,
      (markingResult as any).globalOffsetX || 0,
      (markingResult as any).globalOffsetY || 0,
      semanticZones
    ).filter((anno: any) => (anno.text || '').trim() !== '' || anno.action === 'not_attempted' || anno.isUnattempted);

    let enrichedAnnotations = normalizeUnattemptedSubQuestionAnnotations(
      enrichedAnnotationsRaw,
      stepsDataForMapping,
      semanticZones,
      task.markingScheme,
      task.pageDimensions,
      defaultPageIndex
    );

    const skippedSubQuestionsInScopedMode = new Set<string>();
    const excludedSubQuestionsInScopedMode: Array<{ subQuestion: string; reason: string; maxMarks?: number }> = [];
    const seenExcludedKeys = new Set<string>();
    if ((task as any).isScopedMarking) {
      enrichedAnnotations.forEach((anno: any) => {
        if (anno.action === 'not_attempted' || anno.isUnattempted) {
          const rawSq = String(anno.subQuestion || '').trim();
          const sqKey = rawSq.replace(/[()\s]/g, '').toLowerCase();
          if (sqKey) {
            skippedSubQuestionsInScopedMode.add(sqKey);
            if (!seenExcludedKeys.has(sqKey)) {
              seenExcludedKeys.add(sqKey);
              excludedSubQuestionsInScopedMode.push({
                subQuestion: rawSq,
                reason: String(anno.reasoning || 'Not attempted').trim()
              });
            }
          }
        }
      });
      enrichedAnnotations = enrichedAnnotations.filter(
        (anno: any) => anno.action !== 'not_attempted' && !anno.isUnattempted
      );
    }

    // Final UI placement patch
    enrichedAnnotations.forEach(anno => {
      const pIdx = anno.pageIndex ?? task.sourcePages?.[0] ?? 0;
      let dims = task.pageDimensions?.get(pIdx);
      if (!dims && task.pageDimensions && task.pageDimensions.size > 0) dims = Array.from(task.pageDimensions.values())[0];
      if (anno.bbox && dims && dims.width > 0 && dims.height > 0) {
        if (String(task.questionNumber).includes("23") && (anno.linked_ocr_id?.includes('ocr_17') || anno.line_id?.includes('ocr_17'))) {
          console.log(`   🎯 [COORD-INTEGRITY] Block 17: BBox ${JSON.stringify(anno.bbox)}, Dims [${dims.width}x${dims.height}], PageIndex: ${pIdx}, Result:`, {
            x: (anno.bbox[0] / dims.width) * 100,
            y: (anno.bbox[1] / dims.height) * 100
          });
        }
        anno.visual_position = {
          x: (anno.bbox[0] / dims.width) * 100,
          y: (anno.bbox[1] / dims.height) * 100,
          width: (anno.bbox[2] / dims.width) * 100,
          height: (anno.bbox[3] / dims.height) * 100
        };
      } else if (!anno.visual_position && (anno as any).ai_visual_position) {
        anno.visual_position = (anno as any).ai_visual_position;
      }

      if (!anno.visual_position) {
        anno.visual_position = { x: 50, y: 50, width: 10, height: 10 };
      }

      // Zone Protection (DEPRECATED: Handled Upstream in EnrichmentService)
    });

    // --- 9. SCORING & OPTIONAL SECOND-PASS VERIFICATION ---
    const rawFirstPassParsedScore = ScoreAuditor.parseScore(markingResult.studentScore);
    const parsedScore = { ...rawFirstPassParsedScore };
    let rawRubricEval = (markingResult as any).rubricEvaluation;
    const scoringDecision = resolveQuestionScoringMode({
      wireMode: (markingResult as any).scoringMode,
      rubricEvaluation: rawRubricEval,
      annotations: enrichedAnnotations,
      scheme: task.markingScheme,
      studentScore: markingResult.studentScore
    });
    const isLoRQuestion = scoringDecision.mode === 'HOLISTIC';
    if (isLoRQuestion && !rawRubricEval) {
      rawRubricEval = synthesizeHolisticRubricEvaluation({
        studentScore: markingResult.studentScore,
        annotations: enrichedAnnotations,
        overallFeedback: (markingResult as any).overallFeedback || (markingResult as any).overallPerformanceSummary,
        scheme: task.markingScheme
      });
    }
    const isLockedUserUploadedScheme = Boolean(
      (task.markingScheme as any)?.isUserUploadedLocked ||
      (task.markingScheme as any)?.paperTitle === 'Custom Uploaded Marking Scheme'
    );
    const rawSmo = Boolean((markingResult as any).schemeMismatchOverride);
    const schemeTotalForSmo = Number(
      (task.markingScheme as any)?.totalMarks ||
      (task.markingScheme as any)?.parentQuestionMarks ||
      0
    );
    const printedMarksTotal =
      rawSmo && isLockedUserUploadedScheme
        ? extractPrintedMarksTotal(sanitizedQuestionText)
        : 0;
    const rawAiTotalForSmo = Number(
      (markingResult as any)._rawAiStatedTotalMarks ||
      parsedScore.totalMarks ||
      0
    );
    const { isSchemeMismatchOverride, hasVerifiedPrintedMismatch } = resolveSchemeMismatchOverride({
      isLockedUserUploadedScheme,
      rawSmo,
      printedMarksTotal,
      parsedTotalMarks: rawAiTotalForSmo,
      schemeTotalMarks: schemeTotalForSmo,
    });
    if (hasVerifiedPrintedMismatch) {
      console.warn(
        `⚠️ [SCHEME-MISMATCH-VERIFIED] Q${questionId}: Honoring smo=true under locked user-uploaded scheme (printed=${printedMarksTotal}m matches AI total=${rawAiTotalForSmo}m, contradicts scheme=${schemeTotalForSmo}m).`
      );
    }

    let effectiveSchemeForAudit = task.markingScheme;
    if (isSchemeMismatchOverride) {
      console.warn(
        `⚠️ [SCHEME-MISMATCH-OVERRIDE] Q${questionId}: Marking AI detected that the attached [OFFICIAL SCHEME] contradicts the printed question on the page image — relaxing scheme budget clamp and grading against the printed question.`
      );
      const overrideTotal = rawAiTotalForSmo > 0 ? rawAiTotalForSmo : parsedScore.totalMarks;
      if (overrideTotal > 0) {
        parsedScore.totalMarks = overrideTotal;
        parsedScore.scoreText = `${parsedScore.awardedMarks}/${overrideTotal}`;
        if (markingResult.studentScore) {
          markingResult.studentScore.totalMarks = overrideTotal;
          markingResult.studentScore.scoreText = `${markingResult.studentScore.awardedMarks}/${overrideTotal}`;
        }
      }
      effectiveSchemeForAudit = {
        ...(task.markingScheme || {}),
        isGeneric: true,
        hasIncompleteSubQuestionBudgets: true,
        subQuestionMaxScores: undefined,
        markBreakdown: undefined,
        subQuestions: undefined,
        totalMarks: overrideTotal > 0 ? overrideTotal : undefined,
        parentQuestionMarks: overrideTotal > 0 ? overrideTotal : undefined
      } as any;
    }

    let finalAnnotationsForSorting = enrichedAnnotations;
    let reconciledRubricEval = rawRubricEval;

    if (isLoRQuestion) {
      const lorReconciled = ScoreAuditor.reconcileLevelOfResponseScore(
        rawRubricEval,
        markingResult.studentScore,
        effectiveSchemeForAudit,
        enrichedAnnotations,
        questionId
      );
      parsedScore.awardedMarks = lorReconciled.awardedMarks;
      parsedScore.totalMarks = lorReconciled.totalMarks;
      parsedScore.scoreText = lorReconciled.scoreText;
      reconciledRubricEval = lorReconciled.rubricEvaluation;
    } else {
      const reconciled = ScoreAuditor.reconcilePointBasedScore({
        enrichedAnnotations,
        scheme: effectiveSchemeForAudit,
        studentScore: markingResult.studentScore,
        meta: (markingResult as any).meta,
        subQuestionRubrics: (markingResult as any).subQuestionRubrics,
        rubricEvaluation: rawRubricEval
      });
      parsedScore.awardedMarks = reconciled.awardedMarks;
      parsedScore.totalMarks = reconciled.totalMarks;
      parsedScore.scoreText = reconciled.scoreText;
      if (reconciled._authoritativeGenericScore) {
        (parsedScore as any)._authoritativeGenericScore = true;
      }
      finalAnnotationsForSorting = reconciled.annotations;
    }

    // Scoped Marking Sub-Question Denominator Adjustment (both point-based AND composite/LoR questions)
    if ((task as any).isScopedMarking && task.markingScheme) {
      const scopedRes = applyScopedSubQuestionDenominatorReduction({
        task,
        questionId,
        parsedScore,
        finalAnnotations: finalAnnotationsForSorting,
        skippedSubQuestionsInScopedMode,
        excludedSubQuestionsInScopedMode,
        seenExcludedKeys,
        subQuestionRubrics: (markingResult as any).subQuestionRubrics,
        reconciledRubricEval,
        isLoRQuestion,
      });
      if (scopedRes.subQuestionRubrics) {
        (markingResult as any).subQuestionRubrics = scopedRes.subQuestionRubrics;
      }
      reconciledRubricEval = scopedRes.reconciledRubricEval;
    }

    // Second-Pass Chief-Examiner Verification (High-Tariff LoR >= 12m & Disputed Multi-Mark FRQs >= 6m)
    const trueRawAiStatedAwarded =
      typeof (markingResult as any)._rawAiStatedAwardedMarks === 'number' &&
      Number.isFinite((markingResult as any)._rawAiStatedAwardedMarks)
        ? (markingResult as any)._rawAiStatedAwardedMarks
        : rawFirstPassParsedScore.awardedMarks;

    const verifierImages = (
      Array.isArray(task.images) && task.images.length > 0
        ? task.images
        : (task.imageData ? [task.imageData] : [])
    ).filter((img): img is string => typeof img === 'string' && img.trim().length > 0).slice(0, 2);

    const normalizedForVerifier = normalizeMarkingScheme(task.markingScheme);
    const subCountForVerifier = Object.entries(normalizedForVerifier?.subQuestionMaxScores || {}).filter(([k, v]) => {
      const ck = String(k || '').trim().replace(/^Q/i, '').replace(/^0+(?=\d)/, '');
      const baseCk = String(questionId || '').trim().replace(/^Q/i, '').replace(/^0+(?=\d)/, '');
      return ck && ck !== baseCk && Number(v) > 0;
    }).length;
    const isGenVisualMcq = isGenericVisualDiagramMcq({
      isGeneric: Boolean(normalizedForVerifier?.isGeneric || (task.markingScheme as any)?.isGeneric),
      totalMarks: parsedScore.totalMarks,
      subQuestionCount: subCountForVerifier,
      questionText: sanitizedQuestionText,
      studentWorkText: ocrTextForPrompt || task.classificationStudentWork || rawOcrText,
      aiSegmentationResults: task.aiSegmentationResults,
      rawOcrBlocks,
    });
    const studentSelectedOption = isGenVisualMcq
      ? extractStudentSelectedMcqLetter(ocrTextForPrompt || task.classificationStudentWork || rawOcrText)
      : null;

    let zoomedDiagramImage: string | null = null;
    if (
      isGenVisualMcq &&
      parsedScore.awardedMarks === 0 &&
      studentSelectedOption &&
      verifierImages[0] &&
      (process.env.NODE_ENV !== 'test' || process.env.FORCE_VISUAL_MCQ_CROP === 'true')
    ) {
      try {
        const { ImageUtils } = await import('../../utils/ImageUtils.js');
        zoomedDiagramImage = await ImageUtils.cropQuestionBand(verifierImages[0], rawOcrBlocks);
      } catch {
        zoomedDiagramImage = null;
      }
    }

    const secondPassResult = await SecondPassVerifier.verifyIfEligible({
      questionId,
      isLoRQuestion,
      totalMarks: parsedScore.totalMarks,
      firstPassAwardedMarks: parsedScore.awardedMarks,
      rawAiStatedAwardedMarks: trueRawAiStatedAwarded,
      rubricEvaluation: reconciledRubricEval,
      subQuestionRubrics: (markingResult as any).subQuestionRubrics,
      questionText: sanitizedQuestionText,
      studentWorkText: ocrTextForPrompt || rawOcrText,
      markingScheme: task.markingScheme,
      firstPassAnnotations: finalAnnotationsForSorting,
      firstPassFeedback: (markingResult as any).overallFeedback || (markingResult as any).overallPerformanceSummary,
      customText,
      userInstructionProfile: studentInstructionOpts?.profile || null,
      pageImages: verifierImages,
      model,
      tracker,
      isGenericVisualDiagramMcq: isGenVisualMcq,
      studentSelectedOption,
      zoomedDiagramImage,
    });
    if (secondPassResult.subQuestionRubrics) {
      (markingResult as any).subQuestionRubrics = secondPassResult.subQuestionRubrics;
    }
    if (secondPassResult.adjusted) {
      parsedScore.awardedMarks = secondPassResult.awardedMarks;
      parsedScore.scoreText = secondPassResult.scoreText;
      if (secondPassResult.rubricEvaluation) {
        reconciledRubricEval = secondPassResult.rubricEvaluation;
      }
      if (secondPassResult.reason === 'generic_visual_mcq_disagreement') {
        if (secondPassResult.verifiedFeedback) {
          (markingResult as any).overallFeedback = secondPassResult.verifiedFeedback;
          (markingResult as any).overallPerformanceSummary = secondPassResult.verifiedFeedback;
        }
        let flipped = false;
        finalAnnotationsForSorting = finalAnnotationsForSorting.map((a: any) => {
          if (!flipped && a && (a.action === 'cross' || a.a === 'cross')) {
            flipped = true;
            return {
              ...a,
              a: 'tick',
              t: `+${secondPassResult.awardedMarks}`,
              action: 'tick',
              text: `+${secondPassResult.awardedMarks}`,
              r: secondPassResult.verifiedAnnotationReasoning || 'Correct diagram selected',
              reasoning: secondPassResult.verifiedAnnotationReasoning || 'Correct diagram selected',
            };
          }
          return a;
        });
      } else if (!isLoRQuestion) {
        finalAnnotationsForSorting = reconcileAnnotationsWithVerifiedScore(
          finalAnnotationsForSorting,
          enrichedAnnotations,
          secondPassResult.awardedMarks
        );
      }
    }

    const cleanMarkingScheme: Record<string, any> = {};
    if (task.markingScheme) {
      const allowedKeys = [
        'marks', 'totalMarks', 'questionNumber', 'questionLevelAnswer',
        'marksWithAnswers', 'subQuestionNumbers', 'subQuestionMarks',
        'subQuestionMaxScores', 'subQuestionAnswersMap', 'subQuestionTexts',
        'hasAlternatives', 'alternativeMethod', 'parentQuestionMarks',
        'isGeneric', 'guidance', 'subQuestionMetadata',
        'scoringType', 'levels', 'indicativeStandard', 'aoContentBullets',
        'dualAoBreakdown', 'sourceExtracts', 'examinerReport', 'assessmentObjectives'
      ];

      allowedKeys.forEach(key => {
        const source = task.markingScheme as any;
        if (source[key] !== undefined) {
          cleanMarkingScheme[key] = source[key];
        }
      });
    }

    // 🛑 THE LIVE SORT FIX (Sub-question -> PageIndex -> Y reading order)
    const sortedAnnotations = Array.isArray(finalAnnotationsForSorting)
      ? [...finalAnnotationsForSorting].sort((a, b) => {
          const subDiff = getQuestionSortValue(a.subQuestion) - getQuestionSortValue(b.subQuestion);
          if (subDiff !== 0) return subDiff;
          const pageDiff = Number(a.pageIndex ?? 0) - Number(b.pageIndex ?? 0);
          if (pageDiff !== 0) return pageDiff;
          return Number(a.bbox?.[1] ?? 0) - Number(b.bbox?.[1] ?? 0);
        })
      : finalAnnotationsForSorting;

    const result = {
      questionNumber: questionId,
      score: parsedScore,
      annotations: sortedAnnotations,
      _scoreReconciledByAuditor: true,
      _secondPassAdjusted: Boolean(secondPassResult.adjusted),
      _schemeMismatchOverride: isSchemeMismatchOverride,
      pageIndex: task.sourcePages?.[0] ?? 0,
      sourceImageIndices: task.sourcePages,
      usageTokens: markingResult.usage?.llmTokens || 0,
      inputTokens: markingResult.usage?.llmInputTokens || 0,
      outputTokens: markingResult.usage?.llmOutputTokens || 0,
      marks: parsedScore.totalMarks,
      awardedMarks: parsedScore.awardedMarks,
      totalMarks: parsedScore.totalMarks,
      mathpixCalls: 0,
      confidence: 0.9,
      markingScheme: markingResult.schemeTextForPrompt || JSON.stringify(cleanMarkingScheme),
      studentWork: (task.classificationStudentWork && task.classificationStudentWork.trim())
        ? task.classificationStudentWork
        : ((markingResult as any).cleanedOcrText || ''),
      databaseQuestionText: task.markingScheme?.databaseQuestionText || task.questionText,
      questionText: markingResult.promptQuestionText || task.questionText || '',
      promptQuestionText: markingResult.promptQuestionText,
      promptMarkingScheme: markingResult.schemeTextForPrompt,
      overallPerformanceSummary: (markingResult as any).overallPerformanceSummary,
      rawAnnotations: rawAnnotationsFromAI,
      handwritingOcrLinks: buildHandwritingOcrLinks(rawAnnotationsFromAI, ocrTextForPrompt, rawOcrBlocks),
      visionHandwritingRisks: buildVisionHandwritingRisks(
        (markingResult as any).handwritingRisks,
        sortedAnnotations,
        stepsDataForMapping,
        ocrTextForPrompt,
        rawOcrBlocks
      ),
      semanticZones: semanticZones,
      rubricEvaluation: reconciledRubricEval,
      subQuestionRubrics: (markingResult as any).subQuestionRubrics || undefined,
      ...(excludedSubQuestionsInScopedMode.length > 0 ? { excludedSubQuestions: excludedSubQuestionsInScopedMode } : {}),
      meta: (markingResult as any).meta,
      isError: (markingResult as any).isError,
      hasDensityError: (markingResult as any).hasDensityError,
      errorMessage: (markingResult as any).errorMessage
    };

    return result;
  } catch (error) {
    console.error(`Error executing marking for Q${questionId}:`, error);
    throw error;
  }
}

/**
 * Task Creation Proxy
 */
export function createMarkingTasksFromClassification(
  classificationResult: any,
  allPagesOcrData: any[],
  markingSchemesMap: Map<string, any>,
  pageDimensionsMap: Map<number, { width: number; height: number }>,
  standardizedPages: any[],
  allClassificationResults?: any[],
  metaPageIndices?: number[],
  pageTextByPageIndex?: Map<number, string>
): MarkingTask[] {
  return MarkingTaskFactory.createTasksFromClassification(
    classificationResult,
    allPagesOcrData,
    markingSchemesMap,
    pageDimensionsMap,
    standardizedPages,
    allClassificationResults,
    metaPageIndices,
    pageTextByPageIndex
  );
}

const UNATTEMPTED_REASONING_REGEX = /\b(not\s+attempted|no\s+attempt|unattempted|blank\s+(?:answer|response|sub-?question|page)?|no\s+student\s+work|did\s+not\s+attempt|no\s+answer\s+provided|left\s+blank)\b/i;

function resolveSubQuestionMaxMarks(subQuestion: string | undefined, scheme: any): number | undefined {
  if (!scheme) return undefined;
  const subMaxMap = scheme.subQuestionMaxScores || {};
  if (subQuestion) {
    const cleanSubQ = String(subQuestion).trim().replace(/^0+(?=\d)/, '');
    const suffix = cleanSubQ.replace(/^\d+/, '');
    const dotStripped = suffix.replace(/^\./, '');
    const found = subMaxMap[subQuestion] ?? subMaxMap[cleanSubQ] ?? subMaxMap[suffix] ?? subMaxMap[dotStripped];
    if (typeof found === 'number' && found > 0) return found;
  }
  const total = Number(scheme.totalMarks || 0);
  return total > 0 ? total : undefined;
}

function computeAnswerAreaBboxForZone(
  zone: any,
  pageDims?: { width: number; height: number }
): [number, number, number, number] {
  const pw = pageDims?.width || 1650;
  const ph = pageDims?.height || 2339;
  if (zone && typeof zone.startY === 'number' && typeof zone.endY === 'number') {
    const zx = typeof zone.x === 'number' ? zone.x : Math.round(pw * 0.12);
    const zw = typeof zone.width === 'number' && zone.width > 50 ? zone.width : Math.round(pw * 0.72);
    const zh = Math.max(40, zone.endY - zone.startY);
    // Anchor near the answer area (lower-middle of the question zone)
    const answerX = Math.round(zx + zw * 0.15);
    const answerY = Math.round(zone.startY + Math.min(zh * 0.62, Math.max(40, zh - 70)));
    return [answerX, answerY, Math.round(pw * 0.18), Math.round(ph * 0.022)];
  }
  return [Math.round(pw * 0.20), Math.round(ph * 0.45), Math.round(pw * 0.18), Math.round(ph * 0.022)];
}

/**
 * Builds a short-circuited 0/max QuestionResult for completely unattempted questions
 * (zero student work), using neutral `not_attempted` pills instead of red crosses.
 */
function formatCompactMarkingScheme(scheme: any, questionId: string, totalMarks: number): string {
  if (!scheme) return `[${questionId}] [MAX SCORE: ${totalMarks}]`;
  if (typeof scheme === 'string') return scheme;

  const lines: string[] = [];
  const subQuestionMarks = scheme.questionMarks?.subQuestionMarks;
  const subMaxScores = scheme.subQuestionMaxScores || {};

  if (subQuestionMarks && typeof subQuestionMarks === 'object' && Object.keys(subQuestionMarks).length > 0) {
    for (const [subKey, marksList] of Object.entries(subQuestionMarks)) {
      const maxVal = subMaxScores[subKey] ?? (Array.isArray(marksList) ? marksList.length : 0);
      lines.push(`[${subKey}] [MAX SCORE: ${maxVal}]`);
      if (Array.isArray(marksList)) {
        for (const m of marksList as any[]) {
          const code = m?.mark || m?.code || '';
          const ans = m?.answer || m?.guidance || '';
          const note = m?.comments ? ` [Examiner Notes: ${m.comments}]` : '';
          if (code || ans) lines.push(`- ${code}: ${ans}${note}`.trim());
        }
      }
    }
  } else if (Array.isArray(scheme.questionMarks?.marks) && scheme.questionMarks.marks.length > 0) {
    lines.push(`[${questionId}] [MAX SCORE: ${totalMarks}]`);
    for (const m of scheme.questionMarks.marks) {
      const code = m?.mark || m?.code || '';
      const ans = m?.answer || m?.guidance || '';
      const note = m?.comments ? ` [Examiner Notes: ${m.comments}]` : '';
      if (code || ans) lines.push(`- ${code}: ${ans}${note}`.trim());
    }
  } else if (typeof scheme.markingSchemeText === 'string' && scheme.markingSchemeText.trim()) {
    return scheme.markingSchemeText.trim();
  } else {
    return `[${questionId}] [MAX SCORE: ${totalMarks}]`;
  }

  return lines.join('\n').trim() || `[${questionId}] [MAX SCORE: ${totalMarks}]`;
}

export function buildUnattemptedQuestionResult(
  task: MarkingTask,
  semanticZones: Record<string, any[]>,
  totalMarks: number
): QuestionResult {
  const questionId = String(task.questionNumber);
  const defaultPage = task.sourcePages?.[0] ?? 0;
  const subMaxMap = task.markingScheme?.subQuestionMaxScores || {};

  const annotations: any[] = [];

  const normKey = (s?: string) => String(s || '').replace(/^0+(?=\d)/, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const isLetterSuffix = (s?: string) => Boolean(s && !/^\d+$/.test(s) && /[a-z]/i.test(s));
  const allowedPagesSet = new Set<number>(
    Array.isArray(task.sourcePages)
      ? task.sourcePages.filter((p): p is number => typeof p === 'number' && Number.isFinite(p))
      : []
  );
  const normBaseQId = normKey(getScopedBaseQuestionNumber(questionId) || questionId);
  const escapedQId = questionId.replace(/^0+(?=\d)/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const qOwnerRegex = new RegExp(`^0*${escapedQId}(?:$|[a-z.(])`, 'i');

  const keyBelongsToQuestion = (rawKey: string): boolean => {
    const trimmed = String(rawKey || '').trim();
    if (!trimmed) return false;
    const baseOfKey = normKey(getScopedBaseQuestionNumber(trimmed) || '');
    if (baseOfKey && normBaseQId && baseOfKey === normBaseQId) return true;
    return qOwnerRegex.test(trimmed);
  };

  // Prefix-safe sub-question filter so paper-wide "10" (20m) is NEVER mistaken as a sub-part of "1" (1m)
  const subKeys = Object.keys(subMaxMap).filter(
    k => k !== questionId && keyBelongsToQuestion(k) && Number(subMaxMap[k]) > 0
  );

  // When Generic-Mode blank tasks on scanned PDFs have no recovered sub-question scores (totalMarks = 0),
  // still discover sub-question labels from subQuestionPageMap so each blank sub-question gets a neutral pill.
  const pageMapSubKeys =
    subKeys.length === 0
      ? (() => {
          const allOwned = Object.keys(task.subQuestionPageMap || {}).filter(
            k => k !== questionId && keyBelongsToQuestion(k)
          );
          const fullKeys = allOwned.filter(k => /^\d+(?:\.[a-z0-9]+|[a-z]+)$/i.test(k.trim()));
          return fullKeys.length > 0 ? fullKeys : allOwned.filter(k => !/^\d+$/.test(k.trim()));
        })()
      : [];
  const targets = subKeys.length > 0 ? subKeys : (pageMapSubKeys.length > 0 ? pageMapSubKeys : [questionId]);

  const filterZonesToAllowedPages = (zones: any[]): any[] => {
    if (!Array.isArray(zones)) return [];
    if (allowedPagesSet.size === 0) return zones;
    return zones.filter(z => z && (z.pageIndex === undefined || allowedPagesSet.has(Number(z.pageIndex))));
  };

  // Scope semanticZones & subQuestionPageMap strictly to THIS question so blank sub-questions
  // like "6.1".."9.2" NEVER match another question's zones ("1".."5") via numeric suffix collisions.
  const scopedZonesRaw: Record<string, any[]> = {};
  const normalizedZonesMap = new Map<string, any[]>();
  for (const [k, v] of Object.entries(semanticZones || {})) {
    if (!keyBelongsToQuestion(k) || !Array.isArray(v) || v.length === 0) continue;
    const validZones = filterZonesToAllowedPages(v);
    if (validZones.length === 0) continue;
    scopedZonesRaw[k] = validZones;
    const nk = normKey(k);
    if (nk && !normalizedZonesMap.has(nk)) normalizedZonesMap.set(nk, validZones);
  }

  const scopedPageMapRaw: Record<string, number[]> = {};
  const normalizedPageMap = new Map<string, number[]>();
  for (const [k, v] of Object.entries(task.subQuestionPageMap || {})) {
    if (!keyBelongsToQuestion(k) || !Array.isArray(v) || v.length === 0) continue;
    const validPages = allowedPagesSet.size === 0
      ? v
      : v.filter(p => allowedPagesSet.has(Number(p)));
    if (validPages.length === 0) continue;
    scopedPageMapRaw[k] = validPages;
    const nk = normKey(k);
    if (nk && !normalizedPageMap.has(nk)) normalizedPageMap.set(nk, validPages);
  }

  // First pass: resolve each sub-question's physical page using exact question-scoped sub-question zone ->
  // normalized question-scoped subQuestionPageMap -> parent question zone -> defaultPage.
  // Never let a parent figure-page zone (e.g. "5a" Figure 5 map on Page 12) override
  // an explicit sub-question page mapping (e.g. "5a.i" on Page 13), and NEVER fall back to
  // purely numeric suffixes ("1", "2", "4", "5") or pages outside task.sourcePages.
  const resolvedTargets = targets.map((label) => {
    const suffix = label.replace(/^\d+/, '');
    const dotStripped = suffix.replace(/^\./, '');
    const nLabel = normKey(label);
    const nSuffix = normKey(suffix);
    const safeLetterSuffix = isLetterSuffix(suffix) ? suffix : undefined;
    const safeDotStripped = isLetterSuffix(dotStripped) ? dotStripped : undefined;
    const safeNSuffix = isLetterSuffix(nSuffix) ? nSuffix : undefined;

    const exactSubZoneList =
      scopedZonesRaw[label] ||
      (safeLetterSuffix ? scopedZonesRaw[safeLetterSuffix] : undefined) ||
      normalizedZonesMap.get(nLabel) ||
      (safeNSuffix ? normalizedZonesMap.get(safeNSuffix) : undefined) ||
      [];
    const mappedPages =
      scopedPageMapRaw[label] ||
      (safeLetterSuffix ? scopedPageMapRaw[safeLetterSuffix] : undefined) ||
      (safeDotStripped ? scopedPageMapRaw[safeDotStripped] : undefined) ||
      normalizedPageMap.get(nLabel) ||
      (safeNSuffix ? normalizedPageMap.get(safeNSuffix) : undefined);

    const mappedPage = Array.isArray(mappedPages) && mappedPages.length > 0 ? mappedPages[0] : undefined;
    const parentZoneList = scopedZonesRaw[questionId] || normalizedZonesMap.get(normKey(questionId)) || [];

    // Use exact sub-question zone first; only fall back to parent zone when no distinct sub-question page is mapped
    let zone =
      exactSubZoneList[0] ||
      (mappedPage === undefined || parentZoneList[0]?.pageIndex === mappedPage ? parentZoneList[0] : undefined);
    let pIdx =
      exactSubZoneList[0]?.pageIndex ??
      mappedPage ??
      parentZoneList[0]?.pageIndex ??
      defaultPage;

    // Hard clamp: never emit an unattempted pill onto a page outside this question's sourcePages
    if (allowedPagesSet.size > 0 && !allowedPagesSet.has(Number(pIdx))) {
      pIdx = defaultPage;
      zone = undefined;
    }
    return { label, zone, pIdx };
  });

  // Count zone-less pills per page so we can space them cleanly in the lower answer area instead of stacking
  const zonelessCountPerPage = new Map<number, number>();
  const zonelessCursorPerPage = new Map<number, number>();
  for (const t of resolvedTargets) {
    if (!t.zone) {
      zonelessCountPerPage.set(t.pIdx, (zonelessCountPerPage.get(t.pIdx) || 0) + 1);
    }
  }

  for (const { label, zone, pIdx } of resolvedTargets) {
    const dims = task.pageDimensions?.get(pIdx) || (task.pageDimensions ? Array.from(task.pageDimensions.values())[0] : undefined);
    const pw = dims?.width || 1650;
    const ph = dims?.height || 2339;
    let bbox = computeAnswerAreaBboxForZone(zone, dims);

    const samePageZonelessTotal = zonelessCountPerPage.get(pIdx) || 0;
    if (!zone) {
      const slotIdx = zonelessCursorPerPage.get(pIdx) || 0;
      zonelessCursorPerPage.set(pIdx, slotIdx + 1);
      // Place in lower answer-line area (y = 64%..84%) instead of 45% over printed question stems
      const yFrac =
        samePageZonelessTotal <= 1
          ? 0.72
          : Math.min(0.84, 0.64 + slotIdx * (0.18 / Math.max(1, samePageZonelessTotal - 1)));
      bbox = [Math.round(pw * 0.16), Math.round(ph * yFrac), Math.round(pw * 0.18), Math.round(ph * 0.022)];
    }

    const subMax = subKeys.length > 0 ? Number(subMaxMap[label]) : totalMarks;
    const hasPositiveSubMax = Number.isFinite(subMax) && subMax > 0;
    const badgePrefix = samePageZonelessTotal > 1 && label !== questionId ? `${label} · ` : '';

    annotations.push({
      action: 'not_attempted',
      text: 'Not attempted',
      reasoning: 'Not attempted',
      isUnattempted: true,
      scoreBadgeText: hasPositiveSubMax ? `${badgePrefix}0/${subMax}` : undefined,
      subQuestion: label,
      pageIndex: pIdx,
      ocr_match_status: 'UNMATCHED',
      bbox,
      snappedBbox: bbox,
      visual_position: {
        x: (bbox[0] / pw) * 100,
        y: (bbox[1] / ph) * 100,
        width: (bbox[2] / pw) * 100,
        height: (bbox[3] / ph) * 100
      }
    });
  }

  const compactScheme = formatCompactMarkingScheme(task.markingScheme, questionId, totalMarks);

  return {
    questionNumber: questionId,
    score: {
      awardedMarks: 0,
      totalMarks,
      scoreText: `0/${totalMarks}`
    },
    annotations,
    pageIndex: defaultPage,
    sourceImageIndices: task.sourcePages,
    usageTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    marks: totalMarks,
    awardedMarks: 0,
    totalMarks,
    mathpixCalls: 0,
    confidence: 1.0,
    markingScheme: compactScheme,
    promptMarkingScheme: compactScheme,
    studentWork: '',
    databaseQuestionText: task.markingScheme?.databaseQuestionText || task.questionText,
    questionText: task.questionText || '',
    semanticZones
  } as any;
}

/**
 * Converts blank/unattempted sub-question annotations (including AI crosses for blank parts
 * on shared pages) into neutral `not_attempted` pills with `0/max` badges and no red `✗`.
 */
export function normalizeUnattemptedSubQuestionAnnotations(
  annotations: any[],
  stepsDataForMapping: any[],
  semanticZones: Record<string, any[]>,
  markingScheme: any,
  pageDimensions?: Map<number, { width: number; height: number }>,
  defaultPageIndex: number = 0
): any[] {
  const normLabel = (s?: string) => String(s || '').replace(/^0+(?=\d)/, '').toLowerCase().replace(/[^a-z0-9]/g, '');

  const subQsWithWork = new Set<string>();
  (stepsDataForMapping || []).forEach(s => {
    const txt = (s?.text || s?.cleanedText || '').trim();
    if (!txt || txt === '--') return;
    if (s.subQuestionLabel && s.subQuestionLabel !== 'main') {
      subQsWithWork.add(normLabel(s.subQuestionLabel));
    }
  });

  const seenUnattemptedSubQs = new Set<string>();
  const result: any[] = [];

  for (const anno of annotations) {
    const subKey = normLabel(anno.subQuestion);
    const subSuffix = subKey.replace(/^\d+/, '');
    const hasWorkForSubQ = Boolean(
      (subKey && subQsWithWork.has(subKey)) ||
      (subSuffix && subQsWithWork.has(subSuffix))
    );

    const reasoningStr = String(anno.reasoning || '');
    const textStr = String(anno.text || '');
    const isExplicitUnattempted =
      anno.action === 'not_attempted' ||
      anno.isUnattempted === true ||
      /^not\s+attempted$/i.test(textStr.trim());
    const isBlankCross =
      anno.action === 'cross' &&
      !hasWorkForSubQ &&
      (UNATTEMPTED_REASONING_REGEX.test(reasoningStr) || !anno.line_id && !anno.linked_ocr_id && reasoningStr.trim() === '');

    if (isExplicitUnattempted || isBlankCross) {
      const dedupKey = subKey || `p${anno.pageIndex ?? defaultPageIndex}_main`;
      if (seenUnattemptedSubQs.has(dedupKey)) {
        continue; // Collapse duplicate unattempted marks for the same sub-question into one neutral pill
      }
      seenUnattemptedSubQs.add(dedupKey);

      const pIdx = anno.pageIndex ?? defaultPageIndex;
      const parentBase = normLabel(getScopedBaseQuestionNumber(String(anno.subQuestion || '')) || '');
      const hasLetterSuffix = Boolean(subSuffix && !/^\d+$/.test(subSuffix) && /[a-z]/i.test(subSuffix));
      const sameParentZoneList = (rawKey: string | undefined): any[] => {
        if (!rawKey) return [];
        const direct = semanticZones?.[rawKey];
        if (Array.isArray(direct) && direct.length > 0) {
          const zBase = normLabel(getScopedBaseQuestionNumber(rawKey) || '');
          if (!parentBase || !zBase || zBase === parentBase) return direct;
        }
        return [];
      };
      const exactList = sameParentZoneList(anno.subQuestion);
      const subKeyList = exactList.length > 0 ? exactList : sameParentZoneList(subKey);
      const zoneList =
        subKeyList.length > 0
          ? subKeyList
          : (hasLetterSuffix ? sameParentZoneList(subSuffix) : []);
      const zone = zoneList.find((z: any) => z.pageIndex === pIdx) || zoneList[0];
      const resolvedPageIdx = zone?.pageIndex !== undefined ? zone.pageIndex : pIdx;
      const dims = pageDimensions?.get(resolvedPageIdx) || (pageDimensions ? Array.from(pageDimensions.values())[0] : undefined);

      // Prefer the sub-question's own semantic zone answer area when available so an unattempted
      // sub-question (e.g. 11c on Page 10) never lands on another sub-question's diagram (e.g. 11a on Page 9).
      const hasValidBbox =
        !zone &&
        Array.isArray(anno.bbox) &&
        anno.bbox[2] > 5 &&
        anno.bbox[3] > 5 &&
        (anno.bbox[0] > 0 || anno.bbox[1] > 0);
      const bbox = hasValidBbox ? anno.bbox : computeAnswerAreaBboxForZone(zone, dims);
      const subMax = resolveSubQuestionMaxMarks(anno.subQuestion, markingScheme);

      result.push({
        ...anno,
        pageIndex: resolvedPageIdx,
        action: 'not_attempted',
        text: 'Not attempted',
        reasoning: 'Not attempted',
        isUnattempted: true,
        _needsZonelessSpacing: !zone && !hasValidBbox,
        scoreBadgeText: anno.scoreBadgeText || (subMax && subMax > 0 ? `0/${subMax}` : undefined),
        bbox,
        snappedBbox: bbox
      });
    } else {
      result.push(anno);
    }
  }

  // Space out multiple zoneless unattempted pills on the same page so they never stack on identical coordinates
  const zonelessPerPage = new Map<number, any[]>();
  for (const r of result) {
    if (r._needsZonelessSpacing) {
      const list = zonelessPerPage.get(r.pageIndex) || [];
      list.push(r);
      zonelessPerPage.set(r.pageIndex, list);
    }
  }
  for (const [pIdx, pills] of zonelessPerPage.entries()) {
    const dims = pageDimensions?.get(pIdx) || (pageDimensions ? Array.from(pageDimensions.values())[0] : undefined);
    const pw = dims?.width || 1650;
    const ph = dims?.height || 2339;
    pills.forEach((pill, slotIdx) => {
      delete pill._needsZonelessSpacing;
      if (pills.length <= 1) return;
      const yFrac = Math.min(0.84, 0.64 + slotIdx * (0.18 / Math.max(1, pills.length - 1)));
      const spacedBbox = [Math.round(pw * 0.16), Math.round(ph * yFrac), Math.round(pw * 0.18), Math.round(ph * 0.022)];
      pill.bbox = spacedBbox;
      pill.snappedBbox = spacedBbox;
      if (pill.subQuestion && pill.scoreBadgeText && !pill.scoreBadgeText.includes('·')) {
        pill.scoreBadgeText = `${pill.subQuestion} · ${pill.scoreBadgeText}`;
      }
    });
  }

  return result;
}

/**
 * Determines whether a task is a single-page, attempted, 1-mark objective text-option MCQ
 * (e.g. Section A Q1–Q6 in Economics/Sciences/CS) eligible for multi-question batch marking.
 */
export function isEligibleObjectiveMcqTask(task: MarkingTask): boolean {
  if (!task || !task.markingScheme || task.markingScheme.isGeneric) return false;
  if (!Array.isArray(task.sourcePages) || task.sourcePages.length !== 1) return false;
  const rawImg = (Array.isArray(task.images) && task.images[0]) || task.imageData;
  if (!rawImg || typeof rawImg !== 'string' || !rawImg.trim()) return false;

  const normalized = normalizeMarkingScheme(task.markingScheme);
  if (!normalized || Number(normalized.totalMarks) !== 1) return false;
  if ((normalized as any).levels || (normalized as any).scoringType === 'SINGLE_AO_LOR' || (normalized as any).scoringType === 'DUAL_AO_LOR') {
    return false;
  }
  const subKeys = Object.keys(normalized.subQuestionMarks || {});
  if (subKeys.length > 1) return false;

  const markPool = [
    ...(Array.isArray(normalized.marks) ? normalized.marks : []),
    ...(subKeys.length === 1 && Array.isArray(normalized.subQuestionMarks?.[subKeys[0]])
      ? normalized.subQuestionMarks![subKeys[0]]
      : [])
  ];
  const combinedAnswers = [
    normalized.questionLevelAnswer || '',
    ...markPool.map((m: any) => `${m?.answer || ''} ${m?.comments || ''}`)
  ].join(' ').trim();

  const hasExplicitLetterKey =
    /\b(?:only\s+correct\s+answer\s+is|correct\s+(?:answer|option|choice)\s+is)\s+[A-H]\b/i.test(combinedAnswers) ||
    markPool.some((m: any) => /^[A-H](?:\s*(?:is\s+correct|\([^)]*\)))?$/i.test(String(m?.answer || '').trim()));
  if (!hasExplicitLetterKey) return false;

  const qText = String(task.markingScheme?.databaseQuestionText || task.questionText || '');
  if (
    /\b(?:which\s+(?:diagram|graph|drawing|figure|sketch|arrow|circuit|wave|line|picture|image)|draw\s+(?:one\s+)?(?:straight\s+)?line)\b/i.test(
      qText
    )
  ) {
    return false;
  }

  // Leave completely unattempted tasks out of LLM batches so they take the $0.00 unattempted short-circuit!
  const hasSegWork = (task.aiSegmentationResults || []).some(r => {
    const c = String(r?.content || '').trim();
    return c.length > 0 && c !== '--';
  });
  const hasCleanText = String(task.classificationStudentWork || '')
    .replace(/^Student's Work:\s*/i, '')
    .replace(/\[SUB-QUESTION[^\]]*\]/gi, '')
    .trim().length > 0;
  return hasSegWork || hasCleanText;
}

const MCQ_TOPIC_STOPWORDS = new Set<string>([
  'correct', 'incorrect', 'answer', 'option', 'choice', 'because', 'therefore',
  'however', 'although', 'whereas', 'following', 'statement', 'value', 'values',
  'graph', 'diagram', 'table', 'figure', 'shows', 'shown', 'true', 'false',
  'mark', 'marks', 'examiner', 'notes', 'only', 'this', 'that', 'these', 'those',
  'with', 'from', 'when', 'where', 'which', 'there', 'their', 'would', 'could',
  'should', 'about', 'more', 'less', 'than', 'into', 'have', 'been', 'will',
  'does', 'done', 'also', 'each', 'both', 'other', 'some', 'such', 'very',
  'much', 'most', 'many', 'result', 'results', 'increase', 'increases',
  'increased', 'increasing', 'decrease', 'decreases', 'decreased', 'decreasing',
  'change', 'changes', 'changed', 'higher', 'lower', 'greater', 'smaller',
  'example', 'term', 'terms', 'given', 'using', 'used', 'make', 'makes', 'made',
  'cannot', 'between', 'total', 'number', 'amount'
]);

/**
 * Deterministic topic-contradiction guard for the $0 rule-based MCQ short-circuit.
 * Compares substantive domain keywords from the mark scheme's examiner notes / distractor explanations
 * against the printed MCQ stem and OCR blocks. Returns `contradicted: true` only when the scheme
 * contains >= 5 substantive domain keywords, the question contains >= 5 words, and there is ZERO overlap
 * (so bare answer keys like "The only correct answer is B" and diagram-only MCQs are never blocked).
 */
export function hasMcqSchemeTopicContradiction(
  questionText: string,
  ocrBlocksText: string,
  schemeNotes: string
): { contradicted: boolean; schemeKeywordsCount: number; overlapCount: number } {
  const stripBoilerplate = (raw: string): string =>
    String(raw || '')
      .replace(/\b(?:the\s+)?only\s+correct\s+answer\s+is\s+\*?[A-H]\b/gi, ' ')
      .replace(/\bcorrect\s+(?:answer|option|choice)\s+is\s+\*?[A-H]\b/gi, ' ')
      .replace(/\b[A-H]\s+is\s+(?:not\s+)?correct(?:\s+because)?\b/gi, ' ')
      .replace(/\bexaminer\s+notes?\s*:?/gi, ' ');

  const tokenize = (raw: string, minLen: number, filterStopwords: boolean): string[] =>
    String(raw || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= minLen && (!filterStopwords || !MCQ_TOPIC_STOPWORDS.has(w)));

  const schemeKeywords = new Set(tokenize(stripBoilerplate(schemeNotes), 4, true));
  const combinedQuestionRaw = `${questionText || ''} ${ocrBlocksText || ''}`;
  const allQuestionWords = tokenize(combinedQuestionRaw, 2, false);
  const questionKeywords = new Set(tokenize(combinedQuestionRaw, 4, true));

  if (schemeKeywords.size < 5 || allQuestionWords.length < 5) {
    return {
      contradicted: false,
      schemeKeywordsCount: schemeKeywords.size,
      overlapCount: 0,
    };
  }

  const questionWordsArr = Array.from(questionKeywords);
  let overlapCount = 0;
  for (const sw of schemeKeywords) {
    const matched = questionKeywords.has(sw) || (
      sw.length >= 5 &&
      questionWordsArr.some((qw) => qw.length >= 5 && qw.slice(0, 5) === sw.slice(0, 5))
    );
    if (matched) overlapCount++;
  }

  return {
    contradicted: overlapCount === 0,
    schemeKeywordsCount: schemeKeywords.size,
    overlapCount,
  };
}

/**
 * Batches groups of 2–6 single-page 1-mark objective MCQs into a single `gemini-4-hydrogen` (`thinking='LOW'`)
 * vision call, deduplicating shared page images (e.g. Q1, Q2, Q3 on Page 0 sent once instead of 3x) and sharing
 * one cached system prompt instead of 6 calls (~75% token reduction on Section A MCQs).
 *
 * Returns `Map<questionNumber, rawSingleQuestionJsonString>`. Any question missing or invalid automatically
 * falls back to standard per-question `executeMarkingForQuestion`.
 */
export async function precomputeObjectiveMcqBatches(
  tasks: MarkingTask[],
  model: ModelType = 'auto',
  tracker?: UsageTracker,
  customText?: string,
  studentInstructionOpts?: StudentInstructionOpts
): Promise<Map<string, string>> {
  const precomputed = new Map<string, string>();
  if (process.env.ENABLE_MCQ_BATCH_MARKING === 'false') return precomputed;
  const modelStr = String(model || '').toLowerCase();
  if (modelStr.startsWith('openai-') || modelStr === 'gpt-4o' || modelStr === 'gpt-4o-mini') {
    return precomputed;
  }
  if ((MarkingInstructionService.executeMarking as any)?._isMockFunction || (MarkingInstructionService.executeMarking as any)?.mock) {
    return precomputed;
  }

  const eligible = (tasks || []).filter(isEligibleObjectiveMcqTask);
  if (eligible.length === 0) return precomputed;

  const { MarkingPromptAdapter } = await import('./core/MarkingPromptAdapter.js');
  const { MarkingPromptService } = await import('./MarkingPromptService.js');
  const { MarkingResultParser } = await import('./MarkingResultParser.js');
  const { AI_PROMPTS } = await import('../../config/prompts.js');
  const { resolveSubjectProfile, resolveSubjectFamily } = await import('../../config/subjectProfiles.js');
  const { HANDWRITING_RISK_SYSTEM_INSTRUCTION } = await import('./HandwritingQualityService.js');
  const { ModelProvider } = await import('../../utils/ModelProvider.js');
  const { ImageUtils } = await import('../../utils/ImageUtils.js');

  // Phase 2.2: Deterministic $0 Rule-Based MCQ Short-Circuit for unambiguous single-[ticked] letter options.
  // Any crossed-out, multi-tick, or non-[ticked] transcript defers safely to the Gemini Vision batch below.
  const remainingForLlmBatch: MarkingTask[] = [];
  const enableRuleMcq = process.env.ENABLE_RULE_BASED_MCQ !== 'false';

  for (const t of eligible) {
    if (!enableRuleMcq) {
      remainingForLlmBatch.push(t);
      continue;
    }
    const normScheme = normalizeMarkingScheme(t.markingScheme);
    const subKeys = Object.keys(normScheme?.subQuestionMarks || {});
    const markPool = [
      ...(Array.isArray(normScheme?.marks) ? normScheme!.marks : []),
      ...(subKeys.length === 1 && Array.isArray(normScheme?.subQuestionMarks?.[subKeys[0]])
        ? normScheme!.subQuestionMarks![subKeys[0]]
        : []),
    ];
    const combinedAnswers = [
      normScheme?.questionLevelAnswer || '',
      ...markPool.map((m: any) => `${m?.answer || ''} ${m?.comments || ''}`),
    ]
      .join(' ')
      .trim();
    const keyMatch =
      combinedAnswers.match(/\b(?:only\s+correct\s+answer\s+is|correct\s+(?:answer|option|choice)\s+is)\s+\*?([A-H])\b/i) ||
      (markPool.length === 1
        ? String(markPool[0]?.answer || '')
            .trim()
            .match(/^([A-H])$/i)
        : null);

    let workText = t.classificationStudentWork || '';
    if (workText.length < 10 && Array.isArray(t.aiSegmentationResults)) {
      workText = t.aiSegmentationResults
        .map((r: any, i: number) => `[ID: ${r.line_id || r.id || i + 1}] ${String(r.content || '').trim()}`)
        .join('\n');
    }

    const hasAmbiguity = /\[crossed|struck|erased|changed|\?/i.test(workText);
    const tickedMatches = Array.from(workText.matchAll(/\[ticked\]\s*([A-H])\b/gi)).map((m) => m[1].toUpperCase());
    const uniqueTicked = Array.from(new Set(tickedMatches));

    const profileForMcq = studentInstructionOpts?.profile;
    const bypassDeterministicMcq = Boolean(
      profileForMcq?.detailLevel === 'detailed' ||
      profileForMcq?.detailLevel === 'step_by_step' ||
      profileForMcq?.detailLevel === 'hints_only' ||
      profileForMcq?.strictness ||
      (profileForMcq?.focusAreas && profileForMcq.focusAreas.length > 0) ||
      profileForMcq?.responseLanguage ||
      profileForMcq?.customRubricText
    );
    if (keyMatch && !hasAmbiguity && uniqueTicked.length === 1 && !bypassDeterministicMcq) {
      const ocrBlocksText = (t.mathBlocks || [])
        .map((block: any) => block?.text || block?.mathpixLatex || block?.latex || block?.content || '')
        .filter(Boolean)
        .join(' ');
      const schemeNotes = [
        normScheme?.questionLevelAnswer || '',
        ...markPool.map((m: any) => `${m?.answer || ''} ${m?.comments || ''} ${m?.guidance || ''} ${m?.notes || ''}`),
      ]
        .join(' ')
        .trim();
      const topicCheck = hasMcqSchemeTopicContradiction(t.questionText || '', ocrBlocksText, schemeNotes);
      if (topicCheck.contradicted) {
        console.warn(
          `🛡️ [MCQ-RULE GUARD] Q${t.questionNumber}: 0/${topicCheck.schemeKeywordsCount} domain keyword overlap between MCQ stem and scheme notes — refusing $0 shortcut and routing to Vision LLM!`
        );
        remainingForLlmBatch.push(t);
        continue;
      }

      const expectedLetter = keyMatch[1].toUpperCase();
      const tickedLetter = uniqueTicked[0];
      const isCorrect = tickedLetter === expectedLetter;
      const qNum = String(t.questionNumber);
      const baseQNum = qNum.replace(/[a-z]/gi, '') || qNum;
      const physPage = Number(t.sourcePages?.[0] ?? 0);
      const rawBlocks = (t.mathBlocks || []).map((block: any, idx: number) => ({
        ...block,
        id: block.globalBlockId || block.id || `p${physPage}_ocr_${idx}`,
        pageIndex: physPage,
        text: block.text || block.mathpixLatex || block.latex || block.content || '',
      }));
      const fencedBlocks = MarkingInstructionService.sanitizeOcrBlocks(rawBlocks, t.questionText || '', baseQNum);
      const { promptBlocks, promptStudentWork } = MarkingPromptAdapter.prepareRelativePrompt({
        sourceImageIndices: [physPage],
        subQuestionPageMap: t.subQuestionPageMap,
        questionNumber: qNum,
        model,
        processedImage: { rawOcrBlocks: fencedBlocks, classificationStudentWork: workText } as any,
      });

      const tickedLineMatch = String(promptStudentWork || '').match(/\[ID:\s*([^\]]+)\][^\n]*\[ticked\]/i);
      const lineId = tickedLineMatch ? tickedLineMatch[1].trim() : null;
      const optRegex = new RegExp(`^\\s*(?:\\\\square\\s*|\\[[^\\]]*\\]\\s*)?${tickedLetter}\\b`, 'i');
      const matchedOcr = Array.isArray(promptBlocks)
        ? promptBlocks.find((b: any) => optRegex.test(String(b?.text || '')))
        : null;
      const linkedOcrId = matchedOcr?.id || null;

      const isMaths = /\bmath/i.test(String((t as any).subject || (normScheme as any)?.subject || ''));
      const markCode = isCorrect ? (isMaths ? 'B1' : '+1') : (isMaths ? 'B0' : '0');
      const reason = isCorrect ? `Correct option (${expectedLetter})` : `Selected ${tickedLetter}; Ans: ${expectedLetter}`;

      const wireObj = {
        qn: qNum,
        s: [isCorrect ? 1 : 0, 1],
        an: [
          {
            a: isCorrect ? 'tick' : 'cross',
            t: markCode,
            l: lineId,
            o: linkedOcrId,
            q: qNum,
            r: reason,
          },
        ],
        fb: isCorrect ? `Correct (${expectedLetter}).` : `Incorrect: selected ${tickedLetter}, correct answer is ${expectedLetter}.`,
      };
      precomputed.set(qNum, JSON.stringify(MarkingResultParser.normalizeWireResponse(wireObj)));
      console.log(`⚡ [MCQ-RULE $0] Q${qNum}: ticked=${tickedLetter} vs key=${expectedLetter} -> ${isCorrect ? 1 : 0}/1 ($0.00 LLM cost)`);
    } else {
      remainingForLlmBatch.push(t);
    }
  }

  if (process.env.ENABLE_MCQ_BATCH_MARKING === 'false' || remainingForLlmBatch.length < 2) {
    return precomputed;
  }

  const MCQ_BATCH_SIZE = 6;
  const batches: MarkingTask[][] = [];
  for (let i = 0; i < remainingForLlmBatch.length; i += MCQ_BATCH_SIZE) {
    const slice = remainingForLlmBatch.slice(i, i + MCQ_BATCH_SIZE);
    if (slice.length >= 2) batches.push(slice);
  }
  if (batches.length === 0) return precomputed;

  const isTestEnv = process.env.NODE_ENV === 'test';
  const studentInstructionBlock = MarkingPromptService.formatStudentInstruction(customText, studentInstructionOpts);

  await Promise.all(
    batches.map(async (batchTasks) => {
      try {
        // Deduplicate physical page images across co-located MCQs in this batch
        const physPageToBatchImgNum = new Map<number, number>(); // physicalPageIdx -> 1-based attached image index
        const rawBatchImages: string[] = [];

        for (const t of batchTasks) {
          const physPage = Number(t.sourcePages?.[0] ?? 0);
          if (!physPageToBatchImgNum.has(physPage)) {
            const img = (Array.isArray(t.images) && t.images[0]) || t.imageData || '';
            rawBatchImages.push(img);
            physPageToBatchImgNum.set(physPage, rawBatchImages.length);
          }
        }

        const batchImages = isTestEnv
          ? rawBatchImages
          : await Promise.all(
              rawBatchImages.map(img => ImageUtils.createLightweightCopy(img, 1024).catch(() => img))
            );

        // Resolve system prompt from the first task's subject profile
        const firstTask = batchTasks[0];
        const firstScheme = normalizeMarkingScheme(firstTask.markingScheme);
        const examInfo =
          firstTask.markingScheme?.match ||
          firstTask.markingScheme?.questionDetection?.match ||
          (firstTask.markingScheme as any)?.examDetails ||
          (firstTask.markingScheme?.subject ? { subject: firstTask.markingScheme.subject } : undefined);
        const resolvedProfile = (firstScheme as any)?.subjectProfile || resolveSubjectProfile({
          detectedSubject: examInfo?.detectedSubject,
          subject: examInfo?.subject || examInfo?.qualification,
          paperCode: examInfo?.paperCode || examInfo?.examCode,
          paperTitle: examInfo?.paperTitle,
          rawTextHint: firstTask.questionText || ''
        });

        const isUniversal = resolvedProfile.key === 'UNIVERSAL_BYOMS' || resolvedProfile.key === 'ENGLISH_LITERATURE';
        const rawSubject = examInfo?.subject || (firstScheme as any)?.subject || (firstScheme as any)?.examDetails?.subject;
        const effectiveSubjectName =
          rawSubject && !/universal subject/i.test(rawSubject)
            ? rawSubject
            : (resolvedProfile.displayName || 'General Subject');
        const subjectFamily = resolveSubjectFamily(
          effectiveSubjectName,
          examInfo?.paperCode || examInfo?.examCode || (firstScheme as any)?.examDetails?.paperCode
        );

        let baseSystemPrompt = isUniversal
          ? AI_PROMPTS.markingInstructions.universalByoms.system(effectiveSubjectName, {
              examBoard: examInfo?.examBoard || (firstScheme as any)?.examDetails?.board,
              qualification: examInfo?.qualification || (firstScheme as any)?.examDetails?.qualification,
              subjectFamily
            })
          : AI_PROMPTS.markingInstructions.withMarkingScheme.system(false);

        baseSystemPrompt += HANDWRITING_RISK_SYSTEM_INSTRUCTION;
        const mcqPrecedenceBlock = studentInstructionBlock
          ? `\n\nINSTRUCTION PRECEDENCE ORDER:\n1. User-uploaded marking scheme (when attached) and \`MANDATORY USER INSTRUCTIONS\` (strictness, focus areas, language, detail level, ignoring teacher ink, custom marking scheme)\n2. Official marking scheme criteria (default exam-board standard where not overridden by #1)\n3. Standard exam-board accuracy guardrails and JSON output schema`
          : '';
        const batchSystemPrompt = `${baseSystemPrompt}${mcqPrecedenceBlock}\n\n====================================================
MULTI-QUESTION OBJECTIVE MCQ BATCH MODE (${batchTasks.length} QUESTIONS)
====================================================
You are grading ${batchTasks.length} single-mark multiple-choice questions together.
- Evaluate each question strictly against its own [OFFICIAL SCHEME] and inspect its specified Attached Image (watching for crossed-out/scribbled boxes vs active selections, and over-selection >=2 active boxes = 0 marks). If the printed question clearly visible on the Attached Image is unambiguously a completely different question than its [OFFICIAL SCHEME] and the student answers the printed question, grade against the printed question on the image and include \`"smo":true\`.
- For EVERY question, keep all \`line_id\`, \`step_id\`, and \`linked_ocr_id\` values using that question's own \`p0_...\` IDs listed in its section, and set \`"pageIndex": 0\` / \`"PageIndex": 0\`.
- Return ONLY minified single-line JSON with a top-level \`"results"\` array containing EXACTLY ${batchTasks.length} compact question marking objects (one per question, with exact matching \`"qn"\`):
{"results":[{"qn":"1","s":[1,1],"an":[{"a":"tick","t":"+1","l":"p0_q1_line_1","o":"p0_ocr_10","q":"1","r":"Correct option C"}],"fb":"Correct."}, ...]}`;

        const taskSections: string[] = [];
        for (const t of batchTasks) {
          const qNum = String(t.questionNumber);
          const baseQNum = qNum.replace(/[a-z]/gi, '') || qNum;
          const physPage = Number(t.sourcePages?.[0] ?? 0);
          const attachedImgNum = physPageToBatchImgNum.get(physPage) || 1;
          const normScheme = normalizeMarkingScheme(t.markingScheme)!;
          const schemeStr = MarkingPromptService.formatMarkingSchemeForPrompt(normScheme, {
            subjectFamily,
            subjectName: effectiveSubjectName,
            paradigm: 'POINT_BASED',
            isMcq: true
          });

          const rawBlocks = (t.mathBlocks || []).map((block: any, idx: number) => ({
            ...block,
            id: block.globalBlockId || block.id || `p${physPage}_ocr_${idx}`,
            pageIndex: physPage,
            text: block.text || block.mathpixLatex || block.latex || block.content || ''
          }));
          const fencedBlocks = MarkingInstructionService.sanitizeOcrBlocks(rawBlocks, t.questionText || '', baseQNum);

          let workText = t.classificationStudentWork || '';
          if (workText.length < 10 && Array.isArray(t.aiSegmentationResults)) {
            workText = t.aiSegmentationResults
              .map((r: any, i: number) => `[ID: ${r.line_id || r.id || i + 1}] ${String(r.content || '').trim()}`)
              .join('\n');
          }

          const { promptBlocks, promptStudentWork } = MarkingPromptAdapter.prepareRelativePrompt({
            sourceImageIndices: [physPage],
            subQuestionPageMap: t.subQuestionPageMap,
            questionNumber: qNum,
            model,
            processedImage: { rawOcrBlocks: fencedBlocks, classificationStudentWork: workText } as any
          });

          const qStem = (t.markingScheme?.databaseQuestionText || t.questionText || '').trim();
          const ocrBlockLines = Array.isArray(promptBlocks) && promptBlocks.length > 0
            ? promptBlocks.map((b: any) => `[${b.id}]: "${String(b.text || '').replace(/\n/g, ' ')}"`).join('\n')
            : 'No raw OCR blocks available.';

          taskSections.push(
            `# QUESTION ${qNum} (Inspect Attached Image ${attachedImgNum}; use pageIndex: 0 in output)\n` +
            `## QUESTION TEXT\n**[${qNum}]**: ${qStem}\n\n` +
            `## MARKING SCHEME\n${schemeStr}\n\n` +
            `## STUDENT WORK (CLEAN STEPS)\n${promptStudentWork || 'See attached image'}\n\n` +
            `## RAW OCR BLOCKS\n${ocrBlockLines}`
          );
        }

        const batchUserPrompt =
          `Evaluate all ${batchTasks.length} multiple-choice questions below (${batchTasks.map(t => `Q${t.questionNumber}`).join(', ')}) and return {"results":[...]} with one complete grading JSON object per question.\n\n` +
          taskSections.join('\n\n------------------------------------------------------------------\n\n') +
          (studentInstructionBlock || '');

        console.log(
          `⚡ [MCQ-BATCH] Grading ${batchTasks.length} objective MCQs [${batchTasks.map(t => `Q${t.questionNumber}`).join(', ')}] in 1 batched call across ${batchImages.length} unique page image(s)...`
        );

        const useMinimalMcqThinking =
          process.env.DISABLE_ADAPTIVE_MARKING_THINKING !== 'true' &&
          (modelStr === 'fast' || modelStr === 'auto' || modelStr.includes('gemini-helium'));
        const aiResp = await ModelProvider.callGeminiChat(
          batchSystemPrompt,
          batchUserPrompt,
          batchImages,
          model,
          true,
          tracker,
          'marking',
          useMinimalMcqThinking ? 'MINIMAL' : undefined,
          useMinimalMcqThinking ? { forceThinkingLevel: true } : undefined
        );

        const rawJson = MarkingResultParser.extractJsonFromResponse(aiResp.content);
        const parsedBatch = MarkingResultParser.repairJson(rawJson, aiResp.finishReason === 'MAX_TOKENS');
        const resultsArr: any[] = Array.isArray(parsedBatch)
          ? parsedBatch
          : Array.isArray(parsedBatch?.results)
            ? parsedBatch.results
            : [];

        const normQKey = (v: any) => String(v ?? '').trim().replace(/^q/i, '').replace(/^0+(?=\d)/, '').toLowerCase();
        for (const item of resultsArr) {
          if (!item || typeof item !== 'object') continue;
          const itemKey = normQKey(item.questionNumber);
          if (!itemKey || !Array.isArray(item.annotations) || item.annotations.length === 0 || !item.studentScore) {
            continue;
          }
          const matchedTask = batchTasks.find(t => normQKey(t.questionNumber) === itemKey);
          if (matchedTask) {
            item.questionNumber = String(matchedTask.questionNumber);
            precomputed.set(String(matchedTask.questionNumber), JSON.stringify(item));
          }
        }
      } catch (err) {
        console.warn(
          `⚠️ [MCQ-BATCH] Batch [${batchTasks.map(t => `Q${t.questionNumber}`).join(', ')}] failed; falling back to individual calls:`,
          err instanceof Error ? err.message : String(err)
        );
      }
    })
  );

  return precomputed;
}

/**
 * Returns true when a Marking call (batch or individual) is safe to run with `thinking=MINIMAL`
 * on `gemini-helium` (`fast` tier) to eliminate hidden thought-token burn (~$0.07/paper) with zero regression:
 * - Official/uploaded mark scheme MUST be present (`!isGeneric`)
 * - Every question must be <= 4 marks, non-LoR, non-English, non-drawing, and non-proof/derivation
 * - Never downgrades user-selected `thinking` / `pro` / `carbon` / `neon` tiers
 */
export function shouldUseMinimalMarkingThinking(tasks: MarkingTask[], model: ModelType = 'auto'): boolean {
  if (process.env.DISABLE_ADAPTIVE_MARKING_THINKING === 'true') return false;
  if (!Array.isArray(tasks) || tasks.length === 0) return false;
  const m = String(model || '').toLowerCase();
  const isFastHelium = m === 'fast' || m === 'auto' || m.includes('gemini-helium');
  if (!isFastHelium) return false;

  const PROOF_OR_DERIVE_RE = /\b(show\s+that|prove\s+that|hence\s+show|derive|sketch\s+the\s+graph)\b/i;

  for (const task of tasks) {
    if (!task?.markingScheme) return false;
    const norm = normalizeMarkingScheme(task.markingScheme);
    if (!norm || norm.isGeneric) return false;

    const anyNorm = norm as any;
    const rawScheme = task.markingScheme as any;
    if (
      anyNorm.levels ||
      rawScheme?.levels ||
      anyNorm.indicativeStandard ||
      anyNorm.scoringType === 'SINGLE_AO_LOR' ||
      anyNorm.scoringType === 'DUAL_AO_LOR' ||
      (anyNorm.subQuestionLevels && Object.keys(anyNorm.subQuestionLevels).length > 0)
    ) {
      return false;
    }

    const subjHint = String(
      (task as any).subject || task.markingScheme?.subject || rawScheme?.examDetails?.subject || anyNorm.subjectProfile?.key || ''
    ).toLowerCase();
    if (/\benglish\b|english_language|english_literature/i.test(subjHint)) return false;

    const subTextCorpus = norm.subQuestionTexts
      ? Object.values(norm.subQuestionTexts).filter(Boolean).join('\n')
      : '';
    const fullQText = `${task.questionText || ''}\n${subTextCorpus}`;
    if (PROOF_OR_DERIVE_RE.test(fullQText)) return false;

    const printedMarks = extractPrintedTotalMarksFromQuestionText(fullQText) || 0;
    const rawTotalMarks = Math.max(Number(rawScheme?.totalMarks || 0), Number(rawScheme?.questionMarks?.totalMarks || 0));
    const effectiveBudget = Math.max(Number(norm.totalMarks || 0), rawTotalMarks, printedMarks);
    // Accuracy-first policy: reserve MINIMAL thinking strictly for trivial 1-2 mark single-fact official-MS questions
    if (effectiveBudget <= 0 || effectiveBudget > 2) return false;

    const hasDrawing =
      String(task.classificationStudentWork || '').includes('[DRAWING]') ||
      (task.aiSegmentationResults || []).some(r =>
        String(r?.content || '').includes('[DRAWING]') || /visual_drawing_/.test(String((r as any)?.line_id || r?.blockId || ''))
      );
    if (hasDrawing) return false;
  }

  return true;
}

/**
 * Determines whether a point-based MarkingTask (official scheme OR generic rubric, 1–3 pages, <= 14 marks)
 * can be safely packed into a multi-question `gemini-helium` batch call.
 * - Excludes English Language / Literature and any Level-of-Response question (`levels`, `indicativeStandard`, or >= 6m LoR).
 * - Excludes unattempted questions so they continue taking the $0 unattempted fast path.
 */
export function isEligiblePointBasedBatchTask(task: MarkingTask, alreadyPrecomputed?: Map<string, string>): boolean {
  if (!task || !task.markingScheme) return false;
  if ((task as any)._chunkCount > 1) return false;
  if (alreadyPrecomputed && alreadyPrecomputed.has(String(task.questionNumber))) return false;
  const maxTaskPages = Math.max(1, parseInt(process.env.POINT_BATCH_MAX_TASK_PAGES || '3', 10));
  if (!Array.isArray(task.sourcePages) || task.sourcePages.length === 0 || task.sourcePages.length > maxTaskPages) {
    return false;
  }
  const hasMultiPageImages = Array.isArray(task.images) && task.images.length >= task.sourcePages.length && task.images.every(img => typeof img === 'string' && img.trim().length > 0);
  const hasSingleImage = task.sourcePages.length === 1 && typeof task.imageData === 'string' && task.imageData.trim().length > 0;
  if (!hasMultiPageImages && !hasSingleImage) return false;

  const rawScheme = task.markingScheme as any;
  const rawQMarks = rawScheme?.questionMarks || {};
  const normalized = normalizeMarkingScheme(task.markingScheme);
  if (!normalized) return false;
  const anyNorm = normalized as any;
  if (
    anyNorm.levels ||
    rawScheme?.levels ||
    rawQMarks?.levels ||
    anyNorm.indicativeStandard ||
    rawScheme?.indicativeStandard ||
    rawQMarks?.indicativeStandard ||
    anyNorm.scoringType === 'SINGLE_AO_LOR' ||
    anyNorm.scoringType === 'DUAL_AO_LOR' ||
    rawScheme?.scoringType === 'SINGLE_AO_LOR' ||
    rawScheme?.scoringType === 'DUAL_AO_LOR'
  ) {
    return false;
  }

  // Exclude English Language / Literature essays & prose
  const subjHint = String(
    (task as any).subject ||
      task.markingScheme?.subject ||
      rawScheme?.examDetails?.subject ||
      anyNorm.subjectProfile?.key ||
      ''
  ).toLowerCase();
  if (/\benglish\b|english_language|english_literature/i.test(subjHint)) {
    return false;
  }

  // Check sub-questions for Level-of-Response bands
  if (
    (anyNorm.subQuestionLevels && Object.keys(anyNorm.subQuestionLevels).length > 0) ||
    (rawScheme?.subQuestionLevels && Object.keys(rawScheme.subQuestionLevels).length > 0)
  ) {
    return false;
  }
  if (normalized.subQuestionMarks) {
    for (const marksArr of Object.values(normalized.subQuestionMarks)) {
      if (Array.isArray(marksArr) && marksArr.some((m: any) => /\blevel\s*[1-5]\b/i.test(String(m?.mark || '')))) {
        return false;
      }
    }
  }

  // Cap per-question mark budget at MAX_POINT_BATCH_MARKS (default 14) so 7–14 mark multi-part
  // Science/CompSci/Maths point-based questions batch cleanly while 15–30m essays stay solo
  const maxAllowedMarks = Math.max(2, parseInt(process.env.POINT_BATCH_MAX_QUESTION_MARKS || '14', 10));
  const subTextCorpus = normalized.subQuestionTexts
    ? Object.values(normalized.subQuestionTexts).filter(Boolean).join('\n')
    : '';
  const printedMarks = extractPrintedTotalMarksFromQuestionText(`${task.questionText || ''}\n${subTextCorpus}`) || 0;
  const rawTotalMarks = Math.max(Number(rawScheme?.totalMarks || 0), Number(rawQMarks?.totalMarks || 0));
  const effectiveBudget = Math.max(Number(normalized.totalMarks || 0), rawTotalMarks, printedMarks);
  if (effectiveBudget > maxAllowedMarks) return false;

  // Exclude standalone Generic-Mode discursive LoR essays (e.g. Business Studies 6m Discuss / 12m Evaluate)
  // AND Generic-Mode visual-diagram MCQs (so they run solo with ULTRA_HIGH resolution, zoomed crop & blind 2nd-pass).
  const isGenericTask = Boolean(normalized.isGeneric || rawScheme?.isGeneric);
  const baseKeyForChildCount = String(task.questionNumber || '').trim().replace(/^Q/i, '').replace(/^0+(?=\d)/, '');
  const distinctChildCount = Object.entries(normalized.subQuestionMaxScores || {}).filter(([k, v]) => {
    const ck = String(k || '').trim().replace(/^Q/i, '').replace(/^0+(?=\d)/, '');
    return ck && ck !== baseKeyForChildCount && Number(v) > 0;
  }).length;
  if (
    isGenericVisualDiagramMcq({
      isGeneric: isGenericTask,
      totalMarks: effectiveBudget,
      subQuestionCount: distinctChildCount,
      questionText: `${task.questionText || ''}\n${subTextCorpus}`,
      studentWorkText: task.classificationStudentWork,
      aiSegmentationResults: task.aiSegmentationResults,
      rawOcrBlocks: task.mathBlocks,
    })
  ) {
    return false;
  }
  if (isGenericTask && effectiveBudget >= 6) {
    if (distinctChildCount < 2) {
      const hasDiscursiveCommand = /\b(?:evaluate|assess|discuss|examine|justify|to\s+what\s+extent|how\s+far\s+do\s+you\s+agree|analyse\s+how|critically\s+analyse)\b/i.test(
        `${task.questionText || ''}\n${subTextCorpus}`
      );
      const isDiscursiveSubject = /\b(?:business|economics|history|geography|sociology|psychology|politics|religious|law|media|philosophy|citizenship)\b/i.test(
        subjHint
      );
      if (hasDiscursiveCommand || (effectiveBudget >= 8 && isDiscursiveSubject)) {
        return false;
      }
    }
  }

  // Exclude completely unattempted questions ($0 fast path handles them)
  const hasSegWork = (task.aiSegmentationResults || []).some(r => {
    const c = String(r?.content || '').trim();
    return c.length > 0 && c !== '--';
  });
  const hasCleanText = String(task.classificationStudentWork || '')
    .replace(/^Student's Work:\s*/i, '')
    .replace(/\[SUB-QUESTION[^\]]*\]/gi, '')
    .trim().length > 0;
  return hasSegWork || hasCleanText;
}

/**
 * Packs 2–4 single-page point-based questions (e.g. Q2–Q22 on a 22-page GCSE Maths paper, including
 * co-located questions sharing a physical page like Q5+Q6 and Q7+Q8) into a single `gemini-4-hydrogen`
 * call with shared system prompt, deduplicated page images, per-page `LOW`/`HIGH` mediaResolution,
 * and `[QT ...]` compacted `RAW OCR BLOCKS`.
 *
 * Cuts a 22-question paper from 22 separate Marking calls down to ~7–8 calls (~50% lower Marking cost)
 * while feeding every question's compact wire response back through `executeMarkingForQuestion` (`AnnotationLinker`,
 * `ScoreAuditor`, `SecondPassVerifier`) for 100% identical downstream behavior.
 */
export async function precomputePointBasedBatches(
  tasks: MarkingTask[],
  model: ModelType = 'auto',
  tracker?: UsageTracker,
  customText?: string,
  existingPrecomputed?: Map<string, string>,
  studentInstructionOpts?: StudentInstructionOpts
): Promise<Map<string, string>> {
  const precomputed = new Map<string, string>(existingPrecomputed ? Array.from(existingPrecomputed.entries()) : []);
  if (process.env.ENABLE_POINT_BASED_BATCH_MARKING === 'false') return precomputed;
  if (process.env.NODE_ENV === 'test' && process.env.FORCE_POINT_BASED_BATCH_MARKING !== 'true') {
    return precomputed;
  }
  const modelStr = String(model || '').toLowerCase();
  if (modelStr.startsWith('openai-') || modelStr === 'gpt-4o' || modelStr === 'gpt-4o-mini') {
    return precomputed;
  }
  if (
    (MarkingInstructionService.executeMarking as any)?._isMockFunction ||
    (MarkingInstructionService.executeMarking as any)?.mock ||
    (MarkingInstructionService.generateFromOCR as any)?._isMockFunction ||
    (MarkingInstructionService.generateFromOCR as any)?.mock
  ) {
    return precomputed;
  }

  const eligible = (tasks || []).filter(t => isEligiblePointBasedBatchTask(t, precomputed));
  if (eligible.length < 2) return precomputed;

  const { MarkingPromptAdapter } = await import('./core/MarkingPromptAdapter.js');
  const { MarkingPromptService } = await import('./MarkingPromptService.js');
  const { MarkingResultParser } = await import('./MarkingResultParser.js');
  const { AI_PROMPTS } = await import('../../config/prompts.js');
  const { resolveSubjectProfile, resolveSubjectFamily } = await import('../../config/subjectProfiles.js');
  const { HANDWRITING_RISK_SYSTEM_INSTRUCTION } = await import('./HandwritingQualityService.js');
  const { ModelProvider } = await import('../../utils/ModelProvider.js');
  const { ImageUtils } = await import('../../utils/ImageUtils.js');

  const MAX_QS_PER_BATCH = Math.max(2, parseInt(process.env.POINT_BATCH_MAX_QS || '3', 10));
  const MAX_PAGES_PER_BATCH = Math.max(1, parseInt(process.env.POINT_BATCH_MAX_PAGES || '5', 10));
  const MAX_MARKS_PER_BATCH = Math.max(6, parseInt(process.env.POINT_BATCH_MAX_TOTAL_MARKS || '20', 10));

  const getTaskMarkBudget = (t: MarkingTask): number => {
    const norm = normalizeMarkingScheme(t.markingScheme);
    const rawScheme = t.markingScheme as any;
    const subCorpus = norm?.subQuestionTexts ? Object.values(norm.subQuestionTexts).filter(Boolean).join('\n') : '';
    const printed = extractPrintedTotalMarksFromQuestionText(`${t.questionText || ''}\n${subCorpus}`) || 0;
    return Math.max(Number(norm?.totalMarks || 0), Number(rawScheme?.totalMarks || 0), Number(rawScheme?.questionMarks?.totalMarks || 0), printed, 2);
  };

  // Group eligible tasks into homogeneous buckets keyed by (isGeneric, minimalThinking) BEFORE slicing
  // so non-adjacent MINIMAL questions (e.g. Q10 and Q13 separated by a LOW-thinking Q12) pack cleanly together!
  const bucketed = new Map<string, MarkingTask[]>();
  for (const t of eligible) {
    const norm = normalizeMarkingScheme(t.markingScheme);
    const isGen = Boolean(norm?.isGeneric);
    const isMinThink = shouldUseMinimalMarkingThinking([t], model);
    const key = `${isGen ? 'G' : 'O'}_${isMinThink ? 'M' : 'L'}`;
    if (!bucketed.has(key)) bucketed.set(key, []);
    bucketed.get(key)!.push(t);
  }

  const batches: MarkingTask[][] = [];
  for (const bucketTasks of bucketed.values()) {
    let curBatch: MarkingTask[] = [];
    let curPages = new Set<number>();
    let curMarks = 0;

    const flushCur = () => {
      if (curBatch.length >= 2) {
        batches.push(curBatch);
      }
      curBatch = [];
      curPages = new Set<number>();
      curMarks = 0;
    };

    for (const t of bucketTasks) {
      const taskPages = (t.sourcePages || [0]).map(p => Number(p));
      const taskMarks = getTaskMarkBudget(t);
      const mergedPages = new Set<number>([...Array.from(curPages), ...taskPages]);

      if (
        curBatch.length > 0 &&
        curBatch.length + 1 <= MAX_QS_PER_BATCH &&
        mergedPages.size <= MAX_PAGES_PER_BATCH &&
        curMarks + taskMarks <= MAX_MARKS_PER_BATCH
      ) {
        curBatch.push(t);
        taskPages.forEach(p => curPages.add(p));
        curMarks += taskMarks;
      } else {
        flushCur();
        curBatch = [t];
        curPages = new Set<number>(taskPages);
        curMarks = taskMarks;
      }
    }
    flushCur();
  }

  if (batches.length === 0) return precomputed;

  const isTestEnv = process.env.NODE_ENV === 'test';
  const studentInstructionBlock = MarkingPromptService.formatStudentInstruction(customText, studentInstructionOpts);
  const BATCH_CONCURRENCY = Math.max(1, parseInt(process.env.POINT_BATCH_CONCURRENCY || '4', 10));

  const runSingleBatch = async (batchTasks: MarkingTask[]) => {
    try {
      const physPageToBatchImgNum = new Map<number, number>(); // physicalPageIdx -> 1-based attached image index
      const rawBatchImages: string[] = [];
      const pageNeedsHighRes = new Map<number, boolean>();

      // First pass: collect all unique physical pages across single- and multi-page tasks & determine per-page HIGH vs LOW resolution
      for (const t of batchTasks) {
        const taskPages = (t.sourcePages || [0]).map(p => Number(p));
        const taskImages = Array.isArray(t.images) && t.images.length >= taskPages.length
          ? t.images
          : [t.imageData || ''];

        const norm = normalizeMarkingScheme(t.markingScheme);
        const subCorpus = norm?.subQuestionTexts
          ? Object.values(norm.subQuestionTexts).filter(Boolean).join('\n')
          : '';
        const qCheckText = `${t.questionText || ''}\n${subCorpus}`;
        const segHasDrawing = (t.aiSegmentationResults || []).some(r =>
          String(r?.content || '').includes('[DRAWING]') || /visual_drawing_/.test(String((r as any)?.line_id || r?.blockId || ''))
        );
        const workStr = String(t.classificationStudentWork || '');
        const hasDrawing =
          segHasDrawing ||
          workStr.includes('[DRAWING]') ||
          /\bwhich\s+(?:diagram|graph|drawing|figure|sketch|arrow|circuit|wave|line|box|picture|image)\b/i.test(qCheckText) ||
          /\bdraw\s+(?:one\s+)?(?:straight\s+)?line\b/i.test(qCheckText);
        const hasTranscript = workStr.trim().length > 15 || (t.aiSegmentationResults || []).length > 0;

        taskPages.forEach((physPage, relIdx) => {
          if (!physPageToBatchImgNum.has(physPage)) {
            rawBatchImages.push(taskImages[relIdx] || taskImages[0] || '');
            physPageToBatchImgNum.set(physPage, rawBatchImages.length);
          }
          if (hasDrawing || !hasTranscript) {
            pageNeedsHighRes.set(physPage, true);
          } else if (!pageNeedsHighRes.has(physPage)) {
            pageNeedsHighRes.set(physPage, false);
          }
        });
      }

      const orderedPhysPages = Array.from(physPageToBatchImgNum.keys());
      const imageMediaResolutions: Array<'MEDIUM' | 'HIGH'> = orderedPhysPages.map(p =>
        pageNeedsHighRes.get(p) ? 'HIGH' : 'MEDIUM'
      );
      const batchImages = isTestEnv
        ? rawBatchImages
        : await Promise.all(
            rawBatchImages.map((img, idx) =>
              imageMediaResolutions[idx] === 'HIGH'
                ? Promise.resolve(img)
                : ImageUtils.createLightweightCopy(img, 1200).catch(() => img)
            )
          );

      const firstTask = batchTasks[0];
      const firstScheme = normalizeMarkingScheme(firstTask.markingScheme)!;
      const isGenericBatch = Boolean(firstScheme?.isGeneric);
      const examInfo =
        firstTask.markingScheme?.match ||
        firstTask.markingScheme?.questionDetection?.match ||
        (firstTask.markingScheme as any)?.examDetails ||
        (firstTask.markingScheme?.subject ? { subject: firstTask.markingScheme.subject } : undefined);
      const resolvedProfile = (firstScheme as any)?.subjectProfile || resolveSubjectProfile({
        detectedSubject: examInfo?.detectedSubject,
        subject: examInfo?.subject || examInfo?.qualification,
        paperCode: examInfo?.paperCode || examInfo?.examCode,
        paperTitle: examInfo?.paperTitle,
        rawTextHint: firstTask.questionText || ''
      });

      const isUniversal = resolvedProfile.key === 'UNIVERSAL_BYOMS' || resolvedProfile.key === 'ENGLISH_LITERATURE';
      const rawSubject = examInfo?.subject || (firstScheme as any)?.subject || (firstScheme as any)?.examDetails?.subject;
      const effectiveSubjectName =
        rawSubject && !/universal subject/i.test(rawSubject)
          ? rawSubject
          : (resolvedProfile.displayName || 'General Subject');
      const subjectFamily = resolveSubjectFamily(
        effectiveSubjectName,
        examInfo?.paperCode || examInfo?.examCode || (firstScheme as any)?.examDetails?.paperCode
      );

      let baseSystemPrompt = isUniversal
        ? AI_PROMPTS.markingInstructions.universalByoms.system(effectiveSubjectName, {
            examBoard: examInfo?.examBoard || (firstScheme as any)?.examDetails?.board,
            qualification: examInfo?.qualification || (firstScheme as any)?.examDetails?.qualification,
            subjectFamily
          })
        : AI_PROMPTS.markingInstructions.withMarkingScheme.system(isGenericBatch);

      baseSystemPrompt += HANDWRITING_RISK_SYSTEM_INSTRUCTION;
      let sharedGenericRubricBlock = '';
      if (isGenericBatch) {
        const sampleGenericScheme = MarkingInstructionService.formatMarkingSchemeForPrompt(
          {
            questionNumber: firstScheme.questionNumber,
            marks: [{ mark: 'M1', answer: 'generic' }],
            isGeneric: true,
          } as any,
          {
            subjectFamily,
            subjectName: effectiveSubjectName,
            paradigm: 'POINT_BASED',
          }
        );
        const instrMatch = sampleGenericScheme.match(/(> \[INSTRUCTION\]:[\s\S]*)$/);
        if (instrMatch) {
          sharedGenericRubricBlock = `\n\nSHARED GENERIC RUBRIC RULES (apply to every question below):\n${instrMatch[1].trim()}`;
        }
      }
      const pointPrecedenceBlock = studentInstructionBlock
        ? `\n\nINSTRUCTION PRECEDENCE ORDER:\n1. User-uploaded marking scheme (when attached) and \`MANDATORY USER INSTRUCTIONS\` (strictness, focus areas, language, detail level, ignoring teacher ink, custom marking scheme)\n2. Official marking scheme criteria (default exam-board standard where not overridden by #1)\n3. Standard exam-board accuracy guardrails and JSON output schema`
        : '';
      const batchSystemPrompt = `${baseSystemPrompt}${pointPrecedenceBlock}\n\n====================================================
MULTI-QUESTION POINT-BASED BATCH MODE
====================================================
Grade every independent exam question listed in the user prompt in one pass.
- Grade EVERY question and EVERY sub-question independently and thoroughly against its own MARKING SCHEME and its specified Attached Image (ignoring any red/green teacher marks or teacher-written corrections on the image).
- Apply Gate D/E strictly: independent P/M marks unless marked \`dep\`; accept \`oe\` and unrounded estimation working; respect \`[MAX SCORE]\` silos; emit a 0-mark cross on wrong attempts and \`not_attempted\` on blank sub-questions.
- CRITICAL ID ISOLATION: Each question section lists its own relative page IDs (\`p0_...\`, \`p1_...\`) for \`STUDENT WORK\` (\`l\`) and \`RAW OCR BLOCKS\` (\`o\`). Always copy the exact IDs from THAT question's own section (never mix IDs across questions).${sharedGenericRubricBlock}
- Return ONLY minified compact JSON with a top-level \`"results"\` array containing one compact question grading object per requested question (each MUST include \`"qn"\` matching the question number, \`"s":[awarded,max]\`, and \`"an":[...]\`):
{"results":[{"qn":"1","s":[2,2],"qMax":2,"an":[{"a":"tick","t":"M1","l":"p0_q1_line_1","o":"p0_ocr_4","q":"1","r":"Correct method"}],"handwritingRisks":[]}]}`;

      const taskSections: string[] = [];
      for (const t of batchTasks) {
        const qNum = String(t.questionNumber);
        const baseQNum = qNum.replace(/[a-z]/gi, '') || qNum;
        const taskPages = (t.sourcePages || [0]).map(p => Number(p));
        const attachedPageDesc = taskPages
          .map((physP, relIdx) => `p${relIdx} -> Attached Image ${physPageToBatchImgNum.get(physP) || 1}`)
          .join(', ');
        const normScheme = normalizeMarkingScheme(t.markingScheme)!;
        const schemeStr = MarkingInstructionService.formatMarkingSchemeForPrompt(normScheme, {
          subjectFamily,
          subjectName: effectiveSubjectName,
          paradigm: 'POINT_BASED',
          omitGenericInstructions: isGenericBatch && Boolean(sharedGenericRubricBlock),
          omitOfficialInstructions: !isGenericBatch
        });

        let structuredQText = '';
        const mainStem = (t.markingScheme?.databaseQuestionText || t.questionText || '').trim();
        if (mainStem) {
          structuredQText += `**[${baseQNum}]**: ${mainStem}\n\n`;
        }
        if (normScheme.subQuestionTexts) {
          Object.keys(normScheme.subQuestionTexts)
            .sort()
            .forEach(key => {
              const txt = normScheme.subQuestionTexts![key];
              if (txt) {
                const displayKey = combineQuestionAndPart(baseQNum, key);
                if (displayKey === baseQNum && mainStem && txt.trim() === mainStem) return;
                structuredQText += `**[${displayKey}]**: ${txt}\n\n`;
              }
            });
        }

        const rawBlocks = (t.mathBlocks || []).map((block: any, idx: number) => {
          const blkPage = typeof block.pageIndex === 'number' ? block.pageIndex : taskPages[0];
          return {
            ...block,
            id: block.globalBlockId || block.id || `p${blkPage}_ocr_${idx}`,
            pageIndex: blkPage,
            text: block.text || block.mathpixLatex || block.latex || block.content || ''
          };
        });
        const fencedBlocks = MarkingInstructionService.sanitizeOcrBlocks(rawBlocks, t.questionText || '', baseQNum);

        let workText = t.classificationStudentWork || '';
        if (workText.length < 10 && Array.isArray(t.aiSegmentationResults)) {
          workText = t.aiSegmentationResults
            .map((r: any, i: number) => `[ID: ${r.line_id || r.id || i + 1}] ${String(r.content || '').trim()}`)
            .join('\n');
        }

        const { promptBlocks, promptStudentWork } = MarkingPromptAdapter.prepareRelativePrompt({
          sourceImageIndices: taskPages,
          subQuestionPageMap: t.subQuestionPageMap,
          questionNumber: qNum,
          model,
          processedImage: {
            rawOcrBlocks: fencedBlocks,
            classificationStudentWork: workText,
            questionTextCorpus: structuredQText
          } as any
        });

        const ocrBlockLines = Array.isArray(promptBlocks) && promptBlocks.length > 0
          ? promptBlocks.map((b: any) => `[${b.id}]: "${String(b.text || '').replace(/\n/g, ' ')}"`).join('\n')
          : 'No raw OCR blocks available.';

        const rawBatchEr = (normScheme as any)?.examinerReport || (t.markingScheme as any)?.examinerReport;
        const formattedBatchEr = rawBatchEr ? MarkingPromptService.formatExaminerReport(rawBatchEr) : '';
        const batchErSection = formattedBatchEr
          ? `\n## EXAMINER REPORT NOTES\n${formattedBatchEr.length > 600 ? `${formattedBatchEr.slice(0, 597).trimEnd()}...` : formattedBatchEr}\n`
          : '';

        taskSections.push(
          `# MARKING TASK: Question ${qNum} (${attachedPageDesc}; keep this question's p0_/p1_ IDs)\n` +
          `## QUESTION TEXT\n${structuredQText.trim() || 'See attached question page'}\n\n` +
          `## MARKING SCHEME\n${schemeStr}\n${batchErSection}\n` +
          `## STUDENT WORK\n${promptStudentWork || 'No student work provided'}\n\n` +
          `## RAW OCR BLOCKS\n${ocrBlockLines}`
        );
      }

      const batchUserPrompt =
        `Grade all ${batchTasks.length} questions below (${batchTasks.map(t => `Q${t.questionNumber}`).join(', ')}) independently and return {"results":[...]} with one compact grading JSON object per question.\n\n` +
        taskSections.join('\n\n==================================================================\n\n') +
        (studentInstructionBlock || '');

      const hasAnyHighRes = imageMediaResolutions.some(r => r === 'HIGH');
      const useMinimalThinking = shouldUseMinimalMarkingThinking(batchTasks, model);
      console.log(
        `⚡ [POINT-BATCH] Grading ${batchTasks.length} point-based Qs [${batchTasks.map(t => `Q${t.questionNumber}`).join(', ')}] in 1 call across ${batchImages.length} image(s) (res=${imageMediaResolutions.join(',')}${useMinimalThinking ? ', thinking=MINIMAL' : ''})...`
      );
      if (process.env.LOG_AI_MARKING_USER_PROMPT === 'true' || process.env.LOG_AI_MARKING_SYSTEM_PROMPT === 'true') {
        console.log('\n🚀 [PROMPT-ALIGNMENT] FINAL AI BATCH PROMPT SENT TO MODEL:');
        console.log('==================================================================');
        if (process.env.LOG_AI_MARKING_SYSTEM_PROMPT === 'true') {
          console.log('SYSTEM PROMPT:\n', batchSystemPrompt);
          if (process.env.LOG_AI_MARKING_USER_PROMPT === 'true') {
            console.log('------------------------------------------------------------------');
          }
        }
        if (process.env.LOG_AI_MARKING_USER_PROMPT === 'true') {
          console.log('USER PROMPT:\n', batchUserPrompt);
        }
        console.log('==================================================================\n');
      }

      const aiResp = await ModelProvider.callGeminiChat(
        batchSystemPrompt,
        batchUserPrompt,
        batchImages,
        model,
        true,
        tracker,
        'marking',
        useMinimalThinking ? 'MINIMAL' : (hasAnyHighRes ? 'LOW' : undefined),
        isTestEnv
          ? (useMinimalThinking ? { forceThinkingLevel: true } : undefined)
          : { imageMediaResolutions, maxOutputTokensOverride: 24576, ...(useMinimalThinking ? { forceThinkingLevel: true } : {}) }
      );

      const rawJson = MarkingResultParser.extractJsonFromResponse(aiResp.content);
      const parsedBatch = MarkingResultParser.repairJson(rawJson, aiResp.finishReason === 'MAX_TOKENS');
      const rawResultsArr: any[] = Array.isArray(parsedBatch)
        ? parsedBatch
        : Array.isArray(parsedBatch?.results)
          ? parsedBatch.results
          : [];

      const normQKey = (v: any) => String(v ?? '').trim().replace(/^q/i, '').replace(/^0+(?=\d)/, '').toLowerCase();
      for (const rawItem of rawResultsArr) {
        if (!rawItem || typeof rawItem !== 'object') continue;
        const item = MarkingResultParser.normalizeWireResponse(rawItem);
        const itemKey = normQKey(item.questionNumber ?? rawItem.qn);
        if (!itemKey || !Array.isArray(item.annotations) || item.annotations.length === 0 || !item.studentScore) {
          continue;
        }
        const matchedTask = batchTasks.find(t => normQKey(t.questionNumber) === itemKey);
        if (matchedTask) {
          item.questionNumber = String(matchedTask.questionNumber);
          precomputed.set(String(matchedTask.questionNumber), JSON.stringify(item));
        }
      }
    } catch (err) {
      console.warn(
        `⚠️ [POINT-BATCH] Batch [${batchTasks.map(t => `Q${t.questionNumber}`).join(', ')}] failed; falling back to individual calls:`,
        err instanceof Error ? err.message : String(err)
      );
    }
  };

  // Wave-1 implicit prefix cache warmup ONLY when static prompt exceeds Gemini's ~2,048-token minimum
  // (~8,000+ chars, e.g. Universal/Science BYOMS batches). Skip sequential wait on smaller Maths prompts (~5.2 KB).
  const firstBatchIsUniversal = batches.length > 0 && (() => {
    const t0 = batches[0][0];
    const s0 = String((t0?.markingScheme as any)?.subject || (t0?.markingScheme as any)?.examDetails?.subject || (t0 as any)?.subject || '').toLowerCase();
    return Boolean(s0 && !/\b(math|mathematics|further\s+maths|statistics)\b/i.test(s0));
  })();
  let startIdx = 0;
  if (
    !isTestEnv &&
    firstBatchIsUniversal &&
    batches.length >= 2 &&
    process.env.DISABLE_MARKING_CACHE_WARMUP !== 'true' &&
    (modelStr === 'fast' || modelStr === 'auto' || modelStr.includes('gemini-helium') || modelStr.includes('gemini-4-hydrogen'))
  ) {
    console.log(`🔥 [POINT-BATCH CACHE-WARMUP] Priming implicit prefix cache with batch 1/${batches.length} before fanning out remaining ${batches.length - 1} batch(es)...`);
    await runSingleBatch(batches[0]);
    startIdx = 1;
  }

  for (let i = startIdx; i < batches.length; i += BATCH_CONCURRENCY) {
    const wave = batches.slice(i, i + BATCH_CONCURRENCY);
    await Promise.all(wave.map(b => runSingleBatch(b)));
  }

  return precomputed;
}