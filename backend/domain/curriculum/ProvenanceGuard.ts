/**
 * Official Exam Provenance Guard
 *
 * Separates **Mark Scheme provenance** from **Student Script provenance** so that:
 *   1. An official uploaded Mark Scheme PDF (e.g. Pearson Edexcel `2606 9MA0-02 June 2026 MS`)
 *      is auto-cataloged into `markingSchemes` whenever complete & official, EVEN IF the student
 *      wrote their answers on plain lined paper or notebook sheets!
 *   2. `fullExamPapers` (question stems) is ONLY persisted when the question paper itself is
 *      official & complete (never from synthetic/practice/mock worksheets or lined paper).
 *   3. Third-party past-paper archive distribution watermarks (`PapaCambridge`, `GCE Guide`,
 *      `Dynamic Papers`, `PMT`, `Cambridge Assistant / cambridgeassistant.com`, `SaveMyExams` ONLY when synthetic)
 *      never falsely disqualify unmodified official exam board papers.
 */

export const WHITELISTED_OFFICIAL_EXAM_BOARD_REGEX =
  /^(aqa|edexcel|pearson|pearson\s+edexcel|oxford\s*aqa|ocr|wjec|eduqas|wjec\s+eduqas|cie|caie|cambridge|cambridge\s+international|cambridge\s+assessment|ccea|sqa|scottish\s+qualifications\s+authority|ib|ibo|international\s+baccalaureate|college\s+board|ap|advanced\s+placement)\b/i;

export const ARCHIVE_HOST_WATERMARK_REGEX =
  /\b(papacambridge(?:\.com)?|papa\s+cambridge|cambridge\s*assistant(?:\.com)?|gce\s*guide(?:\.com|\.(?:xyz|cc))?|dynamic\s*papers(?:\.com)?|xtremepapers(?:\.com|\.(?:rs|xyz))?|xtreme\s+papers|bestexamhelp(?:\.com)?|exam[- ]?mate(?:\.com)?|pastpapers(?:\.co|\.(?:org|com))?|physics\s*(?:&|and)\s*maths\s*tutor|pmt(?:\.education)?|revision\s*world(?:\.com)?|maths\s*made\s*easy|mme\s*revise)\b/i;

export const UNOFFICIAL_PAPER_INDICATOR_REGEX =
  /\b(practice\s+(?:paper|exam|test|questions?|assessment)|mock\s+(?:paper|exam|test|assessment)|predicted\s+(?:paper|exam|questions?)|guess\s+(?:paper|exam|questions?)|specimen[- ]style|rewritten\s+(?:questions?|paper|exam)|modelled\s+on|modeled\s+on|not\s+(?:produced|endorsed|affiliated|approved|accredited)(?:\s+(?:or|and)\s+(?:produced|endorsed|affiliated|approved|accredited))*\s+(?:by|with)|unofficial\s+(?:paper|mark\s*scheme|scheme|exam)|(?:(?:june|may|summer|november|autumn|january|winter)(?:\s+20\d{2})?|20\d{2})\s+format|markme(?:\.ai)?|savemyexams|save\s+my\s+exams|onmaths|corbett\s*maths|dr\s*frost(?:\s*maths)?|maths\s*genie|1st\s*class\s*maths|cognito(?:\s*edu)?)\b/i;

export function isWhitelistedOfficialExamBoard(board?: string | null): boolean {
  const b = String(board || '').trim();
  if (!b || /^(custom|unknown|n\/a|none)$/i.test(b)) return false;
  return WHITELISTED_OFFICIAL_EXAM_BOARD_REGEX.test(b);
}

export function hasUnofficialPaperIndicators(text?: string | null): boolean {
  const s = String(text || '').replace(/[_-]+/g, ' ').trim();
  if (!s) return false;
  return UNOFFICIAL_PAPER_INDICATOR_REGEX.test(s);
}

export function isArchiveHostWatermarkOnly(reasonOrDisclaimer?: string | null): boolean {
  const s = String(reasonOrDisclaimer || '').trim();
  if (!s) return false;
  if (hasUnofficialPaperIndicators(s)) return false;
  return ARCHIVE_HOST_WATERMARK_REGEX.test(s);
}

export function sanitizeUnofficialPaperFlag(
  rawFlag?: boolean | null,
  unofficialReason?: string | null
): { isUnofficial: boolean; reason?: string } {
  const trimmedReason = String(unofficialReason || '').trim();
  if (!rawFlag) {
    return { isUnofficial: false, reason: undefined };
  }
  if (trimmedReason && isArchiveHostWatermarkOnly(trimmedReason)) {
    return { isUnofficial: false, reason: undefined };
  }
  return {
    isUnofficial: true,
    reason: trimmedReason || undefined,
  };
}

/**
 * Evaluates whether a parsed Mark Scheme document itself is an authentic official exam-board mark scheme,
 * independent of whether the student wrote their answers on lined paper or notebook sheets.
 */
export function evaluateMarkSchemeProvenance(params: {
  parsedScheme: any;
  schemeFileNames?: Array<string | undefined | null>;
}): { isOfficialScheme: boolean; rejectionReason?: string } {
  const { parsedScheme, schemeFileNames = [] } = params;
  if (!parsedScheme || typeof parsedScheme !== 'object') {
    return { isOfficialScheme: false, rejectionReason: 'Missing parsedScheme' };
  }

  const details = parsedScheme.examDetails || {};
  const board = String(details.board || '').trim();
  if (!isWhitelistedOfficialExamBoard(board)) {
    return { isOfficialScheme: false, rejectionReason: `Board "${board || 'unknown'}" is not a whitelisted official exam board` };
  }

  const completeness = parsedScheme.documentCompleteness || {};
  if (completeness.isUnofficialOrPractice === true) {
    const sanitized = sanitizeUnofficialPaperFlag(true, completeness.sourceDisclaimer || completeness.unofficialReason);
    if (sanitized.isUnofficial) {
      return { isOfficialScheme: false, rejectionReason: sanitized.reason || 'Mark scheme flagged as unofficial/practice' };
    }
  }

  // Content-first provenance: inspect ONLY visual/content-extracted metadata of the mark scheme itself
  // (never reject based on arbitrary user-renamed filenames).
  const schemeOwnText = [
    details.paperCode || '',
    details.paperTitle || '',
    details.subject || '',
    completeness.sourceDisclaimer || '',
    parsedScheme.generalMarkingGuidance || '',
  ].join(' ');

  if (hasUnofficialPaperIndicators(schemeOwnText)) {
    return { isOfficialScheme: false, rejectionReason: 'Unofficial/practice indicator found in mark scheme metadata or filename' };
  }

  return { isOfficialScheme: true };
}
