/**
 * Canonical Paper Identity Module (Single Source of Truth)
 *
 * Replaces fragmented paper-code and series regexes across Pre-Inspect, Pre-Flight,
 * Intake, Orchestration, and Auto-Catalog. Supports:
 *   - 3-segment official codes: e.g. AQA Combined Science `8464/B/1F`, `8464/C/2H`, `8464/P/1F`, `H432/01/02`
 *   - 2-segment official codes: e.g. `1MA1/1H`, `8300/2F`, `8700/1`, `J560/01`, `9700/22`, `WEC11/01`, `WPS03/01`, `X847/75`, `0580/23`, `9MA0/01`
 *   - WJEC / Eduqas full codes: e.g. `C112U10-1`, `C700U10-1`
 *   - Bare syllabus codes: e.g. `8464`, `1MA1`, `9700`, `0620`, `J560`
 */

import {
  normalizeExamBoardName,
  inferExamBoardFromCode,
  inferSubjectFromCode,
  inferQualificationFromCode,
  canonicalizeExamSeries,
} from './BoardAndSubjectRegistry.js';

const BARE_YEAR_REGEX = /^(?:19|20)\d{2}$/;
const ARTWORK_ID_REGEX = /^[PS]\d{5}A\d*$/i;
const MONTH_YEAR_TOKEN_REGEX = /^(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\d{2}$/i;

const WJEC_FULL_CODE_REGEX = /\b([A-Z0-9]\d{3}[A-Z]\d{2}-\d)\b/i;
const IB_DIPLOMA_CODE_REGEX =
  /(?<![A-Z0-9])([MN]\d{2}[\/\-_][1-6][\/\-_][A-Z]{3,6}(?:[\/\-_][A-Z0-9]{2,4}){2,4})(?![A-Z0-9])/i;
const FOUR_SEGMENT_CODE_REGEX =
  /(?<![A-Z0-9])((?=[0-9A-Z]*\d)[0-9A-Z]{2,6}[\/\-_][0-9A-Z]{1,4}[\/\-_][0-9A-Z]{1,3}[\/\-_][0-9A-Z]{1,3})(?![A-Z0-9])/gi;
const THREE_SEGMENT_CODE_REGEX =
  /(?<![A-Z0-9])((?=[0-9A-Z]*\d)[0-9A-Z]{3,6}[\/\-_][0-9A-Z]{1,3}[\/\-_][0-9A-Z]{1,3})(?![A-Z0-9])/gi;
const TWO_SEGMENT_CODE_REGEX =
  /(?<![A-Z0-9])((?=[0-9A-Z]*\d)[0-9A-Z]{3,6}[\/\-_][0-9A-Z]{1,4})(?![A-Z0-9])/gi;
const COURSE_CODE_TOKEN_REGEX = /^[A-Z]{2,6}\d{3,5}[A-Z]?$/i;
const NON_COURSE_CODE_PREFIX_REGEX = /^(?:PAGE|FIG|FIGURE|PART|ITEM|ROOM|YEAR|CODE|LINE|MARK|TOTAL)\d+[A-Z]?$/i;

const EXAM_SERIES_HINT_REGEX =
  /(?:19|20)\d{2}|\b(?:may|june?|nov(?:ember)?|oct(?:ober)?|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|dec(?:ember)?|summer|winter|spring|autumn|specimen)\b/i;

export interface PaperIdentity {
  board?: string;
  fullPaperCode?: string;
  basePaperCode?: string;
  componentOrTier?: string;
  canonicalSeries?: string;
  displaySeries?: string;
  year?: string | null;
  subject?: string;
  qualification?: string;
  tier?: string;
  paperTotalMarks?: number | null;
  isOfficial?: boolean;
}

function isInvalidLeadingSegment(seg: string): boolean {
  const s = seg.toUpperCase();
  if (!s) return true;
  if (BARE_YEAR_REGEX.test(s)) return true;
  if (ARTWORK_ID_REGEX.test(s)) return true;
  if (MONTH_YEAR_TOKEN_REGEX.test(s)) return true;
  return false;
}

function isDateLikeYearSegment(seg: string): boolean {
  return BARE_YEAR_REGEX.test(seg);
}

function collapseSlashWhitespace(raw: string): string {
  return raw.replace(/\s*\/\s*/g, '/');
}

function normalizeSlashesAndCase(code: string): string {
  return code.replace(/[\-_]/g, '/').toUpperCase();
}

/**
 * Extracts and normalizes a full official paper code (WJEC, 3-segment, or 2-segment).
 * Rejects bare years, dates, artwork IDs (P73482A / S57494A), and month-year footer tokens (Jun22).
 */
export function normalizeFullPaperCode(raw?: string | null): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const collapsed = collapseSlashWhitespace(raw.trim());
  if (!collapsed) return undefined;

  // 1. WJEC / Eduqas full code (e.g. C112U10-1)
  const wjec = collapsed.match(WJEC_FULL_CODE_REGEX);
  if (wjec) return wjec[1].toUpperCase();

  // 1b. IB Diploma Programme full component code (e.g. M25/4/BIOLO/SPM/ENG/TZ1/XX)
  // Note: AQA footer "IB/M/Jun22/8464/B/1F" does NOT start with [MN]\d{2} and still extracts "8464/B/1F".
  const ibMatch = collapsed.match(IB_DIPLOMA_CODE_REGEX);
  if (ibMatch) return normalizeSlashesAndCase(ibMatch[1]);

  // 1c. 4-segment official code (e.g. CBSE 041/30/1/1 or multi-part international codes)
  FOUR_SEGMENT_CODE_REGEX.lastIndex = 0;
  let m4: RegExpExecArray | null;
  while ((m4 = FOUR_SEGMENT_CODE_REGEX.exec(collapsed)) !== null) {
    const candidate = m4[1];
    const parts = candidate.split(/[\/\-_]/);
    if (
      parts.length === 4 &&
      !isInvalidLeadingSegment(parts[0]) &&
      !isDateLikeYearSegment(parts[2]) &&
      !isDateLikeYearSegment(parts[3])
    ) {
      return normalizeSlashesAndCase(candidate);
    }
    FOUR_SEGMENT_CODE_REGEX.lastIndex = m4.index + 1;
  }

  // 2. 3-segment official code (e.g. 8464/B/1F, 8464/C/2H, H432/01/02)
  // Slide lastIndex by +1 on rejected matches so footers like "IB/M/Jun22/8464/B/1F"
  // skip "JUN22/8464/B" and still capture "8464/B/1F".
  THREE_SEGMENT_CODE_REGEX.lastIndex = 0;
  let m3: RegExpExecArray | null;
  while ((m3 = THREE_SEGMENT_CODE_REGEX.exec(collapsed)) !== null) {
    const candidate = m3[1];
    const parts = candidate.split(/[\/\-_]/);
    if (parts.length === 3 && !isInvalidLeadingSegment(parts[0]) && !isDateLikeYearSegment(parts[2])) {
      return normalizeSlashesAndCase(candidate);
    }
    THREE_SEGMENT_CODE_REGEX.lastIndex = m3.index + 1;
  }

  // 3. 2-segment official code (e.g. 1MA1/1H, 8700/1, WEC11/01, X847/75, 0580/23)
  TWO_SEGMENT_CODE_REGEX.lastIndex = 0;
  let m2: RegExpExecArray | null;
  while ((m2 = TWO_SEGMENT_CODE_REGEX.exec(collapsed)) !== null) {
    const candidate = m2[1];
    const parts = candidate.split(/[\/\-_]/);
    if (parts.length === 2 && !isInvalidLeadingSegment(parts[0]) && !isDateLikeYearSegment(parts[1])) {
      return normalizeSlashesAndCase(candidate);
    }
    TWO_SEGMENT_CODE_REGEX.lastIndex = m2.index + 1;
  }

  return undefined;
}

/**
 * Extracts a full component paper code (WJEC, 3-segment, 2-segment) or a bare syllabus code
 * (e.g. "8464", "0620", "J560") while rejecting bare years, dates, and artwork IDs.
 */
export function extractPaperCodeFromText(raw?: string | null): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  // 1. Prefer full official paper code (3-segment, WJEC, or 2-segment)
  const full = normalizeFullPaperCode(trimmed);
  if (full) return full;

  // 2. Scan delimited tokens for a recognized bare syllabus code or university course code (e.g. COMP2011, CS101)
  const tokens = trimmed.split(/[\s,;|()\[\]]+/).filter(Boolean);
  for (const token of tokens) {
    if (isInvalidLeadingSegment(token)) continue;
    if (inferExamBoardFromCode(token)) {
      return token.toUpperCase();
    }
    if (COURSE_CODE_TOKEN_REGEX.test(token) && !NON_COURSE_CODE_PREFIX_REGEX.test(token)) {
      return token.toUpperCase();
    }
  }

  // 3. Single bare 4-6 char alphanumeric syllabus code token containing at least one digit
  if (/^(?=[A-Z0-9]*\d)[A-Z0-9]{4,6}$/i.test(trimmed) && !isInvalidLeadingSegment(trimmed)) {
    return trimmed.toUpperCase();
  }

  return undefined;
}

function scorePaperCodeCandidate(raw: string): { score: number; value: string } {
  const full = normalizeFullPaperCode(raw);
  if (full) {
    if (WJEC_FULL_CODE_REGEX.test(full)) {
      return { score: 3, value: full };
    }
    const segCount = full.split('/').length;
    if (segCount >= 3) {
      return { score: 4, value: full };
    }
    return { score: 3, value: full };
  }

  const extracted = extractPaperCodeFromText(raw);
  if (extracted && inferExamBoardFromCode(extracted)) {
    return { score: 2, value: extracted };
  }

  return { score: 1, value: raw.trim() };
}

/**
 * Picks the most specific paper code across hints regardless of array order:
 *   4 = 3-segment full code (e.g. `8464/B/1F`)
 *   3 = WJEC full code (`C112U10-1`) or 2-segment full code (`1MA1/1H`, `WEC11/01`)
 *   2 = Bare recognized syllabus code (`8464`, `1MA1`, `9700`)
 *   1 = Other non-empty cleaned hint (longest wins tie)
 */
export function pickBestPaperCode(hints: Array<string | undefined | null>): string | undefined {
  let best: { score: number; value: string } | undefined;

  for (const raw of hints) {
    if (!raw || typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;

    const scored = scorePaperCodeCandidate(trimmed);
    if (
      !best ||
      scored.score > best.score ||
      (scored.score === best.score && scored.value.length > best.value.length)
    ) {
      best = scored;
    }
  }

  return best?.value;
}

/**
 * Parses an examPaperHint string that starts with a WJEC, 3-segment, 2-segment, or bare
 * syllabus code followed optionally by an exam series (e.g. "8464/B/1F June 2022").
 */
export function parseExamPaperHintCanonical(examPaperHint?: string): { paperCode?: string; examSeries?: string } {
  const rawHintTrimmed = (examPaperHint || '').trim();
  if (!rawHintTrimmed) return {};

  const collapsed = collapseSlashWhitespace(rawHintTrimmed);

  const extractSeries = (rest?: string): string | undefined => {
    const cleaned = (rest || '').trim();
    if (!cleaned) return undefined;
    return EXAM_SERIES_HINT_REGEX.test(cleaned) ? cleaned : undefined;
  };

  // 1. WJEC / Eduqas full paper code at start
  const wjecMatch = collapsed.match(/^([A-Z0-9]\d{3}[A-Z]\d{2}-\d)(?:\s+(.+))?$/i);
  if (wjecMatch) {
    return {
      paperCode: wjecMatch[1].toUpperCase(),
      examSeries: extractSeries(wjecMatch[2]),
    };
  }

  // 2. 3-segment official code at start (e.g. "8464/B/1F June 2022")
  const threeSegMatch = collapsed.match(
    /^((?=[A-Z0-9]*\d)[A-Z0-9]{3,6}[\/\-_][A-Z0-9]{1,3}[\/\-_][A-Z0-9]{1,3})(?:\s+(.+))?$/i
  );
  if (threeSegMatch) {
    const candidate = threeSegMatch[1];
    const parts = candidate.split(/[\/\-_]/);
    if (parts.length === 3 && !isInvalidLeadingSegment(parts[0]) && !isDateLikeYearSegment(parts[2])) {
      return {
        paperCode: normalizeSlashesAndCase(candidate),
        examSeries: extractSeries(threeSegMatch[2]),
      };
    }
  }

  // 3. 2-segment official code or bare syllabus code at start
  const stdMatch = collapsed.match(
    /^((?=[A-Z0-9]*\d)[A-Z0-9]{3,6}(?:[\/\-_][A-Z0-9]{1,4})?)(?:\s+(.+))?$/i
  );
  if (stdMatch) {
    const candidateCode = stdMatch[1];
    const parts = candidateCode.split(/[\/\-_]/);
    if (
      !isInvalidLeadingSegment(parts[0]) &&
      (parts.length === 1 || !isDateLikeYearSegment(parts[1]))
    ) {
      return {
        paperCode: normalizeSlashesAndCase(candidateCode),
        examSeries: extractSeries(stdMatch[2]),
      };
    }
  }

  return {};
}

function slugPart(s: string): string {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/**
 * Builds the canonical Firestore document ID for official papers, marking schemes, and examiner reports.
 * Matches existing Firestore collections (`official_`, `official_paper_`, `official_examiner_report_`)
 * and uses canonical sitting keys so e.g. `8464/B/1F` and `8464/B/1H` never collide.
 */
export function buildCatalogDocId(
  board: string,
  paperCode: string,
  examSeries: string,
  prefix: 'official' | 'official_paper' | 'official_examiner_report' | 'examiner_report' = 'official'
): string {
  const canonicalPrefix = prefix === 'examiner_report' ? 'official_examiner_report' : prefix;
  const canonicalBoard = normalizeExamBoardName(board) || board;
  const canonicalCode = normalizeFullPaperCode(paperCode) || paperCode.trim().toUpperCase();
  const seriesInfo = canonicalizeExamSeries(examSeries);
  const seriesText = seriesInfo.canonicalSittingKey || seriesInfo.displaySeries || examSeries;
  return `${canonicalPrefix}_${slugPart(canonicalBoard)}_${slugPart(canonicalCode)}_${slugPart(seriesText)}`;
}

/**
 * Resolves a unified immutable PaperIdentity from raw board/code/series/subject inputs.
 */
export function resolvePaperIdentity(params: {
  board?: string | null;
  paperCodeHints?: Array<string | undefined | null>;
  examSeries?: string | null;
  subject?: string | null;
  qualification?: string | null;
  tier?: string | null;
  paperTotalMarks?: number | null;
  isOfficial?: boolean;
}): PaperIdentity {
  const fullPaperCode = pickBestPaperCode(params.paperCodeHints || []);
  const normalizedCode = fullPaperCode ? normalizeFullPaperCode(fullPaperCode) : undefined;
  const codeSegments = normalizedCode ? normalizedCode.split('/') : [];
  const basePaperCode = codeSegments.length > 0 ? codeSegments[0] : fullPaperCode;
  const componentOrTier = codeSegments.length > 1 ? codeSegments.slice(1).join('/') : undefined;

  const board =
    normalizeExamBoardName(params.board) ||
    inferExamBoardFromCode(normalizedCode || fullPaperCode);
  const subject = inferSubjectFromCode(normalizedCode || fullPaperCode) || params.subject?.trim();
  const rawQualification = params.qualification?.trim();
  const normalizedRawQualification = rawQualification &&
    /\b(?:international\s+a(?:[- ]?level|dvanced\s+level)|international\s+as(?:\s+level)?|international\s+advanced\s+subsidiary|ial|ias)\b/i.test(rawQualification)
    ? 'IAL'
    : rawQualification;
  const qualification =
    inferQualificationFromCode(normalizedCode || fullPaperCode) || normalizedRawQualification;

  const seriesInfo = canonicalizeExamSeries(params.examSeries);

  let tier = params.tier?.trim() || undefined;
  if (!tier && normalizedCode) {
    const tierSuffix = normalizedCode.match(/[\/-]([1-6]?[HF])$/i);
    if (tierSuffix) {
      const last = tierSuffix[1].slice(-1).toUpperCase();
      if (last === 'H') tier = 'Higher';
      else if (last === 'F') tier = 'Foundation';
    }
  }

  return {
    ...(board ? { board } : {}),
    ...(fullPaperCode ? { fullPaperCode: normalizedCode || fullPaperCode } : {}),
    ...(basePaperCode ? { basePaperCode } : {}),
    ...(componentOrTier ? { componentOrTier } : {}),
    ...(seriesInfo.canonicalSittingKey ? { canonicalSeries: seriesInfo.canonicalSittingKey } : {}),
    ...(seriesInfo.displaySeries ? { displaySeries: seriesInfo.displaySeries } : {}),
    year: seriesInfo.year,
    ...(subject ? { subject } : {}),
    ...(qualification ? { qualification } : {}),
    ...(tier ? { tier } : {}),
    ...(params.paperTotalMarks !== undefined ? { paperTotalMarks: params.paperTotalMarks } : {}),
    ...(params.isOfficial !== undefined ? { isOfficial: params.isOfficial } : {}),
  };
}
