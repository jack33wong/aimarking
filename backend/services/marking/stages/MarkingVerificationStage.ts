/**
 * Stage 5: Point-Based Guillotine, Generic Budget Reconciliation & Score Verification Helpers
 * Extracted from `MarkingPipelineService.ts` for modular maintainability.
 */

import {
  parseAwardedMarkValue,
  computeBucketEffectiveMarkValues,
} from '../../../domain/curriculum/index.js';

export function recoverGenericTotalMarks(params: {
  task: any;
  result: any;
  finalizedAnnotations: any[];
  newAwarded: number;
  aiStatedTotalMarks?: number;
  isGenericScheme?: boolean;
  hasIncompleteBudgets?: boolean;
  aiReportedTotalMarks?: number;
  aiReportedAwardedMarks?: number;
}): void {
  const {
    task,
    result,
    finalizedAnnotations,
    newAwarded,
    aiStatedTotalMarks = 0,
    isGenericScheme = Boolean(task?.markingScheme?.isGeneric),
    hasIncompleteBudgets = false,
    aiReportedTotalMarks = aiStatedTotalMarks,
    aiReportedAwardedMarks = 0,
  } = params;

  const effectiveAiTotal = Math.max(aiReportedTotalMarks, aiStatedTotalMarks);
  const officialSchemeTotal = !isGenericScheme ? Number(task?.markingScheme?.totalMarks || 0) : 0;

  if (officialSchemeTotal > 0) {
    result.score.totalMarks = officialSchemeTotal;
    result.score.awardedMarks = Math.min(newAwarded, officialSchemeTotal);
    (result as any).totalMarks = result.score.totalMarks;
    (result as any).marks = result.score.totalMarks;
    (result as any).awardedMarks = result.score.awardedMarks;
    return;
  }

  if (isGenericScheme || effectiveAiTotal > 0 || !result.score.totalMarks || result.score.totalMarks <= 0) {
    if (effectiveAiTotal > 0) {
      result.score.totalMarks = effectiveAiTotal;
    } else {
      const inferredTotalFromAnnotations = finalizedAnnotations.reduce((sum: number, a: any) => {
        const text = (a.text || '').trim();
        const isMath = /[\\{}=\^_\(\)]/.test(text) || text.includes('sqrt') || text.includes('frac');
        if (!isMath) {
          const clean = text.replace(/[^a-zA-Z0-9]/g, '');
          const m = clean.match(/^([BMAPC])(\d+)$/i);
          if (m) {
            const num = parseInt(m[2], 10);
            return sum + (num > 0 ? num : 1);
          }
        }
        if (a.action === 'tick' || a.action === 'cross' || a.action === 'mark') {
          return sum + 1;
        }
        return sum;
      }, 0);

      result.score.totalMarks = Math.max(newAwarded, inferredTotalFromAnnotations, finalizedAnnotations.length);
    }

    if (result.score.totalMarks > 0 && result.score.awardedMarks > result.score.totalMarks) {
      result.score.awardedMarks = result.score.totalMarks;
    }

    (result as any).totalMarks = result.score.totalMarks;
    (result as any).marks = result.score.totalMarks;
    if (isGenericScheme && effectiveAiTotal > 0) {
      (result.score as any)._authoritativeGenericScore = true;
    }
    if (task.markingScheme && result.score.totalMarks > 0) {
      task.markingScheme.totalMarks = result.score.totalMarks;
      task.markingScheme.parentQuestionMarks = result.score.totalMarks;
    }

    if (
      isGenericScheme &&
      hasIncompleteBudgets &&
      aiReportedAwardedMarks > newAwarded &&
      aiReportedAwardedMarks <= result.score.totalMarks
    ) {
      const crossCount = finalizedAnnotations.filter(
        (a: any) => a.action === 'cross' || /\b(?:M0|A0|B0)\b/i.test(String(a.text || ''))
      ).length;
      if (crossCount === 0 || newAwarded + crossCount < result.score.totalMarks) {
        result.score.awardedMarks = Math.min(
          Math.max(0, result.score.totalMarks - crossCount),
          Math.max(newAwarded, aiReportedAwardedMarks)
        );
      }
    }

    (result as any).awardedMarks = result.score.awardedMarks;
  }
}

export function getAnnotationMarkVal(a: any): number {
  if (!a || a.action === 'cross') return 0;
  return parseAwardedMarkValue(a.text, a.action);
}

export function applyPointBasedGuillotine(params: {
  annotations: any[];
  questionNumber: string;
  subQuestionBudgets: Record<string, number>;
  totalBudget: number;
  isGenericScheme: boolean;
  hasIncompleteBudgets: boolean;
}): {
  finalizedAnnotations: any[];
  reconciledAwardedMarks: number;
  rawTotalAwardedMarks: number;
  hasAnyCrossOrZero: boolean;
  bypassSubGuillotineForGeneric: boolean;
} {
  const {
    annotations,
    questionNumber,
    subQuestionBudgets,
    totalBudget,
    isGenericScheme,
    hasIncompleteBudgets,
  } = params;

  const rawTotalAwardedMarks = annotations.reduce((sum: number, a: any) => sum + getAnnotationMarkVal(a), 0);
  const hasAnyCrossOrZero = annotations.some(
    (a: any) => a?.action === 'cross' || /\b[BMAPC]0\b/i.test((a?.text || '').trim())
  );
  const bypassSubGuillotineForGeneric = Boolean(
    isGenericScheme && (hasIncompleteBudgets || totalBudget <= 0 || rawTotalAwardedMarks <= totalBudget)
  );

  const priorityMap: Record<string, number> = { A: 3, B: 2, M: 1 };
  let finalizedAnnotations: any[] = [];
  const effectiveMarkValMap = new Map<any, number>();

  const computeSubGroupEffectiveValues = (annos: any[], subBudget: number) => {
    const bucketMap = computeBucketEffectiveMarkValues(annos, subBudget, { bypassSubGuillotineForGeneric: false });
    bucketMap.forEach((v, k) => effectiveMarkValMap.set(k, v));
  };

  const getEffectiveVal = (a: any): number =>
    effectiveMarkValMap.has(a) ? effectiveMarkValMap.get(a)! : getAnnotationMarkVal(a);

  if (bypassSubGuillotineForGeneric) {
    finalizedAnnotations = [...annotations];
  } else {
    const groups = new Map<string, any[]>();
    annotations.forEach((a) => {
      const rawSq = (a.subQuestion || 'root').toLowerCase();
      const sq = rawSq.replace(/^\d+/, '').replace(/[()\s]/g, '');
      if (!groups.has(sq)) groups.set(sq, []);
      groups.get(sq)!.push(a);
    });

    for (const [sq, annos] of groups.entries()) {
      const cleanDotSq = sq.replace(/^\./, '');
      let subBudget =
        subQuestionBudgets[sq] ??
        subQuestionBudgets[`${questionNumber}${sq}`] ??
        subQuestionBudgets[`${questionNumber}.${cleanDotSq}`] ??
        99;

      if (!subBudget || subBudget <= 0) {
        subBudget = 99;
      }

      computeSubGroupEffectiveValues(annos, subBudget);

      const indexedAnnos = annos.map((a, origIdx) => ({ a, origIdx }));
      indexedAnnos.sort((x, y) => {
        const pA = priorityMap[(x.a.text || '').charAt(0).toUpperCase()] || 0;
        const pB = priorityMap[(y.a.text || '').charAt(0).toUpperCase()] || 0;
        return (pB - pA) || (x.origIdx - y.origIdx);
      });

      const keptIndexed: typeof indexedAnnos = [];
      let currentSubScore = 0;

      indexedAnnos.forEach((entry) => {
        const val = getEffectiveVal(entry.a);
        if (val <= 0) {
          keptIndexed.push(entry);
          return;
        }

        if (currentSubScore + val <= subBudget) {
          keptIndexed.push(entry);
          currentSubScore += val;
        } else if (currentSubScore < subBudget) {
          console.log(`[GUILLOTINE] Q${questionNumber}${sq} Cutting mark '${entry.a.text}' to stay within budget ${subBudget}`);
        }
      });

      keptIndexed.sort((x, y) => x.origIdx - y.origIdx);
      const kept = keptIndexed.map((e) => e.a);

      if (kept.length < annos.length) {
        console.log(`[GUILLOTINE] Q${questionNumber}${sq} exceeded budget! Kept ${kept.length}/${annos.length}, Budget ${subBudget}.`);
      }
      finalizedAnnotations.push(...kept);
    }
  }

  const currentTotalAwarded = finalizedAnnotations.reduce((sum: number, a: any) => sum + getEffectiveVal(a), 0);
  if (totalBudget > 0 && currentTotalAwarded > totalBudget) {
    console.log(`[GUILLOTINE] Q${questionNumber} GLOBAL exceeded budget! Total ${totalBudget}. Executing final cut...`);
    const indexedGlobal = finalizedAnnotations.map((a, origIdx) => ({ a, origIdx }));
    indexedGlobal.sort((x, y) => {
      const pA = priorityMap[(x.a.text || '').charAt(0).toUpperCase()] || 0;
      const pB = priorityMap[(y.a.text || '').charAt(0).toUpperCase()] || 0;
      return (pB - pA) || (x.origIdx - y.origIdx);
    });

    let runningGlobal = 0;
    const globalKeptIndexed: typeof indexedGlobal = [];
    indexedGlobal.forEach((entry) => {
      const val = getEffectiveVal(entry.a);
      const isAwarded = val > 0;
      if (!isAwarded || runningGlobal + val <= totalBudget) {
        globalKeptIndexed.push(entry);
        if (isAwarded) runningGlobal += val;
      }
    });
    globalKeptIndexed.sort((x, y) => x.origIdx - y.origIdx);
    finalizedAnnotations = globalKeptIndexed.map((e) => e.a);
  }

  const reconciledAwardedMarks = finalizedAnnotations.reduce((sum: number, a: any) => sum + getEffectiveVal(a), 0);

  return {
    finalizedAnnotations,
    reconciledAwardedMarks,
    rawTotalAwardedMarks,
    hasAnyCrossOrZero,
    bypassSubGuillotineForGeneric,
  };
}
