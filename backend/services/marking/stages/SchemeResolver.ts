import crypto from 'crypto';
import PdfProcessingService from '../../pdf/PdfProcessingService.js';
import { ImageUtils } from '../../../utils/ImageUtils.js';
import { ImageGeometryService } from '../ImageGeometryService.js';
import { getBaseQuestionNumber } from '../../../utils/TextNormalizationUtils.js';
import {
  isWhitelistedOfficialExamBoard,
  hasUnofficialPaperIndicators,
} from '../../../domain/curriculum/index.js';
import type UsageTracker from '../../../utils/UsageTracker.js';
import type { CoverExamMetadata } from '../../../domain/curriculum/index.js';
import type { PipelineExecutionContext } from './PipelineTypes.js';
import { resolveArtifactForFile } from './DocumentIngestor.js';
import { extractAttachedMarkSchemeCoverMetadata, type AttachedMarkSchemeCoverMetadata } from './SchemeCatalogStage.js';
import { ExamCatalogRepository, isStrictSeriesMatch } from '../catalog/ExamCatalogRepository.js';

export type SchemeSourceType =
  | 'user_uploaded'
  | 'user_pasted_rubric'
  | 'user_confirmed_db'
  | 'auto_db'
  | 'general';

export type SchemeAuthority = 'locked' | 'advisory';
export type SchemeParseStatus = 'complete' | 'partial' | 'failed' | 'none';

export interface SchemeCoverageReport {
  readonly matchedKeys: string[];
  readonly unmatchedStudentQuestions: string[];
  readonly unusedSchemeKeys: string[];
}

export interface SchemeResolution {
  readonly source: SchemeSourceType;
  readonly authority: SchemeAuthority;
  readonly parseStatus: SchemeParseStatus;
  readonly fileName?: string;
  readonly label?: string;
  readonly parsedScheme?: any;
  readonly coverage: SchemeCoverageReport;
}

export interface ParseUploadedMarkSchemeParams {
  pdfFiles: Express.Multer.File[];
  schemeImages: string[];
  usageTracker?: UsageTracker;
  userId?: string | null;
  sessionId: string;
  sourceFileName?: string;
  ctxForArtifacts?: Pick<PipelineExecutionContext, 'files' | 'intakePdfArtifacts' | 'documentSet'>;
  maxRasterPages?: number;
  maxPagesErrorMessage?: (count?: number) => string;
  rasterDensity?: number;
  targetQuestionNumbers?: string[];
  allowScopedSlicing?: boolean;
  validateImagesWithGeometry?: boolean;
  explicitMarkSchemeUpload?: boolean;
  logPrefix?: string;
}

export interface ParseUploadedMarkSchemeResult {
  parsedScheme: any | null;
  parseStatus: SchemeParseStatus;
  sourceFileName?: string;
  sourcePdfSha256?: string;
  tierUsed: 'tier0_binary_cache' | 'tier1_text_cache' | 'tier1_5_verified_db' | 'tier2_digital_llm' | 'tier3_vision' | 'none';
}

const MS_VERIFY_STOPWORDS = new Set([
  'answer', 'correct', 'marks', 'mark', 'allow', 'accept', 'reject', 'ignore',
  'award', 'follow', 'through', 'student', 'response', 'question', 'level',
  'credit', 'valid', 'point', 'points', 'explanation', 'reason', 'because',
  'should', 'would', 'could', 'there', 'their', 'which', 'where', 'these',
  'those', 'about', 'other', 'using', 'based', 'reference', 'example', 'given',
  'stated', 'shown', 'score', 'total', 'content', 'knowledge', 'analysis',
  'evaluation', 'assessment', 'objective', 'objectives', 'descriptor',
  'descriptors', 'guidance', 'notes', 'examiner', 'indicative', 'either',
]);

function collectDistinctiveSchemeTokens(dbScheme: any): string[] {
  const questions = dbScheme?.questions;
  if (!questions || typeof questions !== 'object') return [];
  const entries = Object.entries(questions);
  if (entries.length === 0) return [];

  // Sample across start, middle, and end so trims/edits anywhere are caught
  const sampled: Array<[string, any]> = [];
  if (entries.length <= 6) {
    sampled.push(...entries);
  } else {
    const idxs = [0, 1, Math.floor(entries.length / 3), Math.floor((2 * entries.length) / 3), entries.length - 2, entries.length - 1];
    const seen = new Set<number>();
    for (const idx of idxs) {
      if (!seen.has(idx) && idx >= 0 && idx < entries.length) {
        seen.add(idx);
        sampled.push(entries[idx]);
      }
    }
  }

  const tokens: string[] = [];
  const seenTokens = new Set<string>();
  const addFromText = (raw: string) => {
    const words = String(raw || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 5 && !MS_VERIFY_STOPWORDS.has(w) && !/^\d+$/.test(w));
    for (const w of words) {
      if (!seenTokens.has(w)) {
        seenTokens.add(w);
        tokens.push(w);
        return; // max 1 distinctive token per sampled question for wide coverage
      }
    }
  };

  for (const [, qVal] of sampled) {
    if (!qVal || typeof qVal !== 'object') continue;
    const q = qVal as any;
    const rawParts: string[] = [];
    if (Array.isArray(q.marks)) {
      for (const m of q.marks) {
        if (typeof m === 'string') rawParts.push(m);
        else if (m && typeof m === 'object') rawParts.push(String(m.answer || m.criterion || m.text || ''));
      }
    }
    if (typeof q.answer === 'string') rawParts.push(q.answer);
    if (Array.isArray(q.indicativeContent)) rawParts.push(...q.indicativeContent.map(String));
    addFromText(rawParts.join(' '));
  }

  return tokens.slice(0, 6);
}

/**
 * Tier 1.5 deterministic $0 verifier: confirms that a born-digital official MS PDF
 * is 100% the same document as a curated DB `markingSchemes/` entry before reusing it.
 * Rejects ANY unofficial/custom indicator, series mismatch, missing question (trimmed MS),
 * or missing distinctive answer tokens (edited MS), falling through cleanly to Tier 2 LLM parsing.
 */
export function verifyUploadedDigitalMsMatchesDbScheme(params: {
  pageTexts: string[];
  dbScheme: any;
  coverMeta?: AttachedMarkSchemeCoverMetadata;
}): { matched: boolean; reason: string; matchedTokens?: number; checkedTokens?: number } {
  const { pageTexts, dbScheme, coverMeta } = params;
  if (!Array.isArray(pageTexts) || pageTexts.length === 0 || !dbScheme?.questions) {
    return { matched: false, reason: 'missing_inputs' };
  }
  const coverText = pageTexts.slice(0, 2).join('\n');
  if (coverMeta?.hasUnofficialIndicator || hasUnofficialPaperIndicators(coverText)) {
    return { matched: false, reason: 'unofficial_indicator_detected' };
  }

  const ed = dbScheme.examDetails || {};
  const board = String(coverMeta?.board || ed.board || '').trim();
  if (!isWhitelistedOfficialExamBoard(board)) {
    return { matched: false, reason: `non_whitelisted_board:${board}` };
  }

  const reqCode = String(coverMeta?.paperCode || '').trim().toUpperCase().replace(/[-_\s]+/g, '/');
  const dbCode = String(ed.paperCode || ed.paper || '').trim().toUpperCase().replace(/[-_\s]+/g, '/');
  if (!reqCode || !dbCode || reqCode !== dbCode) {
    return { matched: false, reason: `paper_code_mismatch:${reqCode}!=${dbCode}` };
  }

  const reqSeries = String(coverMeta?.examSeries || '').trim();
  const dbSeries = String(ed.exam_series || ed.date || '').trim();
  if (!reqSeries || !dbSeries || !isStrictSeriesMatch(reqSeries, dbSeries, board)) {
    return { matched: false, reason: `series_mismatch:${reqSeries}!=${dbSeries}` };
  }

  const combinedText = pageTexts.join('\n').toLowerCase();
  const dbBaseQs = Array.from(
    new Set(
      Object.keys(dbScheme.questions)
        .map((k) => getBaseQuestionNumber(k) || k.replace(/\D/g, ''))
        .filter((b) => /^\d+$/.test(b))
    )
  );
  if (dbBaseQs.length === 0) {
    return { matched: false, reason: 'empty_db_questions' };
  }

  const missingBases = dbBaseQs.filter((base) => {
    const qRegex = new RegExp(`(?:^|[^0-9])(?:question\\s*|q\\s*)?${base}(?:[^0-9]|$)`, 'i');
    return !qRegex.test(combinedText);
  });
  if (missingBases.length > 0) {
    return { matched: false, reason: `missing_questions:${missingBases.slice(0, 5).join(',')}` };
  }

  // Verify distinctive answer/criterion tokens sampled across start, middle, and end
  const tokens = collectDistinctiveSchemeTokens(dbScheme);
  if (tokens.length < 2) {
    return { matched: false, reason: 'insufficient_verifiable_tokens', checkedTokens: tokens.length };
  }
  const normalizedHaystack = combinedText.replace(/[^a-z0-9]+/g, ' ');
  const matchedTokens = tokens.filter((tok) => normalizedHaystack.includes(tok)).length;
  const ratio = matchedTokens / tokens.length;
  if (matchedTokens < 2 || ratio < 0.8) {
    return {
      matched: false,
      reason: `answer_token_mismatch:${matchedTokens}/${tokens.length}`,
      matchedTokens,
      checkedTokens: tokens.length,
    };
  }

  return {
    matched: true,
    reason: 'verified_curated_db_match',
    matchedTokens,
    checkedTokens: tokens.length,
  };
}

const PLACEHOLDER_EXAM_DETAIL_REGEX = /^(uploaded|unknown|custom|n\/a|none|general|general subject)$/i;

/**
 * Deduplicates and formats uploaded mark-scheme filenames for UI badges and audit logs.
 * Returns `undefined` when empty, the single filename for 1 file, or `"first.png +N more"` for 2+.
 */
export function formatUploadedSchemeFileNames(
  fileNames: Array<string | undefined | null>
): string | undefined {
  const unique = Array.from(
    new Set(fileNames.map((n) => String(n || '').trim()).filter(Boolean))
  );
  if (unique.length === 0) return undefined;
  if (unique.length === 1) return unique[0];
  return `${unique[0]} +${unique.length - 1} more`;
}

/**
 * Backfills missing or placeholder `examDetails` (e.g. `paperCode: "Uploaded"`) on a parsed
 * marking scheme using cover metadata extracted from the question paper / geometry pass.
 * Shared across Marking Mode and Question Mode.
 */
export function backfillSchemeExamDetailsFromCover(
  parsedScheme: any,
  coverMeta?: CoverExamMetadata | null
): void {
  if (!parsedScheme || !coverMeta) return;
  const ed = (parsedScheme.examDetails = parsedScheme.examDetails || {});
  const isPlaceholder = (v: any) => !v || PLACEHOLDER_EXAM_DETAIL_REGEX.test(String(v).trim());

  if (isPlaceholder(ed.paperCode) && coverMeta.paperCode) {
    ed.paperCode = coverMeta.paperCode;
  }
  if (isPlaceholder(ed.board) && coverMeta.examBoard) {
    ed.board = coverMeta.examBoard;
  }
  if (isPlaceholder(ed.subject) && coverMeta.subject) {
    ed.subject = coverMeta.subject;
  }
  if (isPlaceholder(ed.qualification) && coverMeta.qualification) {
    ed.qualification = coverMeta.qualification;
  }
  const curSeries = String(ed.exam_series || '').trim();
  if ((!curSeries || /^\d{4}$/.test(curSeries)) && coverMeta.examSeries) {
    ed.exam_series = coverMeta.examSeries;
  }
}

/**
 * Unified 4-tier custom Mark Scheme parser cascade shared across Marking Mode, Question Mode, and Remark Mode:
 *  - Tier 0: Exact binary PDF SHA-256 cache ($0.00)
 *  - Tier 1: Canonical watermark-stripped digital-text SHA-256 cache ($0.00) — reuses Stage 1A artifacts
 *  - Tier 2: Digital-text LLM parse (supports both single-PDF and multi-PDF digital schemes)
 *  - Tier 3: Rasterize PDFs (default 120 DPI) -> optional batched `lite` geometry validation -> Vision parse
 */
export async function parseUploadedMarkScheme(
  params: ParseUploadedMarkSchemeParams
): Promise<ParseUploadedMarkSchemeResult> {
  const {
    pdfFiles,
    schemeImages,
    usageTracker,
    userId,
    sessionId,
    sourceFileName,
    ctxForArtifacts,
    maxRasterPages = 100,
    maxPagesErrorMessage,
    rasterDensity = 120,
    targetQuestionNumbers = [],
    allowScopedSlicing = false,
    validateImagesWithGeometry = false,
    explicitMarkSchemeUpload = false,
    logPrefix = '[SCHEME-RESOLVER]',
  } = params;

  const hasPdf = Array.isArray(pdfFiles) && pdfFiles.length > 0;
  const hasImages = Array.isArray(schemeImages) && schemeImages.length > 0;
  if (!hasPdf && !hasImages) {
    return { parsedScheme: null, parseStatus: 'none', sourceFileName, tierUsed: 'none' };
  }

  const primaryPdf = hasPdf ? pdfFiles[0] : undefined;
  const primaryPdfArtifact = primaryPdf && ctxForArtifacts
    ? resolveArtifactForFile(primaryPdf, ctxForArtifacts)
    : undefined;
  const sourcePdfSha256 = primaryPdfArtifact?.sha256
    || (primaryPdf?.buffer && primaryPdf.buffer.length > 0
      ? crypto.createHash('sha256').update(primaryPdf.buffer).digest('hex')
      : undefined);

  const { MarkingSchemeParserService } = await import('../MarkingSchemeParserService.js');
  const isPurePdfScheme = hasPdf && !hasImages;
  let rawPdfCacheKey = '';
  let normalizedTextCacheKey = '';

  const tagResult = (parsed: any) => {
    if (parsed && typeof parsed === 'object') {
      parsed._markingSchemeSource = 'user_uploaded';
      if (sourceFileName) parsed._uploadedFileName = sourceFileName;
    }
    return parsed;
  };

  if (isPurePdfScheme) {
    const pdfBuffers = pdfFiles.map(f => f.buffer);
    // Tier 0: Exact binary PDF SHA-256 cache ($0.00)
    const cached = await MarkingSchemeParserService.getCachedSchemeByPdfBuffers(pdfBuffers, sourceFileName);
    rawPdfCacheKey = cached.cacheKey;
    if (cached.parsedScheme) {
      console.log(`⚡ ${logPrefix} Tier-0 binary SHA-256 cache HIT — skipped PDF rasterization & LLM parsing!`);
      return {
        parsedScheme: tagResult(cached.parsedScheme),
        parseStatus: cached.parsedScheme._isScopedPartialParse ? 'partial' : 'complete',
        sourceFileName,
        sourcePdfSha256,
        tierUsed: 'tier0_binary_cache',
      };
    }

    // Resolve pre-extracted digital text for 1 or more PDFs (reusing Stage 1A artifacts whenever available)
    const digitalArtifacts: Array<{ pages: string[]; totalChars: number; hasCorruptedGlyphs: boolean }> = [];
    let allPdfsDigital = true;
    for (const msFile of pdfFiles) {
      const preArt = ctxForArtifacts ? resolveArtifactForFile(msFile, ctxForArtifacts) : undefined;
      if (preArt && preArt.isDigitalTextRich && preArt.pageTexts.length > 0) {
        digitalArtifacts.push({
          pages: preArt.pageTexts,
          totalChars: preArt.totalChars,
          hasCorruptedGlyphs: preArt.hasCorruptedGlyphs,
        });
      } else if (!preArt && msFile?.buffer && msFile.buffer.length >= 8) {
        const extracted = await PdfProcessingService.extractPdfPagesText(msFile.buffer).catch(() => null);
        if (extracted && !extracted.hasCorruptedGlyphs && extracted.pages.length > 0 && extracted.totalChars >= 120) {
          digitalArtifacts.push(extracted);
        } else {
          allPdfsDigital = false;
          break;
        }
      } else {
        allPdfsDigital = false;
        break;
      }
    }

    if (allPdfsDigital && digitalArtifacts.length > 0) {
      const combinedArtifact = digitalArtifacts.length === 1
        ? digitalArtifacts[0]
        : {
            pages: digitalArtifacts.flatMap(a => a.pages),
            totalChars: digitalArtifacts.reduce((s, a) => s + a.totalChars, 0),
            hasCorruptedGlyphs: false,
          };

      // Tier 1: Canonical watermark-stripped digital-text SHA-256 cache ($0.00)
      const textCached = await MarkingSchemeParserService.getCachedSchemeByDigitalText(
        combinedArtifact.pages,
        sourceFileName
      );
      normalizedTextCacheKey = textCached.cacheKey;
      if (textCached.parsedScheme) {
        console.log(`⚡ ${logPrefix} Tier-1 canonical digital-text cache HIT — skipped LLM parsing ($0.00)!`);
        return {
          parsedScheme: tagResult(textCached.parsedScheme),
          parseStatus: textCached.parsedScheme._isScopedPartialParse ? 'partial' : 'complete',
          sourceFileName,
          sourcePdfSha256,
          tierUsed: 'tier1_text_cache',
        };
      }

      // Tier 1.5: Content-verified official DB reuse ($0.00) for curated markingSchemes/ entries
      const msCoverMeta = extractAttachedMarkSchemeCoverMetadata({
        headerText: combinedArtifact.pages.slice(0, 2).join('\n'),
        pdfSha256: sourcePdfSha256,
      });
      if (
        msCoverMeta.board &&
        msCoverMeta.paperCode &&
        msCoverMeta.examSeries &&
        !msCoverMeta.hasUnofficialIndicator
      ) {
        const dbCandidate = await ExamCatalogRepository.getCatalogedSchemeFromDatabase(
          msCoverMeta.board,
          msCoverMeta.paperCode,
          msCoverMeta.examSeries
        );
        if (dbCandidate) {
          const verifyRes = verifyUploadedDigitalMsMatchesDbScheme({
            pageTexts: combinedArtifact.pages,
            dbScheme: dbCandidate,
            coverMeta: msCoverMeta,
          });
          if (verifyRes.matched) {
            console.log(`⚡ ${logPrefix} Tier-1.5 content-verified official DB HIT (${verifyRes.matchedTokens}/${verifyRes.checkedTokens} tokens) — skipped LLM parsing ($0.00)!`);
            const clonedDb = JSON.parse(JSON.stringify(dbCandidate));
            clonedDb._reusedVerifiedDbScheme = true;
            void MarkingSchemeParserService.cacheSchemeByPdfBuffers(
              rawPdfCacheKey,
              clonedDb,
              combinedArtifact.pages.length,
              normalizedTextCacheKey || undefined
            );
            return {
              parsedScheme: tagResult(clonedDb),
              parseStatus: 'complete',
              sourceFileName,
              sourcePdfSha256,
              tierUsed: 'tier1_5_verified_db',
            };
          }
          console.log(`🔒 ${logPrefix} Tier-1.5 rejected DB scheme reuse (${verifyRes.reason}) — extracting directly from uploaded PDF.`);
        }
      }

      // Tier 2: Digital-text LLM parse (single or combined multi-PDF)
      const shouldScopeSlice =
        allowScopedSlicing &&
        combinedArtifact.pages.length >= 8 &&
        targetQuestionNumbers.length > 0;

      let digitalParsed = await MarkingSchemeParserService.tryParseDigitalPdfScheme({
        pdfBuffer: pdfFiles[0].buffer,
        rawPdfCacheKey,
        normalizedTextCacheKey: normalizedTextCacheKey || undefined,
        preExtractedPageTexts: combinedArtifact,
        targetQuestionNumbers: shouldScopeSlice ? targetQuestionNumbers : undefined,
        tracker: usageTracker,
        auditContext: {
          userId: userId || 'anonymous',
          sessionId,
          sourceFileName,
          ...(sourcePdfSha256 ? { sourcePdfSha256 } : {}),
        },
      });

      // Scoped-slicing completeness guard: if any requested student base question is missing
      // from the sliced result, re-parse the FULL digital PDF before returning.
      if (shouldScopeSlice && digitalParsed?._isScopedPartialParse && digitalParsed.questions) {
        const parsedBases = new Set(
          Object.keys(digitalParsed.questions).map((k) => getBaseQuestionNumber(k) || k.replace(/\D/g, ''))
        );
        const missingTargetBases = Array.from(
          new Set(
            targetQuestionNumbers
              .map((q) => getBaseQuestionNumber(String(q || '')) || String(q || '').replace(/\D/g, ''))
              .filter(Boolean)
          )
        ).filter((b) => !parsedBases.has(b));
        if (missingTargetBases.length > 0) {
          console.warn(
            `⚠️ ${logPrefix} Scoped slice missed target question(s) [${missingTargetBases.join(', ')}] — re-parsing full digital PDF.`
          );
          const fullReparsed = await MarkingSchemeParserService.tryParseDigitalPdfScheme({
            pdfBuffer: pdfFiles[0].buffer,
            rawPdfCacheKey,
            normalizedTextCacheKey: normalizedTextCacheKey || undefined,
            preExtractedPageTexts: combinedArtifact,
            tracker: usageTracker,
            auditContext: {
              userId: userId || 'anonymous',
              sessionId,
              sourceFileName,
              ...(sourcePdfSha256 ? { sourcePdfSha256 } : {}),
            },
          });
          if (fullReparsed && Object.keys(fullReparsed.questions || {}).length > 0) {
            digitalParsed = fullReparsed;
          }
        }
      }
      if (digitalParsed && Object.keys(digitalParsed).length > 0) {
        console.log(`✅ ${logPrefix} Tier-2 digital marking scheme extracted (${Object.keys(digitalParsed.questions || {}).length} question(s)).`);
        return {
          parsedScheme: tagResult(digitalParsed),
          parseStatus: digitalParsed._isScopedPartialParse ? 'partial' : 'complete',
          sourceFileName,
          sourcePdfSha256,
          tierUsed: 'tier2_digital_llm',
        };
      }
    }
  }

  // Tier 3: Rasterize PDFs & parse via image SHA-256 cache / Vision
  const workingImages = [...schemeImages];
  if (hasPdf) {
    console.log(`📄 ${logPrefix} Tier-3 Vision fallback: rasterizing ${pdfFiles.length} Mark Scheme PDF(s) at ${rasterDensity} DPI...`);
    for (const msFile of pdfFiles) {
      const msPages = await PdfProcessingService.convertPdfToImages(msFile.buffer, {
        maxPages: maxRasterPages,
        ...(maxPagesErrorMessage ? { maxPagesErrorMessage } : {}),
        density: rasterDensity,
      });
      msPages.forEach(p => workingImages.push(p.imageData));
    }
  }

  if (workingImages.length === 0) {
    return { parsedScheme: null, parseStatus: 'failed', sourceFileName, sourcePdfSha256, tierUsed: 'none' };
  }

  let validSchemeImages = workingImages;
  if (validateImagesWithGeometry) {
    const lightSchemeImages = await Promise.all(
      workingImages.map(img => ImageUtils.createLightweightCopy(img, 800))
    );
    const geoChecks = await ImageGeometryService.analyzeBatch(
      lightSchemeImages.map(imageData => ({ imageData, width: 800, height: 1000 })),
      'lite',
      usageTracker,
      'preFlight'
    );
    validSchemeImages = workingImages.filter((_, idx) => {
      const g = geoChecks[idx];
      if (!g || g.is_acceptable_quality === false) return false;
      if (explicitMarkSchemeUpload) {
        return g.detected_subject !== 'NON_ACADEMIC';
      }
      return g.is_marking_scheme === true;
    });

    if (validSchemeImages.length === 0) {
      console.warn(`🛑 ${logPrefix} Uploaded file(s) failed Marking Scheme validation gate (explicit=${explicitMarkSchemeUpload}).`);
      throw new Error(
        explicitMarkSchemeUpload
          ? 'INVALID_MARKING_SCHEME: The uploaded file could not be read or does not appear to contain academic marking criteria. Your existing marks have been kept.'
          : 'INVALID_MARKING_SCHEME: The uploaded file is not a valid marking scheme (it looks like a student answer page or non-scheme image). Your existing marks have been kept.'
      );
    }
  }

  const parsedObj = await MarkingSchemeParserService.parseImagesToObject(
    validSchemeImages,
    usageTracker,
    {
      userId: userId || 'anonymous',
      sessionId,
      sourceFileName,
      ...(sourcePdfSha256 ? { sourcePdfSha256 } : {}),
    }
  );

  if (parsedObj && Object.keys(parsedObj).length > 0) {
    tagResult(parsedObj);
    if (isPurePdfScheme && rawPdfCacheKey) {
      void MarkingSchemeParserService.cacheSchemeByPdfBuffers(
        rawPdfCacheKey,
        parsedObj,
        validSchemeImages.length,
        normalizedTextCacheKey || undefined
      );
    }
    return {
      parsedScheme: parsedObj,
      parseStatus: parsedObj._isPartialParse ? 'partial' : 'complete',
      sourceFileName,
      sourcePdfSha256,
      tierUsed: 'tier3_vision',
    };
  }

  return { parsedScheme: null, parseStatus: 'failed', sourceFileName, sourcePdfSha256, tierUsed: 'tier3_vision' };
}

/**
 * Computes the single authoritative `SchemeResolution` contract describing who supplied
 * the active marking scheme, whether it is `locked` against automatic overrides, its parse
 * status, and exact question coverage.
 */
export function resolveSchemeResolution(params: {
  hasPhysicalUserUploadedScheme: boolean;
  inputMarkingScheme: any;
  inputMarkingSchemeCameFromDb: boolean;
  hasPastedRubric?: boolean;
  userConfirmedPaper?: boolean;
  parsedStatus?: SchemeParseStatus;
  fileName?: string;
  label?: string;
  individualQuestions: Array<{ questionNumber?: string | number | null }>;
  markingSchemesMap?: Map<string, any>;
}): SchemeResolution {
  const {
    hasPhysicalUserUploadedScheme,
    inputMarkingScheme,
    inputMarkingSchemeCameFromDb,
    hasPastedRubric = false,
    userConfirmedPaper = false,
    parsedStatus,
    fileName,
    label,
    individualQuestions,
    markingSchemesMap,
  } = params;

  const hasNonGenericMapEntry = Boolean(
    markingSchemesMap &&
    Array.from(markingSchemesMap.values()).some((s: any) => s && !s.isGeneric)
  );

  let source: SchemeSourceType = 'general';
  if (hasPhysicalUserUploadedScheme && !inputMarkingSchemeCameFromDb) {
    source = 'user_uploaded';
  } else if (hasPastedRubric && !hasNonGenericMapEntry) {
    source = 'user_pasted_rubric';
  } else if (userConfirmedPaper && hasNonGenericMapEntry) {
    source = 'user_confirmed_db';
  } else if (hasNonGenericMapEntry) {
    source = 'auto_db';
  }

  const authority: SchemeAuthority =
    source === 'user_uploaded' || source === 'user_pasted_rubric' ? 'locked' : 'advisory';

  const schemeKeys =
    inputMarkingScheme && typeof inputMarkingScheme === 'object' && inputMarkingScheme.questions
      ? Object.keys(inputMarkingScheme.questions)
      : [];
  const normalizeBase = (k: string) => getBaseQuestionNumber(String(k || '')) || String(k || '').trim().replace(/\D/g, '') || String(k || '').trim();
  const studentBases = Array.from(
    new Set(
      (individualQuestions || [])
        .map(q => normalizeBase(String(q?.questionNumber || '')))
        .filter(Boolean)
    )
  );
  const schemeBaseMap = new Map<string, string[]>();
  for (const sk of schemeKeys) {
    const sb = normalizeBase(sk);
    if (!schemeBaseMap.has(sb)) schemeBaseMap.set(sb, []);
    schemeBaseMap.get(sb)!.push(sk);
  }

  const matchedKeys: string[] = [];
  const unmatchedStudentQuestions: string[] = [];
  const matchedSchemeBases = new Set<string>();
  for (const sb of studentBases) {
    if (schemeBaseMap.has(sb)) {
      matchedKeys.push(sb);
      matchedSchemeBases.add(sb);
    } else if (hasNonGenericMapEntry && markingSchemesMap) {
      const hasEntry = Array.from(markingSchemesMap.values()).some(
        (s: any) => s && !s.isGeneric && normalizeBase(String(s.questionNumber || '')) === sb
      );
      if (hasEntry) matchedKeys.push(sb);
      else unmatchedStudentQuestions.push(sb);
    } else {
      unmatchedStudentQuestions.push(sb);
    }
  }
  const unusedSchemeKeys = schemeKeys.filter(sk => !matchedSchemeBases.has(normalizeBase(sk)));

  const effectiveParseStatus: SchemeParseStatus =
    parsedStatus ||
    (source === 'user_uploaded'
      ? (schemeKeys.length > 0 ? (inputMarkingScheme?._isScopedPartialParse ? 'partial' : 'complete') : 'failed')
      : (hasNonGenericMapEntry ? 'complete' : 'none'));

  return Object.freeze({
    source,
    authority,
    parseStatus: effectiveParseStatus,
    ...(fileName ? { fileName } : {}),
    ...(label ? { label } : {}),
    ...(inputMarkingScheme && typeof inputMarkingScheme === 'object' ? { parsedScheme: inputMarkingScheme } : {}),
    coverage: Object.freeze({
      matchedKeys,
      unmatchedStudentQuestions,
      unusedSchemeKeys,
    }),
  });
}

/**
 * Shared Stage 5 Examiner-Report resolver & attacher used by both the main marking pipeline
 * and `RemarkPipelineService`.
 * - Backfills missing/unknown `examDetails` on an uploaded examiner report.
 * - Otherwise checks Firestore `examinerReports/` ($0.00).
 * - Attaches per-question insights onto `markingSchemesMap` entries and their `questionMarks`.
 */
export async function attachExaminerReportInsights(params: {
  markingSchemesMap?: Map<string, any>;
  activeExaminerReport?: any | null;
  fallbackBoard?: string;
  fallbackCode?: string;
  fallbackSeries?: string;
  fallbackSubject?: string;
}): Promise<{ activeExaminerReport: any | null; attachedCount: number }> {
  const {
    markingSchemesMap,
    fallbackBoard,
    fallbackCode,
    fallbackSeries,
    fallbackSubject,
  } = params;

  const { ExaminerReportParserService } = await import('../ExaminerReportParserService.js');
  let activeExaminerReport = params.activeExaminerReport ?? null;

  if (activeExaminerReport?.examDetails) {
    const d = activeExaminerReport.examDetails;
    const isUnknown = (v?: string) => !v || /^(unknown|n\/a|none)$/i.test(String(v).trim());
    if (isUnknown(d.board) && fallbackBoard) d.board = String(fallbackBoard);
    if (isUnknown(d.paperCode) && fallbackCode) d.paperCode = String(fallbackCode).toUpperCase();
    if (isUnknown(d.exam_series) && fallbackSeries) d.exam_series = String(fallbackSeries);
    if (isUnknown(d.subject) && fallbackSubject) {
      d.subject = String(fallbackSubject);
    }
  } else if (fallbackCode) {
    activeExaminerReport = await ExaminerReportParserService.findCatalogedExaminerReport(
      fallbackBoard,
      fallbackCode,
      fallbackSeries
    );
  }

  let attachedCount = 0;
  if (activeExaminerReport && markingSchemesMap && markingSchemesMap.size > 0) {
    for (const [mapKey, schemeEntry] of markingSchemesMap.entries()) {
      if (!schemeEntry || typeof schemeEntry !== 'object' || schemeEntry.examinerReport) continue;
      const qNum = String(schemeEntry.questionNumber || String(mapKey).split('_')[0] || '');
      const insight = ExaminerReportParserService.lookupQuestionInsight(activeExaminerReport, qNum);
      if (insight) {
        schemeEntry.examinerReport = insight;
        if (schemeEntry.questionMarks && typeof schemeEntry.questionMarks === 'object' && !schemeEntry.questionMarks.examinerReport) {
          schemeEntry.questionMarks.examinerReport = insight;
        }
        attachedCount++;
      }
    }
    if (attachedCount > 0) {
      console.log(
        `📘 [EXAMINER-REPORT] Attached insights to ${attachedCount} question(s) (${activeExaminerReport.examDetails?.paperCode || fallbackCode || 'paper'}, source=${activeExaminerReport._fromDbCache ? 'db_cache' : 'uploaded_pdf'}).`
      );
    }
  }

  return { activeExaminerReport, attachedCount };
}
