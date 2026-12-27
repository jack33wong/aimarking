/**
 * Worldwide-Generic Deterministic Mark Scheme Page Detector
 *
 * Pure, zero-LLM-cost module that inspects OCR text (from Google Cloud Vision
 * or Mathpix) to rescue printed/screenshot Mark Scheme pages that lightweight
 * Vision pre-flight models miss—while strictly vetoing Examiner Reports,
 * teacher-marked student scripts, and printed exam answer booklets.
 */

export interface MarkSchemeTextDetectionOptions {
  hasHandwriting?: boolean;
  isTwoPageSpread?: boolean;
  isCoverPage?: boolean;
  originalFileName?: string;
}

export type MarkSchemeDetectionConfidence = 'none' | 'medium' | 'high';

export interface MarkSchemeTextDetectionResult {
  isMarkScheme: boolean;
  isExaminerReport: boolean;
  confidence: MarkSchemeDetectionConfidence;
  score: number;
  matchedSignals: string[];
  vetoReasons: string[];
}

/**
 * Safely extracts plain text from a Google Cloud Vision `fullTextAnnotation`
 * object (handles both `.text` and nested `pages -> blocks -> paragraphs -> words -> symbols`).
 */
export function extractTextFromVisionAnnotation(annotation: any): string {
  if (!annotation) return '';
  if (typeof annotation === 'string') {
    return annotation.replace(/\0/g, ' ').replace(/\s+/g, ' ').trim();
  }
  if (typeof annotation.text === 'string' && annotation.text.trim().length > 0) {
    return annotation.text.replace(/\0/g, ' ').replace(/\s+/g, ' ').trim();
  }
  const pages = Array.isArray(annotation.pages) ? annotation.pages : [];
  if (pages.length === 0) return '';

  const parts: string[] = [];
  for (const page of pages) {
    const blocks = Array.isArray(page?.blocks) ? page.blocks : [];
    for (const block of blocks) {
      const paragraphs = Array.isArray(block?.paragraphs) ? block.paragraphs : [];
      for (const para of paragraphs) {
        const words = Array.isArray(para?.words) ? para.words : [];
        const wordTexts: string[] = [];
        for (const word of words) {
          const symbols = Array.isArray(word?.symbols) ? word.symbols : [];
          if (symbols.length > 0) {
            wordTexts.push(symbols.map((s: any) => s?.text || '').join(''));
          } else if (typeof word?.text === 'string') {
            wordTexts.push(word.text);
          }
        }
        if (wordTexts.length > 0) {
          parts.push(wordTexts.join(' '));
        }
      }
    }
  }
  return parts.join(' ').replace(/\0/g, ' ').replace(/\s+/g, ' ').trim();
}

const EXAMINER_REPORT_REGEX =
  /\b(?:examiners?['’]?\s*report|principal\s+examiner(?:'s|\s+feedback|\s+report)|report\s+on\s+the\s+examination|candidate\s+performance\s+report)\b/i;

const EXAMINER_GUIDANCE_PHRASE_PATTERNS: RegExp[] = [
  /\bindicative\s+content\s+guidance\b/i,
  /\bno\s+rewardable\s+material\b/i,
  /\bgeneral\s+marking\s+(?:guidance|principles)\b/i,
  /\bguidance\s+on\s+applying\s+the\s+mark\s+scheme\b/i,
  /\banswers\s+must\s+be\s+credited\b/i,
  /\bother\s+relevant\s+points\s+must\s+also\s+be\s+credited\b/i,
  /\baward\s+a\s+maximum\s+of\s+level\s*\d\b/i,
  /\bmark(?:ing)?\s+scheme\b/i,
  /\bscoring\s+guideline\b/i,
  /\bmarking\s+criteria\b/i,
];

const INDICATIVE_CONTENT_HEADER_REGEX =
  /\b(?:indicative\s+content|indicative\s+points|credit\s+any\s+valid|accept\s+any\s+other\s+valid|allow\s+follow\s+through|do\s+not\s+accept\s+or\s+credit)\b/i;

const LOR_HEADER_REGEX =
  /(\blevel\b.{0,24}\bmark\b.{0,24}\bdescriptor\b|\bband\b.{0,24}\bmarks?\b.{0,24}\b(?:descriptor|criteria)\b)/i;

const LOR_BAND_LABEL_REGEX = /\b(?:level|band)\s*[1-5]\b/gi;
const MARK_RANGE_REGEX = /\b\d{1,2}\s*[-–—]\s*\d{1,2}\b/g;

const AO_MARK_SPLIT_HEADER_REGEX =
  /\b(?:knowledge\s*,?\s*application\s+and\s+analysis|evaluation|ao[1-4])\s*\(\s*\d{1,2}\s*marks?\s*\)\s*[-–—:]?\s*(?:indicative\s+content|guidance)?\b|\bquantitative\s+skills\s+assessed\b/i;

const POINT_BASED_TABLE_HEADER_REGEX =
  /\bquestion\b.{0,30}\b(?:answer|answers|marking\s+guidance|expected\s+answer)\b.{0,40}\b(?:mark|marks|extra\s+information|notes)\b/i;

const GRADING_DIRECTIVE_REGEX =
  /\b(?:allow|ignore|reject|accept|cao|oe|ecf|ft|owtte|ora|max\s+\d+\s*marks?)\b/gi;

const PRINTED_MARK_CODE_REGEX =
  /\b(?:M[0-3]|A[0-3]|B[0-3]|AO[1-4]|KAA|EV)\b/g;

const BOOKLET_LANDMARK_REGEX =
  /\b(?:do\s+not\s+write\s+in\s+this\s+area|candidate\s+surname|centre\s+number|candidate\s+number|write\s+your\s+answer\s+on\s+the\s+[^.]{0,30}pages\s+provided|chosen\s+question\s+number|section\s+[a-z]\s+continued|question\s+\d+\s+continued|leave\s+blank|turn\s+over)\b/i;

function countDistinctMatches(text: string, regex: RegExp): number {
  const seen = new Set<string>();
  const cloned = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
  let match: RegExpExecArray | null;
  while ((match = cloned.exec(text)) !== null) {
    seen.add(match[0].toLowerCase().replace(/\s+/g, ' '));
  }
  return seen.size;
}

export function detectMarkSchemePageFromText(
  rawText: string,
  options: MarkSchemeTextDetectionOptions = {}
): MarkSchemeTextDetectionResult {
  const text = String(rawText || '').replace(/\0/g, ' ').replace(/\s+/g, ' ').trim();
  const matchedSignals: string[] = [];
  const vetoReasons: string[] = [];

  if (text.length < 25) {
    return {
      isMarkScheme: false,
      isExaminerReport: false,
      confidence: 'none',
      score: 0,
      matchedSignals,
      vetoReasons,
    };
  }

  // Check LoR rubric table early (needed for Examiner Report & handwriting guards)
  const hasLorHeader = LOR_HEADER_REGEX.test(text);
  const lorBandCount = countDistinctMatches(text, LOR_BAND_LABEL_REGEX);
  const markRangeMatches = text.match(MARK_RANGE_REGEX) || [];
  const hasLorLevelDescriptorGrid = hasLorHeader && lorBandCount >= 2 && markRangeMatches.length >= 1;

  // 1. Examiner Report veto (checked FIRST)
  const isExaminerReportMatch = EXAMINER_REPORT_REGEX.test(text);
  if (isExaminerReportMatch && !hasLorLevelDescriptorGrid) {
    return {
      isMarkScheme: false,
      isExaminerReport: true,
      confidence: 'none',
      score: 0,
      matchedSignals,
      vetoReasons: ['EXAMINER_REPORT'],
    };
  }

  // 2. Strong structural Mark-Scheme signal categories
  let score = 0;

  const matchedGuidancePhrases = EXAMINER_GUIDANCE_PHRASE_PATTERNS.filter((re) => re.test(text));
  const hasExaminerGuidancePhrase = matchedGuidancePhrases.length > 0;
  if (hasExaminerGuidancePhrase) {
    score += 4;
    matchedSignals.push('EXAMINER_GUIDANCE_PHRASE');
  }

  if (INDICATIVE_CONTENT_HEADER_REGEX.test(text)) {
    score += 2;
    matchedSignals.push('INDICATIVE_CONTENT_HEADER');
  }

  if (hasLorLevelDescriptorGrid) {
    score += 4;
    matchedSignals.push('LOR_LEVEL_DESCRIPTOR_GRID');
  }

  if (AO_MARK_SPLIT_HEADER_REGEX.test(text)) {
    score += 2;
    matchedSignals.push('AO_MARK_SPLIT_HEADER');
  }

  const hasPointBasedTableHeader = POINT_BASED_TABLE_HEADER_REGEX.test(text);
  const distinctDirectives = countDistinctMatches(text, GRADING_DIRECTIVE_REGEX);
  const distinctMarkCodes = countDistinctMatches(text, PRINTED_MARK_CODE_REGEX);
  if (hasPointBasedTableHeader || (distinctDirectives >= 3 && distinctMarkCodes >= 2)) {
    score += 3;
    matchedSignals.push('POINT_BASED_MS_TABLE');
  }

  // 3. Student-script / answer-booklet vetoes
  const hasBookletLandmark = BOOKLET_LANDMARK_REGEX.test(text);
  const hasUnambiguousPrintedRubric =
    hasLorLevelDescriptorGrid ||
    (hasExaminerGuidancePhrase && matchedSignals.length >= 2) ||
    (hasPointBasedTableHeader && (hasExaminerGuidancePhrase || distinctMarkCodes >= 2));

  if (options.hasHandwriting === true || options.isTwoPageSpread === true) {
    const canBypassForPrintedRubric =
      options.isTwoPageSpread !== true &&
      hasUnambiguousPrintedRubric &&
      !hasBookletLandmark;
    if (!canBypassForPrintedRubric) {
      vetoReasons.push(options.isTwoPageSpread === true ? 'TWO_PAGE_SPREAD' : 'HAS_HANDWRITING');
      return {
        isMarkScheme: false,
        isExaminerReport: false,
        confidence: 'none',
        score,
        matchedSignals,
        vetoReasons,
      };
    }
  }

  if (hasBookletLandmark && !hasUnambiguousPrintedRubric) {
    vetoReasons.push('BOOKLET_LANDMARK');
    return {
      isMarkScheme: false,
      isExaminerReport: false,
      confidence: 'none',
      score,
      matchedSignals,
      vetoReasons,
    };
  }

  if (options.isCoverPage === true && hasBookletLandmark) {
    vetoReasons.push('COVER_PAGE_WITH_BOOKLET_LANDMARK');
    return {
      isMarkScheme: false,
      isExaminerReport: false,
      confidence: 'none',
      score,
      matchedSignals,
      vetoReasons,
    };
  }

  // 4. Confidence thresholds
  const hasStrongPointBasedTable =
    hasPointBasedTableHeader && distinctDirectives >= 3 && distinctMarkCodes >= 2;
  const isHighConfidence =
    (score >= 4 && matchedSignals.length >= 2) ||
    hasLorLevelDescriptorGrid ||
    hasStrongPointBasedTable ||
    (hasExaminerGuidancePhrase && matchedGuidancePhrases.length >= 2);

  if (isHighConfidence) {
    return {
      isMarkScheme: true,
      isExaminerReport: false,
      confidence: 'high',
      score,
      matchedSignals,
      vetoReasons,
    };
  }

  if (score >= 2 && options.hasHandwriting !== true) {
    return {
      isMarkScheme: false,
      isExaminerReport: false,
      confidence: 'medium',
      score,
      matchedSignals,
      vetoReasons,
    };
  }

  return {
    isMarkScheme: false,
    isExaminerReport: false,
    confidence: 'none',
    score,
    matchedSignals,
    vetoReasons,
  };
}
