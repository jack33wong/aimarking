/**
 * Stage 4: Fast DB Pre-Check & Scheme Catalog Resolution Helpers
 * Extracted from `MarkingPipelineService.ts` for modular maintainability.
 */

import { extractCoverPaperMetadata } from './IntakePreFlightStage.js';

export interface FastDbPreCheckLookupResult {
  markingSchemesMap: Map<string, any>;
  detectionStats?: any;
  updatedClassificationResult?: any;
  detectionResults?: any[];
  [key: string]: any;
}

function mergeMarkingSchemeEntries(existing: any, incoming: any): any {
  if (!existing) return incoming;
  if (!incoming) return existing;
  if (!existing.isGeneric && incoming.isGeneric) return existing;
  if (existing.isGeneric && !incoming.isGeneric) return incoming;

  const mergedSubNumbers = Array.from(
    new Set([
      ...(Array.isArray(existing.subQuestionNumbers) ? existing.subQuestionNumbers : []),
      ...(Array.isArray(incoming.subQuestionNumbers) ? incoming.subQuestionNumbers : []),
    ])
  ).sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));

  const mergedSubMaxScores = {
    ...(existing.subQuestionMaxScores || {}),
    ...(incoming.subQuestionMaxScores || {}),
  };

  const mergedSubMarks = {
    ...(existing.questionMarks?.subQuestionMarks || {}),
    ...(incoming.questionMarks?.subQuestionMarks || {}),
  };

  const mergedSubAnswersMap = {
    ...(existing.questionMarks?.subQuestionAnswersMap || {}),
    ...(incoming.questionMarks?.subQuestionAnswersMap || {}),
  };

  const mergedSubMetadata = {
    ...(existing.subQuestionMetadata || existing.questionMarks?.subQuestionMetadata || {}),
    ...(incoming.subQuestionMetadata || incoming.questionMarks?.subQuestionMetadata || {}),
  };

  const mergedSubGuidanceMap = {
    ...(existing.subQuestionGuidanceMap || existing.questionMarks?.subQuestionGuidanceMap || {}),
    ...(incoming.subQuestionGuidanceMap || incoming.questionMarks?.subQuestionGuidanceMap || {}),
  };

  const mergedSubAnswers = Array.from(
    new Set([
      ...(Array.isArray(existing.subQuestionAnswers) ? existing.subQuestionAnswers : []),
      ...(Array.isArray(incoming.subQuestionAnswers) ? incoming.subQuestionAnswers : []),
    ])
  );

  const mergedSubTexts =
    existing.subQuestionTexts || incoming.subQuestionTexts
      ? { ...(existing.subQuestionTexts || {}), ...(incoming.subQuestionTexts || {}) }
      : undefined;

  const hasIncompleteSubQuestionBudgets = Boolean(
    existing.hasIncompleteSubQuestionBudgets || incoming.hasIncompleteSubQuestionBudgets
  );

  const subScoreSum = Object.values(mergedSubMaxScores).reduce<number>(
    (sum, val) => sum + (typeof val === 'number' && val > 0 ? val : 0),
    0
  );

  let mergedTotalMarks: number;
  if (existing.isGeneric && incoming.isGeneric) {
    mergedTotalMarks = hasIncompleteSubQuestionBudgets
      ? 0
      : subScoreSum > 0
        ? subScoreSum
        : (Number(existing.totalMarks) || 0) + (Number(incoming.totalMarks) || 0);
  } else {
    mergedTotalMarks = Math.max(Number(existing.totalMarks) || 0, Number(incoming.totalMarks) || 0, subScoreSum);
  }

  const mergedParentQuestionMarks =
    existing.isGeneric && incoming.isGeneric
      ? mergedTotalMarks
      : Math.max(Number(existing.parentQuestionMarks) || 0, Number(incoming.parentQuestionMarks) || 0, mergedTotalMarks);

  return {
    ...existing,
    ...incoming,
    questionMarks: {
      ...(existing.questionMarks || {}),
      ...(incoming.questionMarks || {}),
      subQuestionMarks: mergedSubMarks,
      ...(Object.keys(mergedSubAnswersMap).length > 0 ? { subQuestionAnswersMap: mergedSubAnswersMap } : {}),
      ...(Object.keys(mergedSubMetadata).length > 0 ? { subQuestionMetadata: mergedSubMetadata } : {}),
      ...(Object.keys(mergedSubGuidanceMap).length > 0 ? { subQuestionGuidanceMap: mergedSubGuidanceMap } : {}),
    },
    subQuestionNumbers: mergedSubNumbers,
    subQuestionMaxScores: mergedSubMaxScores,
    subQuestionAnswers: mergedSubAnswers,
    ...(mergedSubTexts ? { subQuestionTexts: mergedSubTexts } : {}),
    ...(Object.keys(mergedSubMetadata).length > 0 ? { subQuestionMetadata: mergedSubMetadata } : {}),
    ...(Object.keys(mergedSubGuidanceMap).length > 0 ? { subQuestionGuidanceMap: mergedSubGuidanceMap } : {}),
    hasIncompleteSubQuestionBudgets,
    totalMarks: mergedTotalMarks,
    parentQuestionMarks: mergedParentQuestionMarks,
    questionDetection: existing.questionDetection?.found ? existing.questionDetection : incoming.questionDetection,
    sourceImageIndex: existing.sourceImageIndex ?? incoming.sourceImageIndex,
  };
}

function mergeDetectionStats(probeStats: any, remainingStats: any): any {
  if (!probeStats && !remainingStats) return undefined;
  if (!probeStats) return remainingStats;
  if (!remainingStats) return probeStats;

  const mergedQuestionDetails = [
    ...(Array.isArray(probeStats.questionDetails) ? probeStats.questionDetails : []),
    ...(Array.isArray(remainingStats.questionDetails) ? remainingStats.questionDetails : []),
  ];

  const probeHint = probeStats.hintInfo;
  const remHint = remainingStats.hintInfo;
  const mergedHintInfo =
    probeHint || remHint
      ? {
          hintUsed: remHint?.hintUsed || probeHint?.hintUsed || '',
          matchedPapersCount: Math.max(probeHint?.matchedPapersCount || 0, remHint?.matchedPapersCount || 0),
          ...(remHint?.matchedPaperTitle || probeHint?.matchedPaperTitle
            ? { matchedPaperTitle: remHint?.matchedPaperTitle || probeHint?.matchedPaperTitle }
            : {}),
          thresholdRelaxed: Boolean(probeHint?.thresholdRelaxed || remHint?.thresholdRelaxed),
          ...(probeHint?.deepSearchActive || remHint?.deepSearchActive ? { deepSearchActive: true } : {}),
          ...(Math.max(probeHint?.poolSize || 0, remHint?.poolSize || 0) > 0
            ? { poolSize: Math.max(probeHint?.poolSize || 0, remHint?.poolSize || 0) }
            : {}),
          ...(probeHint?.rescuedQuestions || remHint?.rescuedQuestions
            ? {
                rescuedQuestions: Array.from(
                  new Set([...(probeHint?.rescuedQuestions || []), ...(remHint?.rescuedQuestions || [])])
                ),
              }
            : {}),
        }
      : undefined;

  return {
    totalQuestions: (probeStats.totalQuestions || 0) + (remainingStats.totalQuestions || 0),
    detected: (probeStats.detected || 0) + (remainingStats.detected || 0),
    notDetected: (probeStats.notDetected || 0) + (remainingStats.notDetected || 0),
    withMarkingScheme: (probeStats.withMarkingScheme || 0) + (remainingStats.withMarkingScheme || 0),
    withoutMarkingScheme: (probeStats.withoutMarkingScheme || 0) + (remainingStats.withoutMarkingScheme || 0),
    bySimilarityRange: {
      high: (probeStats.bySimilarityRange?.high || 0) + (remainingStats.bySimilarityRange?.high || 0),
      medium: (probeStats.bySimilarityRange?.medium || 0) + (remainingStats.bySimilarityRange?.medium || 0),
      low: (probeStats.bySimilarityRange?.low || 0) + (remainingStats.bySimilarityRange?.low || 0),
    },
    questionDetails: mergedQuestionDetails,
    hintInfo: mergedHintInfo,
  };
}

function mergeUpdatedClassificationResult(
  probeUcr: any,
  remainingUcr: any,
  fallback: any,
  totalQuestionsCount: number
): any {
  if (!probeUcr && !remainingUcr) return fallback;
  if (!probeUcr) return remainingUcr;
  if (!remainingUcr) return probeUcr;
  if (probeUcr === remainingUcr) return remainingUcr;

  const merged: any = { ...probeUcr, ...remainingUcr };
  if (
    Array.isArray(probeUcr.questions) &&
    Array.isArray(remainingUcr.questions) &&
    probeUcr.questions.length < totalQuestionsCount &&
    probeUcr.questions.length + remainingUcr.questions.length === totalQuestionsCount
  ) {
    merged.questions = [...probeUcr.questions, ...remainingUcr.questions];
  }
  return merged;
}

export async function runFastDbPreCheck(params: {
  individualQuestions: any[];
  classificationResult: any;
  effectiveExamPaperHint?: string;
  geometryResults?: any[];
  uploadedFileNames?: string[];
  extractedGeoPaperCode?: string;
  cleanGeoPaperHint?: string;
  isVisionVerbatim?: boolean;
  subjectProfile?: any;
  paperExistsInDatabaseFn: (board?: string, paperCode?: string, examSeries?: string) => Promise<boolean>;
  getCatalogedSchemeFn?: (board?: string, paperCode?: string, examSeries?: string) => Promise<any | null>;
  orchestrateLookupFn: (
    questions: any[],
    classificationResult: any,
    examPaperHint?: string,
    inputMarkingScheme?: any,
    isVisionVerbatim?: boolean,
    subjectProfile?: any
  ) => Promise<FastDbPreCheckLookupResult>;
}): Promise<FastDbPreCheckLookupResult | null> {
  const {
    individualQuestions,
    classificationResult,
    effectiveExamPaperHint,
    geometryResults,
    uploadedFileNames,
    extractedGeoPaperCode,
    cleanGeoPaperHint,
    isVisionVerbatim,
    subjectProfile,
    paperExistsInDatabaseFn,
    getCatalogedSchemeFn,
    orchestrateLookupFn,
  } = params;

  if (!individualQuestions || individualQuestions.length === 0) return null;

  const { detectedBoard, detectedPaperCode, detectedExamSeries, hasFourDigitYear, hasCoverVerifiedMetadata } =
    extractCoverPaperMetadata({
      geometryResults,
      classificationReasoning: classificationResult?.reasoning,
      uploadedFileNames,
      extractedGeoPaperCode,
      cleanGeoPaperHint,
      effectiveExamPaperHint,
    });

  if (hasCoverVerifiedMetadata && detectedBoard && detectedPaperCode && detectedExamSeries && hasFourDigitYear) {
    const existsInDb = await paperExistsInDatabaseFn(detectedBoard, detectedPaperCode, detectedExamSeries);
    if (!existsInDb) {
      console.log(
        `⚡ [FAST-DB-PRECHECK] Paper ${detectedBoard} ${detectedPaperCode} (${detectedExamSeries}) not found in DB. Fast-failing pre-check to rasterize/parse uploaded mark scheme!`
      );
      return null;
    }
  }

  let dbPreCheck: FastDbPreCheckLookupResult;
  if (!hasCoverVerifiedMetadata && individualQuestions.length > 3) {
    const probeQuestions = individualQuestions.slice(0, 3).map((q) => ({ ...q }));
    const probeResult = await orchestrateLookupFn(
      probeQuestions,
      classificationResult,
      effectiveExamPaperHint,
      undefined,
      isVisionVerbatim,
      subjectProfile
    );
    const probeMatches = Array.from(probeResult.markingSchemesMap.values()).filter(
      (s: any) => !s?.isGeneric && s?.questionDetection?.found && s?.questionDetection?.match?.markingScheme
    );
    if (probeMatches.length === 0) {
      console.log(
        `⚡ [FAST-DB-PRECHECK] 0/${probeQuestions.length} sample questions matched in DB (Hint="${effectiveExamPaperHint || 'none'}"). Aborting pre-check and proceeding directly to uploaded mark scheme!`
      );
      return null;
    }

    const remainingQuestions = individualQuestions.slice(3).map((q) => ({ ...q }));
    const remainingResult = await orchestrateLookupFn(
      remainingQuestions,
      classificationResult,
      effectiveExamPaperHint,
      undefined,
      isVisionVerbatim,
      subjectProfile
    );
    const mergedMap = new Map<string, any>(probeResult.markingSchemesMap);
    for (const [k, v] of remainingResult.markingSchemesMap.entries()) {
      if (mergedMap.has(k)) {
        mergedMap.set(k, mergeMarkingSchemeEntries(mergedMap.get(k), v));
      } else {
        mergedMap.set(k, v);
      }
    }
    const mergedDetectionResults =
      probeResult.detectionResults || remainingResult.detectionResults
        ? [...(probeResult.detectionResults || []), ...(remainingResult.detectionResults || [])]
        : undefined;
    const mergedDetectionStats = mergeDetectionStats(probeResult.detectionStats, remainingResult.detectionStats);
    const mergedUpdatedClassificationResult = mergeUpdatedClassificationResult(
      probeResult.updatedClassificationResult,
      remainingResult.updatedClassificationResult,
      classificationResult,
      individualQuestions.length
    );
    dbPreCheck = {
      ...probeResult,
      ...remainingResult,
      markingSchemesMap: mergedMap,
      ...(mergedDetectionResults !== undefined ? { detectionResults: mergedDetectionResults } : {}),
      ...(mergedDetectionStats !== undefined ? { detectionStats: mergedDetectionStats } : {}),
      ...(mergedUpdatedClassificationResult !== undefined
        ? { updatedClassificationResult: mergedUpdatedClassificationResult }
        : {}),
    };
  } else {
    dbPreCheck = await orchestrateLookupFn(
      individualQuestions.map((q) => ({ ...q })),
      classificationResult,
      effectiveExamPaperHint,
      undefined,
      isVisionVerbatim,
      subjectProfile
    );
  }

  const totalGroups = dbPreCheck.markingSchemesMap.size;
  const matchedDbSchemes = Array.from(dbPreCheck.markingSchemesMap.values()).filter(
    (s: any) => !s?.isGeneric && s?.questionDetection?.found && s?.questionDetection?.match?.markingScheme
  );
  if (totalGroups > 0 && matchedDbSchemes.length > 0 && matchedDbSchemes.length / totalGroups >= 0.7) {
    const matchedTitle = matchedDbSchemes[0]?.questionDetection?.match?.paperTitle || 'Official Past Paper';
    console.log(
      `⚡ [FAST-DB-SCHEME] Official marking scheme already exists in DB ("${matchedTitle}", ${matchedDbSchemes.length}/${totalGroups} question groups). Skipping LLM extraction of uploaded mark scheme!`
    );
    return dbPreCheck;
  }

  // Half-cataloged official scheme rescue: if `markingSchemes/` already holds this official scheme
  // (e.g. from an earlier separate lined-paper upload) while `fullExamPapers/` does not yet have the QP,
  // hydrate directly from `markingSchemes/` ($0 MS rasterization & $0 MS LLM parse) and pass it back for QP backfill!
  if (
    getCatalogedSchemeFn &&
    hasCoverVerifiedMetadata &&
    detectedBoard &&
    detectedPaperCode &&
    detectedExamSeries &&
    hasFourDigitYear
  ) {
    const catalogedScheme = await getCatalogedSchemeFn(detectedBoard, detectedPaperCode, detectedExamSeries);
    if (catalogedScheme?.questions && Object.keys(catalogedScheme.questions).length >= 3) {
      const directResult = await orchestrateLookupFn(
        individualQuestions.map((q) => ({ ...q })),
        classificationResult,
        effectiveExamPaperHint,
        catalogedScheme,
        isVisionVerbatim,
        subjectProfile
      );
      const nonGenericCount = Array.from(directResult.markingSchemesMap.values()).filter((s: any) => !s?.isGeneric).length;
      if (directResult.markingSchemesMap.size > 0 && nonGenericCount / directResult.markingSchemesMap.size >= 0.7) {
        console.log(
          `⚡ [FAST-DB-SCHEME] Official marking scheme "${detectedBoard} ${detectedPaperCode} (${detectedExamSeries})" already cataloged in markingSchemes/ (${nonGenericCount}/${directResult.markingSchemesMap.size} question groups). Skipping MS parse & enabling QP backfill!`
        );
        return {
          ...directResult,
          catalogedSchemeForBackfill: catalogedScheme,
        };
      }
    }
  }

  return null;
}
