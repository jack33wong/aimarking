/**
 * Stage 1: Intake & Pre-Flight Helpers
 * Extracted from `MarkingPipelineService.ts` for modular maintainability.
 */

import {
  extractPaperCodeFromText,
  normalizeFullPaperCode,
  pickBestPaperCode,
} from '../../../domain/curriculum/index.js';

const PAPER_CODE_PATTERN =
  /(?<![a-z0-9])((?=[0-9a-z]*\d)[0-9a-z]{3,6}[\/\-_][0-9a-z]{1,3}[\/\-_][0-9a-z]{1,3}|(?=[0-9a-z]*\d)[0-9a-z]{3,6}[\/\-_][0-9a-z]{1,4}|(?=[0-9a-z]*\d)(?:[0-9][a-z]{2}[0-9]|[a-z][0-9]{3}|wma\d+|wme\d+|wst\d+|wfm\d+|1ma1|8300|9ma0|8ma0|j560|h240|h230|7357|7356|8700|1en0|j351))(?![a-z0-9])/i;

/**
 * Extracts a full component paper code (e.g. "8464/B/1F", "8462/2H", "C112U10-1") or a bare syllabus code
 * (e.g. "8462", "0620", "J560") from a raw hint string while rejecting bare years and artwork IDs.
 * Delegates to the single canonical PaperIdentity parser.
 */
export function extractPaperCodeFromHint(rawHint?: string | null): string | undefined {
  return extractPaperCodeFromText(rawHint);
}

export function isValidExamPaperHint(text?: string | null): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  if (trimmed.length < 3 || trimmed.length > 120) return false;
  if (/general\s+rubric|no\s+official\s+marking\s+scheme|generic\s+mode/i.test(trimmed)) {
    return true;
  }
  const hasBoardOrQual =
    /\b(aqa|edexcel|pearson|oxford\s*aqa|ocr|wjec|eduqas|cie|cambridge|ccea|sqa|ib|ap|gcse|igcse|o[- ]?level|national\s*5|a-?level|ial|as-?level)\b/i.test(
      trimmed
    );
  const hasPaperCode =
    /\b(?=[0-9a-z]*\d)[0-9a-z]{3,6}[\/\-_][0-9a-z]{1,4}\b|\b(?=[0-9a-z]*\d)(?:[0-9]{4}|[0-9][a-z]{2}[0-9]|[a-z][0-9]{3}|wma\d+|wme\d+|wst\d+|wfm\d+|1ma1|8300|9ma0|8ma0|j560|h240|h230|7357|7356|8700|1en0|j351)\b/i.test(
      trimmed
    );
  return hasBoardOrQual || hasPaperCode;
}

export function extractCoverPaperMetadata(params: {
  geometryResults?: Array<{
    is_marking_scheme?: boolean;
    paper_code_hint?: string;
    exam_series?: string;
    exam_board?: string;
    visual_observations?: string;
    evidence_text_snippet?: string;
  } | null | undefined>;
  classificationReasoning?: string;
  uploadedFileNames?: string[];
  extractedGeoPaperCode?: string;
  cleanGeoPaperHint?: string;
  effectiveExamPaperHint?: string;
}): {
  detectedBoard?: string;
  detectedPaperCode?: string;
  detectedExamSeries?: string;
  hasFourDigitYear: boolean;
  hasCoverVerifiedMetadata: boolean;
} {
  const {
    geometryResults = [],
    classificationReasoning = '',
    uploadedFileNames = [],
    extractedGeoPaperCode,
    cleanGeoPaperHint,
    effectiveExamPaperHint,
  } = params;

  const coverSnippets = [
    ...geometryResults
      .filter((g) => !g?.is_marking_scheme)
      .map(
        (g) =>
          `${g?.exam_board || ''} ${g?.paper_code_hint || ''} ${g?.exam_series || ''} ${g?.visual_observations || ''} ${g?.evidence_text_snippet || ''}`
      ),
    classificationReasoning,
  ].filter(Boolean);

  const fileNameTexts = (uploadedFileNames || []).filter(Boolean);
  const sanitizedFileNames = fileNameTexts
    .join(' ')
    .replace(/(?<![a-z0-9])20\d{2}[-_](?:0[1-9]|1[0-2])[-_](?:0[1-9]|[12]\d|3[01])(?![a-z0-9])/gi, ' ');
  const coverTextOnly = coverSnippets.join(' ');

  const boardRegex = /(?<![a-z0-9])(OxfordAQA|College\s+Board|Edexcel|Pearson|AQA|OCR|WJEC|Eduqas|CIE|Cambridge|CCEA|SQA|IB)(?![a-z0-9])/i;
  const coverBoard = coverTextOnly.match(boardRegex)?.[1];
  const detectedBoard = coverBoard || sanitizedFileNames.match(boardRegex)?.[1];

  const hintPaperCode = effectiveExamPaperHint
    ? normalizeFullPaperCode(effectiveExamPaperHint) || effectiveExamPaperHint.match(PAPER_CODE_PATTERN)?.[1]
    : undefined;
  const coverOnlyPaperCode =
    normalizeFullPaperCode(coverTextOnly) || coverTextOnly.match(PAPER_CODE_PATTERN)?.[1];
  const filenamePaperCode =
    normalizeFullPaperCode(sanitizedFileNames) || sanitizedFileNames.match(PAPER_CODE_PATTERN)?.[1];
  const coverPaperCode = coverOnlyPaperCode || filenamePaperCode;
  const detectedPaperCode =
    pickBestPaperCode([extractedGeoPaperCode, cleanGeoPaperHint, hintPaperCode, coverPaperCode]) ||
    extractedGeoPaperCode ||
    cleanGeoPaperHint ||
    hintPaperCode ||
    coverPaperCode;

  const explicitSeriesRegex =
    /(?<![a-z0-9])((?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may(?:\s*\/\s*june?)?|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?(?:\s*\/\s*nov(?:ember)?)?|nov(?:ember)?|dec(?:ember)?|summer|autumn|winter|spring|series[\s_-]+\d+)[\s_-]*(?:20\d{2}))(?![a-z0-9])/i;

  const coverSeriesMatch = coverTextOnly.match(explicitSeriesRegex)?.[1];
  const rawExamSeries = coverSeriesMatch || sanitizedFileNames.match(explicitSeriesRegex)?.[1];
  const detectedExamSeries = rawExamSeries ? rawExamSeries.replace(/[-_]+/g, ' ').trim() : undefined;

  const hasFourDigitYear = Boolean(detectedExamSeries && /(?<![0-9])20\d{2}(?![0-9])/.test(detectedExamSeries));
  const hasCoverVerifiedPaperCode = Boolean(extractedGeoPaperCode || coverOnlyPaperCode);
  const hasCoverVerifiedMetadata = Boolean(coverBoard && hasCoverVerifiedPaperCode && coverSeriesMatch && hasFourDigitYear);

  return {
    detectedBoard,
    detectedPaperCode,
    detectedExamSeries,
    hasFourDigitYear,
    hasCoverVerifiedMetadata,
  };
}

/**
 * Resolves paper total marks prioritizing explicit front-cover pages (`is_cover_page === true`)
 * so interior section totals never outvote the cover page total.
 */
export function resolveCoverPriorityPaperTotal(geometryResults: any[]): number | null {
  const nonMs = (geometryResults || []).filter(
    (g) => g && !g.is_marking_scheme && Number(g.paper_total_marks_hint) > 0
  );
  const coverGeos = nonMs.filter((g) => g.is_cover_page === true);
  const pool = coverGeos.length > 0 ? coverGeos : nonMs;
  if (pool.length === 0) return null;

  const votes = new Map<number, number>();
  for (const g of pool) {
    const val = Number(g.paper_total_marks_hint);
    votes.set(val, (votes.get(val) || 0) + 1);
  }
  return Array.from(votes.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

export function computeGeoSubjectVote(
  geometryResults: Array<{ is_marking_scheme?: boolean; detected_subject?: string } | null | undefined>
): string | undefined {
  const nonSchemeGeo = geometryResults.filter((g) => g && !g.is_marking_scheme && g.detected_subject);
  const subjectVoteCounts = new Map<string, number>();
  nonSchemeGeo.forEach((g) => {
    const s = String(g!.detected_subject).trim();
    if (!s) return;
    subjectVoteCounts.set(s, (subjectVoteCounts.get(s) || 0) + 1);
  });
  let geoSubjectVote: string | undefined = undefined;
  let maxVotes = 0;
  subjectVoteCounts.forEach((cnt, subj) => {
    if (cnt > maxVotes) {
      maxVotes = cnt;
      geoSubjectVote = subj;
    }
  });
  return geoSubjectVote;
}

export function isSourceBookletOrInsertText(text?: string | null): boolean {
  if (!text) return false;
  return /\b(?:source\s+booklet|extracts?\s+booklet|resource\s+booklet|reading\s+insert|data\s+(?:booklet|sheet)|formulae?\s+(?:booklet|sheet)|insert\s+for\s+(?:use|paper|question)|source\s+material)\b/i.test(
    String(text)
  );
}

export function detectIsFrontCover(params: {
  isGeoCover: boolean;
  originalIdx: number;
  isMeta: boolean;
  pageOcrText: string;
  mapperCategory?: string;
  geoTextSnippet?: string;
  isReferenceInsert?: boolean;
}): boolean {
  const { isGeoCover, originalIdx, isMeta, pageOcrText, mapperCategory, geoTextSnippet, isReferenceInsert } = params;
  const combinedText = `${pageOcrText || ''} ${geoTextSnippet || ''}`;
  if (isReferenceInsert === true || (originalIdx > 0 && isSourceBookletOrInsertText(combinedText))) {
    return false;
  }
  const isBlankFiller = /no\s*questions\s*printed|blank\s*page/i.test(combinedText);
  if (isBlankFiller) return false;
  const hasCoverLandmarks =
    /candidate\s*surname|centre\s*number|instructions\s*to\s*candidates|paper\s*reference|total\s*mark\s*for\s*this\s*paper|you\s*must\s*have/i.test(
      combinedText
    );
  const isMapperFrontPage = isMeta && mapperCategory === 'frontPage';
  return (isGeoCover && (originalIdx === 0 || isMeta || hasCoverLandmarks)) || (isMeta && hasCoverLandmarks) || isMapperFrontPage;
}

export function hasVerifiedFrontCoverEvidence(params: {
  isGeoCover: boolean;
  pageOcrText: string;
  geoTextSnippet?: string;
  isReferenceInsert?: boolean;
}): boolean {
  const combinedText = `${params.pageOcrText || ''} ${params.geoTextSnippet || ''}`;
  if (params.isReferenceInsert === true || isSourceBookletOrInsertText(combinedText)) return false;
  if (/no\s*questions\s*printed|blank\s*page/i.test(combinedText)) return false;
  const hasCoverLandmarks =
    /candidate\s*surname|centre\s*number|instructions\s*to\s*candidates|paper\s*reference|total\s*mark\s*for\s*this\s*paper|you\s*must\s*have/i.test(
      combinedText
    );
  return Boolean(params.isGeoCover || hasCoverLandmarks);
}

export function demoteSpuriousFrontCovers<
  T extends { isFrontCover: boolean; minQ: number; hasVerifiedCoverEvidence?: boolean }
>(pageSortMap: T[]): void {
  const frontCoverCandidates = pageSortMap.filter((p) => p.isFrontCover && p.minQ === 999999);
  if (frontCoverCandidates.length <= 1) return;
  frontCoverCandidates.forEach((p) => {
    if (!p.hasVerifiedCoverEvidence) {
      p.isFrontCover = false;
    }
  });
}
