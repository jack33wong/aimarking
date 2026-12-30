import crypto from 'crypto';
import { PDFDocument } from 'pdf-lib';
import { ImageGeometryService, type GeometryAnalysisResult, type PdfDocumentRole } from './ImageGeometryService.js';
import { PdfProcessingService } from '../pdf/PdfProcessingService.js';
import { ImageUtils } from '../../utils/ImageUtils.js';
import { UsageTracker } from '../../utils/UsageTracker.js';
import {
  recordPassivePreInspectFileGeos,
  recordPassivePreInspectConsumedGeometry,
} from '../../utils/ProductionCassetteRecorder.js';
import { AdminAlertService } from '../AdminAlertService.js';
import { UserFacingError } from '../../utils/UserFacingError.js';
import { hasVerifiedUnofficialGeometryFlag } from './MarkingHelpers.js';
import { ChatContextBuilder } from './ChatContextBuilder.js';
import type { UploadedFileInspectionSummary } from '../../types/index.js';
import {
  normalizeExamBoardName,
  inferExamBoardFromCode,
  inferSubjectFromCode,
  extractQualTierAndPaperNumberFromGeometry,
  normalizeFullPaperCode,
  pickBestPaperCode,
  resolvePaperIdentity,
  type CoverExamMetadata,
} from '../../domain/curriculum/index.js';
import {
  isPdfMagicBuffer,
  repairMimeFromMagicBytes,
} from './stages/DocumentIngestor.js';

export type PreInspectExtractedMeta = CoverExamMetadata;
import {
  resolvePageLimits,
  checkRawCombinedPageLimit,
  checkStudentPageLimit,
  filterAcademicUnsupportedPages,
  extractDistinctUnsupportedSubjects,
  findDistinctFullPaperCodes,
  lookupCatalogedOfficialSchemeIfEligible,
  rescueMinorityUnsupportedPagesInSupportedBatch,
  resolveDocumentLayoutPolicy,
  hasOneNotePrintoutSignature,
  formatPreInspectUnsupportedLayoutBanner,
  type ResolvedPageLimits,
} from './PreFlightRules.js';

export type PreInspectOverallStatus = 'ready' | 'action_needed' | 'invalid';

export type PreInspectDocType =
  | 'student_work'
  | 'question_paper'
  | 'mark_scheme_only'
  | 'cover_only'
  | 'reference_only'
  | 'missing_mark_scheme'
  | 'answers_without_questions'
  | 'paper_mismatch'
  | 'multi_paper_not_supported'
  | 'page_limit_exceeded'
  | 'pdf_structural_error'
  | 'unsupported_layout'
  | 'unofficial_paper'
  | 'non_academic'
  | 'unreadable';

export type PreInspectFileRole =
  | 'student_paper'
  | 'question_paper'
  | 'mark_scheme'
  | 'examiner_report'
  | 'cover_only'
  | 'reference_only'
  | 'non_academic'
  | 'unreadable';

export interface PreInspectSuggestionAction {
  id: string;
  label: string;
  action:
    | 'submit'
    | 'prefill'
    | 'attach_file'
    | 'replace_file'
    | 'submit_generic_rubric'
    | 'select_paper'
    | 'generate_model_answer'
    | 'explain_marking_scheme';
  prompt?: string;
}

export type PreInspectMarkSchemeSource = 'db_official' | 'user_attached' | 'none';

export interface PreInspectMatchedPaper {
  board?: string;
  qualification?: string;
  subject?: string;
  paperCode?: string;
  examSeries?: string;
  displayLabel: string;
  schemeDocId?: string;
}

export interface PreInspectFileSummary {
  fileName: string;
  role: PreInspectFileRole;
  examBoard?: string;
  subject?: string;
  paperCode?: string;
  examSeries?: string;
  pageCount: number;
  sampledPages: number[];
  inspected?: boolean;
  hasHandwriting?: boolean;
  hasPrintedQuestions?: boolean;
  requiresMarkScheme?: boolean;
  hasCatalogedOfficialScheme?: boolean;
  isUnofficialPaper?: boolean;
}

export interface PreInspectResponse {
  preInspectToken: string;
  overallStatus: PreInspectOverallStatus;
  docType: PreInspectDocType;
  isWarning: boolean;
  examBoard?: string;
  subject?: string;
  paperCode?: string;
  examSeries?: string;
  markSchemeSource: PreInspectMarkSchemeSource;
  matchedPaper?: PreInspectMatchedPaper;
  attachedMarkSchemeFileName?: string;
  hasMarkScheme: boolean;
  requiresMarkScheme: boolean;
  hasHandwriting: boolean;
  looksLikePastPaper?: boolean;
  bannerTitle: string;
  bannerMessage: string;
  perFileRoles: PreInspectFileSummary[];
  suggestions: PreInspectSuggestionAction[];
  usage: {
    inputTokens: number;
    outputTokens: number;
    requestCount: number;
    costUsd: number;
  };
  durationMs: number;
}

export interface PreInspectUsageSnapshot {
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  requestCount: number;
  costUsd: number;
  modelsUsed: string[];
}

interface CachedPreInspectFileEntry {
  sha256: string;
  originalName: string;
  pageCount: number;
  sampledPages: number[];
  geometryByPageIndex: Map<number, GeometryAnalysisResult>;
  asymmetricCanvasByPageIndex?: Map<number, boolean>;
  pageDimensionsByPageIndex?: Map<number, { width?: number; height?: number }>;
  documentRole?: PdfDocumentRole;
  expiresAt: number;
}

interface CachedPreInspectEntry {
  token: string;
  userId: string;
  digestSessionId: string;
  createdAt: number;
  expiresAt: number;
  files: CachedPreInspectFileEntry[];
  usageSnapshot: PreInspectUsageSnapshot;
  consumed: boolean;
  matchedPaper?: PreInspectMatchedPaper;
  catalogedScheme?: any;
  extractedMeta?: CoverExamMetadata;
}

const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_CACHE_ENTRIES = 500;
const MAX_INSPECTED_IMAGES = 2;
const MAX_INSPECTED_IMAGES_BATCH = 3;

function getNormalizedImageGroup(file?: { mimetype?: string; originalname?: string }): string {
  const mime = String(file?.mimetype || '').toLowerCase().trim();
  if (mime === 'image/jpg') return 'image/jpeg';
  if (mime.startsWith('image/')) return mime;
  const extMatch = String(file?.originalname || '').toLowerCase().match(/\.([a-z0-9]+)$/);
  const ext = extMatch?.[1] || '';
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext) return `ext:${ext}`;
  return 'image/unknown';
}

export function selectStrategicLooseImageIndices(imageCount: number): number[] {
  if (imageCount <= 0) return [];
  if (imageCount === 1) return [0];
  if (imageCount === 2) return [0, 1];
  // 3+ loose images: inspect first page (cover / Q1) + middle page (interior questions) for higher DB match rate
  return [0, Math.floor(imageCount / 2)];
}

/**
 * Selects which loose image file indices to inspect during Pre-Inspect:
 * - Preserves incremental same-MIME caching (returns [] when >= 2 cached and every MIME group is represented).
 * - When a new distinct MIME/extension group is added (e.g. .png MS screenshots after .jpeg photos), inspects it immediately.
 * - On fresh multi-image batches (>= 3 images), samples [0, mid, last] (max 3) and guarantees at least 1 file per MIME group.
 * - Never discards real-byte uploads in favor of 1-byte client placeholders (byte-sync guard).
 */
export function selectLooseImageIndicesToInspect(
  files: Array<{ mimetype?: string; originalname?: string; buffer?: Buffer }>,
  imageFileIndices: number[],
  cachedImageFileIdxSet: Set<number> = new Set()
): number[] {
  if (imageFileIndices.length === 0) return [];

  const groupFirstIdx = new Map<string, number>();
  const groupFirstRealByteIdx = new Map<string, number>();
  const cachedGroups = new Set<string>();
  const realByteIndices: number[] = [];

  for (const idx of imageFileIndices) {
    const file = files[idx];
    const group = getNormalizedImageGroup(file);
    const hasRealBytes = Boolean(file?.buffer && file.buffer.length > 1);
    if (!groupFirstIdx.has(group)) groupFirstIdx.set(group, idx);
    if (hasRealBytes) {
      realByteIndices.push(idx);
      if (!groupFirstRealByteIdx.has(group)) groupFirstRealByteIdx.set(group, idx);
    }
    if (cachedImageFileIdxSet.has(idx)) {
      cachedGroups.add(group);
    }
  }

  const uncachedGroups = Array.from(groupFirstIdx.keys()).filter((g) => !cachedGroups.has(g));

  // Incremental same-MIME upload guard: do not shift midpoint and re-inspect once >= 2 are cached
  if (cachedImageFileIdxSet.size >= MAX_INSPECTED_IMAGES) {
    if (uncachedGroups.length === 0) return [];
    // New distinct MIME/extension group attached (e.g. .png mark scheme screenshots after .jpeg photos)
    return uncachedGroups
      .slice(0, 2)
      .map((g) => groupFirstRealByteIdx.get(g) ?? groupFirstIdx.get(g)!)
      .filter((idx): idx is number => idx !== undefined);
  }

  const hasClientPlaceholders = realByteIndices.length > 0 && realByteIndices.length < imageFileIndices.length;
  if (hasClientPlaceholders) {
    // Byte-sync guard: honor real-byte images the client actually compressed & uploaded (never pick a 1-byte placeholder)
    const selected = new Set<number>();
    for (const idx of realByteIndices) {
      if (selected.size >= MAX_INSPECTED_IMAGES_BATCH) break;
      selected.add(idx);
    }
    return Array.from(selected).sort((a, b) => a - b);
  }

  const selected: number[] = [];
  const add = (idx: number | undefined) => {
    if (idx !== undefined && !selected.includes(idx)) selected.push(idx);
  };

  // Start with strategic positions: [0, last, mid] (keeping <= 3; ensuring every MIME group is covered)
  const count = imageFileIndices.length;
  const firstIdx = imageFileIndices[0];
  const lastIdx = count >= 2 ? imageFileIndices[count - 1] : undefined;
  const midIdx = count >= 3 ? imageFileIndices[Math.floor(count / 2)] : undefined;

  add(firstIdx);
  // Guarantee at least 1 index from every distinct MIME/extension group
  for (const [, idx] of groupFirstIdx.entries()) {
    if (selected.length >= MAX_INSPECTED_IMAGES_BATCH) break;
    add(idx);
  }
  if (selected.length < MAX_INSPECTED_IMAGES_BATCH) add(lastIdx);
  if (selected.length < MAX_INSPECTED_IMAGES_BATCH) add(midIdx);

  return selected.sort((a, b) => a - b);
}

export function selectStrategicPdfPageIndices(pageCount: number): number[] {
  if (pageCount <= 1) return [0];
  if (pageCount === 2) return [0, 1];
  if (pageCount === 3) return [0, 1, 2];
  // 4+ pages: Page 1 (cover/code), Page 3 (first inner question page in UK booklets), Middle page
  const mid = Math.floor(pageCount / 2);
  const set = new Set<number>([0, 2, mid]);
  return Array.from(set)
    .filter((i) => i >= 0 && i < pageCount)
    .sort((a, b) => a - b);
}

export function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function normalizeExamBoard(raw?: string): string | undefined {
  return normalizeExamBoardName(raw);
}

export function inferExamBoardFromPaperCode(paperCode?: string): string | undefined {
  return inferExamBoardFromCode(paperCode);
}

export function inferSubjectFromPaperCode(paperCode?: string): string | undefined {
  return inferSubjectFromCode(paperCode);
}

function pickExamBoard(boards: Array<string | undefined>, paperCode?: string): string | undefined {
  for (const b of boards) {
    const normalized = normalizeExamBoard(b);
    if (normalized) return normalized;
  }
  return inferExamBoardFromPaperCode(paperCode);
}

function formatSubjectLabel(geo?: GeometryAnalysisResult): string | undefined {
  if (!geo) return undefined;
  if (geo.detected_subject === 'MATHS') return 'Mathematics';
  if (geo.detected_subject === 'ENGLISH_LANGUAGE') return 'English Language';
  if (geo.detected_subject === 'ENGLISH_LITERATURE') return 'English Literature';
  if (geo.detected_subject === 'UNSUPPORTED_SUBJECT' && geo.unsupported_subject_name) {
    return geo.unsupported_subject_name.trim();
  }
  return undefined;
}

function pickDominantSubjectLabel(geos: GeometryAnalysisResult[], paperCode?: string): string | undefined {
  const inferred = inferSubjectFromPaperCode(paperCode);
  if (inferred) return inferred;

  const counts = new Map<string, number>();
  for (const g of geos) {
    const label = formatSubjectLabel(g);
    if (!label) continue;
    // Give cover pages slightly higher weight as they print the official subject title
    counts.set(label, (counts.get(label) || 0) + (g.is_cover_page ? 2 : 1));
  }
  let best: string | undefined;
  let bestCount = 0;
  for (const [label, count] of counts.entries()) {
    if (count > bestCount) {
      best = label;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Detect whether an uploaded file is a PDF, including misnamed files (e.g. `.png` containing `%PDF-` bytes).
 */
export function isPdfUploadedFile(file?: { mimetype?: string; originalname?: string; buffer?: Buffer }): boolean {
  if (!file) return false;
  if (isPdfMagicBuffer(file.buffer)) {
    return true;
  }
  if (file.buffer && file.buffer.length >= 4) {
    const buf = file.buffer;
    const isJpeg = buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF;
    const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47;
    const isWebp = buf.length >= 12 && buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP';
    if (isJpeg || isPng || isWebp) {
      return false;
    }
  }
  return file.mimetype === 'application/pdf' || /\.pdf$/i.test(file.originalname || '');
}

export class PreInspectService {
  private static cache = new Map<string, CachedPreInspectEntry>();
  /** Per-file cache keyed by `${userId}:${sha256}` so adding/removing a 2nd file is an instant 0ms hit for unchanged files */
  private static fileCache = new Map<string, CachedPreInspectFileEntry>();

  private static sweepExpiredCache(): void {
    const now = Date.now();
    for (const [key, entry] of this.cache.entries()) {
      if (entry.expiresAt <= now) {
        this.cache.delete(key);
      }
    }
    while (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (!oldestKey) break;
      this.cache.delete(oldestKey);
    }

    for (const [key, entry] of this.fileCache.entries()) {
      if (entry.expiresAt <= now) {
        this.fileCache.delete(key);
      }
    }
    while (this.fileCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.fileCache.keys().next().value;
      if (!oldestKey) break;
      this.fileCache.delete(oldestKey);
    }
  }

  /**
   * Inspect uploaded files on-attach (before Send) in parallel using 1-3 strategic pages per PDF at 96 DPI.
   * Reuses per-file SHA-256 cache for unchanged files, tracks usage in UsageTracker under phase='preInspect',
   * and caches geometry for reuse on Send.
   */
  public static async inspectFiles(params: {
    files: Express.Multer.File[];
    userId: string;
    userPlan?: string;
    digestSessionId: string;
    originalHashes?: string[];
    sampledPdfMeta?: Array<{ originalPageCount: number; sampledPageIndices: number[] } | null>;
    usageTracker: UsageTracker;
  }): Promise<PreInspectResponse> {
    const startTime = Date.now();
    const { files, userId, userPlan, digestSessionId, originalHashes = [], sampledPdfMeta = [], usageTracker } = params;
    const pageLimits = resolvePageLimits(userId, userPlan);

    this.sweepExpiredCache();
    files.forEach(repairMimeFromMagicBytes);
    console.log(`\n🔍 [PRE-INSPECT] Starting pre-inspection for ${files.length} file(s) (user: ${userId}, plan: ${pageLimits.userPlan})...`);

    // ⚡ Stage 0 (0ms, $0 LLM): Deterministic PDF structural & raw page limit checks via shared PreFlightRules + PdfProcessingService
    const preScannedPageCounts: number[] = [];
    let structuralErrorTitle: string | null = null;
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const isPdf = isPdfUploadedFile(file);
      if (!isPdf) {
        preScannedPageCounts.push(1);
        continue;
      }
      try {
        const pdfDoc = await PDFDocument.load(file.buffer, { ignoreEncryption: true });
        const clientMeta = sampledPdfMeta[i];
        const count = clientMeta?.originalPageCount
          ? Math.max(1, clientMeta.originalPageCount)
          : Math.max(1, pdfDoc.getPageCount());
        preScannedPageCounts.push(count);
        if (!pdfDoc.isEncrypted) {
          PdfProcessingService.validateNoContinuousScrollPages(pdfDoc);
        }
      } catch (err: any) {
        if (err instanceof UserFacingError && err.code === 'PDF_CONTINUOUS_PAGE') {
          structuralErrorTitle = 'Continuous-scroll PDF detected — choose Print → Save as PDF (separate A4 pages)';
          break;
        }
        const clientMeta = sampledPdfMeta[i];
        if (clientMeta?.originalPageCount && clientMeta.originalPageCount > 0) {
          preScannedPageCounts.push(clientMeta.originalPageCount);
        } else {
          const gsCount = await PdfProcessingService.getPdfPageCountViaGhostscript(file.buffer);
          if (gsCount && gsCount > 0) {
            console.log(`🩹 [PRE-INSPECT] pdf-lib failed on "${file.originalname}"; Ghostscript recovered ${gsCount} page(s).`);
            preScannedPageCounts.push(gsCount);
          } else {
            preScannedPageCounts.push(1);
          }
        }
      }
    }

    const totalRawPages = preScannedPageCounts.reduce((sum, n) => sum + n, 0);
    const rawLimitCheck = checkRawCombinedPageLimit(totalRawPages, pageLimits);
    if (structuralErrorTitle || rawLimitCheck.exceeded) {
      const token = `pi-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
      const durationMs = Date.now() - startTime;
      const isStructural = Boolean(structuralErrorTitle);
      const bannerTitle = structuralErrorTitle || rawLimitCheck.shortTitle || 'Upload exceeds maximum page limit';
      console.log(`⚠️ [PRE-INSPECT FAST-GATE] Short-circuited in ${durationMs}ms (0 LLM calls): ${bannerTitle}`);
      return {
        preInspectToken: token,
        overallStatus: 'invalid',
        docType: isStructural ? 'pdf_structural_error' : 'page_limit_exceeded',
        isWarning: true,
        markSchemeSource: 'none',
        hasMarkScheme: false,
        requiresMarkScheme: false,
        hasHandwriting: false,
        bannerTitle,
        bannerMessage: '',
        perFileRoles: files.map((f, idx) => ({
          fileName: f.originalname || `file-${idx + 1}`,
          role: 'unreadable',
          pageCount: preScannedPageCounts[idx] || 1,
          sampledPages: [],
        })),
        suggestions: [{ id: 'replace-file', label: 'Replace file', action: 'replace_file' }],
        usage: { inputTokens: 0, outputTokens: 0, requestCount: 0, costUsd: 0 },
        durationMs,
      };
    }

    // Determine which loose image files should be inspected ([0, mid] when >= 3 images, matching client compression quota).
    // If >= MAX_INSPECTED_IMAGES loose images in this batch are already cached from earlier incremental
    // photo-by-photo uploads, do not shift the midpoint to trigger redundant LLM calls on every 2nd photo.
    const precomputedFileHashes = files.map((file, fileIdx) =>
      originalHashes[fileIdx] && /^[a-f0-9]{64}$/i.test(originalHashes[fileIdx])
        ? originalHashes[fileIdx].toLowerCase()
        : sha256Hex(file.buffer)
    );
    const imageFileIndices: number[] = [];
    files.forEach((file, idx) => {
      const isPdf = isPdfUploadedFile(file);
      if (!isPdf) imageFileIndices.push(idx);
    });
    const cacheCheckNowMs = Date.now();
    const cachedImageFileIdxSet = new Set<number>();
    for (const idx of imageFileIndices) {
      const cached = this.fileCache.get(`${userId}:${precomputedFileHashes[idx]}`);
      if (cached && cached.expiresAt > cacheCheckNowMs && cached.geometryByPageIndex.size > 0) {
        cachedImageFileIdxSet.add(idx);
      }
    }
    const selectedFileIdxList = selectLooseImageIndicesToInspect(files, imageFileIndices, cachedImageFileIdxSet);
    const selectedFileIdxSet = new Set<number>(selectedFileIdxList);
    const shouldInspectImageAtIndex = files.map((_file, idx) => selectedFileIdxSet.has(idx));

    // Batch all selected, uncached loose images into a single ImageGeometryService.analyzeBatch call
    // (delegates to analyze() automatically when spied/mocked in Jest tests).
    const preBatchedLooseGeoByIdx = new Map<number, { geo: GeometryAnalysisResult; lightImg: string }>();
    const uncachedSelectedLooseTargets: Array<{ fileIdx: number; lightImg: string }> = [];
    for (const fileIdx of selectedFileIdxList) {
      const file = files[fileIdx];
      if (!file || !file.buffer || file.buffer.length <= 1) continue;
      const fileCacheKey = `${userId}:${precomputedFileHashes[fileIdx]}`;
      const cachedFile = this.fileCache.get(fileCacheKey);
      if (cachedFile && cachedFile.expiresAt > Date.now() && cachedFile.geometryByPageIndex.size > 0) {
        continue;
      }
      const base64DataUrl = `data:${file.mimetype || 'image/jpeg'};base64,${file.buffer.toString('base64')}`;
      const lightImg = file.buffer.length > 350_000
        ? await ImageUtils.createLightweightCopy(base64DataUrl, 768)
        : base64DataUrl;
      uncachedSelectedLooseTargets.push({ fileIdx, lightImg });
    }
    if (uncachedSelectedLooseTargets.length > 0) {
      const batchedLooseGeos = await ImageGeometryService.analyzeBatch(
        uncachedSelectedLooseTargets.map((t) => ({ imageData: t.lightImg })),
        'lite',
        usageTracker,
        'preInspect'
      );
      uncachedSelectedLooseTargets.forEach((target, bIdx) => {
        const geo = batchedLooseGeos[bIdx];
        if (geo) {
          preBatchedLooseGeoByIdx.set(target.fileIdx, { geo, lightImg: target.lightImg });
        }
      });
    }

    // Process all files in PARALLEL (huge latency win for multi-PDF / Paper + MS uploads!)
    const perFileResults = await Promise.all(
      files.map(async (file, fileIdx) => {
        const isPdf = isPdfUploadedFile(file);
        const fileHash = precomputedFileHashes[fileIdx];
        const fileCacheKey = `${userId}:${fileHash}`;

        // ⚡ Instant 0ms cache hit if this exact file was just inspected recently
        const cachedFile = this.fileCache.get(fileCacheKey);
        if (cachedFile && cachedFile.expiresAt > Date.now() && cachedFile.geometryByPageIndex.size > 0) {
          console.log(`⚡ [PRE-INSPECT CACHE HIT] Reusing recent pre-inspect for "${file.originalname}" (0ms, 0 LLM calls)`);
          const entries = Array.from(cachedFile.geometryByPageIndex.entries());
          const geos = entries.map(([, g]) => g);
          const asymmetricFlags = entries.map(([pIdx]) => Boolean(cachedFile.asymmetricCanvasByPageIndex?.get(pIdx)));
          const pageDims = entries.map(([pIdx]) => cachedFile.pageDimensionsByPageIndex?.get(pIdx) || {});
          const summary = this.summarizeSingleFile(
            file.originalname || cachedFile.originalName,
            cachedFile.pageCount,
            cachedFile.sampledPages,
            geos
          );
          return { cachedEntry: cachedFile, summary, geos, asymmetricFlags, pageDims };
        }

        const geometryByPageIndex = new Map<number, GeometryAnalysisResult>();
        const sampledImagesByPageIndex = new Map<number, string>();
        const pageDimensionsByPageIndex = new Map<number, { width?: number; height?: number }>();
        let pageCount = preScannedPageCounts[fileIdx] || 1;
        let sampledPages: number[] = [];
        let pdfStructuralError: string | undefined;
        let detectedPdfRole: PdfDocumentRole | undefined;

        if (isPdf) {
          // ⚡ LLM-first PDF document role classification (replaces brittle keyword/filename regexes).
          // Born-digital PDFs send pages 1-2 text to gemini-3.5-flash-lite (~$0.0003); scanned PDFs fall back to page-0 vision.
          let isVerifiedDigitalMarkScheme = false;
          let isExaminerReportPdf = false;
          let pdfRoleRes: Awaited<ReturnType<typeof ImageGeometryService.classifyPdfDocumentRole>> | null = null;
          try {
            pdfRoleRes = await ImageGeometryService.classifyPdfDocumentRole({
              pdfBuffer: file.buffer,
              originalName: file.originalname,
              usageTracker,
              phase: 'preInspect',
            });
            detectedPdfRole = pdfRoleRes.document_role;
            if (pdfRoleRes.document_role === 'examiner_report') {
              isExaminerReportPdf = true;
            } else if (pdfRoleRes.document_role === 'mark_scheme' && pdfRoleRes.hasTextLayer && pdfRoleRes.source !== 'llm_vision') {
              isVerifiedDigitalMarkScheme = true;
            }
          } catch {
            // Non-fatal: fall back to standard strategic page sampling
          }

          if (isExaminerReportPdf && pdfRoleRes) {
            sampledPages = [0];
            console.log(
              `📄 [PRE-INSPECT] PDF "${file.originalname}" (${pageCount} page(s), Examiner Report detected) -> skipping rasterization`
            );
            geometryByPageIndex.set(0, {
              is_acceptable_quality: true,
              needs_rotation: 0,
              is_two_page_spread: false,
              is_marking_scheme: false,
              document_role: 'examiner_report',
              is_supported_doc: true,
              exam_board: pdfRoleRes.board,
              paper_code_hint: pdfRoleRes.paperCode,
              exam_series: pdfRoleRes.examSeries,
              unsupported_subject_name: pdfRoleRes.subject,
              visual_observations: 'Examiner report PDF (excluded from marking)',
            });
            pageDimensionsByPageIndex.set(0, {});
          } else if (
            isVerifiedDigitalMarkScheme &&
            pdfRoleRes?.source === 'llm_text' &&
            pdfRoleRes.board &&
            pdfRoleRes.paperCode
          ) {
            sampledPages = [0];
            console.log(
              `⚡ [PRE-INSPECT] PDF "${file.originalname}" (${pageCount} page(s), digital Mark Scheme already identified via text LLM: ${pdfRoleRes.board} ${pdfRoleRes.paperCode}) -> skipping 96-DPI rasterization & Vision call`
            );
            geometryByPageIndex.set(0, {
              is_acceptable_quality: true,
              needs_rotation: 0,
              is_two_page_spread: false,
              is_marking_scheme: true,
              document_role: 'mark_scheme',
              is_supported_doc: true,
              exam_board: pdfRoleRes.board,
              paper_code_hint: pdfRoleRes.paperCode,
              exam_series: pdfRoleRes.examSeries,
              unsupported_subject_name: pdfRoleRes.subject,
              paper_total_marks_hint: pdfRoleRes.paperTotalMarks ?? undefined,
              is_unofficial_or_practice_paper: pdfRoleRes.isUnofficial,
              visual_observations: 'Digital mark scheme PDF (identified via text LLM)',
            });
            pageDimensionsByPageIndex.set(0, {});
          } else {
          const clientMeta = sampledPdfMeta[fileIdx];
          const isClientSampled = Boolean(clientMeta && clientMeta.sampledPageIndices.length > 0);
          sampledPages = isVerifiedDigitalMarkScheme
            ? [0]
            : isClientSampled
              ? clientMeta!.sampledPageIndices
              : selectStrategicPdfPageIndices(pageCount);
          const localIndicesToRender = isVerifiedDigitalMarkScheme
            ? [0]
            : isClientSampled
              ? clientMeta!.sampledPageIndices.map((_, idx) => idx)
              : sampledPages;
          console.log(
            `📄 [PRE-INSPECT] PDF "${file.originalname}" (${pageCount} page(s)${isClientSampled ? ', client-sampled' : ''}${isVerifiedDigitalMarkScheme ? ', digital Mark Scheme detected' : ''}) -> sampling page indices [${sampledPages.join(', ')}] at 96 DPI`
          );

          try {
            const pagePairs = sampledPages.map((rawPageIdx, idx) => ({
              rawPageIdx,
              localIdx: localIndicesToRender[idx] ?? rawPageIdx,
            }));
            let remainingPairs = pagePairs;
            if (
              pdfRoleRes?.page0Geometry &&
              !pdfRoleRes.page0Geometry._analysisFailed &&
              pagePairs.some((p) => p.rawPageIdx === 0)
            ) {
              const p0Geo: GeometryAnalysisResult = { ...pdfRoleRes.page0Geometry };
              if (isVerifiedDigitalMarkScheme && pdfRoleRes?.source === 'llm_text') {
                p0Geo.document_role = 'mark_scheme';
                p0Geo.is_marking_scheme = true;
              }
              geometryByPageIndex.set(0, p0Geo);
              if (pdfRoleRes.page0LightImage) {
                sampledImagesByPageIndex.set(0, pdfRoleRes.page0LightImage);
              }
              pageDimensionsByPageIndex.set(0, pdfRoleRes.page0Dimensions || {});
              remainingPairs = pagePairs.filter((p) => p.rawPageIdx !== 0);
            }

            if (remainingPairs.length > 0) {
              const renderedPages = await PdfProcessingService.convertPdfToImages(file.buffer, {
                density: 96,
                selectedPageIndices: remainingPairs.map((p) => p.localIdx),
              });

              const preparedPages = await Promise.all(
                renderedPages.map(async (page, idx) => {
                  const rawPageIdx = remainingPairs[idx]?.rawPageIdx ?? page.pageIndex ?? idx;
                  const lightImg = page.imageData.length > 260_000
                    ? await ImageUtils.createLightweightCopy(page.imageData, 768)
                    : page.imageData;
                  return { page, rawPageIdx, lightImg };
                })
              );
              const batchedGeos = await ImageGeometryService.analyzeBatch(
                preparedPages.map((p) => ({ imageData: p.lightImg, width: p.page.width, height: p.page.height })),
                'lite',
                usageTracker,
                'preInspect'
              );
              preparedPages.forEach(({ page, rawPageIdx, lightImg }, idx) => {
                const geo = batchedGeos[idx];
                if (geo) {
                  if (isVerifiedDigitalMarkScheme && pdfRoleRes?.source === 'llm_text') {
                    geo.document_role = 'mark_scheme';
                    geo.is_marking_scheme = true;
                  }
                  if (!geo._analysisFailed) {
                    geometryByPageIndex.set(rawPageIdx, geo);
                  }
                }
                sampledImagesByPageIndex.set(rawPageIdx, lightImg);
                pageDimensionsByPageIndex.set(rawPageIdx, { width: page.width, height: page.height });
              });
            }
          } catch (pdfErr: any) {
            if (pdfErr instanceof UserFacingError) {
              pdfStructuralError = pdfErr.code === 'PDF_UNREADABLE'
                ? 'Could not read this PDF (corrupted or password-protected) — try Print → Save as PDF'
                : pdfErr.code === 'PDF_OVERSIZED_PAGE'
                  ? 'PDF has an oversized continuous page — try Print → Save as PDF (A4 pages)'
                  : pdfErr.userMessage.split('\n')[0];
            } else {
              console.warn(`⚠️ [PRE-INSPECT] PDF rasterization failed for "${file.originalname}": ${pdfErr?.message || pdfErr}`);
            }
          }
          }
        } else if (shouldInspectImageAtIndex[fileIdx] && file.buffer && file.buffer.length > 1) {
          sampledPages = [0];
          const preBatched = preBatchedLooseGeoByIdx.get(fileIdx);
          if (preBatched) {
            if (!preBatched.geo._analysisFailed) {
              geometryByPageIndex.set(0, preBatched.geo);
            }
            sampledImagesByPageIndex.set(0, preBatched.lightImg);
            pageDimensionsByPageIndex.set(0, {});
          } else {
            const base64DataUrl = `data:${file.mimetype || 'image/jpeg'};base64,${file.buffer.toString('base64')}`;
            const lightImg = file.buffer.length > 350_000
              ? await ImageUtils.createLightweightCopy(base64DataUrl, 768)
              : base64DataUrl;
            const geo = await ImageGeometryService.analyze(
              lightImg,
              undefined,
              undefined,
              'lite',
              usageTracker,
              'preInspect'
            );
            if (!geo._analysisFailed) {
              geometryByPageIndex.set(0, geo);
            }
            sampledImagesByPageIndex.set(0, lightImg);
            pageDimensionsByPageIndex.set(0, {});
          }
        }

        const entries = Array.from(geometryByPageIndex.entries());
        const geos = entries.map(([, g]) => g);
        const pageDims = entries.map(([pIdx]) => pageDimensionsByPageIndex.get(pIdx) || {});

        // Run fast (~3ms) pixel-level asymmetric whitespace check on sampled pages when:
        // - unsupported_canvas or 2x1 layout was flagged, OR
        // - OneNote Printout signature was seen on any page, OR
        // - multi-page PDF (to catch OneNote infinite-canvas exports even if flash-lite misses page_layout).
        const shouldCheckAsymmetricCanvas =
          isPdf ||
          geos.some(
            (g) =>
              g.page_layout === 'unsupported_canvas' ||
              g.page_layout === '2x1' ||
              hasOneNotePrintoutSignature(`${g.evidence_text_snippet || ''} ${g.unsupported_layout_reason || ''} ${g.rejection_reason || ''}`)
          );
        const asymmetricCanvasByPageIndex = new Map<number, boolean>();
        const asymmetricFlags: boolean[] = shouldCheckAsymmetricCanvas
          ? await Promise.all(
              entries.map(async ([pIdx, g]) => {
                const img = sampledImagesByPageIndex.get(pIdx);
                if (!img || g.is_marking_scheme || g.detected_subject === 'NON_ACADEMIC') {
                  asymmetricCanvasByPageIndex.set(pIdx, false);
                  return false;
                }
                const res = await ImageUtils.detectAsymmetricCanvasWhitespace(img);
                asymmetricCanvasByPageIndex.set(pIdx, res.isAsymmetricCanvas);
                return res.isAsymmetricCanvas;
              })
            )
          : entries.map(() => false);

        const summary = this.summarizeSingleFile(file.originalname || `file-${fileIdx + 1}`, pageCount, sampledPages, geos);
        const isPlaceholder = !isPdf && sampledPages.length === 0 && file.buffer?.length === 1;
        const sizeLabel = isPlaceholder
          ? 'skipped'
          : `${file.buffer ? Math.max(1, Math.round(file.buffer.length / 1024)) : 0}KB`;
        const obsList = geos
          .map((g) => (g.visual_observations || '').replace(/\s+/g, ' ').trim())
          .filter(Boolean)
          .slice(0, 2);
        const snippetList = geos
          .map((g) => (g.evidence_text_snippet || '').replace(/\s+/g, ' ').trim())
          .filter(Boolean)
          .slice(0, 2);
        const qNum = geos.map((g) => g.first_question_number).find((n) => n != null);
        console.log(
          `📄 [PRE-INSPECT FILE] ${summary.fileName} (${file.mimetype || 'unknown'}, ${sizeLabel}, ${pageCount}p) | role=${summary.role} | subj=${summary.subject || 'N/A'} | hw=${Boolean(summary.hasHandwriting)} | printedQ=${summary.hasPrintedQuestions !== false} | firstQ=${qNum ?? 'N/A'}${obsList.length > 0 ? ` | obs="${obsList.join(' / ').slice(0, 160)}"` : ''}${snippetList.length > 0 ? ` | snippet="${snippetList.join(' / ').slice(0, 160)}"` : ''}`
        );
        const cachedEntry: CachedPreInspectFileEntry = {
          sha256: fileHash,
          originalName: file.originalname || `file-${fileIdx + 1}`,
          pageCount,
          sampledPages,
          geometryByPageIndex,
          asymmetricCanvasByPageIndex,
          pageDimensionsByPageIndex,
          ...(detectedPdfRole ? { documentRole: detectedPdfRole } : {}),
          expiresAt: Date.now() + CACHE_TTL_MS,
        };
        if (geometryByPageIndex.size > 0) {
          this.fileCache.set(fileCacheKey, cachedEntry);
        }
        return { cachedEntry, summary, geos, asymmetricFlags, pageDims, pdfStructuralError };
      })
    );

    const cachedFileEntries = perFileResults.map((r) => r.cachedEntry);
    const perFileRoles = perFileResults.map((r) => r.summary);
    const allGeometries = perFileResults.flatMap((r) => r.geos);
    const allAsymmetricFlags = perFileResults.flatMap((r) => r.asymmetricFlags || r.geos.map(() => false));
    const allPageDims = perFileResults.flatMap((r) => r.pageDims || r.geos.map(() => ({})));
    const firstPdfStructuralError = perFileResults.find((r) => (r as any).pdfStructuralError)?.pdfStructuralError;

    const { decision: combined, catalogedScheme } = await this.buildCombinedDecision(
      perFileRoles,
      allGeometries,
      pageLimits,
      firstPdfStructuralError,
      allAsymmetricFlags,
      allPageDims
    );
    const token = `pi-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    const breakdown = usageTracker.getBreakdown().preInspect;
    const costUsd = usageTracker.calculateCost('fast').preInspect;
    const durationMs = Date.now() - startTime;

    const usageSnapshot: PreInspectUsageSnapshot = {
      inputTokens: breakdown.inputTokens,
      outputTokens: breakdown.outputTokens,
      thoughtTokens: breakdown.thoughtTokens || 0,
      requestCount: breakdown.requestCount,
      costUsd,
      modelsUsed: Array.from(breakdown.modelsUsed || []),
    };

    const nonSchemeGeos = allGeometries.filter((g) => g && !g.is_marking_scheme && !g._analysisFailed);
    const fallbackExamSeries =
      combined.examSeries ||
      perFileRoles.find((f) => f.role !== 'mark_scheme' && f.examSeries)?.examSeries ||
      nonSchemeGeos.map((g) => g.exam_series).find(Boolean);
    const { qualification: metaQual, tier: metaTier, paperNumber: metaPaperNumber } =
      extractQualTierAndPaperNumberFromGeometry(nonSchemeGeos, combined.paperCode);
    const extractedMeta: CoverExamMetadata = {
      ...(combined.examBoard ? { examBoard: combined.examBoard } : {}),
      ...(combined.subject ? { subject: combined.subject } : {}),
      ...(combined.paperCode ? { paperCode: combined.paperCode } : {}),
      ...(fallbackExamSeries ? { examSeries: fallbackExamSeries } : {}),
      ...(metaQual ? { qualification: metaQual } : {}),
      ...(metaTier ? { tier: metaTier } : {}),
      ...(metaPaperNumber ? { paperNumber: metaPaperNumber } : {}),
    };
    const hasAnyExtractedMeta = Object.keys(extractedMeta).length > 0;

    this.cache.set(token, {
      token,
      userId,
      digestSessionId,
      createdAt: Date.now(),
      expiresAt: Date.now() + CACHE_TTL_MS,
      files: cachedFileEntries,
      usageSnapshot,
      consumed: false,
      ...(combined.matchedPaper ? { matchedPaper: combined.matchedPaper } : {}),
      ...(catalogedScheme ? { catalogedScheme } : {}),
      ...(hasAnyExtractedMeta ? { extractedMeta } : {}),
    });

    console.log(
      `✅ [PRE-INSPECT] Complete in ${(durationMs / 1000).toFixed(2)}s | status=${combined.overallStatus} | docType=${combined.docType} | msSource=${combined.markSchemeSource} | board=${combined.examBoard || 'N/A'} | subject=${combined.subject || 'N/A'} | paper=${combined.paperCode || 'N/A'} | series=${combined.examSeries || 'N/A'} | reqs=${usageSnapshot.requestCount} | tokens=${(usageSnapshot.inputTokens + usageSnapshot.outputTokens).toLocaleString()} | cost=$${costUsd.toFixed(6)}`
    );

    return {
      preInspectToken: token,
      ...combined,
      perFileRoles,
      usage: {
        inputTokens: usageSnapshot.inputTokens,
        outputTokens: usageSnapshot.outputTokens,
        requestCount: usageSnapshot.requestCount,
        costUsd,
      },
      durationMs,
    };
  }

  /**
   * Look up previously pre-inspected file geometry by SHA-256 (0 LLM calls on Submit).
   */
  public static getCachedFileGeometriesByHash(
    sha256: string,
    userId?: string
  ): GeometryAnalysisResult[] | undefined {
    if (!sha256) return undefined;
    this.sweepExpiredCache();
    const now = Date.now();
    const directKey = userId ? `${userId}:${sha256}` : undefined;
    const directEntry = directKey ? this.fileCache.get(directKey) : undefined;
    if (directEntry && directEntry.expiresAt > now && directEntry.geometryByPageIndex.size > 0) {
      const geos = Array.from(directEntry.geometryByPageIndex.values()).filter((g) => g && !g._analysisFailed);
      if (geos.length > 0) {
        recordPassivePreInspectFileGeos(sha256, geos);
      }
      return geos;
    }
    return undefined;
  }

  /**
   * Non-destructively reads the cached Pre-Inspect geometry summary for a token
   * (used when MarkingController catches an unexpected error before a stage persists it).
   */
  public static peekCachedInspectionSummary(
    preInspectToken?: string,
    userId?: string
  ): UploadedFileInspectionSummary | undefined {
    if (!preInspectToken || typeof preInspectToken !== 'string') return undefined;
    this.sweepExpiredCache();
    const entry = this.cache.get(preInspectToken);
    if (!entry || entry.expiresAt <= Date.now()) return undefined;
    const entryIsGuest =
      !entry.userId || entry.userId === 'anonymous' || entry.userId.startsWith('guest:');
    if (entry.userId && userId && entry.userId !== userId && !entryIsGuest) return undefined;

    const geometryResults: GeometryAnalysisResult[] = [];
    const standardizedPages: Array<{ originalFileName?: string; pageIndex?: number }> = [];
    for (const fileEntry of entry.files) {
      const sortedPages = Array.from(fileEntry.geometryByPageIndex.entries()).sort((a, b) => a[0] - b[0]);
      for (const [pageIdx, geo] of sortedPages) {
        if (!geo || geo._analysisFailed) continue;
        geometryResults.push(geo);
        standardizedPages.push({
          originalFileName: fileEntry.originalName,
          pageIndex: pageIdx
        });
      }
    }
    if (geometryResults.length === 0) return undefined;
    return ChatContextBuilder.buildUploadedFileInspectionSummary({
      geometryResults,
      standardizedPages
    });
  }

  /**
   * Reuse cached pre-inspect geometry & matched official DB paper/scheme during the full marking pipeline
   * so we don't pay twice for pages already inspected. Also merges pre-inspect usage into the marking
   * UsageTracker and links the PRE_INSPECT digest turn into the real marking session digest.
   */
  public static consumeCachedGeometry(params: {
    preInspectToken?: string;
    userId?: string;
    files: Express.Multer.File[];
    usageTracker?: UsageTracker;
    targetSessionId?: string;
  }): {
    reusedByFileAndPage: Map<string, GeometryAnalysisResult>;
    reusedPageCount: number;
    mergedUsage?: PreInspectUsageSnapshot;
    matchedPaper?: PreInspectMatchedPaper;
    catalogedScheme?: any;
    extractedMeta?: CoverExamMetadata;
  } {
    const empty = { reusedByFileAndPage: new Map<string, GeometryAnalysisResult>(), reusedPageCount: 0 };
    const { preInspectToken, userId, files, usageTracker, targetSessionId } = params;
    if (!Array.isArray(files) || files.length === 0) return empty;

    this.sweepExpiredCache();

    const hashToFileIndices = new Map<string, number[]>();
    const nameToImageFileIndices = new Map<string, number[]>();
    files.forEach((f, idx) => {
      if (f?.buffer) {
        const h = sha256Hex(f.buffer);
        const arr = hashToFileIndices.get(h) || [];
        arr.push(idx);
        hashToFileIndices.set(h, arr);
      }
      const isPdf = f?.mimetype === 'application/pdf' || /\.pdf$/i.test(f?.originalname || '');
      if (!isPdf && f?.originalname) {
        const normName = f.originalname.trim().toLowerCase();
        const nameArr = nameToImageFileIndices.get(normName) || [];
        nameArr.push(idx);
        nameToImageFileIndices.set(normName, nameArr);
      }
    });

    const isOwnerAllowed = (candidate: CachedPreInspectEntry): boolean => {
      // Allow a guest:<ip> pre-inspect token to be consumed after the user signs in at the auth wall
      const entryIsGuest =
        !candidate.userId || candidate.userId === 'anonymous' || candidate.userId.startsWith('guest:');
      return entryIsGuest || Boolean(candidate.userId && userId && candidate.userId === userId);
    };

    let entry: CachedPreInspectEntry | undefined;
    let resolvedToken: string | undefined;
    let reusedViaSha256Fallback = false;

    if (preInspectToken && typeof preInspectToken === 'string') {
      const tokenEntry = this.cache.get(preInspectToken);
      if (tokenEntry && tokenEntry.expiresAt > Date.now() && isOwnerAllowed(tokenEntry)) {
        entry = tokenEntry;
        resolvedToken = preInspectToken;
      }
    }

    // SHA-256 fallback when OAuth redirect / auth wall drops preInspectToken:
    // Match strictly by exact binary SHA-256 under the same ownership rule (no weak filename fallback).
    if (!entry && hashToFileIndices.size > 0) {
      const now = Date.now();
      const sortedCandidates = Array.from(this.cache.entries())
        .filter(([, cand]) => cand.expiresAt > now && isOwnerAllowed(cand))
        .sort((a, b) => b[1].createdAt - a[1].createdAt);

      for (const [candToken, cand] of sortedCandidates) {
        const hasExactHashMatch = cand.files.some((cf) => hashToFileIndices.has(cf.sha256));
        if (hasExactHashMatch) {
          entry = cand;
          resolvedToken = candToken;
          reusedViaSha256Fallback = true;
          break;
        }
      }
    }

    if (!entry) return empty;

    const reusedByFileAndPage = new Map<string, GeometryAnalysisResult>();
    const claimedImageIndices = new Set<number>();

    for (let cachedIdx = 0; cachedIdx < entry.files.length; cachedIdx++) {
      const cachedFile = entry.files[cachedIdx];
      let matchingIndices = hashToFileIndices.get(cachedFile.sha256);

      // Tier 2 Fallback for re-compressed images (ONLY on explicit token match — never tokenless SHA-256 fallback):
      // on Attach, the frontend sends an 800px compressed JPEG, whereas on Send it sends a 2000px JPEG.
      if (
        !reusedViaSha256Fallback &&
        (!matchingIndices || matchingIndices.length === 0) &&
        cachedFile.pageCount === 1 &&
        cachedFile.originalName
      ) {
        const normCachedName = cachedFile.originalName.trim().toLowerCase();
        const candidateIndices = (nameToImageFileIndices.get(normCachedName) || []).filter(
          (i) => !claimedImageIndices.has(i)
        );
        if (candidateIndices.length > 0) {
          const preferredIdx = candidateIndices.includes(cachedIdx) ? cachedIdx : candidateIndices[0];
          matchingIndices = [preferredIdx];
          claimedImageIndices.add(preferredIdx);
        }
      }

      if (!matchingIndices || matchingIndices.length === 0) continue;
      for (const fileIdx of matchingIndices) {
        for (const [pageIdx, geo] of cachedFile.geometryByPageIndex.entries()) {
          if (geo && !geo._analysisFailed) {
            reusedByFileAndPage.set(`${fileIdx}:${pageIdx}`, { ...geo });
          }
        }
      }
    }

    if (!entry.consumed && usageTracker && entry.usageSnapshot.requestCount > 0) {
      const snap = entry.usageSnapshot;
      const modelId = snap.modelsUsed[0] || 'gemini-3.5-flash-lite';
      usageTracker.recordPreInspect(
        snap.inputTokens,
        snap.outputTokens,
        snap.thoughtTokens,
        modelId,
        snap.costUsd,
        snap.requestCount
      );
      entry.consumed = true;
    }

    if (targetSessionId && entry.digestSessionId) {
      AdminAlertService.mergePreInspectDigestIntoSession(entry.digestSessionId, targetSessionId);
    }

    if (reusedByFileAndPage.size > 0) {
      if (reusedViaSha256Fallback) {
        console.log(
          `♻️ [PRE-INSPECT REUSE] Reused cached geometry for ${reusedByFileAndPage.size} page(s) via SHA-256 fallback (token ${resolvedToken}, merged preInspect cost: $${entry.usageSnapshot.costUsd.toFixed(6)})`
        );
      } else {
        console.log(
          `♻️ [PRE-INSPECT REUSE] Reused cached geometry for ${reusedByFileAndPage.size} page(s) from token ${resolvedToken} (merged preInspect cost: $${entry.usageSnapshot.costUsd.toFixed(6)})`
        );
      }
    }

    const result = {
      reusedByFileAndPage,
      reusedPageCount: reusedByFileAndPage.size,
      mergedUsage: entry.usageSnapshot,
      ...(entry.matchedPaper ? { matchedPaper: entry.matchedPaper } : {}),
      ...(entry.catalogedScheme ? { catalogedScheme: entry.catalogedScheme } : {}),
      ...(entry.extractedMeta ? { extractedMeta: entry.extractedMeta } : {}),
    };
    if (result.reusedPageCount > 0 || result.matchedPaper || result.catalogedScheme || result.extractedMeta) {
      recordPassivePreInspectConsumedGeometry(result, files);
    }
    return result;
  }

  private static summarizeSingleFile(
    fileName: string,
    pageCount: number,
    sampledPages: number[],
    geos: GeometryAnalysisResult[]
  ): PreInspectFileSummary {
    if (geos.length === 0) {
      return { fileName, role: 'student_paper', pageCount, sampledPages, inspected: false };
    }

    const rawPaperCode = pickBestPaperCode(geos.map((g) => g.paper_code_hint));
    const rawExamBoard = pickExamBoard(geos.map((g) => g.exam_board), rawPaperCode);
    const rawSubject = pickDominantSubjectLabel(geos, rawPaperCode);
    const rawExamSeries = geos.map((g) => g.exam_series).find(Boolean);
    const canonicalIdentity = resolvePaperIdentity({
      board: rawExamBoard,
      paperCodeHints: [rawPaperCode],
      examSeries: rawExamSeries,
      subject: rawSubject,
    });
    const paperCode = rawPaperCode || canonicalIdentity.fullPaperCode;
    const examBoard = rawExamBoard || canonicalIdentity.board;
    const subject = rawSubject || canonicalIdentity.subject;
    const examSeries = rawExamSeries || canonicalIdentity.displaySeries;

    const schemeCount = geos.filter((g) => g.is_marking_scheme || g.document_role === 'mark_scheme').length;
    const examinerReportCount = geos.filter((g) => g.document_role === 'examiner_report').length;
    const nonAcademicCount = geos.filter((g) => g.detected_subject === 'NON_ACADEMIC').length;
    const unreadableCount = geos.filter((g) => g.is_acceptable_quality === false).length;
    const coverCount = geos.filter((g) => g.is_cover_page).length;
    const referenceInsertCount = geos.filter((g) => g.is_reference_insert).length;
    const acceptableGeos = geos.filter((g) => g.is_acceptable_quality !== false);
    const hasHandwriting = geos.some((g) => g.has_handwriting === true && !g.is_cover_page && !g.is_marking_scheme);
    const contentGeos = geos.filter((g) => !g.is_cover_page && !g.is_marking_scheme && g.is_acceptable_quality !== false && g.detected_subject !== 'NON_ACADEMIC');
    const hasPrintedQuestions = contentGeos.length === 0 ? true : contentGeos.some((g) => g.has_printed_questions !== false);
    const requiresMarkScheme = filterAcademicUnsupportedPages(geos).length > 0;
    const isUnofficialPaper = hasVerifiedUnofficialGeometryFlag(geos);

    const REFERENCE_INSERT_PATTERN = /\b(?:formulae?|formulas?)\s*sheet\b|\bdata\s*(?:sheet|booklet)\b|\bperiodic\s*table\b|\binsert\b/i;
    const hasReferenceInsertNameHint =
      REFERENCE_INSERT_PATTERN.test(fileName) ||
      (paperCode ? REFERENCE_INSERT_PATTERN.test(paperCode) : false);
    const hasNoDetectedQuestionNumbers = contentGeos.every((g) => g.first_question_number == null);
    const isReferenceInsertOnly =
      !hasHandwriting &&
      acceptableGeos.length > 0 &&
      (
        (referenceInsertCount > 0 && acceptableGeos.every((g) => g.is_cover_page || g.is_reference_insert)) ||
        (pageCount <= 6 && hasReferenceInsertNameHint && hasNoDetectedQuestionNumbers)
      );

    let role: PreInspectFileRole = 'question_paper';
    if (examinerReportCount > 0 && schemeCount === 0) {
      role = 'examiner_report';
    } else if (schemeCount > 0 && schemeCount >= Math.ceil(geos.length / 2)) {
      role = 'mark_scheme';
    } else if (unreadableCount === geos.length) {
      role = 'unreadable';
    } else if (nonAcademicCount === geos.length) {
      role = 'non_academic';
    } else if (isReferenceInsertOnly) {
      role = 'reference_only';
    } else if (coverCount > 0 && coverCount === acceptableGeos.length && pageCount <= 3) {
      role = 'cover_only';
    } else if (hasHandwriting || !hasPrintedQuestions) {
      role = 'student_paper';
    } else {
      role = 'question_paper';
    }

    return {
      fileName,
      role,
      examBoard,
      subject,
      paperCode,
      examSeries,
      pageCount,
      sampledPages,
      inspected: true,
      hasHandwriting,
      hasPrintedQuestions,
      requiresMarkScheme,
      isUnofficialPaper,
    };
  }

  private static async buildCombinedDecision(
    perFileRoles: PreInspectFileSummary[],
    allGeometries: GeometryAnalysisResult[],
    pageLimits: ResolvedPageLimits,
    pdfStructuralError?: string,
    allAsymmetricFlags: boolean[] = [],
    allPageDims: Array<{ width?: number; height?: number }> = []
  ): Promise<{
    decision: Omit<PreInspectResponse, 'preInspectToken' | 'perFileRoles' | 'usage' | 'durationMs'>;
    catalogedScheme?: any;
  }> {
    if (pdfStructuralError) {
      return {
        decision: {
          overallStatus: 'invalid',
          docType: 'pdf_structural_error',
          isWarning: true,
          markSchemeSource: 'none',
          hasMarkScheme: false,
          requiresMarkScheme: false,
          hasHandwriting: false,
          bannerTitle: pdfStructuralError,
          bannerMessage: '',
          suggestions: [{ id: 'replace-file', label: 'Replace file', action: 'replace_file' }],
        },
      };
    }

    // 0. Unsupported OneNote / asymmetric-whitespace / drifting-gutter canvas check (shared PreFlightRules policy)
    if (allGeometries.length > 0) {
      const layoutPolicy = resolveDocumentLayoutPolicy({
        pages: allPageDims.length === allGeometries.length ? allPageDims : allGeometries.map(() => ({})),
        geometryResults: allGeometries,
        asymmetricCanvasFlags: allAsymmetricFlags,
      });
      if (layoutPolicy.shouldRejectUnsupportedLayout) {
        console.warn(`⚠️ [PRE-INSPECT LAYOUT GUARD] ${layoutPolicy.rejectionReason}`);
        const { bannerTitle, bannerMessage } = formatPreInspectUnsupportedLayoutBanner(layoutPolicy.isOneNoteDetected);
        return {
          decision: {
            overallStatus: 'invalid',
            docType: 'unsupported_layout',
            isWarning: true,
            markSchemeSource: 'none',
            hasMarkScheme: false,
            requiresMarkScheme: false,
            hasHandwriting: false,
            bannerTitle,
            bannerMessage,
            suggestions: [{ id: 'replace-file', label: 'Replace file', action: 'replace_file' }],
          },
        };
      }
    }

    const schemeFiles = perFileRoles.filter((f) => f.role === 'mark_scheme');
    const examinerReportFiles = perFileRoles.filter((f) => f.role === 'examiner_report');
    const nonSchemeFiles = perFileRoles.filter((f) => f.role !== 'mark_scheme' && f.role !== 'examiner_report');
    const hasUploadedMarkScheme = schemeFiles.length > 0 || allGeometries.some((g) => g.is_marking_scheme && g.document_role !== 'examiner_report');
    const attachedMarkSchemeFileName = schemeFiles[0]?.fileName;
    let hasMarkScheme = hasUploadedMarkScheme;
    let hasCatalogedOfficialScheme = false;
    let matchedCatalogedScheme: any = null;
    let matchedPaper: PreInspectMatchedPaper | undefined;
    let examSeries: string | undefined =
      nonSchemeFiles.find((f) => f.examSeries)?.examSeries ||
      perFileRoles.find((f) => f.examSeries)?.examSeries ||
      allGeometries.map((g) => g.exam_series).find(Boolean);
    const nonSchemeGeos = allGeometries.filter((g) => !g.is_marking_scheme && g.document_role !== 'examiner_report');

    let paperCode = pickBestPaperCode([
      ...nonSchemeFiles.map((f) => f.paperCode),
      ...perFileRoles.map((f) => f.paperCode),
      ...allGeometries.map((g) => g.paper_code_hint),
    ]);
    let examBoard = pickExamBoard(
      [...nonSchemeFiles.map((f) => f.examBoard), ...perFileRoles.map((f) => f.examBoard), ...allGeometries.map((g) => g.exam_board)],
      paperCode
    );
    let subject = inferSubjectFromPaperCode(paperCode)
      || nonSchemeFiles.find((f) => f.subject)?.subject
      || perFileRoles.find((f) => f.subject)?.subject
      || pickDominantSubjectLabel(allGeometries, paperCode);

    const hasHandwriting = nonSchemeGeos.some((g) => g.has_handwriting === true && !g.is_cover_page);
    const contentNonSchemeGeos = nonSchemeGeos.filter((g) => !g.is_cover_page && g.is_acceptable_quality !== false && g.detected_subject !== 'NON_ACADEMIC');
    const hasPrintedQuestions = contentNonSchemeGeos.some((g) => g.has_printed_questions !== false);
    const isUnofficialPaper = hasVerifiedUnofficialGeometryFlag(nonSchemeGeos);

    const displayBoard = (b?: string): string | undefined => {
      if (!b) return undefined;
      const trimmed = b.trim();
      if (/^wjec\s+eduqas$/i.test(trimmed)) return 'Eduqas';
      return trimmed;
    };
    let labelPrefix = [displayBoard(examBoard), paperCode, examSeries, subject].filter(Boolean).join(' · ') || 'Uploaded file';

    // 1. Mark scheme only (no student paper / question paper)
    if (hasMarkScheme && nonSchemeFiles.length === 0) {
      const msLabel = [displayBoard(examBoard), paperCode, subject].filter(Boolean).join(' · ');
      return {
        decision: {
          overallStatus: 'action_needed',
          docType: 'mark_scheme_only',
          isWarning: true,
          examBoard,
          subject,
          paperCode,
          markSchemeSource: 'user_attached',
          attachedMarkSchemeFileName,
          hasMarkScheme: true,
          requiresMarkScheme: false,
          hasHandwriting: false,
          bannerTitle: `${msLabel ? `${msLabel} · ` : ''}Mark scheme only — attach student paper`,
          bannerMessage: '',
          suggestions: [
            { id: 'attach-paper', label: 'Attach student paper to mark', action: 'attach_file' },
          ],
        },
      };
    }

    // 1b. Examiner report only (no student paper or mark scheme)
    if (!hasMarkScheme && nonSchemeFiles.length === 0 && examinerReportFiles.length > 0) {
      const erLabel = [displayBoard(examBoard), paperCode, subject].filter(Boolean).join(' · ');
      return {
        decision: {
          overallStatus: 'action_needed',
          docType: 'reference_only',
          isWarning: true,
          examBoard,
          subject,
          paperCode,
          markSchemeSource: 'none',
          hasMarkScheme: false,
          requiresMarkScheme: false,
          hasHandwriting: false,
          bannerTitle: `${erLabel ? `${erLabel} · ` : ''}Examiner report only — attach student paper to mark`,
          bannerMessage: '',
          suggestions: [
            { id: 'attach-paper', label: 'Attach student paper to mark', action: 'attach_file' },
          ],
        },
      };
    }

    // 2. All non-scheme pages unreadable / blurry
    if (nonSchemeGeos.length > 0 && nonSchemeGeos.every((g) => g.is_acceptable_quality === false)) {
      return {
        decision: {
          overallStatus: 'invalid',
          docType: 'unreadable',
          isWarning: true,
          examBoard,
          subject,
          paperCode,
          markSchemeSource: 'none',
          hasMarkScheme,
          requiresMarkScheme: false,
          hasHandwriting: false,
          bannerTitle: 'Image looks blurry or unreadable',
          bannerMessage: '',
          suggestions: [
            { id: 'replace-file', label: 'Replace file', action: 'replace_file' },
          ],
        },
      };
    }

    // 3. All non-scheme pages explicitly non-academic
    if (nonSchemeGeos.length > 0 && nonSchemeGeos.every((g) => g.detected_subject === 'NON_ACADEMIC')) {
      return {
        decision: {
          overallStatus: 'invalid',
          docType: 'non_academic',
          isWarning: true,
          markSchemeSource: 'none',
          hasMarkScheme,
          requiresMarkScheme: false,
          hasHandwriting: false,
          bannerTitle: 'Not an academic exam or homework image',
          bannerMessage: '',
          suggestions: [
            { id: 'replace-file', label: 'Replace file', action: 'replace_file' },
          ],
        },
      };
    }

    // 4. Cover page only / blank PDF (short PDF with only cover/blank pages)
    if (nonSchemeFiles.length > 0 && nonSchemeFiles.every((f) => f.role === 'cover_only')) {
      return {
        decision: {
          overallStatus: 'action_needed',
          docType: 'cover_only',
          isWarning: true,
          examBoard,
          subject,
          paperCode,
          markSchemeSource: 'none',
          hasMarkScheme,
          requiresMarkScheme: false,
          hasHandwriting: false,
          bannerTitle: `${labelPrefix} · Cover page only (no questions found)`,
          bannerMessage: '',
          suggestions: [
            { id: 'replace-cover', label: 'Replace with question or answer pages', action: 'replace_file' },
          ],
        },
      };
    }

    // 4b. Formulae sheet / data booklet / reference insert only (no questions or student work)
    if (
      nonSchemeFiles.length > 0 &&
      nonSchemeFiles.every((f) => f.role === 'reference_only' || f.role === 'cover_only') &&
      nonSchemeFiles.some((f) => f.role === 'reference_only')
    ) {
      return {
        decision: {
          overallStatus: 'action_needed',
          docType: 'reference_only',
          isWarning: true,
          examBoard,
          subject,
          paperCode,
          markSchemeSource: 'none',
          hasMarkScheme,
          requiresMarkScheme: false,
          hasHandwriting: false,
          bannerTitle: `${labelPrefix} · Formulae sheet / insert only (no questions found)`,
          bannerMessage: '',
          suggestions: [
            { id: 'replace-reference', label: 'Replace with question paper or student answers', action: 'replace_file' },
          ],
        },
      };
    }

    // 5. Paper vs Mark Scheme code mismatch (e.g., OCR J560/01 student paper + Pearson 1MA1/3H mark scheme)
    if (hasMarkScheme && nonSchemeFiles.length > 0) {
      const studentCode = normalizeFullPaperCode(nonSchemeFiles.find((f) => f.paperCode)?.paperCode);
      const schemeCode = normalizeFullPaperCode(schemeFiles.find((f) => f.paperCode)?.paperCode);
      if (studentCode && schemeCode && studentCode !== schemeCode) {
        return {
          decision: {
            overallStatus: 'action_needed',
            docType: 'paper_mismatch',
            isWarning: true,
            examBoard,
            subject,
            paperCode: studentCode,
            markSchemeSource: 'user_attached',
            attachedMarkSchemeFileName,
            hasMarkScheme: true,
            requiresMarkScheme: false,
            hasHandwriting,
            bannerTitle: `Paper mismatch: ${studentCode} paper vs ${schemeCode} mark scheme`,
            bannerMessage: '',
            suggestions: [
              { id: 'replace-mismatch', label: 'Replace mismatched file', action: 'replace_file' },
            ],
          },
        };
      }
    }

    // 5b. Multiple distinct official student paper codes — non-blocking reminder (Free marks Paper 1 first, Pro marks all)
    const distinctStudentPaperCodes = findDistinctFullPaperCodes([
      ...nonSchemeFiles.map((f) => f.paperCode),
      ...nonSchemeGeos.map((g) => g.paper_code_hint),
    ]);
    if (distinctStudentPaperCodes.length > 1) {
      const pairLabel = distinctStudentPaperCodes.slice(0, 2).join(' & ');
      const firstCode = distinctStudentPaperCodes[0];
      return {
        decision: {
          overallStatus: 'ready',
          docType: 'multi_paper_not_supported',
          isWarning: true,
          examBoard,
          subject,
          paperCode: firstCode,
          examSeries,
          markSchemeSource: hasUploadedMarkScheme ? 'user_attached' : 'none',
          attachedMarkSchemeFileName,
          hasMarkScheme,
          requiresMarkScheme: false,
          hasHandwriting,
          bannerTitle: pageLimits.isFreeUser
            ? `${distinctStudentPaperCodes.length} papers detected (${pairLabel}) — Free plan marks 1 paper at a time (${firstCode} will be marked first)`
            : `${distinctStudentPaperCodes.length} papers detected (${pairLabel}) — ready to mark`,
          bannerMessage: '',
          suggestions: [],
        },
      };
    }

    // 5c. Student page limit check (Free 50-page limit; Mark Scheme PDFs exempt — shared DRY rule)
    const studentPageCount = nonSchemeFiles.reduce((sum, f) => sum + (f.pageCount || 1), 0);
    const studentLimitCheck = checkStudentPageLimit(studentPageCount, pageLimits);
    if (studentLimitCheck.exceeded) {
      return {
        decision: {
          overallStatus: 'action_needed',
          docType: 'page_limit_exceeded',
          isWarning: true,
          examBoard,
          subject,
          paperCode,
          examSeries,
          markSchemeSource: hasUploadedMarkScheme ? 'user_attached' : 'none',
          attachedMarkSchemeFileName,
          hasMarkScheme,
          requiresMarkScheme: false,
          hasHandwriting,
          bannerTitle: studentLimitCheck.shortTitle || `Upload exceeds ${studentLimitCheck.limit} student page limit`,
          bannerMessage: '',
          suggestions: [
            { id: 'replace-oversized', label: 'Replace with fewer pages', action: 'replace_file' },
          ],
        },
      };
    }

    // 6. All-subject Official DB Mark Scheme lookup (shared DRY filter + 3-tier zero-LLM cascade)
    if (!hasMarkScheme && nonSchemeGeos.length >= 2) {
      rescueMinorityUnsupportedPagesInSupportedBatch(nonSchemeGeos);
    }
    const needsMarkSchemeGeos = filterAcademicUnsupportedPages(nonSchemeGeos);
    const distinctUnsupportedSubjects = extractDistinctUnsupportedSubjects(needsMarkSchemeGeos);
    const isAnswersOnlyWithoutQuestions =
      hasHandwriting && !hasPrintedQuestions && !hasUploadedMarkScheme && contentNonSchemeGeos.length > 0;

    if (!hasUploadedMarkScheme && !isUnofficialPaper && !isAnswersOnlyWithoutQuestions && nonSchemeGeos.length > 0 && distinctUnsupportedSubjects.length <= 1) {
      let lookupTimeoutId: ReturnType<typeof setTimeout> | undefined;
      const lookupResult = await Promise.race([
        lookupCatalogedOfficialSchemeIfEligible({
          geometryResults: nonSchemeGeos,
          unsupportedPages: needsMarkSchemeGeos,
          distinctUnsupportedSubjects,
          fileNames: nonSchemeFiles.map((f) => f.fileName),
          allowAllSubjects: true,
        }),
        new Promise<{ catalogedScheme: null; skippedUnofficial: false }>((resolve) => {
          lookupTimeoutId = setTimeout(() => resolve({ catalogedScheme: null, skippedUnofficial: false }), 1500);
          lookupTimeoutId.unref?.();
        }),
      ]);
      if (lookupTimeoutId) clearTimeout(lookupTimeoutId);
      const { catalogedScheme } = lookupResult;
      if (catalogedScheme) {
        matchedCatalogedScheme = catalogedScheme;
        hasMarkScheme = true;
        hasCatalogedOfficialScheme = true;
        const d = catalogedScheme.examDetails || {};
        if (d.paperCode || d.paper) {
          paperCode = String(d.paperCode || d.paper).trim();
        }
        if (d.board) {
          examBoard = pickExamBoard([d.board], paperCode) || String(d.board).trim();
        }
        if (d.exam_series || d.date) {
          examSeries = String(d.exam_series || d.date).trim();
        }
        if (d.subject && String(d.subject).trim()) {
          subject = String(d.subject).trim();
        }
        labelPrefix = [displayBoard(examBoard), paperCode, examSeries, subject].filter(Boolean).join(' · ') || 'Uploaded file';
        matchedPaper = {
          board: examBoard,
          qualification: d.qualification ? String(d.qualification).trim() : undefined,
          subject: subject || (d.subject ? String(d.subject).trim() : undefined),
          paperCode,
          examSeries,
          displayLabel: [displayBoard(examBoard), paperCode, examSeries].filter(Boolean).join(' · ') || labelPrefix,
          schemeDocId: catalogedScheme.id ? String(catalogedScheme.id) : undefined,
        };
        nonSchemeFiles.forEach((f) => {
          f.hasCatalogedOfficialScheme = true;
          if (examSeries && !f.examSeries) f.examSeries = examSeries;
          if (paperCode && !f.paperCode) f.paperCode = paperCode;
          if (examBoard && !f.examBoard) f.examBoard = examBoard;
        });
      }
    }

    const hasExplicitExamIdentity = Boolean(
      examBoard ||
      paperCode ||
      examSeries ||
      nonSchemeGeos.some((g) => g.is_cover_page || g.booklet_page_number != null)
    );
    const hasNumberedExamAnswers = nonSchemeGeos.some((g) => g.first_question_number != null);
    const looksLikePastPaper =
      !isUnofficialPaper &&
      (hasExplicitExamIdentity || hasPrintedQuestions || hasNumberedExamAnswers);

    if (!hasMarkScheme && needsMarkSchemeGeos.length > 0 && hasHandwriting) {
      const subjLabel = distinctUnsupportedSubjects[0] || formatSubjectLabel(needsMarkSchemeGeos[0]) || subject || 'This subject';
      const titleLead = [displayBoard(examBoard), paperCode, subjLabel].filter(Boolean).join(' · ');
      const optionalMsSuggestions: PreInspectSuggestionAction[] = hasExplicitExamIdentity
        ? [
            {
              id: 'attach-ms',
              label: 'Attach official mark scheme (optional)',
              action: 'attach_file',
            },
          ]
        : [];
      return {
        decision: {
          overallStatus: 'ready',
          docType: 'student_work',
          isWarning: false,
          examBoard,
          subject: subjLabel,
          paperCode,
          examSeries,
          markSchemeSource: 'none',
          hasMarkScheme: false,
          requiresMarkScheme: false,
          hasHandwriting,
          looksLikePastPaper,
          bannerTitle: hasExplicitExamIdentity
            ? `${titleLead} · Ready to mark (AI Mark Scheme)`
            : `${titleLead} · Ready to mark`,
          bannerMessage: '',
          suggestions: optionalMsSuggestions,
        },
      };
    }

    // 7. Answers only without printed questions & without a mark scheme
    //    - Maths answer-only booklets (self-contained equations/working): confident to check working if user proceeds
    //      after seeing the reminder (or clicks "Check my working anyway" / Send).
    //    - Non-Maths (e.g. English Language essay/answers on lined paper): remind user to identify/attach the paper.
    if (isAnswersOnlyWithoutQuestions) {
      const isMathsAnswersOnly =
        contentNonSchemeGeos.length > 0 &&
        contentNonSchemeGeos.every((g) => g.detected_subject === 'MATHS');
      const answersOnlySuggestions: PreInspectSuggestionAction[] = [];
      if (looksLikePastPaper) {
        answersOnlySuggestions.push({
          id: 'select-paper',
          label: 'Select the past paper (loads official questions & mark scheme)',
          action: 'select_paper',
        });
      }
      answersOnlySuggestions.push({
        id: 'attach-q-or-ms',
        label: looksLikePastPaper
          ? 'Attach the question paper or mark scheme'
          : 'Attach the question prompt or mark scheme (optional)',
        action: 'attach_file',
      });
      if (isMathsAnswersOnly) {
        answersOnlySuggestions.push({
          id: 'mark-answers-only',
          label: 'Check my working anyway',
          action: 'submit',
        });
      }
      const bannerTitle = isMathsAnswersOnly
        ? (looksLikePastPaper
            ? `${labelPrefix} · Answers only (no questions) — select/attach the paper for official grading, or press Send to check your working`
            : `${labelPrefix} · Answers only (no questions) — attach the question paper for best accuracy, or press Send to check your working`)
        : (looksLikePastPaper
            ? `${labelPrefix} · Answers only — tell us which paper this is from to mark accurately`
            : `${labelPrefix} · Answers only — attach the question prompt or mark scheme if available`);
      return {
        decision: {
          overallStatus: 'action_needed',
          docType: 'answers_without_questions',
          isWarning: true,
          examBoard,
          subject,
          paperCode,
          examSeries,
          markSchemeSource: 'none',
          hasMarkScheme: false,
          requiresMarkScheme: false,
          hasHandwriting: true,
          looksLikePastPaper,
          bannerTitle,
          bannerMessage: '',
          suggestions: answersOnlySuggestions,
        },
      };
    }

    // 8. Unofficial / practice paper without a mark scheme
    if (isUnofficialPaper && !hasMarkScheme) {
      return {
        decision: {
          overallStatus: hasHandwriting ? 'ready' : 'action_needed',
          docType: 'unofficial_paper',
          isWarning: false,
          examBoard,
          subject,
          paperCode,
          examSeries,
          markSchemeSource: 'none',
          hasMarkScheme: false,
          requiresMarkScheme: false,
          hasHandwriting,
          bannerTitle: hasHandwriting
            ? `${labelPrefix} · Practice/unofficial paper · Ready to mark (attach mark scheme if available)`
            : `${labelPrefix} · Practice/unofficial paper — attach its mark scheme if available`,
          bannerMessage: '',
          suggestions: [
            { id: 'attach-practice-ms', label: 'Attach mark scheme (optional)', action: 'attach_file' },
          ],
        },
      };
    }

    const resolvedSource: PreInspectMarkSchemeSource = hasCatalogedOfficialScheme
      ? 'db_official'
      : hasUploadedMarkScheme
        ? 'user_attached'
        : 'none';

    // 9. Ready — Blank question paper (no handwriting detected yet; checked before student_work
    // so blank QPs with an official DB mark scheme still surface Model Answer / Explain MS actions)
    if (
      !hasHandwriting &&
      nonSchemeFiles.length > 0 &&
      nonSchemeFiles.every((f) => f.role === 'question_paper')
    ) {
      return {
        decision: {
          overallStatus: 'ready',
          docType: 'question_paper',
          isWarning: false,
          examBoard,
          subject,
          paperCode,
          examSeries,
          markSchemeSource: resolvedSource,
          matchedPaper,
          hasMarkScheme,
          requiresMarkScheme: false,
          hasHandwriting: false,
          looksLikePastPaper,
          bannerTitle: hasCatalogedOfficialScheme
            ? `${labelPrefix} · Official mark scheme found · Question paper detected`
            : `${labelPrefix} · Question paper detected`,
          bannerMessage: '',
          suggestions: [
            { id: 'qp-model-answer', label: 'Generate model answers for this paper', action: 'generate_model_answer' },
            ...(hasMarkScheme
              ? [{ id: 'qp-explain-ms', label: 'Explain the official marking scheme', action: 'explain_marking_scheme' as const }]
              : []),
            { id: 'attach-answers', label: 'Attach my handwritten answers to mark', action: 'attach_file' },
          ],
        },
        catalogedScheme: matchedCatalogedScheme || undefined,
      };
    }

    // 10. Ready — Student work detected (Maths/Eng Lang or Any Subject + Mark Scheme)
    if (hasHandwriting || hasMarkScheme) {
      return {
        decision: {
          overallStatus: 'ready',
          docType: 'student_work',
          isWarning: false,
          examBoard,
          subject,
          paperCode,
          examSeries,
          markSchemeSource: resolvedSource,
          matchedPaper,
          attachedMarkSchemeFileName,
          hasMarkScheme,
          requiresMarkScheme: false,
          hasHandwriting,
          looksLikePastPaper,
          bannerTitle: hasCatalogedOfficialScheme
            ? `${labelPrefix} · Official mark scheme found · Ready to mark`
            : hasUploadedMarkScheme
              ? `${labelPrefix} · Using your attached mark scheme · Ready to mark`
              : `${labelPrefix} · Ready to mark`,
          bannerMessage: '',
          suggestions: [],
        },
        catalogedScheme: matchedCatalogedScheme || undefined,
      };
    }

    // 10. Ready — Blank question paper (no handwriting detected yet)
    return {
      decision: {
        overallStatus: 'ready',
        docType: 'question_paper',
        isWarning: false,
        examBoard,
        subject,
        paperCode,
        examSeries,
        markSchemeSource: resolvedSource,
        matchedPaper,
        hasMarkScheme,
        requiresMarkScheme: false,
        hasHandwriting: false,
        looksLikePastPaper,
        bannerTitle: hasCatalogedOfficialScheme
          ? `${labelPrefix} · Official mark scheme found · Question paper detected`
          : `${labelPrefix} · Question paper detected`,
        bannerMessage: '',
        suggestions: [
          { id: 'qp-model-answer', label: 'Generate model answers for this paper', action: 'generate_model_answer' },
          ...(hasMarkScheme
            ? [{ id: 'qp-explain-ms', label: 'Explain the official marking scheme', action: 'explain_marking_scheme' as const }]
            : []),
          { id: 'attach-answers', label: 'Attach my handwritten answers to mark', action: 'attach_file' },
        ],
      },
      catalogedScheme: matchedCatalogedScheme || undefined,
    };
  }
}
