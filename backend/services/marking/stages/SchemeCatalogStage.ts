/**
 * Stage 4: Fast DB Pre-Check & Scheme Catalog Resolution Helpers
 * Extracted from `MarkingPipelineService.ts` for modular maintainability.
 */

import { extractCoverPaperMetadata } from './IntakePreFlightStage.js';
import { areExamSeriesEquivalent, canonicalizeExamSeries, hasExplicitSittingPeriod, hasUnofficialPaperIndicators } from '../../../domain/curriculum/index.js';
import { hasSeriesConflict } from '../questionDetectionService.js';
import type { SchemeAlignmentVerificationResult, VerifySchemeAlignmentOptions } from '../SchemeAlignmentVerifier.js';

export interface AttachedMarkSchemeCoverMetadata {
  board?: string;
  publicationsCode?: string;
  paperCode?: string;
  examSeries?: string;
  logNumber?: string;
  pdfSha256?: string;
  hasHeaderText: boolean;
  hasUnofficialIndicator?: boolean;
}

function normalizeCodeCompact(code?: string | null): string {
  return String(code || '')
    .trim()
    .toUpperCase()
    .replace(/[-_\s]+/g, '/');
}

/**
 * Extracts identifying cover metadata from an attached BYOMS Mark Scheme PDF (pages 1–2 text layer
 * plus any geometry pre-flight hints on `is_marking_scheme` pages) so we never skip parsing an
 * uploaded mark scheme unless a DB record strictly matches it.
 */
export function extractAttachedMarkSchemeCoverMetadata(params: {
  headerText?: string;
  geometryResults?: any[];
  pdfSha256?: string;
}): AttachedMarkSchemeCoverMetadata {
  const { headerText = '', geometryResults = [], pdfSha256 } = params;
  const cleanHeader = String(headerText || '').replace(/\0/g, ' ').replace(/\s+/g, ' ').trim();
  const hasHeaderText = cleanHeader.length >= 30;

  const msGeoSnippets = (geometryResults || [])
    .filter((g) => g && g.is_marking_scheme)
    .map((g) =>
      [g.paper_code_hint || '', g.exam_series || '', g.evidence_text_snippet || '', g.visual_observations || '']
        .filter(Boolean)
        .join(' ')
    )
    .filter(Boolean);
  const combined = [cleanHeader, ...msGeoSnippets].filter(Boolean).join(' ').trim();

  // 1. Pearson / Edexcel Publications Code (e.g. "WEC11_01_2406_MS", "9MA0_02_2506_MS", "1MA1_1H_2306_MS")
  const pubMatch = combined.match(/\b([A-Z0-9]{3,6}[_-][A-Z0-9]{1,3}[_-](\d{4})[_-]MS)\b/i);
  const publicationsCode = pubMatch ? pubMatch[1].toUpperCase().replace(/-/g, '_') : undefined;
  const pubYymm = pubMatch ? pubMatch[2] : undefined;
  const pubCanonSeries = pubYymm ? canonicalizeExamSeries(pubYymm) : null;
  const decodedPubSeries =
    pubCanonSeries && hasExplicitSittingPeriod(pubCanonSeries.canonicalSittingKey)
      ? pubCanonSeries.displaySeries
      : undefined;

  // 2. Paper code (explicit slash form, Pearson "(WEC11) Paper 01", or publications code prefix)
  let paperCode: string | undefined;
  const wjecMatch = combined.match(/\b([A-Z0-9]\d{3}[A-Z]\d{2}-\d)\b/i);
  const slashMatch = combined.match(/\b((?=[A-Z0-9]*\d)[A-Z0-9]{3,6}\/[0-9A-Z]{1,3})\b/i);
  const pearsonParenMatch = combined.match(/\(\s*([A-Z0-9]{3,6})\s*\)\s*Paper\s*(\d{1,2}[A-Z]?)\b/i);
  if (wjecMatch) {
    paperCode = wjecMatch[1].toUpperCase();
  } else if (slashMatch) {
    paperCode = slashMatch[1].toUpperCase();
  } else if (pearsonParenMatch) {
    paperCode = `${pearsonParenMatch[1].toUpperCase()}/${pearsonParenMatch[2].toUpperCase()}`;
  } else if (publicationsCode) {
    const parts = publicationsCode.split('_');
    if (parts.length >= 4) {
      paperCode = `${parts[0]}/${parts[1]}`;
    }
  }

  // 3. Explicit exam series on MS cover (any month, season, or numbered sitting + 4-digit year), falling back to decoded YYMM
  const seriesRegex =
    /(?<![a-z0-9])((?:may(?:\s*\/\s*jun(?:e)?)?|jun(?:e)?|jan(?:uary)?|feb(?:ruary)?(?:\s*\/\s*mar(?:ch)?)?|mar(?:ch)?|apr(?:il)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?(?:\s*\/\s*nov(?:ember)?)?|nov(?:ember)?|dec(?:ember)?|summer|autumn|winter|spring|(?:series|term|session|semester)\s+[0-9a-z]+)\s+20\d{2})(?![a-z0-9])/i;
  const explicitSeriesMatch = combined.match(seriesRegex)?.[1]?.trim();
  const examSeries = explicitSeriesMatch || decodedPubSeries;

  // 4. Question Paper Log Number (e.g. "P75888A")
  const logMatch = combined.match(/\b(?:log\s+number[:\s]+)(P\d{4,6}[A-Z]?)\b/i);
  const logNumber = logMatch ? logMatch[1].toUpperCase() : undefined;

  // 5. Official exam board detected on MS cover / geometry
  let board: string | undefined;
  if (/\bpearson\s+edexcel\b|\bedexcel\b|\bpearson\b/i.test(combined)) {
    board = 'Pearson Edexcel';
  } else if (/\boxford\s*aqa\b/i.test(combined)) {
    board = 'OxfordAQA';
  } else if (/\baqa\b/i.test(combined)) {
    board = 'AQA';
  } else if (/\bocr\b/i.test(combined)) {
    board = 'OCR';
  } else if (/\beduqas\b/i.test(combined)) {
    board = 'Eduqas';
  } else if (/\bwjec\b/i.test(combined)) {
    board = 'WJEC';
  } else if (/\bcambridge\s+international\b|\bcambridge\s+assessment\b|\bcaie\b|\bcie\b/i.test(combined)) {
    board = 'CIE';
  } else if (/\binternational\s+baccalaureate\b|\bibo\b/i.test(combined)) {
    board = 'IB';
  } else if (/\bccea\b/i.test(combined)) {
    board = 'CCEA';
  } else if (/\bsqa\b|\bscottish\s+qualifications\s+authority\b/i.test(combined)) {
    board = 'SQA';
  } else if (/\bcollege\s+board\b/i.test(combined)) {
    board = 'College Board';
  }

  const hasUnofficialIndicator = hasHeaderText ? hasUnofficialPaperIndicators(cleanHeader) : false;

  return {
    ...(board ? { board } : {}),
    ...(publicationsCode ? { publicationsCode } : {}),
    ...(paperCode ? { paperCode } : {}),
    ...(examSeries ? { examSeries } : {}),
    ...(logNumber ? { logNumber } : {}),
    ...(pdfSha256 ? { pdfSha256 } : {}),
    hasHeaderText,
    hasUnofficialIndicator,
  };
}

function doesDbSchemeMatchExpectedMetadata(params: {
  dbSeries?: string;
  dbPaperCode?: string;
  dbPublicationsCode?: string;
  dbPdfSha256?: string;
  detectedExamSeries?: string;
  attachedSchemeMeta?: AttachedMarkSchemeCoverMetadata;
  requireAttachedConfirmation?: boolean;
}): { ok: boolean; reason?: string } {
  const {
    dbSeries = '',
    dbPaperCode = '',
    dbPublicationsCode = '',
    dbPdfSha256 = '',
    detectedExamSeries = '',
    attachedSchemeMeta,
    requireAttachedConfirmation = false,
  } = params;

  // Exact SHA-256 PDF match is definitive proof
  if (attachedSchemeMeta?.pdfSha256 && dbPdfSha256 && attachedSchemeMeta.pdfSha256 === dbPdfSha256) {
    return { ok: true, reason: 'exact_sha256_match' };
  }

  // Check 1: DB series vs detected QP cover series
  if (detectedExamSeries) {
    const detCanon = canonicalizeExamSeries(detectedExamSeries);
    const detHasSeason = hasExplicitSittingPeriod(detCanon.canonicalSittingKey);
    if (requireAttachedConfirmation && !dbSeries) {
      return { ok: false, reason: 'db_series_missing' };
    }
    if (dbSeries) {
      if (hasSeriesConflict(detectedExamSeries, dbSeries)) {
        return { ok: false, reason: `qp_series_conflict:${detectedExamSeries}!=${dbSeries}` };
      }
      if (detHasSeason && !areExamSeriesEquivalent(detectedExamSeries, dbSeries)) {
        return { ok: false, reason: `qp_series_mismatch:${detectedExamSeries}!=${dbSeries}` };
      }
    }
  }

  // Check 2: DB metadata vs attached BYOMS Mark Scheme cover (pages 1–2)
  if (attachedSchemeMeta) {
    if (attachedSchemeMeta.publicationsCode && dbPublicationsCode) {
      const a = attachedSchemeMeta.publicationsCode.toUpperCase().replace(/-/g, '_');
      const b = dbPublicationsCode.toUpperCase().replace(/-/g, '_');
      if (a !== b) {
        return { ok: false, reason: `publications_code_mismatch:${a}!=${b}` };
      }
    }
    if (attachedSchemeMeta.paperCode && dbPaperCode) {
      const a = normalizeCodeCompact(attachedSchemeMeta.paperCode);
      const b = normalizeCodeCompact(dbPaperCode);
      if (a !== b) {
        return { ok: false, reason: `attached_ms_paper_code_mismatch:${a}!=${b}` };
      }
    }
    if (attachedSchemeMeta.examSeries) {
      if (!dbSeries) {
        return { ok: false, reason: 'attached_ms_db_series_missing' };
      }
      if (
        hasSeriesConflict(attachedSchemeMeta.examSeries, dbSeries) ||
        !areExamSeriesEquivalent(attachedSchemeMeta.examSeries, dbSeries)
      ) {
        return { ok: false, reason: `attached_ms_series_mismatch:${attachedSchemeMeta.examSeries}!=${dbSeries}` };
      }
    }
    if (
      requireAttachedConfirmation &&
      attachedSchemeMeta.hasHeaderText &&
      !attachedSchemeMeta.examSeries &&
      !attachedSchemeMeta.publicationsCode
    ) {
      return { ok: false, reason: 'attached_ms_cover_unconfirmed' };
    }
  }

  return { ok: true };
}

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
  attachedSchemeMeta?: AttachedMarkSchemeCoverMetadata;
  skipStudentPaperDbLookup?: boolean;
  paperExistsInDatabaseFn: (board?: string, paperCode?: string, examSeries?: string) => Promise<boolean>;
  getCatalogedSchemeFn?: (board?: string, paperCode?: string, examSeries?: string) => Promise<any | null>;
  verifySchemeAlignmentFn?: (params: {
    individualQuestions: Array<{ questionNumber?: string | null; text?: string; parentText?: string }>;
    markingSchemesMap: Map<string, any>;
    options?: VerifySchemeAlignmentOptions;
    failClosedOnError?: boolean;
    requirePositiveConfirmation?: boolean;
  }) => Promise<SchemeAlignmentVerificationResult>;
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
    attachedSchemeMeta,
    skipStudentPaperDbLookup = false,
    paperExistsInDatabaseFn,
    getCatalogedSchemeFn,
    verifySchemeAlignmentFn,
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

  if (!skipStudentPaperDbLookup) {
  let skipRemainingFullPaperLookup = false;
  if (hasCoverVerifiedMetadata && detectedBoard && detectedPaperCode && detectedExamSeries && hasFourDigitYear) {
    const existsInDb = await paperExistsInDatabaseFn(detectedBoard, detectedPaperCode, detectedExamSeries);
    if (!existsInDb) {
      console.log(
        `⚡ [FAST-DB-PRECHECK] Paper ${detectedBoard} ${detectedPaperCode} (${detectedExamSeries}) not found in fullExamPapers/. Checking half-cataloged markingSchemes/ before parsing uploaded mark scheme...`
      );
      skipRemainingFullPaperLookup = true;
    }
  }

  let dbPreCheck: FastDbPreCheckLookupResult | null = null;
  if (skipRemainingFullPaperLookup) {
    // Fall through to Half-Cataloged markingSchemes/ rescue below.
  } else if (!hasCoverVerifiedMetadata && individualQuestions.length > 3) {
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
        `⚡ [FAST-DB-PRECHECK] 0/${probeQuestions.length} sample questions matched in fullExamPapers/ (Hint="${effectiveExamPaperHint || 'none'}"). Checking half-cataloged markingSchemes/ before parsing uploaded mark scheme...`
      );
      skipRemainingFullPaperLookup = true;
    } else {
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
    }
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

  if (dbPreCheck) {
  const totalGroups = dbPreCheck.markingSchemesMap.size;
  const matchedDbSchemes = Array.from(dbPreCheck.markingSchemesMap.values()).filter(
    (s: any) => !s?.isGeneric && s?.questionDetection?.found && s?.questionDetection?.match?.markingScheme
  );
  if (totalGroups > 0 && matchedDbSchemes.length > 0 && matchedDbSchemes.length / totalGroups >= 0.7) {
    const firstMatchObj = matchedDbSchemes[0]?.questionDetection?.match;
    const matchedTitle = firstMatchObj?.paperTitle || 'Official Past Paper';
    const metaCheck = doesDbSchemeMatchExpectedMetadata({
      dbSeries: firstMatchObj?.examSeries || firstMatchObj?.markingScheme?.examDetails?.exam_series || '',
      dbPaperCode: firstMatchObj?.paperCode || firstMatchObj?.markingScheme?.examDetails?.paperCode || '',
      dbPublicationsCode: firstMatchObj?.markingScheme?.examDetails?.publicationsCode || '',
      dbPdfSha256: firstMatchObj?.markingScheme?.persistenceAudit?.sourcePdfSha256 || '',
      detectedExamSeries,
      attachedSchemeMeta,
      requireAttachedConfirmation: false,
    });
    if (!metaCheck.ok) {
      console.log(
        `🛡️ [FAST-DB-SCHEME] Rejected DB match "${matchedTitle}" (${metaCheck.reason}) — parsing uploaded mark scheme instead!`
      );
    } else {
      if (verifySchemeAlignmentFn) {
        const alignRes = await verifySchemeAlignmentFn({
          individualQuestions,
          markingSchemesMap: dbPreCheck.markingSchemesMap,
          failClosedOnError: true,
        });
        if (!alignRes.paperAligned) {
          console.log(
            `🛡️ [FAST-DB-SCHEME] Rejected DB match "${matchedTitle}" — alignment verifier flagged mismatch (${alignRes.summary}). Parsing uploaded mark scheme instead!`
          );
          return null;
        }
      }
      console.log(
        `⚡ [FAST-DB-SCHEME] Official marking scheme already exists in DB ("${matchedTitle}", ${matchedDbSchemes.length}/${totalGroups} question groups). Skipping LLM extraction of uploaded mark scheme!`
      );
      return {
        ...dbPreCheck,
        alignmentVerified: Boolean(verifySchemeAlignmentFn),
      };
    }
  }
  }
  }

  // Half-cataloged official scheme rescue: if `markingSchemes/` already holds this official scheme
  // (e.g. from an earlier separate lined-paper upload) while `fullExamPapers/` does not yet have the QP,
  // or when student pages carry unofficial/desk-clutter indicators while the attached MS PDF is official,
  // hydrate directly from `markingSchemes/` ($0 MS rasterization & $0 MS LLM parse) ONLY after strict
  // metadata + attached-MS cover + alignment verification.
  const hasVerifiedAttachedMsMetadata = Boolean(
    attachedSchemeMeta?.hasHeaderText &&
    !attachedSchemeMeta.hasUnofficialIndicator &&
    attachedSchemeMeta.board &&
    attachedSchemeMeta.paperCode &&
    attachedSchemeMeta.examSeries &&
    /\b20\d{2}\b/.test(attachedSchemeMeta.examSeries)
  );
  const hasPartialAttachedMsFallback = Boolean(
    !attachedSchemeMeta?.hasUnofficialIndicator &&
    attachedSchemeMeta?.board &&
    attachedSchemeMeta?.paperCode &&
    attachedSchemeMeta?.examSeries &&
    /\b20\d{2}\b/.test(attachedSchemeMeta.examSeries)
  );
  const rescueBoard =
    hasCoverVerifiedMetadata && detectedBoard
      ? detectedBoard
      : hasVerifiedAttachedMsMetadata || hasPartialAttachedMsFallback
      ? attachedSchemeMeta!.board!
      : '';
  const rescuePaperCode =
    hasCoverVerifiedMetadata && detectedPaperCode
      ? detectedPaperCode
      : hasVerifiedAttachedMsMetadata || hasPartialAttachedMsFallback
      ? attachedSchemeMeta!.paperCode!
      : '';
  const rescueExamSeries =
    hasCoverVerifiedMetadata && detectedExamSeries && hasFourDigitYear
      ? detectedExamSeries
      : hasVerifiedAttachedMsMetadata || hasPartialAttachedMsFallback
      ? attachedSchemeMeta!.examSeries!
      : '';

  if (
    getCatalogedSchemeFn &&
    rescueBoard &&
    rescuePaperCode &&
    rescueExamSeries &&
    /\b20\d{2}\b/.test(rescueExamSeries)
  ) {
    const catalogedScheme = await getCatalogedSchemeFn(rescueBoard, rescuePaperCode, rescueExamSeries);
    if (catalogedScheme?.questions && Object.keys(catalogedScheme.questions).length >= 3) {
      const dbActualSeries = String(
        catalogedScheme?.examDetails?.exam_series || catalogedScheme?.examDetails?.date || ''
      ).trim();
      const dbActualCode = String(catalogedScheme?.examDetails?.paperCode || '').trim();
      const metaCheck = doesDbSchemeMatchExpectedMetadata({
        dbSeries: dbActualSeries,
        dbPaperCode: dbActualCode,
        dbPublicationsCode: catalogedScheme?.examDetails?.publicationsCode || '',
        dbPdfSha256: catalogedScheme?.persistenceAudit?.sourcePdfSha256 || '',
        detectedExamSeries: hasCoverVerifiedMetadata ? detectedExamSeries : undefined,
        attachedSchemeMeta,
        requireAttachedConfirmation: true,
      });
      if (!metaCheck.ok) {
        console.log(
          `🛡️ [FAST-DB-SCHEME] Rejected cataloged markingSchemes/ hit "${dbActualCode || rescuePaperCode} (${dbActualSeries || 'unknown'})" (${metaCheck.reason}) — parsing uploaded mark scheme instead!`
        );
        return null;
      }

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
        if (verifySchemeAlignmentFn) {
          const alignRes = await verifySchemeAlignmentFn({
            individualQuestions,
            markingSchemesMap: directResult.markingSchemesMap,
            failClosedOnError: true,
            requirePositiveConfirmation: true,
          });
          if (!alignRes.paperAligned) {
            console.log(
              `🛡️ [FAST-DB-SCHEME] Rejected cataloged markingSchemes/ hit "${dbActualCode || rescuePaperCode} (${dbActualSeries || 'unknown'})" — alignment verifier flagged mismatch (${alignRes.summary}). Parsing uploaded mark scheme instead!`
            );
            return null;
          }
        }
        console.log(
          `⚡ [FAST-DB-SCHEME] Official marking scheme "${rescueBoard} ${dbActualCode || rescuePaperCode} (${dbActualSeries || rescueExamSeries})" already cataloged in markingSchemes/ (${nonGenericCount}/${directResult.markingSchemesMap.size} question groups). Skipping MS parse & enabling QP backfill!`
        );
        return {
          ...directResult,
          catalogedSchemeForBackfill: catalogedScheme,
          alignmentVerified: Boolean(verifySchemeAlignmentFn),
        };
      }
    }
  }

  return null;
}
