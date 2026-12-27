import imageCompression from 'browser-image-compression';
import API_CONFIG from '../config/api';
import { auth } from '../config/firebase';
import { setLatestPreInspectSessionId } from '../utils/funnelTracker';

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

export interface PreInspectResult {
  preInspectToken: string;
  preInspectSessionId?: string;
  overallStatus: PreInspectOverallStatus;
  docType: PreInspectDocType;
  isWarning?: boolean;
  examBoard?: string;
  subject?: string;
  paperCode?: string;
  examSeries?: string;
  markSchemeSource?: PreInspectMarkSchemeSource;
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
  usage?: {
    inputTokens: number;
    outputTokens: number;
    requestCount: number;
    costUsd: number;
  };
  durationMs?: number;
}

const MAX_PREINSPECT_FILE_BYTES = 20 * 1024 * 1024; // 20 MB ceiling for fast pre-inspect

const PENDING_PREINSPECT_STORAGE_KEY = 'aimarking_pending_preinspect_ctx';
const PENDING_PREINSPECT_TTL_MS = 15 * 60 * 1000; // Matches backend 15-min pre-inspect cache TTL

// Shared pending pre-inspect state consumed automatically by markingApiService on Send
let pendingPreInspectToken: string | null = null;
let pendingAllowGenericSubjectMarking = false;
let pendingUserConfirmedPaper: PreInspectMatchedPaper | null = null;
let pendingPreInspectRejected = false;
let pendingFileRoles: Record<string, 'student_work' | 'mark_scheme' | 'question_paper'> | null = null;

function persistPendingPreInspectToSessionStorage() {
  try {
    if (typeof sessionStorage === 'undefined') return;
    if (pendingPreInspectToken) {
      sessionStorage.setItem(
        PENDING_PREINSPECT_STORAGE_KEY,
        JSON.stringify({
          preInspectToken: pendingPreInspectToken,
          allowGenericSubjectMarking: pendingAllowGenericSubjectMarking,
          userConfirmedPaper: pendingUserConfirmedPaper,
          preInspectRejected: pendingPreInspectRejected,
          expiresAt: Date.now() + PENDING_PREINSPECT_TTL_MS,
        })
      );
    }
  } catch {
    // Non-fatal: sessionStorage may be unavailable in restricted contexts
  }
}

function readAndClearPendingPreInspectFromSessionStorage(): {
  preInspectToken: string | null;
  allowGenericSubjectMarking: boolean;
  userConfirmedPaper: PreInspectMatchedPaper | null;
  preInspectRejected: boolean;
} | null {
  try {
    if (typeof sessionStorage === 'undefined') return null;
    const raw = sessionStorage.getItem(PENDING_PREINSPECT_STORAGE_KEY);
    sessionStorage.removeItem(PENDING_PREINSPECT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.preInspectToken !== 'string' || !parsed.preInspectToken) return null;
    if (typeof parsed.expiresAt === 'number' && Date.now() > parsed.expiresAt) return null;
    return {
      preInspectToken: parsed.preInspectToken,
      allowGenericSubjectMarking: Boolean(parsed.allowGenericSubjectMarking),
      userConfirmedPaper: parsed.userConfirmedPaper || null,
      preInspectRejected: Boolean(parsed.preInspectRejected),
    };
  } catch {
    return null;
  }
}

export function setPendingPreInspectContext(opts: {
  preInspectToken?: string | null;
  allowGenericSubjectMarking?: boolean;
  userConfirmedPaper?: PreInspectMatchedPaper | null;
  preInspectRejected?: boolean;
  fileRoles?: Record<string, 'student_work' | 'mark_scheme' | 'question_paper'> | null;
}) {
  if ('preInspectToken' in opts) {
    pendingPreInspectToken = opts.preInspectToken || null;
  }
  if ('allowGenericSubjectMarking' in opts) {
    pendingAllowGenericSubjectMarking = Boolean(opts.allowGenericSubjectMarking);
  }
  if ('userConfirmedPaper' in opts) {
    pendingUserConfirmedPaper = opts.userConfirmedPaper || null;
  }
  if ('preInspectRejected' in opts) {
    pendingPreInspectRejected = Boolean(opts.preInspectRejected);
  }
  if ('fileRoles' in opts) {
    pendingFileRoles = opts.fileRoles && Object.keys(opts.fileRoles).length > 0 ? opts.fileRoles : null;
  }
  // Persist non-null token to sessionStorage so guest -> auth-wall redirects/reloads
  // still reuse the cached pre-inspect geometry without running a duplicate preFlight LLM call.
  if (pendingPreInspectToken) {
    persistPendingPreInspectToSessionStorage();
  }
}

export function consumePendingPreInspectContext(): {
  preInspectToken: string | null;
  allowGenericSubjectMarking: boolean;
  userConfirmedPaper: PreInspectMatchedPaper | null;
  preInspectRejected: boolean;
  fileRoles: Record<string, 'student_work' | 'mark_scheme' | 'question_paper'> | null;
} {
  let snapshot = {
    preInspectToken: pendingPreInspectToken,
    allowGenericSubjectMarking: pendingAllowGenericSubjectMarking,
    userConfirmedPaper: pendingUserConfirmedPaper,
    preInspectRejected: pendingPreInspectRejected,
    fileRoles: pendingFileRoles,
  };
  pendingPreInspectToken = null;
  pendingAllowGenericSubjectMarking = false;
  pendingUserConfirmedPaper = null;
  pendingPreInspectRejected = false;
  pendingFileRoles = null;

  const stored = readAndClearPendingPreInspectFromSessionStorage();
  if (!snapshot.preInspectToken && stored) {
    snapshot = { ...stored, fileRoles: snapshot.fileRoles };
  }
  return snapshot;
}

async function computeFileSha256Hex(file: File): Promise<string> {
  try {
    if (typeof crypto === 'undefined' || !crypto.subtle) return '';
    const buf = await file.arrayBuffer();
    const digest = await crypto.subtle.digest('SHA-256', buf);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return '';
  }
}

async function prepareFileForPreInspect(file: File): Promise<File> {
  const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '');
  if (isPdf) return file;
  try {
    const compressed = await imageCompression(file, {
      maxSizeMB: 0.25,
      maxWidthOrHeight: 800,
      useWebWorker: true,
      fileType: 'image/jpeg',
    });
    return new File([compressed], file.name || 'image.jpg', { type: compressed.type || 'image/jpeg' });
  } catch {
    return file;
  }
}

const MAX_CLIENT_SAMPLED_PDF_BYTES = 60 * 1024 * 1024; // 60 MB ceiling for safe browser pdf-lib slicing

interface ClientSampledPdfMeta {
  originalPageCount: number;
  sampledPageIndices: number[];
}

function selectStrategicPdfPageIndicesClient(pageCount: number): number[] {
  if (pageCount <= 1) return [0];
  if (pageCount === 2) return [0, 1];
  if (pageCount === 3) return [0, 1, 2];
  const mid = Math.floor(pageCount / 2);
  return Array.from(new Set<number>([0, 2, mid]))
    .filter((i) => i >= 0 && i < pageCount)
    .sort((a, b) => a - b);
}

/**
 * Lazily loads `pdf-lib` only when a PDF exceeds 20 MB and slices just the 1–3 strategic
 * pages ([0, 2, mid]) into a tiny mini-PDF (<2 MB) so Pre-Inspect stays fast and well under
 * Cloud Run's 32 MB HTTP request ceiling.
 */
async function sliceOversizedPdfForPreInspect(
  file: File
): Promise<{ file: File; meta: ClientSampledPdfMeta } | null> {
  try {
    const { PDFDocument } = await import('pdf-lib');
    const arrayBuffer = await file.arrayBuffer();
    const srcDoc = await PDFDocument.load(arrayBuffer, { ignoreEncryption: true });
    const originalPageCount = Math.max(1, srcDoc.getPageCount());
    const sampledPageIndices = selectStrategicPdfPageIndicesClient(originalPageCount);

    const outDoc = await PDFDocument.create();
    const copiedPages = await outDoc.copyPages(srcDoc, sampledPageIndices);
    copiedPages.forEach((p) => outDoc.addPage(p));
    const miniBytes = await outDoc.save();
    if (miniBytes.byteLength === 0 || miniBytes.byteLength > MAX_PREINSPECT_FILE_BYTES) {
      return null;
    }

    const miniFile = new File([miniBytes], file.name || 'sampled.pdf', {
      type: 'application/pdf',
      lastModified: file.lastModified,
    });
    return {
      file: miniFile,
      meta: { originalPageCount, sampledPageIndices },
    };
  } catch {
    return null;
  }
}

function getNormalizedImageGroupClient(file?: File): string {
  const mime = String(file?.type || '').toLowerCase().trim();
  if (mime === 'image/jpg') return 'image/jpeg';
  if (mime.startsWith('image/')) return mime;
  const extMatch = String(file?.name || '').toLowerCase().match(/\.([a-z0-9]+)$/);
  const ext = extMatch?.[1] || '';
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext) return `ext:${ext}`;
  return 'image/unknown';
}

/**
 * Selects which loose image indices to compress and upload for Pre-Inspect:
 * - On fresh multi-image attach (>= 3 images): samples [0, mid, last] (max 3) and ensures >= 1 per MIME/ext group.
 * - On incremental attach where >= 2 images are already inspected: keeps existing 2 AND adds 1 per newly attached MIME/ext group.
 */
export function selectLooseImageIndicesForPreInspect(
  files: File[],
  alreadyInspectedIndices?: Set<number>
): number[] {
  const imageFileIndices: number[] = [];
  files.forEach((f, idx) => {
    const isPdf = f.type === 'application/pdf' || /\.pdf$/i.test(f.name || '');
    if (!isPdf) imageFileIndices.push(idx);
  });
  if (imageFileIndices.length === 0) return [];

  const groupFirstIdx = new Map<string, number>();
  const inspectedGroups = new Set<string>();
  const alreadyInspectedLoose: number[] = [];
  for (const idx of imageFileIndices) {
    const group = getNormalizedImageGroupClient(files[idx]);
    if (!groupFirstIdx.has(group)) groupFirstIdx.set(group, idx);
    if (alreadyInspectedIndices?.has(idx)) {
      alreadyInspectedLoose.push(idx);
      inspectedGroups.add(group);
    }
  }

  if (alreadyInspectedLoose.length >= 2) {
    const selected = new Set<number>(alreadyInspectedLoose.slice(0, 2));
    groupFirstIdx.forEach((idx, group) => {
      if (!inspectedGroups.has(group)) {
        selected.add(idx);
      }
    });
    return Array.from(selected).sort((a, b) => a - b);
  }

  const MAX_BATCH = 3;
  const selected: number[] = [];
  const add = (idx: number | undefined) => {
    if (idx !== undefined && !selected.includes(idx)) selected.push(idx);
  };
  const count = imageFileIndices.length;
  add(imageFileIndices[0]);
  groupFirstIdx.forEach((idx) => {
    if (selected.length < MAX_BATCH) {
      add(idx);
    }
  });
  if (count >= 2 && selected.length < MAX_BATCH) add(imageFileIndices[count - 1]);
  if (count >= 3 && selected.length < MAX_BATCH) add(imageFileIndices[Math.floor(count / 2)]);
  return selected.sort((a, b) => a - b);
}

export async function preInspectUploadedFiles(
  files: File[],
  options?: { sessionId?: string | null; signal?: AbortSignal; alreadyInspectedIndices?: Set<number> }
): Promise<PreInspectResult | null> {
  if (!files || files.length === 0) return null;

  const eligibleFiles = files.filter((f) => f && f.size > 0);
  if (eligibleFiles.length === 0) return null;

  // Reject oversized non-PDFs (>20 MB) or huge PDFs (>60 MB) cleanly so we never send an incomplete subset
  const hasUnsliceableOversizedFile = eligibleFiles.some((f) => {
    const isPdf = f.type === 'application/pdf' || /\.pdf$/i.test(f.name || '');
    return isPdf ? f.size > MAX_CLIENT_SAMPLED_PDF_BYTES : f.size > MAX_PREINSPECT_FILE_BYTES;
  });
  if (hasUnsliceableOversizedFile) {
    return null;
  }

  // Mirror backend loose-image sampling ([0, mid, last] + >= 1 per MIME/ext group) so appended
  // mark-scheme screenshots (e.g. .png mixed with .jpeg photos) are always compressed & inspected.
  const selectedFileIdxSet = new Set<number>(
    selectLooseImageIndicesForPreInspect(eligibleFiles, options?.alreadyInspectedIndices)
  );
  const shouldCompressImageAtIdx = eligibleFiles.map((_f, idx) => selectedFileIdxSet.has(idx));

  const createPlaceholderFile = (file: File) =>
    new File([new Uint8Array([0])], file.name || 'image.jpg', { type: file.type || 'image/jpeg' });

  const sampledPdfMeta: Array<ClientSampledPdfMeta | null> = new Array(eligibleFiles.length).fill(null);
  let slicingFailed = false;

  const [hashes, preparedFiles] = await Promise.all([
    Promise.all(eligibleFiles.map((f) => computeFileSha256Hex(f))),
    Promise.all(
      eligibleFiles.map(async (f, idx) => {
        const isPdf = f.type === 'application/pdf' || /\.pdf$/i.test(f.name || '');
        if (isPdf) {
          if (f.size > MAX_PREINSPECT_FILE_BYTES) {
            const sliced = await sliceOversizedPdfForPreInspect(f);
            if (!sliced) {
              slicingFailed = true;
              return f;
            }
            sampledPdfMeta[idx] = sliced.meta;
            return sliced.file;
          }
          return f;
        }
        if (shouldCompressImageAtIdx[idx]) return prepareFileForPreInspect(f);
        // For images beyond the 2-image inspection quota, send a 1-byte placeholder instead of
        // compressing & uploading extra photos that the backend will not inspect during Pre-Inspect!
        return createPlaceholderFile(f);
      })
    ),
  ]);

  if (slicingFailed || options?.signal?.aborted) return null;

  const formData = new FormData();
  const headers: Record<string, string> = {};

  try {
    const currentUser = auth?.currentUser;
    if (currentUser) {
      const token = await currentUser.getIdToken();
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
        formData.append('token', token);
      }
    }
  } catch {
    // Proceed as guest if token unavailable
  }

  if (options?.sessionId && !options.sessionId.startsWith('temp-')) {
    formData.append('sessionId', options.sessionId);
  }
  formData.append('originalHashes', JSON.stringify(hashes));
  if (sampledPdfMeta.some(Boolean)) {
    formData.append('sampledPdfMeta', JSON.stringify(sampledPdfMeta));
  }
  preparedFiles.forEach((f) => {
    formData.append('files', f, f.name);
  });

  const response = await fetch(`${API_CONFIG.BASE_URL}/api/marking/pre-inspect`, {
    method: 'POST',
    headers,
    body: formData,
    signal: options?.signal,
  });

  if (response.status === 403) {
    const errData = await response.json().catch(() => null);
    if (errData?.credits_exhausted) {
      const creditError: Error & { credits_exhausted?: boolean; remaining?: number } = new Error(
        errData.error || 'You have exhausted your credits. Please top up to continue.'
      );
      creditError.credits_exhausted = true;
      if (typeof errData.remaining === 'number') {
        creditError.remaining = errData.remaining;
      }
      throw creditError;
    }
  }

  if (!response.ok) {
    return null;
  }

  const data = (await response.json()) as PreInspectResult;
  if (data?.preInspectToken) {
    setPendingPreInspectContext({ preInspectToken: data.preInspectToken });
  }
  if (data?.preInspectSessionId) {
    setLatestPreInspectSessionId(data.preInspectSessionId);
  }
  return data;
}

function normalizeFullPaperCodeClient(code?: string): string | undefined {
  if (!code) return undefined;
  const m = code.toUpperCase().match(/\b([0-9A-Z]{3,6}\/[0-9A-Z]{1,3})\b/);
  return m ? m[1] : undefined;
}

/**
 * Pure client-side recomputation when a user removes a file and all remaining files
 * have already been inspected. Avoids any redundant network/server call (0ms, 0 LLM calls).
 */
export function recomputePreInspectFromSummaries(
  perFileRoles: PreInspectFileSummary[],
  existingToken: string
): PreInspectResult {
  const schemeFiles = perFileRoles.filter((f) => f.role === 'mark_scheme');
  const nonSchemeFiles = perFileRoles.filter((f) => f.role !== 'mark_scheme');
  const hasUploadedMarkScheme = schemeFiles.length > 0;
  const hasCatalogedOfficialScheme = nonSchemeFiles.some((f) => f.hasCatalogedOfficialScheme === true);
  const hasMarkScheme = hasUploadedMarkScheme || hasCatalogedOfficialScheme;

  const paperCode = nonSchemeFiles.find((f) => f.paperCode)?.paperCode || perFileRoles.find((f) => f.paperCode)?.paperCode;
  const examBoard = nonSchemeFiles.find((f) => f.examBoard)?.examBoard || perFileRoles.find((f) => f.examBoard)?.examBoard;
  const subject = nonSchemeFiles.find((f) => f.subject)?.subject || perFileRoles.find((f) => f.subject)?.subject;
  const examSeries = nonSchemeFiles.find((f) => f.examSeries)?.examSeries || perFileRoles.find((f) => f.examSeries)?.examSeries;
  const attachedMarkSchemeFileName = schemeFiles[0]?.fileName;
  const hasHandwriting = nonSchemeFiles.some((f) => f.hasHandwriting === true || f.role === 'student_paper');
  const contentFiles = nonSchemeFiles.filter((f) => f.role !== 'cover_only' && f.role !== 'reference_only' && f.role !== 'non_academic' && f.role !== 'unreadable');
  const hasPrintedQuestions = contentFiles.length === 0 ? true : contentFiles.some((f) => f.hasPrintedQuestions !== false);
  const isUnofficialPaper = nonSchemeFiles.some((f) => f.isUnofficialPaper === true);
  const labelPrefix = [examBoard, paperCode, examSeries, subject].filter(Boolean).join(' · ') || 'Uploaded file';
  const resolvedMarkSchemeSource: PreInspectMarkSchemeSource = hasCatalogedOfficialScheme
    ? 'db_official'
    : hasUploadedMarkScheme
      ? 'user_attached'
      : 'none';
  const matchedPaper: PreInspectMatchedPaper | undefined = hasCatalogedOfficialScheme
    ? {
        board: examBoard,
        subject,
        paperCode,
        examSeries,
        displayLabel: [examBoard, paperCode, examSeries].filter(Boolean).join(' · ') || labelPrefix,
      }
    : undefined;

  const base = {
    preInspectToken: existingToken,
    examBoard,
    subject,
    paperCode,
    examSeries,
    markSchemeSource: resolvedMarkSchemeSource,
    matchedPaper,
    attachedMarkSchemeFileName,
    hasMarkScheme,
    requiresMarkScheme: false,
    hasHandwriting,
    bannerMessage: '',
    perFileRoles,
  };

  if (hasUploadedMarkScheme && nonSchemeFiles.length === 0) {
    const msLabel = [examBoard, paperCode, subject].filter(Boolean).join(' · ');
    return {
      ...base,
      overallStatus: 'action_needed',
      docType: 'mark_scheme_only',
      isWarning: true,
      bannerTitle: `${msLabel ? `${msLabel} · ` : ''}Mark scheme only — attach student paper`,
      suggestions: [{ id: 'attach-paper', label: 'Attach student paper to mark', action: 'attach_file' }],
    };
  }

  if (nonSchemeFiles.length > 0 && nonSchemeFiles.every((f) => f.role === 'unreadable')) {
    return {
      ...base,
      overallStatus: 'invalid',
      docType: 'unreadable',
      isWarning: true,
      bannerTitle: 'Image looks blurry or unreadable',
      suggestions: [{ id: 'replace-file', label: 'Replace file', action: 'replace_file' }],
    };
  }

  if (nonSchemeFiles.length > 0 && nonSchemeFiles.every((f) => f.role === 'non_academic')) {
    return {
      ...base,
      overallStatus: 'invalid',
      docType: 'non_academic',
      isWarning: true,
      bannerTitle: 'Not an academic exam or homework image',
      suggestions: [{ id: 'replace-file', label: 'Replace file', action: 'replace_file' }],
    };
  }

  if (nonSchemeFiles.length > 0 && nonSchemeFiles.every((f) => f.role === 'cover_only')) {
    return {
      ...base,
      overallStatus: 'action_needed',
      docType: 'cover_only',
      isWarning: true,
      bannerTitle: `${labelPrefix} · Cover page only (no questions found)`,
      suggestions: [{ id: 'replace-cover', label: 'Replace with question or answer pages', action: 'replace_file' }],
    };
  }

  if (
    nonSchemeFiles.length > 0 &&
    nonSchemeFiles.every((f) => f.role === 'reference_only' || f.role === 'cover_only') &&
    nonSchemeFiles.some((f) => f.role === 'reference_only')
  ) {
    return {
      ...base,
      overallStatus: 'action_needed',
      docType: 'reference_only',
      isWarning: true,
      bannerTitle: `${labelPrefix} · Formulae sheet / insert only (no questions found)`,
      suggestions: [{ id: 'replace-reference', label: 'Replace with question paper or student answers', action: 'replace_file' }],
    };
  }

  if (hasUploadedMarkScheme && nonSchemeFiles.length > 0) {
    const studentCode = normalizeFullPaperCodeClient(nonSchemeFiles.find((f) => f.paperCode)?.paperCode);
    const schemeCode = normalizeFullPaperCodeClient(schemeFiles.find((f) => f.paperCode)?.paperCode);
    if (studentCode && schemeCode && studentCode !== schemeCode) {
      return {
        ...base,
        overallStatus: 'action_needed',
        docType: 'paper_mismatch',
        isWarning: true,
        paperCode: studentCode,
        bannerTitle: `Paper mismatch: ${studentCode} paper vs ${schemeCode} mark scheme`,
        suggestions: [{ id: 'replace-mismatch', label: 'Replace mismatched file', action: 'replace_file' }],
      };
    }
  }

  const distinctStudentCodes = Array.from(
    new Set(nonSchemeFiles.map((f) => normalizeFullPaperCodeClient(f.paperCode)).filter((c): c is string => Boolean(c)))
  );
  if (distinctStudentCodes.length > 1) {
    return {
      ...base,
      overallStatus: 'ready',
      docType: 'multi_paper_not_supported',
      isWarning: true,
      paperCode: distinctStudentCodes[0],
      bannerTitle: `${distinctStudentCodes.length} papers detected (${distinctStudentCodes.slice(0, 2).join(' & ')}) — Free plan marks 1 paper at a time (${distinctStudentCodes[0]} will be marked first)`,
      suggestions: [],
    };
  }

  const looksLikePastPaper =
    !isUnofficialPaper && Boolean(examBoard || paperCode || examSeries || hasPrintedQuestions);

  const hasExplicitExamIdentity = Boolean(examBoard || paperCode || examSeries);
  const needsMarkSchemeFiles = nonSchemeFiles.filter((f) => f.requiresMarkScheme === true);
  if (!hasMarkScheme && needsMarkSchemeFiles.length > 0 && hasHandwriting) {
    const subjLabel = needsMarkSchemeFiles[0]?.subject || subject || 'This subject';
    const titleLead = [examBoard, paperCode, subjLabel].filter(Boolean).join(' · ');
    return {
      ...base,
      overallStatus: 'ready',
      docType: 'student_work',
      isWarning: false,
      subject: subjLabel,
      requiresMarkScheme: false,
      looksLikePastPaper,
      bannerTitle: hasExplicitExamIdentity
        ? `${titleLead} · Ready to mark (AI Mark Scheme)`
        : `${titleLead} · Ready to mark`,
      suggestions: hasExplicitExamIdentity
        ? [{ id: 'attach-ms', label: 'Attach official mark scheme (optional)', action: 'attach_file' }]
        : [],
    };
  }

  if (hasHandwriting && !hasPrintedQuestions && !hasMarkScheme && contentFiles.length > 0) {
    const isMathsAnswersOnly = contentFiles.every((f) =>
      /^(?:mathematics|maths|further\s+math)/i.test((f.subject || subject || '').trim())
    );
    const suggestions: PreInspectSuggestionAction[] = [
      { id: 'attach-q-or-ms', label: 'Attach question paper or mark scheme for official grading', action: 'attach_file' },
    ];
    if (isMathsAnswersOnly) {
      suggestions.push({ id: 'mark-answers-only', label: 'Check my working anyway', action: 'submit' });
    }
    return {
      ...base,
      overallStatus: 'action_needed',
      docType: 'answers_without_questions',
      isWarning: true,
      bannerTitle: isMathsAnswersOnly
        ? `${labelPrefix} · Answers only (no questions) — attach the question paper for official grading, or press Send to check your working`
        : `${labelPrefix} · Answers only (no questions detected) — generic mark scheme will be used`,
      suggestions,
    };
  }

  if (isUnofficialPaper && !hasMarkScheme) {
    return {
      ...base,
      overallStatus: hasHandwriting ? 'ready' : 'action_needed',
      docType: 'unofficial_paper',
      isWarning: false,
      bannerTitle: hasHandwriting
        ? `${labelPrefix} · Practice/unofficial paper · Ready to mark (attach mark scheme if available)`
        : `${labelPrefix} · Practice/unofficial paper — attach its mark scheme if available`,
      suggestions: [{ id: 'attach-practice-ms', label: 'Attach mark scheme (optional)', action: 'attach_file' }],
    };
  }

  if (
    !hasHandwriting &&
    nonSchemeFiles.length > 0 &&
    nonSchemeFiles.every((f) => f.role === 'question_paper')
  ) {
    return {
      ...base,
      overallStatus: 'ready',
      docType: 'question_paper',
      isWarning: false,
      bannerTitle: hasCatalogedOfficialScheme
        ? `${labelPrefix} · Official mark scheme found · Question paper detected`
        : `${labelPrefix} · Question paper detected`,
      suggestions: [
        { id: 'qp-model-answer', label: 'Generate model answers for this paper', action: 'generate_model_answer' },
        ...(hasMarkScheme
          ? [{ id: 'qp-explain-ms', label: 'Explain the official marking scheme', action: 'explain_marking_scheme' as const }]
          : []),
        { id: 'attach-answers', label: 'Attach my handwritten answers to mark', action: 'attach_file' },
      ],
    };
  }

  if (hasHandwriting || hasMarkScheme) {
    return {
      ...base,
      overallStatus: 'ready',
      docType: 'student_work',
      isWarning: false,
      bannerTitle: hasCatalogedOfficialScheme
        ? `${labelPrefix} · Official mark scheme found · Ready to mark`
        : hasUploadedMarkScheme
          ? `${labelPrefix} + Mark Scheme · Ready to mark`
          : `${labelPrefix} · Ready to mark`,
      suggestions: [],
    };
  }

  return {
    ...base,
    overallStatus: 'ready',
    docType: 'question_paper',
    isWarning: false,
    bannerTitle: `${labelPrefix} · Question paper detected`,
    suggestions: [
      { id: 'qp-model-answer', label: 'Generate model answers for this paper', action: 'generate_model_answer' },
      ...(hasMarkScheme
        ? [{ id: 'qp-explain-ms', label: 'Explain the official marking scheme', action: 'explain_marking_scheme' as const }]
        : []),
      { id: 'attach-answers', label: 'Attach my handwritten answers to mark', action: 'attach_file' },
    ],
  };
}
