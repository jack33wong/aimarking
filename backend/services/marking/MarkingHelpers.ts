/**
 * Helper functions for Marking
 * Contains utility functions for progress tracking, question detection, performance logging, and session management
 */

import { questionDetectionService } from './questionDetectionService.js';
import { createAutoProgressTracker } from '../../utils/autoProgressTracker.js';
import { getStepsForMode } from '../../utils/progressTracker.js';
import { formatMarkingSchemeAsBullets } from '../../config/prompts.js';
import type { QuestionResult } from '../../types/marking.js';
import type { OptionalQuestionGroup } from './ClassificationService.js';
import {
  getBaseQuestionNumber,
  getScopedBaseQuestionNumber,
  normalizeSubQuestionPart,
  generateGenericTitleFromText,
  sanitizePaperCodeForTitle,
  combineQuestionAndPart
} from '../../utils/TextNormalizationUtils.js';
import { ZoneUtils } from '../../utils/ZoneUtils.js';
import {
  WHITELISTED_OFFICIAL_EXAM_BOARD_REGEX,
  ARCHIVE_HOST_WATERMARK_REGEX,
  isWhitelistedOfficialExamBoard,
  hasUnofficialPaperIndicators,
  isArchiveHostWatermarkOnly,
  sanitizeUnofficialPaperFlag,
  inferSubjectFromCode,
  normQuestionKey,
  compareCanonicalQuestionKeys
} from '../../domain/curriculum/index.js';

export {
  WHITELISTED_OFFICIAL_EXAM_BOARD_REGEX,
  ARCHIVE_HOST_WATERMARK_REGEX,
  isWhitelistedOfficialExamBoard,
  hasUnofficialPaperIndicators,
  isArchiveHostWatermarkOnly,
  sanitizeUnofficialPaperFlag
};

// Simple step logging helper
export function createStepLogger(totalSteps: number, startStep: number = 0) {
  let currentStep = startStep;

  return {
    logStep: (stepName: string, modelInfo: string) => {
      currentStep++;
      const startTime = Date.now();

      return () => {
        const duration = ((Date.now() - startTime) / 1000).toFixed(1);
        const progress = `[${currentStep}/${totalSteps}]`;
        const paddedName = stepName.padEnd(25);
        const durationStr = `[${duration}s]`;
        const modelStr = `[${modelInfo}]`;
        const green = '\x1b[32m';
        const reset = '\x1b[0m';
        console.log(`${progress} ${green}${paddedName}${reset} ${durationStr} ${green}${modelStr}${reset}`);
      };
    }
  };
}

// Common function to convert full subject names to short forms
export function getShortSubjectName(qualification: string): string {
  const subjectMap: { [key: string]: string } = {
    'MATHEMATICS': 'Maths',
    'FURTHER MATHEMATICS': 'Further Maths',
    'FURTHER MATHS': 'Further Maths',
    'PHYSICS': 'Physics',
    'CHEMISTRY': 'Chemistry',
    'BIOLOGY': 'Biology',
    'ENGLISH': 'English',
    'ENGLISH LANGUAGE': 'Eng Lang',
    'ENGLISH LITERATURE': 'Eng Lit',
    'HISTORY': 'History',
    'GEOGRAPHY': 'Geography',
    'FRENCH': 'French',
    'SPANISH': 'Spanish',
    'GERMAN': 'German',
    'COMPUTER SCIENCE': 'Comp Sci',
    'ECONOMICS': 'Economics',
    'PSYCHOLOGY': 'Psychology',
    'SOCIOLOGY': 'Sociology',
    'BUSINESS STUDIES': 'Business',
    'ART': 'Art',
    'DESIGN AND TECHNOLOGY': 'D&T',
    'MUSIC': 'Music',
    'PHYSICAL EDUCATION': 'PE',
    // Handle reverse mappings for short forms that might be in database
    'CHEM': 'Chemistry',
    'PHYS': 'Physics'
  };

  const upperQualification = qualification.toUpperCase();
  return subjectMap[upperQualification] || qualification;
}

// Common function to convert full exam board names to short forms
export function getShortExamBoard(board: string | undefined): string {
  if (!board) return "";
  const trimmed = board.trim();
  if (/^pearson\s+edexcel$/i.test(trimmed)) return 'Edexcel';
  if (/^wjec\s+eduqas$/i.test(trimmed)) return 'Eduqas';
  return trimmed;
}

/**
 * Recursively converts a value into a plain, Firestore-safe representation:
 * - Drops `undefined`, functions, symbols, and runtime-only `subjectProfile` properties
 *   (which contain `RegExp[]` patterns rejected by Firestore).
 * - Converts `RegExp` -> `.source`, `Date` -> ISO string, `Set` -> Array, `Map` -> plain object.
 * - Ensures every nested object has `Object.prototype` and guards against cycles.
 */
export function sanitizeForFirestore<T>(value: T): T {
  const seen = new WeakSet<object>();

  const walk = (val: any): any => {
    if (val === null || val === undefined) return undefined;
    const t = typeof val;
    if (t === 'string' || t === 'boolean') return val;
    if (t === 'number') return Number.isFinite(val) ? val : null;
    if (t === 'function' || t === 'symbol' || t === 'bigint') return undefined;
    if (val instanceof RegExp) return val.source;
    if (val instanceof Date) return val.toISOString();
    if (typeof val === 'object') {
      if (seen.has(val)) return undefined;
      seen.add(val);
      if (val instanceof Set) {
        return Array.from(val)
          .map(item => walk(item))
          .filter(item => item !== undefined);
      }
      if (val instanceof Map) {
        const out: Record<string, any> = {};
        for (const [k, v] of val.entries()) {
          if (String(k) === 'subjectProfile') continue;
          const sanitized = walk(v);
          if (sanitized !== undefined) {
            out[String(k)] = sanitized;
          }
        }
        return out;
      }
      if (Array.isArray(val)) {
        return val
          .map(item => walk(item))
          .filter(item => item !== undefined);
      }
      const out: Record<string, any> = {};
      for (const [k, v] of Object.entries(val)) {
        if (k === 'subjectProfile') continue;
        const sanitized = walk(v);
        if (sanitized !== undefined) {
          out[k] = sanitized;
        }
      }
      return out;
    }
    return undefined;
  };

  if (value === null) return null as T;
  return walk(value) as T;
}

/**
 * Canonical qualification levels supported across handwritten UK & International exams.
 */
export type CanonicalQualification =
  | 'GCSE'
  | 'IGCSE'
  | 'A-Level'
  | 'IAL'
  | 'AS-Level'
  | 'International AS'
  | 'O Level'
  | 'National 5'
  | 'Level 3'
  | 'IB'
  | 'AP';

/**
 * Infers canonical qualification from explicit qualification string, subject text, exam board, and paper code.
 */
export function detectCanonicalQualification(params: {
  rawQual?: string | null;
  rawSubject?: string | null;
  board?: string | null;
  paperCode?: string | null;
}): CanonicalQualification {
  const qual = String(params.rawQual || '').trim().toLowerCase();
  const subj = String(params.rawSubject || '').trim().toLowerCase();
  const board = String(params.board || '').trim().toLowerCase();
  const code = String(params.paperCode || '').trim().toLowerCase();
  const combined = `${qual} ${subj}`;

  // 1. Explicit international / global qualifications first (highest specificity)
  // Standardize International AS / IAS / International Advanced Subsidiary under canonical 'IAL'
  if (/\b(?:international\s+a(?:[- ]?level|dvanced\s+level)|international\s+as(?:\s+level)?|international\s+advanced\s+subsidiary|ial|ias)\b/i.test(combined)) return 'IAL';
  if (/\b(?:international\s+gcse|igcse)\b/i.test(combined)) return 'IGCSE';
  if (/\b(?:gce\s+)?o[- ]?level\b/i.test(combined)) return 'O Level';
  if (/\b(?:national\s*5|nat\s*5)\b/i.test(combined)) return 'National 5';
  if (/\b(?:ib\s*diploma|ibdp|international\s+baccalaureate|\bib\b)\b/i.test(combined)) return 'IB';
  if (/\b(?:advanced\s+placement|\bap\b|ap®)\b/i.test(combined)) return 'AP';
  if (/\b(?:level\s*3|core\s+maths|mathematical\s+studies)\b/i.test(combined)) return 'Level 3';

  // 2. Board + Paper Code heuristics (prevents CIE IGCSE/O-Level/IAL or Edexcel IAL/IGCSE falling back to GCSE)
  const isCie = board === 'cie' || board.includes('cambridge');
  const isEdexcel = board.includes('edexcel') || board === 'pearson';
  const isSqa = board === 'sqa' || board.includes('scottish');
  const isIbBoard = board === 'ib' || board === 'ibo' || board.includes('international baccalaureate');
  const isApBoard = board.includes('college board') || board === 'ap';

  if (isIbBoard) return 'IB';
  if (isApBoard) return 'AP';
  if (isSqa) return 'National 5';

  // Edexcel International A-Level / IAS codes (WMA, WME, WST, WFM, WDM, WPH, WCH, WBI, WEC, WEN...)
  if (/^w[a-z]{2}\d/i.test(code)) {
    return 'IAL';
  }
  // Edexcel International GCSE codes (4MA1, 4BI1, 4CH1, 4PH1, 4EA1, 4ET1, etc.)
  if (isEdexcel && /^4[a-z]{2}\d/i.test(code)) return 'IGCSE';

  // Cambridge (CIE) 4-digit syllabus codes
  if (isCie && /^\d{4}\b/.test(code)) {
    const prefix2 = code.substring(0, 2);
    if (['04', '05', '06', '09'].includes(prefix2)) return 'IGCSE';
    if (['11', '20', '21', '22', '32', '40', '50', '51', '71'].includes(prefix2)) return 'O Level';
    if (['90', '92', '93', '94', '96', '97', '99'].includes(prefix2)) {
      return 'IAL';
    }
  }

  // UK Level 3 Core Maths codes (AQA 1350, Edexcel 7MC0, OCR H868/H869)
  if (/^(1350|7mc0|h868|h869)\b/i.test(code)) return 'Level 3';

  // UK AS-Level codes & explicit text
  if (/\b(?:gce\s+)?as[- ]?level\b/i.test(combined) || /^(7356|8ma0|8fm0|h230|h630)\b/i.test(code)) {
    return 'AS-Level';
  }

  // UK A-Level codes & explicit text
  if (
    /\b(?:gce\s+)?a[- ]?level\b/i.test(combined) ||
    /^(7357|7367|9ma0|9fm0|h240|h640|7408|7405|7402|9ph0|9ch0|9bi0)\b/i.test(code)
  ) {
    return 'A-Level';
  }

  return 'GCSE';
}

/**
 * Normalizes subject and qualification by stripping qualification labels (e.g. "GCSE", "A-Level", "IGCSE", "(9-1)")
 * out of the subject string, while ensuring the qualification field is accurately captured.
 */
export function cleanSubjectAndQualification(
  rawSubject: string | undefined | null,
  rawQual?: string | undefined | null,
  context?: { board?: string | null; paperCode?: string | null }
): { subject: string; qualification: string } {
  let subject = String(rawSubject || '').trim();
  const rawQualStr = String(rawQual || '').trim();
  const isQualEmpty = !rawQualStr || /^(unknown|n\/a|none|uploaded|custom)$/i.test(rawQualStr);

  const qualification = detectCanonicalQualification({
    rawQual: isQualEmpty ? '' : rawQualStr,
    rawSubject: subject,
    board: context?.board,
    paperCode: context?.paperCode
  });

  // Strip qualification words, prefixes, and suffixes from subject
  subject = subject
    .replace(/\b(?:cambridge\s+)?international\s+a[- ]?level\b/gi, '')
    .replace(/\b(?:cambridge\s+)?international\s+as(?:\s+level)?\b/gi, '')
    .replace(/\b(?:gce\s+)?a[- ]?level\b/gi, '')
    .replace(/\b(?:gce\s+)?as[- ]?level\b/gi, '')
    .replace(/\b(?:cambridge\s+|pearson\s+edexcel\s+)?international\s+gcse\b/gi, '')
    .replace(/\bi?gcse\b/gi, '')
    .replace(/\b(?:gce\s+|cambridge\s+)?o[- ]?level\b/gi, '')
    .replace(/\b(?:sqa\s+)?national\s*5\b/gi, '')
    .replace(/\b(?:ib\s*diploma|ibdp|international\s+baccalaureate|\bib\b)\b/gi, '')
    .replace(/\b(?:advanced\s+placement|ap®|\bap\b)\b/gi, '')
    .replace(/\(\s*9\s*[-–]\s*1\s*\)/g, '')
    .replace(/\b9\s*[-–]\s*1\b/g, '')
    .replace(/\blevel\s+(?:1\/2|[123])\b/gi, '')
    // Strip verbose paper/component subtitles after a colon (e.g. "English: Reading for Understanding, Analysis and Evaluation" -> "English")
    .replace(/^([A-Za-z& ]{3,35}?)\s*:\s*(?:reading\s+for\s+understanding\b|critical\s+reading\b|explorations\s+in\b|writers['’]?\s+viewpoints\b|paper\s*\d+|unit\s*\d+|component\s*\d+|module\s*\d+|section\s*[a-z0-9]).*$/i, '$1')
    // Clean up leading/trailing punctuation (colons, dashes, pipes, slashes, spaces)
    .replace(/^[\s:\-,–|/]+/, '')
    .replace(/[\s:\-,–|/]+$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  // Prefer canonical subject for known official paper codes (e.g. WMA14 "Pure Mathematics P4" -> "Mathematics")
  const inferredSubject = inferSubjectFromCode(context?.paperCode);
  if (inferredSubject) {
    subject = inferredSubject;
  }

  return { subject, qualification };
}

/**
 * Provenance & unofficial-paper detection helpers are centralized in `domain/curriculum/ProvenanceGuard.ts`
 * and re-exported from this module for backward compatibility.
 */

/**
 * Evaluates a batch of page GeometryAnalysisResults to determine if the document is genuinely
 * an unofficial/practice/mock paper.
 * - Filters out archive-host watermark false positives (e.g. "PapaCambridge", "GCE Guide", "PMT").
 * - For multi-page documents (>= 3 non-scheme pages), ignores a single uncorroborated empty-reason
 *   LLM hallucination unless at least 2 pages are flagged OR at least 1 page provides a non-archive
 *   `unofficial_reason` (or `hasUnofficialPaperIndicators` matches).
 */
export function hasVerifiedUnofficialGeometryFlag(
  geometryResults: Array<{
    is_unofficial_or_practice_paper?: boolean;
    unofficial_reason?: string;
    is_marking_scheme?: boolean;
  } | undefined | null>
): boolean {
  const validGeos = (geometryResults || []).filter(Boolean) as Array<{
    is_unofficial_or_practice_paper?: boolean;
    unofficial_reason?: string;
    is_marking_scheme?: boolean;
  }>;
  if (validGeos.length === 0) return false;

  const flaggedWithSanitized = validGeos
    .map(g => sanitizeUnofficialPaperFlag(g.is_unofficial_or_practice_paper, g.unofficial_reason))
    .filter(s => s.isUnofficial);

  if (flaggedWithSanitized.length === 0) return false;

  // If any flagged page gave an explicit non-archive reason (e.g. "13.1 Applied Test", "MarkMe", "Practice Paper"), trust it
  if (flaggedWithSanitized.some(s => Boolean(s.reason))) {
    return true;
  }

  // In a multi-page document (>= 3 pages), a single page with `is_unofficial_or_practice_paper: true`
  // and `unofficial_reason: ""` is treated as an uncorroborated outlier unless >= 2 pages agree.
  if (validGeos.length >= 3 && flaggedWithSanitized.length === 1) {
    return false;
  }

  return true;
}

/**
 * Collapses compatible science subject aliases (e.g. ["Combined Science: Trilogy", "Biology", "Combined Science"])
 * into a single canonical subject label so a single booklet is not misclassified as multiple unrelated subjects.
 * Separate sciences without a Combined Science anchor (e.g. ["Biology", "Chemistry"]) remain distinct.
 */
export function collapseCompatibleSubjectAliases(subjects: Array<string | undefined | null>): string[] {
  const deduped: string[] = [];
  const seenLower = new Set<string>();
  for (const raw of subjects) {
    const cleaned = cleanSubjectAndQualification(raw).subject.trim() || String(raw || '').trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (!seenLower.has(key)) {
      seenLower.add(key);
      deduped.push(cleaned);
    }
  }
  if (deduped.length <= 1) return deduped;

  const isCombinedScience = (s: string) => /\b(?:combined\s+science|double\s+science)\b/i.test(s);
  const isCoreScienceDiscipline = (s: string) => /^(?:biology|chemistry|physics|science|natural\s+sciences)$/i.test(s.trim());

  const combinedCandidates = deduped.filter(isCombinedScience);
  if (combinedCandidates.length > 0) {
    // Prefer specific Combined Science label (e.g. "Combined Science: Trilogy") over bare "Combined Science"
    const canonicalCombined = combinedCandidates
      .slice()
      .sort((a, b) => b.length - a.length)[0];
    const result: string[] = [];
    let addedCombined = false;
    for (const s of deduped) {
      if (isCombinedScience(s) || isCoreScienceDiscipline(s)) {
        if (!addedCombined) {
          result.push(canonicalCombined);
          addedCombined = true;
        }
      } else {
        result.push(s);
      }
    }
    return result;
  }

  // If bare "Science" appears alongside a single specific science (e.g. ["Science", "Biology"]), collapse "Science"
  const hasBareScience = deduped.some(s => /^science$/i.test(s));
  const specificSciences = deduped.filter(s => /^(?:biology|chemistry|physics)$/i.test(s));
  if (hasBareScience && specificSciences.length === 1) {
    return deduped.filter(s => !/^science$/i.test(s));
  }

  return deduped;
}

/**
 * Returns true if two subject names refer to the same or compatible subject
 * (including Combined Science <-> Biology/Chemistry/Physics aliases).
 */
export function areSubjectsCompatible(subjectA?: string | null, subjectB?: string | null): boolean {
  const a = cleanSubjectAndQualification(subjectA).subject.toLowerCase().trim();
  const b = cleanSubjectAndQualification(subjectB).subject.toLowerCase().trim();
  if (!a || !b) return true;
  if (a === b || a.includes(b) || b.includes(a)) return true;
  return collapseCompatibleSubjectAliases([a, b]).length === 1;
}

const VISUAL_DIAGRAM_MCQ_STEM_RE =
  /\b(?:as\s+shown|which\s+(?:of\s+the\s+following\s+)?(?:is\s+a\s+)?(?:correctly\s+drawn\s+)?(?:scaled\s+)?(?:vector\s+)?(?:diagram|graph|drawing|figure|sketch|arrow|circuit|wave|ray|line|box|picture|image|plot|curve|shape|symbol)|vector\s+diagram|ray\s+diagram|circuit\s+diagram|free[- ]body|velocity[- ]time|acceleration[- ]time|stress[- ]strain|force[- ]extension|point\s+[A-Z]\s+represent)\b/i;

/**
 * Detects single-part Generic-Mode MCQs (<= 2 marks) whose answer depends on inspecting a printed
 * visual diagram, graph, vector, circuit, or figure directly on the page image (e.g. bare A/B/C/D options).
 */
export function isGenericVisualDiagramMcq(params: {
  isGeneric?: boolean;
  totalMarks?: number;
  subQuestionCount?: number;
  questionText?: string;
  studentWorkText?: string;
  aiSegmentationResults?: Array<{ content?: string; line_id?: string; blockId?: string }>;
  rawOcrBlocks?: Array<{ text?: string; mathpixLatex?: string; latex?: string; content?: string }>;
}): boolean {
  if (params.isGeneric !== true) return false;
  const totalMarks = Number(params.totalMarks || 0);
  if (totalMarks <= 0 || totalMarks > 2) return false;
  if ((params.subQuestionCount ?? 0) > 0) return false;

  const workStr = String(params.studentWorkText || '');
  const segHasDrawing = Array.isArray(params.aiSegmentationResults) && params.aiSegmentationResults.some(r =>
    String(r?.content || '').includes('[DRAWING]') || /visual_drawing_/.test(String(r?.line_id || r?.blockId || ''))
  );
  if (segHasDrawing || workStr.includes('[DRAWING]') || /\bp\d+_visual_drawing_/.test(workStr)) {
    return true;
  }

  const qText = String(params.questionText || '');
  if (qText && VISUAL_DIAGRAM_MCQ_STEM_RE.test(qText)) {
    return true;
  }

  if (Array.isArray(params.rawOcrBlocks) && params.rawOcrBlocks.length > 0) {
    const bareLetters = new Set<string>();
    for (const b of params.rawOcrBlocks) {
      const txt = String(b?.text || b?.mathpixLatex || b?.latex || b?.content || '').trim();
      if (/^[A-D]$/.test(txt)) {
        bareLetters.add(txt);
      }
    }
    if (bareLetters.size >= 3) {
      return true;
    }
  }

  return false;
}

/**
 * Extracts a single unambiguous selected MCQ option letter (A-H) from cleaned student work text.
 * Ignores `[crossed out]` lines and returns null if none or multiple distinct letters are selected.
 */
export function extractStudentSelectedMcqLetter(studentWorkText?: string): string | null {
  const raw = String(studentWorkText || '').trim();
  if (!raw) return null;
  const selectedLetters = new Set<string>();
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    if (/\[crossed\s+out\]/i.test(line)) continue;
    const match = line.match(/\[selected\]\s*(?:option\s+)?([A-H])(?:\b|[:.)\s]|$)/i);
    if (match) {
      selectedLetters.add(match[1].toUpperCase());
    }
  }
  return selectedLetters.size === 1 ? Array.from(selectedLetters)[0] : null;
}

// Re-exported from TextNormalizationUtils (single source of truth).
// Previously `if (p === b) return p;` collapsed AQA-style "1.1", "2.2", "3.3"... into "1", "2", "3",
// which dropped those sub-questions from auto-persisted fullExamPapers.
export { combineQuestionAndPart };

// Common function to generate session titles for non-past-paper images
export function generateNonPastPaperTitle(extractedQuestionText: string | undefined, mode: 'Question' | 'Marking', subject?: string): string {
  // Use shared utility for consistent title generation
  return generateGenericTitleFromText(extractedQuestionText, mode, 48, { subject });
}

// Helper function to setup progress tracker for question mode
export function setupQuestionModeProgressTracker(onProgress?: (data: any) => void) {
  const progressTracker = createAutoProgressTracker(getStepsForMode('question'), (data) => {
    if (onProgress) onProgress(data);
  });

  // Register steps for auto-progress tracking
  progressTracker.registerStep('analyzing_image', {
    stepId: 'analyzing_image',
    stepName: 'Analyzing Image',
    stepDescription: 'Analyzing image structure and content...'
  });

  progressTracker.registerStep('classifying_image', {
    stepId: 'classifying_image',
    stepName: 'Classifying Image',
    stepDescription: 'Determining image type and mode...'
  });

  progressTracker.registerStep('processing_ocr', {
    stepId: 'processing_ocr',
    stepName: 'OCR Processing',
    stepDescription: 'Extracting text from image...'
  });

  progressTracker.registerStep('generating_response', {
    stepId: 'generating_response',
    stepName: 'Generating Response',
    stepDescription: 'Generating AI response...'
  });

  return progressTracker;
}

// Helper function to setup progress tracker for marking mode
export function setupMarkingModeProgressTracker(onProgress?: (data: any) => void) {
  const markingProgressTracker = createAutoProgressTracker(getStepsForMode('marking'), (data) => {
    if (onProgress) onProgress(data);
  });

  // Register marking mode steps
  markingProgressTracker.registerStep('analyzing_image', {
    stepId: 'analyzing_image',
    stepName: 'Analyzing Image',
    stepDescription: 'Analyzing image structure and content...'
  });

  markingProgressTracker.registerStep('classifying_image', {
    stepId: 'classifying_image',
    stepName: 'Classifying Image',
    stepDescription: 'Determining image type and mode...'
  });

  markingProgressTracker.registerStep('detecting_question', {
    stepId: 'detecting_question',
    stepName: 'Detecting Question',
    stepDescription: 'Identifying question structure...'
  });

  markingProgressTracker.registerStep('extracting_text', {
    stepId: 'extracting_text',
    stepName: 'Extracting Text',
    stepDescription: 'Extracting text and math expressions...'
  });

  markingProgressTracker.registerStep('generating_feedback', {
    stepId: 'generating_feedback',
    stepName: 'Generating Feedback',
    stepDescription: 'Creating marking instructions...'
  });

  markingProgressTracker.registerStep('creating_annotations', {
    stepId: 'creating_annotations',
    stepName: 'Creating Annotations',
    stepDescription: 'Generating visual annotations...'
  });

  markingProgressTracker.registerStep('generating_response', {
    stepId: 'generating_response',
    stepName: 'Generating Response',
    stepDescription: 'Generating final AI response...'
  });

  return markingProgressTracker;
}

// Helper function to perform question detection
export async function performQuestionDetection(extractedQuestionText: string | undefined) {
  const detectQuestion = async () => {
    return questionDetectionService.detectQuestion(extractedQuestionText || '');
  };
  const questionDetection = await detectQuestion();

  // Add marking scheme and question text to questionDetection
  if (questionDetection) {
    // Store only the questionMarks data in proper structure (matching test data)
    questionDetection.markingScheme = JSON.stringify(questionDetection.match?.markingScheme?.questionMarks || {});
    questionDetection.questionText = extractedQuestionText || '';
  }

  return questionDetection;
}

import { resolveModelTier } from '../../config/aiModels.js';

// Helper function to log performance summary
export function logPerformanceSummary(stepTimings: { [key: string]: { start: number; duration?: number; subSteps?: { [key: string]: number } } }, totalProcessingTime: number, actualModel: string, mode: string) {
  const totalTime = totalProcessingTime / 1000;

  // Display name mapping for cleaner output
  const displayNameMap: { [key: string]: string } = {
    'classification': 'classification',
    'image_classification': 'classification', // Legacy support
    'drawing_classification': 'drawing_classification',
    'ocr_processing': 'ocr_processing',
    'question_detection': 'question_detection',
    'segmentation': 'segmentation',
    'marking': 'marking',
    'ai_marking': 'marking',
    'output_generation': 'output_generation',
    'image_annotation': 'image_annotation',
    'preprocessing': 'preprocessing',
    'input_validation': 'input_validation',
    'database_persistence': 'database_persistence',
    'pdf_conversion': 'pdf_conversion',
    'performance_summary': 'performance_summary'
  };

  console.log('\n=== PERFORMANCE SUMMARY ===');
  console.log(`Total Processing Time: ${totalTime.toFixed(1)}s`);
  console.log(`Model Used: ${resolveModelTier(actualModel)}`);
  console.log('----------------------------');

  // Calculate step percentages
  const stepEntries = Object.entries(stepTimings).filter(([_, timing]) => timing.duration);
  if (stepEntries.length > 0) {
    stepEntries
      .sort((a, b) => a[1].start - b[1].start)
      .forEach(([stepName, timing]) => {
        const duration = (timing.duration || 0) / 1000;
        const percentage = ((timing.duration || 0) / totalProcessingTime * 100).toFixed(0);
        // Use display name if available, otherwise use original step name
        const displayName = displayNameMap[stepName] || stepName;
        const paddedStepName = displayName.padEnd(35); // Fixed 35-character width
        console.log(`${paddedStepName} ${duration.toFixed(1)}s (${percentage}%)`);
      });
  }

  console.log('============================\n');
}

// Helper function to log annotation summary table
export function logAnnotationSummary(allQuestionResults: QuestionResult[], markingTasks: any[]) {
  // ========================== ANNOTATION SUMMARY ==========================
  console.log('\n📊 [ANNOTATION SUMMARY]');
  console.log('-----------------------------------------------------------------------------------------');
  console.log('| Q#       | Score | Marks Awarded           | Match Status (AI -> Final)             |');
  console.log('|----------|-------|-------------------------|----------------------------------------|');

  const sortedResults = allQuestionResults;

  // Helper to calc stats for a list of annotations
  const calcStats = (list: any[]) => {
    let m = 0, v = 0, u = 0, s = 0;
    let ai_m = 0; // AI Raw Matches

    list.forEach((a: any) => {
      // Logic mirrored from MarkingExecutor match statuses
      if (a.ocr_match_status === 'VISUAL') v++;
      else if (a.ocr_match_status === 'UNMATCHED') u++;
      else if (a.isSplitBlock === true || (a.hasLineData === false && a.bbox && a.bbox.length === 4)) s++;
      else if (a.bbox && a.bbox.length === 4 && a.bbox[0] > 1) m++;
      else m++; // Default to match if it has reliable bbox

      // Count AI Raw Matches (if available)
      if ((a as any).ai_raw_status === 'MATCHED') ai_m++;
    });
    return { m, v, u, s, ai_m };
  };

  const getStatusStr = (stats: any, total: number) => {
    return `AI:${stats.ai_m}/${total} → M:${stats.m} S:${stats.s} V:${stats.v} U:${stats.u}`;
  };

  sortedResults.forEach(result => {
    // 1. Prepare Main Row Data
    const qNum = String(result.questionNumber).padEnd(8);
    const coloredQNum = `\x1b[32m${qNum}\x1b[0m`;

    let scoreStr = '-';
    // const s = result.score;
    const scoreObj = (result as any).studentScore || result.score;
    if (scoreObj) {
      if (typeof scoreObj.awardedMarks === 'number' && typeof scoreObj.totalMarks === 'number') {
        scoreStr = `${scoreObj.awardedMarks}/${scoreObj.totalMarks}`;
      } else if (scoreObj.scoreText) {
        scoreStr = scoreObj.scoreText;
      }
    }
    const paddedScore = scoreStr.padEnd(5);

    // Get main annotations
    const questionAnns = result.annotations || [];
    const mainMarks = questionAnns.map(a => a.text).filter(t => t).join(', ');

    // Calculate Main Status
    const stats = calcStats(questionAnns);
    const statusStr = getStatusStr(stats, questionAnns.length);

    console.log(`| ${coloredQNum} | ${paddedScore} | ${mainMarks.padEnd(23)} | ${statusStr.padEnd(38)} |`);

    // 2. Prepare Sub-Question Rows
    // Group annotations by sub-question label
    const subs = new Map<string, string[]>();
    const subAnnsMap = new Map<string, any[]>();

    questionAnns.forEach(a => {
      if (a.subQuestion) {
        const rawSub = String(a.subQuestion).trim().replace(/^0+(?=\d)/, '');
        const qNumStr = String(result.questionNumber).trim().replace(/^0+(?=\d)/, '');
        let label = (rawSub === qNumStr || rawSub.toLowerCase() === 'main' || !rawSub)
          ? 'Main'
          : combineQuestionAndPart(qNumStr, rawSub);

        if (!subs.has(label)) {
          subs.set(label, []);
          subAnnsMap.set(label, []);
        }
        subs.get(label)!.push(a.text);
        subAnnsMap.get(label)!.push(a);
      }
    });

    if (subs.size > 0) {
      const sortedKeys = Array.from(subs.keys()).sort((a, b) => getQuestionSortValue(a) - getQuestionSortValue(b));
      sortedKeys.forEach(key => {
        if (key === 'Main') return;

        // Indented Label: "  1.1" or "  1a"
        // Q# Col Width is 10 (8 char + padding). 
        // We want "|   1.1    |" to align.
        const indentLabel = `  ${key}`.padEnd(8);
        const coloredLabel = `\x1b[90m${indentLabel}\x1b[0m`; // Gray for sub-questions

        const subMarks = subs.get(key)!.join(', ');

        // Calc total from scheme (prefer explicit subQuestionMaxScores before falling back to summing scheme.marks)
        let subTotal = 0;
        const scheme = (result as any).markingScheme || (markingTasks.find(t => String(t.questionNumber) === String(result.questionNumber))?.markingScheme);
        if (scheme) {
          const normKey = ZoneUtils.normalizeLabel(key).replace(/^0+(?=\d)/, '');
          const subMaxScores = scheme.subQuestionMaxScores || scheme.questionMarks?.subQuestionMaxScores;
          if (subMaxScores && typeof subMaxScores === 'object') {
            for (const [mk, mv] of Object.entries(subMaxScores)) {
              const mNorm = ZoneUtils.normalizeLabel(mk).replace(/^0+(?=\d)/, '');
              if ((mNorm === normKey || mNorm === `${result.questionNumber}${normKey}`) && Number(mv) > 0) {
                subTotal = Number(mv);
                break;
              }
            }
          }
          if (subTotal <= 0) {
            let allMarks: any[] = [];
            if (Array.isArray(scheme)) allMarks = scheme;
            else if (scheme.marks) allMarks = scheme.marks;
            else if (scheme.questionMarks?.marks) allMarks = scheme.questionMarks.marks;

            const subSchemeMarks = allMarks.filter((m: any) => {
              const mSub = ZoneUtils.normalizeLabel(m.subQuestion || "").replace(/^0+(?=\d)/, '');
              return mSub === normKey || mSub === `${result.questionNumber}${normKey}`;
            });
            subTotal = subSchemeMarks.reduce((acc: number, m: any) => acc + (m.mark ? parseInt(m.mark.match(/(\d+)$/)?.[1] || '1') : 1), 0);
          }
        }

        // Calc awarded (prefer composite LoR subQuestionRubrics score, else count annotation mark strings)
        const normKeyForRubric = ZoneUtils.normalizeLabel(key).replace(/^0+(?=\d)/, '');
        const subRubrics = (result as any).subQuestionRubrics || (result as any).subRubrics;
        let matchedRubric: any = null;
        if (subRubrics && typeof subRubrics === 'object') {
          if (subRubrics[key]) {
            matchedRubric = subRubrics[key];
          } else {
            for (const [rk, rv] of Object.entries(subRubrics)) {
              const rNorm = ZoneUtils.normalizeLabel(rk).replace(/^0+(?=\d)/, '');
              if (rNorm === normKeyForRubric || rNorm === `${result.questionNumber}${normKeyForRubric}`) {
                matchedRubric = rv;
                break;
              }
            }
          }
        }
        let subAwarded: number;
        if (matchedRubric && typeof matchedRubric.awardedMarks === 'number') {
          const spagAw = matchedRubric.spag && typeof matchedRubric.spag.awardedMarks === 'number'
            ? Math.max(0, matchedRubric.spag.awardedMarks)
            : 0;
          const spagMax = matchedRubric.spag && typeof matchedRubric.spag.maxMarks === 'number'
            ? Math.max(0, matchedRubric.spag.maxMarks)
            : 0;
          subAwarded = matchedRubric.awardedMarks + spagAw;
          if (spagMax > 0 && subTotal > 0 && typeof matchedRubric.maxMarks === 'number' && subTotal === matchedRubric.maxMarks) {
            subTotal = subTotal + spagMax;
          } else if (subTotal <= 0 && typeof matchedRubric.maxMarks === 'number' && matchedRubric.maxMarks > 0) {
            subTotal = matchedRubric.maxMarks + spagMax;
          }
        } else {
          subAwarded = countAwardedMarksFromAnnotationTexts(subs.get(key)!, subTotal > 0 ? subTotal : undefined);
        }
        const subScoreStr = subTotal > 0 ? `${subAwarded}/${subTotal}` : `${subAwarded}`;

        // Calculate Sub Status
        const subStats = calcStats(subAnnsMap.get(key) || []);
        const subTotalCount = (subAnnsMap.get(key) || []).length;
        const subStatusStr = getStatusStr(subStats, subTotalCount);

        console.log(`| ${coloredLabel} | ${subScoreStr.padEnd(5)} | ${subMarks.padEnd(23)} | ${subStatusStr.padEnd(38)} |`);
      });
    }
    console.log('|----------|-------|-------------------------|----------------------------------------|');
  });
}


// Helper function to generate session title (3-tier hierarchy: DB/BYOMS match -> Pre-Inspect/Pre-Flight meta -> Generic)
export function generateSessionTitle(questionDetection: any, extractedQuestionText: string, mode: 'Question' | 'Marking'): string {
  if (questionDetection?.match) {
    const { board, examSeries, tier, subject, qualification, paperCode, paperNumber } = questionDetection.match;

    const isMeaningful = (v: any) => Boolean(v && !/^(n\/a|unknown|none|general|generic question)$/i.test(String(v).trim()));
    const hasIdentityMeta =
      Boolean(questionDetection.found) ||
      isMeaningful(board) ||
      isMeaningful(paperCode) ||
      isMeaningful(examSeries) ||
      isMeaningful(paperNumber);

    if (hasIdentityMeta) {
      const boardPart = isMeaningful(board) ? getShortExamBoard(board) : '';
      const subjectPart = isMeaningful(subject || qualification) ? getShortSubjectName(subject || qualification || '') : '';
      const codePart = isMeaningful(paperCode) ? sanitizePaperCodeForTitle(paperCode) : '';
      const paperNumPart = !codePart && isMeaningful(paperNumber) ? String(paperNumber).trim() : '';
      const seriesPart = isMeaningful(examSeries) ? String(examSeries).trim() : '';
      const tierPart = isMeaningful(tier) ? String(tier).trim() : '';

      let primary = [boardPart, subjectPart, codePart || paperNumPart].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
      if (!primary && (seriesPart || tierPart)) {
        primary = 'Past Paper';
      }
      const secondary = [seriesPart, tierPart].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();

      if (primary && secondary) return `${primary} · ${secondary}`;
      if (primary) return primary;
    }
  }
  const detectedSubject = questionDetection?.match?.subject
    ? getShortSubjectName(questionDetection.match.subject)
    : undefined;
  return generateNonPastPaperTitle(extractedQuestionText, mode, detectedSubject);
}

/**
 * SANITIZE AI ID
 * Purpose: Cleans up "hallucinated" formatting from the AI.
 * * Scenarios handled:
 * 1. "p0_q12_line_1"       -> "p0_q12_line_1" (Perfect)
 * 2. "p 0 _ q 12 _ line_1" -> "p0_q12_line_1" (Space hallucination)
 * 3. "line_1"              -> "line_1" (Legacy fallback, though discouraged)
 */
export function sanitizeAiLineId(rawId: string | undefined): string | null {
  if (!rawId || typeof rawId !== 'string') return null;

  // 1. Strip all whitespace (tabs, spaces, newlines)
  const cleanId = rawId.replace(/\s+/g, '');

  // 2. Validation Regex
  // Matches: 
  // - p{digits}_q{digits/chars}_line_{digits}  (Standard Structured)
  // - p{digits}_ocr_{digits}                   (Standard Rescue)
  // - block_{digits}_{digits}                  (Legacy/Instruction blocks)
  const validPattern = /^(p\d+_q[\w]+_line_\d+|p\d+_ocr_\d+|block_\d+_\d+|line_\d+)$/;

  if (validPattern.test(cleanId)) {
    return cleanId;
  }

  // 3. Fallback: If AI returns just "line_1" but we needed "p0_q12_line_1",
  // we cannot auto-guess the prefix here safely. 
  // Better to return the clean ID and let the lookup fail (UNMATCHED) 
  // than to guess wrong and violate "Instruction Blindness".

  return cleanId;
}

// Helper function to get suggested follow-ups
export async function getSuggestedFollowUps() {
  const { DEFAULT_SUGGESTED_FOLLOW_UP_SUGGESTIONS } = await import('../../config/suggestedFollowUpConfig.js');
  return DEFAULT_SUGGESTED_FOLLOW_UP_SUGGESTIONS;
}

// Helper function to setup progress tracker with common callback
export function setupProgressTrackerWithCallback(mode: 'question' | 'marking', onProgress?: (data: any) => void) {
  const setupFunction = mode === 'question' ? setupQuestionModeProgressTracker : setupMarkingModeProgressTracker;
  return setupFunction((data) => {
    if (onProgress) onProgress(data);
  });
}

// Helper function to log common steps (Image Analysis and Image Classification)
export function logCommonSteps(logStep: (stepName: string, modelInfo: string) => () => void, actualModel: string) {
  const logStep1Complete = logStep('Image Analysis', 'google-vision');
  logStep1Complete();

  const logStep2Complete = logStep('Image Classification', actualModel);
  logStep2Complete();
}

// Helper function to build response object for both question and marking modes
export function buildMarkingResponse({
  mode,
  imageData,
  classification,
  questionDetection,
  actualModel,
  totalProcessingTime,
  totalLLMTokens,
  totalMathpixCalls,
  finalProgressData,
  suggestedFollowUps,
  // Question mode specific
  aiResponse,
  // Marking mode specific
  processedImage,
  markingInstructions,
  annotationResult
}: {
  mode: 'Question' | 'Marking';
  imageData: string;
  classification: any;
  questionDetection: any;
  actualModel: string;
  totalProcessingTime: number;
  totalLLMTokens: number;
  totalMathpixCalls: number;
  finalProgressData: any;
  suggestedFollowUps: any;
  // Question mode specific
  aiResponse?: any;
  // Marking mode specific
  processedImage?: any;
  markingInstructions?: any;
  annotationResult?: any;
}): any {
  const isPastPaper = questionDetection?.found || false;
  const isQuestionMode = mode === 'Question';

  // Add marking scheme and question text to questionDetection
  if (questionDetection) {
    questionDetection.markingScheme = JSON.stringify(questionDetection.match?.markingScheme?.questionMarks || {});
    questionDetection.questionText = classification.extractedQuestionText || '';
  }

  // Build base response object
  const baseResponse = {
    success: true,
    category: isQuestionMode ? "questionOnly" : "questionAnswer",
    isPastPaper: isPastPaper,
    mode: mode,
    processingTime: totalProcessingTime,
    progressData: finalProgressData,
    sessionTitle: generateSessionTitle(
      questionDetection,
      isQuestionMode ? classification.extractedQuestionText || '' : processedImage?.ocrText || '',
      mode
    ),
    classification: classification,
    questionDetection: questionDetection,
    suggestedFollowUps: suggestedFollowUps,
    processingStats: {
      processingTimeMs: totalProcessingTime,
      imageSize: imageData.length,
      llmTokens: totalLLMTokens,
      modelUsed: actualModel,
      apiUsed: `https://generativelanguage.googleapis.com/v1beta/models/${actualModel}:generateContent`
    },
    apiUsed: `https://generativelanguage.googleapis.com/v1beta/models/${actualModel}:generateContent`
  };

  // Add mode-specific fields
  if (isQuestionMode) {
    return {
      ...baseResponse,
      extractedText: 'Question detected - ready for analysis',
      message: aiResponse?.response || '', // AI response for question mode
      aiResponse: aiResponse?.response || '', // AI response for question mode
      ocrCleanedText: '', // No OCR processing in question mode
      confidence: 0, // No OCR confidence in question mode
      processingStats: {
        ...baseResponse.processingStats,
        confidence: 0, // No OCR confidence in question mode
        mathpixCalls: 0, // No Mathpix calls in question mode
        annotations: 0
      }
    };
  } else {
    return {
      ...baseResponse,
      extractedText: processedImage?.ocrText || '',
      mathBlocks: processedImage?.boundingBoxes || [],
      markingInstructions: markingInstructions,
      annotatedImage: annotationResult?.annotatedImage || '',
      message: 'Marking completed - see suggested follow-ups below',
      ocrCleanedText: processedImage?.ocrText || '',
      confidence: processedImage?.confidence || 0,
      studentScore: markingInstructions?.studentScore,
      processingStats: {
        ...baseResponse.processingStats,
        confidence: processedImage?.confidence || 0,
        mathpixCalls: totalMathpixCalls,
        annotations: processedImage?.boundingBoxes?.length || 0
      }
    };
  }
}


/**
 * Extract questions from AI classification result
 * 
 * DESIGN: Support 1...N questions in classification response
 * - Classification AI extracts question text (no question numbers needed)
 * - Question Detection finds exam paper and marking schemes from database records
 * - Database records contain the actual question numbers (Q13, Q14, etc.)
 * - Classification returns array of questions with text only, NO numbers
 */
export function extractQuestionsFromClassification(
  classification: any,
  fileName?: string,
  options?: { skipParentContainers?: boolean }
): Array<{ text: string; questionNumber?: string | null; sourceImageIndex?: number; parentText?: string; studentWork?: string }> {
  const extractedQuestions: Array<{ text: string; questionNumber?: string | null; sourceImageIndex?: number; parentText?: string; studentWork?: string }> = [];
  const skipParentContainers = Boolean(options?.skipParentContainers);

  const recurse = (q: any, parentNum?: string, parentText?: string, rootSourceIdx?: number) => {
    // 🛑 THE FIX: Use safe combiner for the local variable
    const currentNum = q.questionNumber !== undefined
      ? (q.questionNumber || null)
      : (parentNum ? combineQuestionAndPart(parentNum, q.part || '') : null);

    const sourceImageIndex = q.sourceImageIndex !== undefined ? q.sourceImageIndex : rootSourceIdx;

    const hasStudentWork = q.studentWork || (q.studentWorkLines && q.studentWorkLines.length > 0) || q.hasStudentDrawing;
    const hasSubQuestions = Array.isArray(q.subQuestions) && q.subQuestions.length > 0;
    const hasOwnPrintedMarks = /\[\s*\d+\s*marks?\s*\]|\(\s*\d+\s*marks?\s*\)/i.test(String(q.text || ''));
    const isParentContainerOnly = skipParentContainers && hasSubQuestions && !hasStudentWork && !hasOwnPrintedMarks;

    // Push if it has text, work, or is a mapped unattempted question stub (e.g. blank trailing exam page)
    // Skip pure parent section headers/stems (e.g., "Q1: Buddhism: Beliefs") in Question Mode when subQuestions exist
    if (!isParentContainerOnly && (q.text || hasStudentWork || (q.isUnattempted && currentNum))) {
      extractedQuestions.push({
        questionNumber: currentNum,
        text: q.text || '',
        sourceImageIndex,
        parentText: parentText || q.parentText,
        studentWork: q.studentWork || (q.studentWorkLines ? q.studentWorkLines.map((l: any) => l.text).join(' ') : '')
      });
    }

    // Recurse into sub-questions
    if (hasSubQuestions) {
      q.subQuestions.forEach((sub: any) => {
        recurse(sub, currentNum, q.text || parentText, sourceImageIndex);
      });
    }
  };

  // Handle hierarchical questions array structure
  if (classification?.questions && Array.isArray(classification.questions)) {
    classification.questions.forEach((q: any) => recurse(q, undefined, undefined, q.sourceImageIndex));
    return extractedQuestions;
  }

  // Fallback: Handle old extractedQuestionText structure
  if (classification?.extractedQuestionText) {
    return [{ text: classification.extractedQuestionText }];
  }

  return [];
}
/**
 * Extracts a canonical base question key across worldwide exam numbering formats:
 *  - Standalone / letter / nested Roman: "3" -> "3", "3ai" -> "3", "12(b)(ii)" -> "12", "Q1c" -> "1", "01d" -> "1"
 *  - Decimal (AQA / IB): "04.1" -> "4", "4.5.1" -> "4"
 *  - Section-prefixed: "A1a" -> "a1", "Section A Q1" -> "a1"
 */
export function extractCanonicalBaseKey(rawQuestionNumber: string | null | undefined): string {
  const nk = normQuestionKey(rawQuestionNumber);
  if (!nk) return '';
  const digitMatch = nk.match(/^(\d+)/);
  if (digitMatch) return digitMatch[1];
  // Handle "Section A Q1" -> normQuestionKey produces "aq1"
  const sectionQMatch = nk.match(/^([a-z])q(?:uestion)?(\d+)/i);
  if (sectionQMatch) return `${sectionQMatch[1].toLowerCase()}${sectionQMatch[2].replace(/^0+(?=\d)/, '')}`;
  const sectionMatch = nk.match(/^([a-z]\d+)/i);
  if (sectionMatch) return sectionMatch[1].toLowerCase();
  return nk;
}

/**
 * Finds all entries in a marking scheme `questions` / `allQuestions` map that belong to
 * `questionNumber` (by canonical base key), preventing digit-boundary collisions ("1" never
 * matches "10"/"11"/"12", "A1" never matches "A10" or "B1") while supporting letter+Roman
 * ("3ai", "3aii", "3aiii", "3aiv", "3b"), decimals ("4.1", "4.5.1"), "Q"-prefixes, leading
 * zeros, and section prefixes. Sorted in canonical exam order.
 */
export function findMatchingSchemeEntriesForQuestion(
  allQuestions: Record<string, any>,
  questionNumber: string
): Array<{ key: string; suffix: string; val: any }> {
  if (!allQuestions || typeof allQuestions !== 'object') return [];
  const normTarget = normQuestionKey(questionNumber);
  const baseTarget = extractCanonicalBaseKey(questionNumber);
  if (!normTarget && !baseTarget) return [];

  const matched: Array<{ key: string; suffix: string; val: any }> = [];
  for (const [k, v] of Object.entries(allQuestions)) {
    const nk = normQuestionKey(k);
    if (!nk) continue;
    let isMatch = false;
    let suffix = '';
    if (nk === normTarget || (baseTarget && nk === baseTarget)) {
      isMatch = true;
      suffix = baseTarget && nk.startsWith(baseTarget) ? nk.slice(baseTarget.length).replace(/^[.\-_]+/, '') : '';
    } else if (baseTarget && nk.startsWith(baseTarget)) {
      const rawSuffix = nk.slice(baseTarget.length);
      if (rawSuffix.length > 0 && !/^\d/.test(rawSuffix)) {
        isMatch = true;
        suffix = rawSuffix.replace(/^[.\-_]+/, '');
      }
    }
    if (isMatch) {
      matched.push({ key: k, suffix, val: v });
    }
  }

  matched.sort((a, b) => compareCanonicalQuestionKeys(a.key, b.key));
  return matched;
}

/**
 * Aggregates matched sub-question marking scheme entries into a single parent scheme object
 * while preserving per-part Level-of-Response (LoR) metadata (levels, indicativeContent,
 * indicativeStandard, aoContentBullets, guidance, scoringType, SPaG/content mark splits).
 */
export function aggregateSubQuestionMarkingSchemes(
  matchedEntries: Array<{ key: string; suffix: string; val: any }>
): any {
  const answerParts: string[] = [];
  const marks: any[] = [];
  const subQuestionMetadata: Record<string, any> = {};

  const normalizeNonEmptyGuidance = (raw: any): string | string[] | undefined => {
    if (Array.isArray(raw)) {
      const cleaned = raw
        .map((g) => (typeof g === 'string' ? g.trim() : g))
        .filter((g) => g !== null && g !== undefined && String(g).trim() !== '');
      return cleaned.length > 0 ? cleaned : undefined;
    }
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      return trimmed ? trimmed : undefined;
    }
    return undefined;
  };

  const hasNonEmptyValue = (v: any): boolean => {
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === 'string') return v.trim().length > 0;
    return v !== null && v !== undefined;
  };

  for (const e of matchedEntries) {
    const val = e.val || {};
    const part = e.suffix || e.key;
    const ans = String(val.answer ?? val.question_answer ?? '').trim();
    if (ans) {
      answerParts.push(`(${part}) ${ans}`);
    }

    const entryMarks = Array.isArray(val.marks)
      ? val.marks
      : Array.isArray(val.question_marks)
        ? val.question_marks
        : [];
    for (const m of entryMarks) {
      marks.push({
        ...m,
        question_part: part,
      });
    }

    const levels = val.levels ?? val.levelDescriptors ?? val.level_descriptors ?? val.rubric?.levels;
    const indicativeContent = val.indicativeContent ?? val.indicative_content;
    const indicativeStandard = val.indicativeStandard ?? val.indicative_standard ?? val.exemplars;
    const aoContentBullets = val.aoContentBullets ?? val.contentBullets;
    const guidance = normalizeNonEmptyGuidance(
      val.guidance ?? val.additional_guidance ?? val.generalMarkingGuidance
    );
    const scoringType = val.scoringType ?? val.paradigm;
    const spagMaxMarks = Number(val.spagMaxMarks);
    const contentMaxMarks = Number(val.contentMaxMarks);

    const meta: Record<string, any> = {};
    if (hasNonEmptyValue(levels)) meta.levels = levels;
    if (hasNonEmptyValue(indicativeContent)) meta.indicativeContent = indicativeContent;
    if (hasNonEmptyValue(indicativeStandard)) meta.indicativeStandard = indicativeStandard;
    if (hasNonEmptyValue(aoContentBullets)) meta.aoContentBullets = aoContentBullets;
    if (guidance !== undefined) meta.guidance = guidance;
    if (scoringType) meta.scoringType = scoringType;
    if (Number.isFinite(spagMaxMarks) && spagMaxMarks > 0) meta.spagMaxMarks = spagMaxMarks;
    if (Number.isFinite(contentMaxMarks) && contentMaxMarks > 0) meta.contentMaxMarks = contentMaxMarks;

    if (
      meta.levels !== undefined ||
      meta.indicativeContent !== undefined ||
      meta.indicativeStandard !== undefined ||
      meta.aoContentBullets !== undefined ||
      meta.guidance !== undefined ||
      meta.spagMaxMarks !== undefined
    ) {
      subQuestionMetadata[part] = meta;
    }
  }

  const aggregated: Record<string, any> = {
    answer: answerParts.join('; '),
    marks,
  };

  if (Object.keys(subQuestionMetadata).length > 0) {
    aggregated.subQuestionMetadata = subQuestionMetadata;
  }

  return aggregated;
}

/**
 * This ensures stored data matches what we send to AI
  */
export function convertMarkingSchemeToPlainText(
  markingScheme: any,
  questionNumber: string,
  subQuestionNumbers?: string[],
  subQuestionAnswers?: string[]
): string {
  if (!markingScheme) {
    return '';
  }

  try {
    // Extract marks array from various possible structures
    let marksArray: any[] = [];
    let questionLevelAnswer: string | undefined = undefined;

    // Handle different marking scheme structures
    if (markingScheme.questionMarks) {
      const questionMarks = markingScheme.questionMarks;
      if (Array.isArray(questionMarks.marks)) {
        marksArray = questionMarks.marks;
      } else if (Array.isArray(questionMarks)) {
        marksArray = questionMarks;
      }
      questionLevelAnswer = questionMarks.answer || markingScheme.answer;
    } else if (Array.isArray(markingScheme.marks)) {
      marksArray = markingScheme.marks;
      questionLevelAnswer = markingScheme.answer;
    } else if (Array.isArray(markingScheme)) {
      marksArray = markingScheme;
    }

    // Support custom-uploaded / DB allQuestions map (e.g. SQA / Edexcel / CIE / AQA / IB parsed mark schemes)
    if (marksArray.length === 0 && markingScheme.allQuestions && typeof markingScheme.allQuestions === 'object') {
      const allQ = markingScheme.allQuestions as Record<string, any>;
      const matchedEntries = findMatchingSchemeEntriesForQuestion(allQ, questionNumber);

      if (matchedEntries.length > 0) {
        const lines: string[] = [];
        for (const { key, val } of matchedEntries) {
          if (!val || typeof val !== 'object') continue;
          const header = matchedEntries.length > 1 ? `Part ${key}:` : '';
          if (header) lines.push(header);

          const entryMarks = Array.isArray(val.marks)
            ? val.marks
            : Array.isArray(val.question_marks)
              ? val.question_marks
              : [];
          if (entryMarks.length > 0) {
            for (const m of entryMarks) {
              if (typeof m === 'string') {
                lines.push(`- ${m}`);
              } else if (m && typeof m === 'object') {
                const code = m.mark || m.code || '';
                const text = [m.answer, m.comments, m.comment, m.description, m.guidance, m.criteria].filter(Boolean).join(' — ');
                lines.push(`- ${code ? `[${code}] ` : ''}${text || JSON.stringify(m)}`);
              }
            }
          }
          const ansText = String(val.answer ?? val.question_answer ?? '').trim();
          if (ansText) {
            lines.push(`Expected Answer: ${ansText}`);
          }
          if (typeof val.expected_response === 'string' && val.expected_response.trim()) {
            lines.push(`Expected Response: ${val.expected_response.trim()}`);
          }
          if (Array.isArray(val.possible_answers) && val.possible_answers.length > 0) {
            lines.push(`Possible Answers:\n${val.possible_answers.map((a: any) => `- ${typeof a === 'string' ? a : JSON.stringify(a)}`).join('\n')}`);
          }
          const icArr = Array.isArray(val.indicative_content)
            ? val.indicative_content
            : Array.isArray(val.indicativeContent)
              ? val.indicativeContent
              : [];
          if (icArr.length > 0) {
            lines.push(`Indicative Content:\n${icArr.map((a: any) => `- ${typeof a === 'string' ? a : JSON.stringify(a)}`).join('\n')}`);
          }
          const guidRaw = val.guidance ?? val.additional_guidance;
          if (typeof guidRaw === 'string' && guidRaw.trim()) {
            lines.push(`Guidance: ${guidRaw.trim()}`);
          } else if (Array.isArray(guidRaw) && guidRaw.length > 0) {
            lines.push(`Guidance:\n${guidRaw.map((g: any) => `- ${typeof g === 'string' ? g : JSON.stringify(g)}`).join('\n')}`);
          }
          if (typeof val.notes === 'string' && val.notes.trim()) {
            lines.push(`Notes: ${val.notes.trim()}`);
          }
          if (Array.isArray(val.notes) && val.notes.length > 0) {
            lines.push(`Notes:\n${val.notes.map((n: any) => `- ${typeof n === 'string' ? n : JSON.stringify(n)}`).join('\n')}`);
          }
          const levelsArr = Array.isArray(val.level_descriptors)
            ? val.level_descriptors
            : Array.isArray(val.levels)
              ? val.levels
              : [];
          if (levelsArr.length > 0) {
            lines.push(`Level Descriptors:\n${levelsArr.map((l: any) => `- ${typeof l === 'string' ? l : JSON.stringify(l)}`).join('\n')}`);
          }
          if (lines.length === (header ? 1 : 0)) {
            // Fallback: serialize remaining non-empty fields on the question scheme object
            const fallbackSummary = Object.entries(val)
              .filter(([fk, fv]) => !['totalMarks', 'maxMarks', 'marks', 'question_marks', 'questionNumber'].includes(fk) && fv !== null && fv !== undefined && fv !== '')
              .map(([fk, fv]) => `${fk}: ${typeof fv === 'string' ? fv : JSON.stringify(fv)}`)
              .join('\n');
            if (fallbackSummary) lines.push(fallbackSummary);
          }
        }
        const combined = lines.join('\n').trim();
        if (combined) return combined;
      }
    }

    // If no marks found, return empty string
    if (marksArray.length === 0) {
      return '';
    }

    // Create JSON structure that formatMarkingSchemeAsBullets expects
    const schemeData: any = { marks: marksArray };
    if (questionLevelAnswer) {
      schemeData.questionLevelAnswer = questionLevelAnswer;
    }

    // Include sub-question marks mapping if available (for grouped sub-questions)
    if (markingScheme.questionMarks?.subQuestionMarks && typeof markingScheme.questionMarks.subQuestionMarks === 'object') {
      schemeData.subQuestionMarks = markingScheme.questionMarks.subQuestionMarks;
    }

    // Convert to JSON string, then to plain text bullets (same format as sent to AI)
    const schemeJson = JSON.stringify(schemeData, null, 2);
    return formatMarkingSchemeAsBullets(schemeJson, subQuestionNumbers, subQuestionAnswers);
  } catch (error) {
    console.error(`[MARKING SCHEME] Failed to convert marking scheme to plain text for Q${questionNumber}:`, error);
    return '';
  }
}

/**
 * Format grouped student work with sub-question labels
 */
export function formatGroupedStudentWork(
  mainStudentWork: string | null,
  subQuestions: Array<{ part: string; studentWork: string; text?: string }>,
  customLineIds?: string[] // NEW: Optional pre-defined IDs
): string {
  const parts: string[] = [];
  let globalLineIndex = 1;

  // Add main question student work if exists
  if (mainStudentWork && mainStudentWork !== 'null' && mainStudentWork.trim() !== '') {
    const lines = mainStudentWork.trim().split('\n');
    const numberedLines = lines.map((line) => {
      const lineId = customLineIds ? customLineIds[globalLineIndex - 1] : `line_${globalLineIndex}`;
      globalLineIndex++;
      const label = lineId.includes('line_') ? lineId.replace('line_', 'Line ') : lineId;
      return `[${label}] ${line} (ID: ${lineId})`;
    }).join('\n');
    parts.push(`[MAIN QUESTION STUDENT WORK]\n${numberedLines}`);
  }

  // Add each sub-question with clear label
  subQuestions.forEach((subQ) => {
    if (subQ.studentWork && subQ.studentWork !== 'null' && subQ.studentWork.trim() !== '') {
      const subQLabel = `[SUB-QUESTION ${subQ.part.toUpperCase()} STUDENT WORK]`;
      const lines = subQ.studentWork.trim().split('\n');
      const numberedLines = lines.map((line) => {
        const lineId = (customLineIds && customLineIds[globalLineIndex - 1]) ? customLineIds[globalLineIndex - 1] : `line_${globalLineIndex}`;
        globalLineIndex++;
        const label = lineId.includes('line_') ? lineId.replace('line_', 'Line ') : lineId;
        return `[${label}] ${line} (ID: ${lineId})`;
      }).join('\n');
      parts.push(`${subQLabel}\n${numberedLines}`);
    }
  });

  return parts.join('\n\n');
}

/**
 * Convert question numbers to sortable numeric values for page sorting
 * Handles complex nesting: "3" → 3.0, "3a" → 3.01, "3ai" → 3.0101, "3aii" → 3.0102, "12bii" → 12.0202
 */
export function getQuestionSortValue(questionNumber: string | number | null | undefined): number {
  if (!questionNumber) return Infinity;

  const str = String(questionNumber).trim().toLowerCase();
  const paperMatch = str.match(/^[ps](\d+)[·.\-]\s*q?/i);
  const paperOffset = paperMatch ? (parseInt(paperMatch[1], 10) - 1) * 1000 : 0;
  const cleanQStr = paperMatch ? str.slice(paperMatch[0].length).trim() : str;

  // 🛑 THE FIX: Parse major.minor separately so "1.10" (1.010) sorts AFTER "1.2" (1.002) and "1.9" (1.009)
  const baseMatch = cleanQStr.match(/(\d+)(?:\.(\d+))?/);
  if (!baseMatch) return Infinity;
  const major = parseInt(baseMatch[1], 10);
  const minor = baseMatch[2] !== undefined ? parseInt(baseMatch[2], 10) : null;

  let remaining = cleanQStr.substring(baseMatch.index! + baseMatch[0].length).replace(/[\(\)\[\]]/g, '').trim();
  let weight = major + (minor !== null ? minor * 0.001 : 0);

  // 🛡️ [GENERIC OFFSET]: Pure numbers (e.g. "2") are continuations. 
  // ⚠️ [WARNING]: This is now handled in the MarkingPipelineService via Density-Aware sorting.
  // We keep weights standard here to avoid breaking GCSE stem hierarchy.
  if (!remaining) return paperOffset + weight;

  const alphaScale = minor !== null ? 0.00001 : 0.01;
  const secondaryScale = minor !== null ? 0.0000001 : 0.0001;

  // 2. Extract Alpha Part (e.g. "a" from "ai")
  // Only extract as alpha if it's NOT a standalone roman numeral
  const isRomanOnly = /^[ivx]+$/i.test(remaining);
  const alphaMatch = remaining.match(/^([a-z])/i);
  if (alphaMatch && !isRomanOnly) {
    const letter = alphaMatch[1].toLowerCase();
    weight += (letter.charCodeAt(0) - 'a'.charCodeAt(0) + 1) * alphaScale;
    remaining = remaining.substring(alphaMatch[1].length);
  }

  if (!remaining) return paperOffset + weight;

  // 3. Extract Secondary Part (Roman Numerals or Numeric)
  // Roman numerals: i, ii, iii...
  const romanMap: Record<string, number> = {
    'i': 1, 'ii': 2, 'iii': 3, 'iv': 4, 'v': 5,
    'vi': 6, 'vii': 7, 'viii': 8, 'ix': 9, 'x': 10
  };

  if (romanMap[remaining]) {
    weight += romanMap[remaining] * secondaryScale;
  } else {
    // Check for numeric sub-part anywhere in the remaining string (e.g. 1, 2 from "(1)", or "SUB-QUESTION 2")
    const numMatch = remaining.match(/(\d+)/);
    if (numMatch) {
      weight += parseInt(numMatch[1]) * secondaryScale;
    }
  }

  return paperOffset + weight;
}

/**
 * Build mapping from classification result: page -> sub-question number
 * This tells us which sub-question (e.g., "3a", "3b") is on which page
 */
export function buildClassificationPageToSubQuestionMap(
  classificationResult: any
): Map<number, string[]> {
  const classificationPageToSubQuestion = new Map<number, string[]>(); // pageIndex -> list of subQNums

  if (classificationResult?.questions) {
    for (const q of classificationResult.questions) {
      const baseQNum = String(q.questionNumber || '');
      if (!baseQNum) continue;

      const pageIndices = q.sourceImageIndices && Array.isArray(q.sourceImageIndices) && q.sourceImageIndices.length > 0
        ? q.sourceImageIndices
        : (q.sourceImageIndex !== undefined ? [q.sourceImageIndex] : []);

      if (q.subQuestions && Array.isArray(q.subQuestions) && q.subQuestions.length > 0) {
        // If sub-questions are on the same page, they're in the same question entry
        // If they're on different pages, they might be in separate entries
        // Map each sub-question to its page(s)
        q.subQuestions.forEach((subQ: any, subIndex: number) => {
          const part = subQ.part || '';

          // 🛑 THE FIX: Use safe combiner for the mapping key
          const subQNum = combineQuestionAndPart(baseQNum, part);

          // NEW LOGIC: Use explicit pageIndex if available (from markingRouter merging)
          if (subQ.pageIndex !== undefined) {
            const pageIndex = subQ.pageIndex;
            if (!classificationPageToSubQuestion.has(pageIndex)) {
              classificationPageToSubQuestion.set(pageIndex, []);
            }
            // Only add if not already present
            if (!classificationPageToSubQuestion.get(pageIndex)!.includes(subQNum)) {
              classificationPageToSubQuestion.get(pageIndex)!.push(subQNum);
            }
            return; // Skip fallback loop
          }

          // For each page this question spans, map the sub-question
          // If multiple pages, assign sub-questions in order (first sub-question to first page, etc.)
          pageIndices.forEach((pageIndex, pageIdx) => {
            // If only one sub-question or first sub-question, use first page
            // Otherwise, try to match sub-question index to page index
            if (q.subQuestions.length === 1 || subIndex === pageIdx || (subIndex === 0 && pageIdx === 0)) {
              if (!classificationPageToSubQuestion.has(pageIndex)) {
                classificationPageToSubQuestion.set(pageIndex, []);
              }
              if (!classificationPageToSubQuestion.get(pageIndex)!.includes(subQNum)) {
                classificationPageToSubQuestion.get(pageIndex)!.push(subQNum);
              }
            }
          });
        });
      } else {
        // Main question without sub-questions
        pageIndices.forEach((pageIndex) => {
          if (!classificationPageToSubQuestion.has(pageIndex)) {
            classificationPageToSubQuestion.set(pageIndex, []);
          }
          if (!classificationPageToSubQuestion.get(pageIndex)!.includes(baseQNum)) {
            classificationPageToSubQuestion.get(pageIndex)!.push(baseQNum);
          }
        });
      }
    }
  }

  return classificationPageToSubQuestion;
}

/**
 * Build mapping from pageIndex to question numbers (for past paper sorting)
 */
export function buildPageToQuestionNumbersMap(
  allQuestionResults: Array<{ questionNumber: string | number | null | undefined; annotations?: Array<{ pageIndex?: number }> }>,
  markingSchemesMap: Map<string, any>,
  classificationPageToSubQuestion: Map<number, string[]>,
  classificationResult?: any
): Map<number, number[]> {
  const pageToQuestionNumbers = new Map<number, number[]>();

  allQuestionResults.forEach((qr) => {
    const baseQNum = String(qr.questionNumber || '');

    // Check if this is a grouped sub-question (has sub-question numbers in markingSchemesMap)
    let subQuestionNumbers: string[] | undefined = undefined;
    for (const [key, scheme] of markingSchemesMap.entries()) {
      const keyQNum = key.split('_')[0];
      if (keyQNum === baseQNum && scheme.subQuestionNumbers && Array.isArray(scheme.subQuestionNumbers)) {
        subQuestionNumbers = scheme.subQuestionNumbers;
        break;
      }
    }

    // DEBUG: Log processing for each question
    // console.log(`[SORT DEBUG] Processing Q${baseQNum}. Grouped: ${!!subQuestionNumbers}, Annotations: ${qr.annotations?.length || 0}`);

    if (subQuestionNumbers && subQuestionNumbers.length > 0) {
      // This is a grouped sub-question - map each page to its corresponding sub-question number
      // Get all pages that have annotations for this question
      const pageIndexCounts = new Map<number, number>();
      if (qr.annotations && qr.annotations.length > 0) {
        qr.annotations.forEach(anno => {
          if (anno.pageIndex !== undefined && anno.pageIndex >= 0) {
            pageIndexCounts.set(anno.pageIndex, (pageIndexCounts.get(anno.pageIndex) || 0) + 1);
          }
        });
      }

      // For each page with annotations, look up the actual sub-question number from classification
      pageIndexCounts.forEach((count, pageIndex) => {
        // Try to get the sub-question number from classification mapping
        const pageSubQuestions = classificationPageToSubQuestion.get(pageIndex);
        let subQNum: string | undefined = undefined;

        if (pageSubQuestions && pageSubQuestions.length > 0) {
          // Find a sub-question that matches the base question number
          subQNum = pageSubQuestions.find(sq => sq.startsWith(baseQNum));
        }

        if (!subQNum) {
          // Fallback: use order-based assignment (first page gets first sub-question, etc.)
          const sortedPages = Array.from(pageIndexCounts.keys()).sort((a, b) => a - b);
          const pageIndexInOrder = sortedPages.indexOf(pageIndex);
          if (pageIndexInOrder >= 0 && pageIndexInOrder < subQuestionNumbers.length) {
            subQNum = subQuestionNumbers[pageIndexInOrder];
          }
        }

        if (subQNum) {
          const sortValue = getQuestionSortValue(subQNum);
          // console.log(`[SORT DEBUG]   -> Page ${pageIndex} mapped to ${subQNum} (Sort: ${sortValue})`);
          if (sortValue !== Infinity && sortValue > 0) {
            if (!pageToQuestionNumbers.has(pageIndex)) {
              pageToQuestionNumbers.set(pageIndex, []);
            }
            pageToQuestionNumbers.get(pageIndex)!.push(sortValue);
          }
        }
      });
    } else {
      // Single question (not grouped sub-questions) - use base question number
      // Get all unique pages that have annotations for this question
      const uniquePages = new Set<number>();
      if (qr.annotations && qr.annotations.length > 0) {
        qr.annotations.forEach(anno => {
          if (anno.pageIndex !== undefined && anno.pageIndex >= 0) {
            uniquePages.add(anno.pageIndex);
          }
        });
      }

      if (uniquePages.size > 0) {
        // Convert question number to sortable value (preserves sub-question order)
        const sortValue = getQuestionSortValue(baseQNum);

        uniquePages.forEach(pageIndex => {
          if (sortValue !== Infinity && sortValue > 0) {
            if (!pageToQuestionNumbers.has(pageIndex)) {
              pageToQuestionNumbers.set(pageIndex, []);
            }
            // Add sort value to EVERY page this question appears on
            if (!pageToQuestionNumbers.get(pageIndex)!.includes(sortValue)) {
              pageToQuestionNumbers.get(pageIndex)!.push(sortValue);
            }
          }
        });
      } else {
        // Fallback: try to match by question number from classificationResult if no annotations
        const pageIndex = getPageIndexFromQuestionResult(qr as any, classificationResult);
        const sortValue = getQuestionSortValue(baseQNum);
        if (sortValue !== Infinity && sortValue > 0) {
          if (!pageToQuestionNumbers.has(pageIndex)) {
            pageToQuestionNumbers.set(pageIndex, []);
          }
          pageToQuestionNumbers.get(pageIndex)!.push(sortValue);
        }
      }
    }
  });

  // console.log('[SORT DEBUG] Final Page Map:', Object.fromEntries(Array.from(pageToQuestionNumbers.entries()).map(([k, v]) => [k, v])));

  return pageToQuestionNumbers;
}

/**
 * Get page index from question result (from annotations or classification result)
 */
function getPageIndexFromQuestionResult(
  qr: QuestionResult,
  classificationResult: any
): number {
  // Get pageIndex from annotations (they have pageIndex) or from the first annotation's pageIndex
  // If no annotations, use the first page that has blocks for this question
  let pageIndex: number | undefined;

  if (qr.annotations && qr.annotations.length > 0) {
    // Get the most common pageIndex from annotations (in case question spans multiple pages)
    const pageIndexCounts = new Map<number, number>();
    qr.annotations.forEach(anno => {
      if (anno.pageIndex !== undefined && anno.pageIndex >= 0) {
        pageIndexCounts.set(anno.pageIndex, (pageIndexCounts.get(anno.pageIndex) || 0) + 1);
      }
    });
    // Use the page with the most annotations
    if (pageIndexCounts.size > 0) {
      pageIndex = Array.from(pageIndexCounts.entries()).sort((a, b) => b[1] - a[1])[0][0];
    }
  }

  // Fallback: check question result metadata before classificationResult
  if (pageIndex === undefined) {
    if (typeof qr.pageIndex === 'number' && qr.pageIndex >= 0) {
      pageIndex = qr.pageIndex;
    } else if (Array.isArray(qr.sourceImageIndices) && qr.sourceImageIndices.length > 0 && typeof qr.sourceImageIndices[0] === 'number' && qr.sourceImageIndices[0] >= 0) {
      pageIndex = qr.sourceImageIndices[0];
    } else if (Array.isArray((qr as any).sourcePages) && (qr as any).sourcePages.length > 0 && typeof (qr as any).sourcePages[0] === 'number' && (qr as any).sourcePages[0] >= 0) {
      pageIndex = (qr as any).sourcePages[0];
    }
  }

  // Fallback: try to match by question number from classificationResult
  if (pageIndex === undefined) {
    const matchingQuestion = classificationResult?.questions?.find((q: any) => {
      const qNum = String(q.questionNumber || '').replace(/[a-z]/i, '');
      const resultQNum = String(qr.questionNumber || '').split('_')[0].replace(/[a-z]/i, '');
      return qNum === resultQNum;
    });
    pageIndex = matchingQuestion?.sourceImageIndex ?? 0;
  }

  if (pageIndex === undefined) {
    pageIndex = 0; // Final fallback
  }

  return pageIndex;
}

/**
 * Resolve total marks for a single question result, respecting authoritative generic scores.
 */
function resolveQuestionTotalMarks(qr: QuestionResult): number {
  let parsedSchemeObj: any = null;
  if (typeof qr.markingScheme === 'string' && qr.markingScheme.trim().startsWith('{')) {
    try { parsedSchemeObj = JSON.parse(qr.markingScheme); } catch (e) {}
  }
  const schemeObj = (typeof qr.markingScheme === 'object' && qr.markingScheme !== null) ? qr.markingScheme : parsedSchemeObj;
  const isGeneric = schemeObj?.isGeneric;
  const schemeTotal = schemeObj?.totalMarks || schemeObj?.parentQuestionMarks || 0;
  const resultTotal = qr.totalMarks || qr.score?.totalMarks || 0;

  if ((qr.score as any)?._authoritativeGenericScore && resultTotal > 0) {
    return resultTotal;
  }

  // In Generic Rubric Mode, the reconciled resultTotal (from AI meta.question_total_marks / studentScore.totalMarks) is authoritative
  if (isGeneric && resultTotal > 0) {
    return resultTotal;
  }

  return schemeTotal || resultTotal || 0;
}

/**
 * Aggregate and deduplicate optional-question choice rules detected during Classification
 * (e.g. [{ questions: ["6", "7"], choose: 1 }] from "Answer ONE question from Section B").
 */
export function extractOptionalGroupsFromClassification(
  allClassificationResults?: Array<{ result?: { optionalGroups?: OptionalQuestionGroup[] } }> | null
): OptionalQuestionGroup[] {
  if (!Array.isArray(allClassificationResults) || allClassificationResults.length === 0) return [];
  const merged = new Map<string, OptionalQuestionGroup>();
  for (const entry of allClassificationResults) {
    const groups = entry?.result?.optionalGroups;
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (!group || !Array.isArray(group.questions)) continue;
      const normalizedQs: string[] = [];
      const seen = new Set<string>();
      for (const rawQ of group.questions) {
        const s = String(rawQ ?? '').trim().replace(/^(?:question|q)\s*/i, '');
        const base = getScopedBaseQuestionNumber(s) || getBaseQuestionNumber(s) || s;
        if (base && !seen.has(base)) {
          seen.add(base);
          normalizedQs.push(base);
        }
      }
      const choose = Number(group.choose);
      if (normalizedQs.length < 2 || !Number.isInteger(choose) || choose < 1 || choose >= normalizedQs.length) {
        continue;
      }
      const key = `${[...normalizedQs].sort().join(',')}::${choose}`;
      if (!merged.has(key)) {
        merged.set(key, { questions: normalizedQs, choose });
      }
    }
  }
  return Array.from(merged.values());
}

/**
 * Calculate overall score from question results
 * Avoids double-counting sub-questions that share the same parent question
 */
export function calculateOverallScore(
  allQuestionResults: QuestionResult[],
  scopeLabel?: string,
  authoritativePaperTotalMarks?: number | null,
  optionalGroups?: OptionalQuestionGroup[]
): {
  overallScore: number;
  totalPossibleScore: number;
  overallScoreText: string;
} {
  const overallScore = allQuestionResults.reduce((sum, qr) => sum + (qr.score?.awardedMarks || 0), 0);

  const isAttemptedOnlyScope = typeof scopeLabel === 'string' && /attempted/i.test(scopeLabel);

  const isExplicitlyUnattemptedZero = (qr: QuestionResult): boolean => {
    const awarded = Number(qr.score?.awardedMarks || 0);
    if (awarded !== 0) return false;
    const anns = Array.isArray(qr.annotations) ? qr.annotations : [];
    const hasNonUnattemptedAnnotation = anns.some(
      (a: any) =>
        a?.action &&
        a.action !== 'not_attempted' &&
        !/^0\/\d+\s*not\s+attempted$/i.test(String(a?.text || '').trim())
    );
    if (hasNonUnattemptedAnnotation) return false;
    const rubricEval = (qr as any)?.rubricEvaluation;
    const hasExplicitNotAttempted =
      anns.some(
        (a: any) =>
          a?.action === 'not_attempted' ||
          /\bnot\s+attempted\b/i.test(String(a?.text || ''))
      ) ||
      /\bnot\s+attempted\b/i.test(String(rubricEval?.levelLabel || '')) ||
      /\bnot\s+attempted\b/i.test(String(rubricEval?.rubricStamp || ''));
    if (hasExplicitNotAttempted) return true;
    return anns.length === 0 && !String(qr.studentWork || '').trim();
  };

  // For total marks: Use parent marks from database (marking scheme) - single source of truth
  // Group by EXACT question number (e.g. "5a", "5b") and only count once per unique question part.
  const questionToTotalMarks = new Map<string, number>();
  const baseQuestionToTotalMarks = new Map<string, number>();
  const baseQuestionAttempted = new Set<string>();

  allQuestionResults.forEach((qr, index) => {
    // [V28 FIX] Group by full question number (e.g. "12a") instead of base number ("12")
    // This allows sub-questions 12a, 12b to sum up correctly (2+2=4 instead of squashing to 2)
    const fullQNum = String(qr.questionNumber || index);
    const baseQNum = getScopedBaseQuestionNumber(fullQNum) || getBaseQuestionNumber(fullQNum) || fullQNum;

    if (isAttemptedOnlyScope && isExplicitlyUnattemptedZero(qr)) {
      return;
    }

    const hasAttempt =
      (qr.score?.awardedMarks || 0) > 0 ||
      (Array.isArray(qr.annotations) && qr.annotations.some((a: any) => a?.action && a.action !== 'not_attempted'));
    if (hasAttempt) {
      baseQuestionAttempted.add(baseQNum);
    }

    // Only set if not already set (first occurrence wins)
    if (!questionToTotalMarks.has(fullQNum)) {
      const qMarks = resolveQuestionTotalMarks(qr);
      questionToTotalMarks.set(fullQNum, qMarks);
      baseQuestionToTotalMarks.set(baseQNum, (baseQuestionToTotalMarks.get(baseQNum) || 0) + qMarks);
    }
  });

  const rawTotalPossibleScore = Array.from(questionToTotalMarks.values()).reduce((sum, marks) => sum + marks, 0);

  // Primary LLM guardrail: Classification-extracted optionalGroups (e.g. "Answer ONE of Q6/Q7").
  // Works even when the front cover is missing or on partial-paper uploads.
  let optionalDeductedMarks = 0;
  const accountedOptionalBaseQs = new Set<string>();
  if (Array.isArray(optionalGroups) && optionalGroups.length > 0) {
    for (const group of optionalGroups) {
      if (!group || !Array.isArray(group.questions)) continue;
      const choose = Number(group.choose);
      if (!Number.isInteger(choose) || choose < 1) continue;

      const presentBaseQs = group.questions
        .map(q => {
          const s = String(q ?? '').trim().replace(/^(?:question|q)\s*/i, '');
          const scoped = getScopedBaseQuestionNumber(s) || getBaseQuestionNumber(s) || s;
          if (baseQuestionToTotalMarks.has(scoped)) return scoped;
          // Fallback: match unscoped optional-group numbers against scope-prefixed keys (e.g. QS2-8 -> 8)
          const unscoped = getBaseQuestionNumber(s) || s;
          for (const existingKey of baseQuestionToTotalMarks.keys()) {
            const existingUnscoped = getBaseQuestionNumber(existingKey) || existingKey;
            if (existingUnscoped === unscoped) return existingKey;
          }
          return scoped;
        })
        .filter((bq, idx, arr) =>
          Boolean(bq) &&
          arr.indexOf(bq) === idx &&
          baseQuestionToTotalMarks.has(bq) &&
          !accountedOptionalBaseQs.has(bq)
        );

      if (presentBaseQs.length <= choose) continue;

      // Keep the `choose` questions that the student attempted (breaking ties by highest marks),
      // and deduct the remaining unchosen sibling questions from the denominator.
      const sorted = [...presentBaseQs].sort((a, b) => {
        const attDiff = Number(baseQuestionAttempted.has(b)) - Number(baseQuestionAttempted.has(a));
        if (attDiff !== 0) return attDiff;
        return (baseQuestionToTotalMarks.get(b) || 0) - (baseQuestionToTotalMarks.get(a) || 0);
      });
      const unchosen = sorted.slice(choose);
      unchosen.forEach(bq => {
        optionalDeductedMarks += baseQuestionToTotalMarks.get(bq) || 0;
      });
      presentBaseQs.forEach(bq => accountedOptionalBaseQs.add(bq));
    }
  }

  const optionalAdjustedTotal =
    optionalDeductedMarks > 0 && overallScore <= rawTotalPossibleScore - optionalDeductedMarks
      ? rawTotalPossibleScore - optionalDeductedMarks
      : rawTotalPossibleScore;

  const trimmedScope = scopeLabel?.trim();
  const capTotal = Number(authoritativePaperTotalMarks || 0);
  // Secondary fallback guard: when grading a full paper with a known printed cover/scheme total
  // (e.g. Geography/History papers where students answer Q8 OR Q9), cap at the authoritative paper total.
  const totalPossibleScore =
    !trimmedScope &&
    capTotal > 0 &&
    optionalAdjustedTotal > capTotal &&
    overallScore <= capTotal
      ? capTotal
      : optionalAdjustedTotal;
  // console.log(`[TOTAL TRAP] Grand Total Possible Score: ${totalPossibleScore}`);
  const overallScoreText = trimmedScope
    ? `${overallScore}/${totalPossibleScore} (${trimmedScope})`
    : `${overallScore}/${totalPossibleScore}`;

  return {
    overallScore,
    totalPossibleScore,
    overallScoreText
  };
}

export interface BaseQuestionScore {
  questionNumber: string;
  awarded: number;
  total: number;
  scoreText: string;
}

/**
 * Calculate scores for each base question and identify their first occurrence page.
 * Avoids the "Per-Page" aggregation that confuses users when questions span pages.
 */
/**
 * Count awarded marks from annotation badge texts (e.g., "B1", "M1", "A2", "+1", "1", "0", "B0", "Not attempted").
 * Handles leading "+" prefixes (e.g., "+1") and sequential CIE ordinal labels (e.g., M1 + M2 = 1 mark each).
 */
export function countAwardedMarksFromAnnotationTexts(
  texts: Array<string | undefined | null>,
  subBudget?: number
): number {
  let awarded = 0;
  const subTokens = (texts || []).map(t =>
    String(t || '')
      .trim()
      .replace(/^\+/, '')
      .split(/[^a-zA-Z0-9]/)[0]
  );

  const letterNums = new Map<string, Set<number>>();
  let rawAwardedSum = 0;
  let nonEmptyCount = 0;
  subTokens.forEach(tok => {
    if (tok) nonEmptyCount++;
    const m = tok.match(/^([MABPC])(\d+)$/i);
    if (m) {
      const l = m[1].toUpperCase();
      const num = parseInt(m[2], 10);
      if (!letterNums.has(l)) letterNums.set(l, new Set());
      letterNums.get(l)!.add(num);
      if (num > 0) rawAwardedSum += num;
    } else if (/^[MABPC]$/i.test(tok)) {
      rawAwardedSum += 1;
    } else if (/^[1-9]\d*$/.test(tok)) {
      rawAwardedSum += parseInt(tok, 10);
    }
  });
  const ordinalLetters = new Set<string>();
  letterNums.forEach((nums, l) => {
    if (nums.has(1) && Array.from(nums).some(n => n >= 2)) ordinalLetters.add(l);
  });

  // CIE compensatory/ordinal overflow guard (e.g. C1 + A2 on a 2-mark budget = 1 + 1 = 2, not 3)
  const hasExplicitBudget = typeof subBudget === 'number' && subBudget > 0 && subBudget < 99;
  const treatBucketCodesAsOrdinal = Boolean(
    hasExplicitBudget &&
      nonEmptyCount >= 2 &&
      nonEmptyCount <= subBudget! &&
      rawAwardedSum > subBudget!
  );

  subTokens.forEach(firstPart => {
    if (/^[MABPC][0-9]?$/i.test(firstPart) && !firstPart.endsWith('0')) {
      const m = firstPart.match(/^([MABPC])(\d+)$/i);
      if (m) {
        awarded += (ordinalLetters.has(m[1].toUpperCase()) || treatBucketCodesAsOrdinal) ? 1 : parseInt(m[2], 10);
      } else {
        awarded += 1;
      }
    } else if (/^[1-9]\d*$/.test(firstPart)) {
      awarded += parseInt(firstPart, 10);
    }
  });

  return hasExplicitBudget ? Math.min(awarded, subBudget!) : awarded;
}

function normalizeSubQuestionKeyForSplit(raw: string): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^q(?:uestion)?\s*/, '')
    .replace(/[\s().]/g, '')
    .replace(/^0+(?=\d)/, '');
}

function extractSubQuestionMaxScoresMap(qr: QuestionResult): Map<string, number> {
  const result = new Map<string, number>();
  let parsedSchemeObj: any = null;
  if (typeof qr.markingScheme === 'string') {
    const trimmed = qr.markingScheme.trim();
    if (trimmed.startsWith('{')) {
      try { parsedSchemeObj = JSON.parse(trimmed); } catch (e) {}
    } else {
      // Parse formatted schemeTextForPrompt lines: "[2a] [MAX SCORE: 1] ..."
      const re = /\[([^\]]+)\]\s*\[MAX SCORE:\s*(\d+)\]/gi;
      let m: RegExpExecArray | null;
      while ((m = re.exec(trimmed)) !== null) {
        const nk = normalizeSubQuestionKeyForSplit(m[1]);
        const num = parseInt(m[2], 10);
        if (nk && Number.isFinite(num) && num > 0) {
          result.set(nk, num);
        }
      }
    }
  }
  const schemeObj = (typeof qr.markingScheme === 'object' && qr.markingScheme !== null) ? qr.markingScheme : parsedSchemeObj;
  const rawMap = (qr as any).subQuestionMaxScores || schemeObj?.subQuestionMaxScores || schemeObj?.questionMarks?.subQuestionMaxScores;
  if (rawMap && typeof rawMap === 'object') {
    for (const [k, v] of Object.entries(rawMap)) {
      const num = Number(v);
      const nk = normalizeSubQuestionKeyForSplit(k);
      if (nk && Number.isFinite(num) && num > 0) {
        result.set(nk, num);
      }
    }
  }
  return result;
}

export function calculateQuestionFirstPageScores(
  allQuestionResults: QuestionResult[],
  classificationResult: any
): Map<number, BaseQuestionScore[]> {
  const pageToScores = new Map<number, BaseQuestionScore[]>();
  const baseQData = new Map<string, {
    awarded: number;
    total: number;
    minPage: number;
    maxPage: number;
    hasRubricStamp: boolean;
    annotations: any[];
    subMaxScores: Map<string, number>;
  }>();

  // 1. Group Question Data
  allQuestionResults.forEach(qr => {
    // Off-page omitted compulsory questions (synthesized from an ejected Reference QP) belong to
    // overall paper totals (e.g. 26/80) — NEVER pollute Page 0's top-right score circle (e.g. 14/21).
    if ((qr as any).isOmittedFromSeparateAnswer === true || (typeof qr.pageIndex === 'number' && qr.pageIndex < 0)) {
      return;
    }
    const baseQNum = getScopedBaseQuestionNumber(String(qr.questionNumber || ''));

    // Determine earliest and latest page index for THIS specific result
    let minPageForThisPart = Infinity;
    const candidatePages: number[] = [];
    if (Array.isArray(qr.sourceImageIndices)) {
      qr.sourceImageIndices.forEach(idx => {
        if (typeof idx === 'number' && idx >= 0) {
          candidatePages.push(idx);
        }
      });
    }
    if (qr.annotations && qr.annotations.length > 0) {
      qr.annotations.forEach(anno => {
        if (anno.pageIndex !== undefined && anno.pageIndex >= 0) {
          minPageForThisPart = Math.min(minPageForThisPart, anno.pageIndex);
          candidatePages.push(anno.pageIndex);
        }
      });
    }

    // Fallback if no annotations or valid pageIndex in them
    if (minPageForThisPart === Infinity) {
      minPageForThisPart = getPageIndexFromQuestionResult(qr, classificationResult);
    }
    if (candidatePages.length === 0) {
      candidatePages.push(minPageForThisPart);
    }
    const maxPageForThisPart = Math.max(...candidatePages);
    const hasRubricStampForPart = Boolean((qr as any).rubricEvaluation?.rubricStamp);

    if (!baseQData.has(baseQNum)) {
      // 🟢 [STAMP FIX] Apply "Total Trap" & authoritative generic score logic here too!
      const qTotalMarks = resolveQuestionTotalMarks(qr);

      baseQData.set(baseQNum, {
        awarded: 0,
        total: qTotalMarks,
        minPage: minPageForThisPart,
        maxPage: maxPageForThisPart,
        hasRubricStamp: hasRubricStampForPart,
        annotations: [],
        subMaxScores: new Map<string, number>()
      });
    }

    const data = baseQData.get(baseQNum)!;
    data.awarded += qr.score?.awardedMarks || 0;
    data.minPage = Math.min(data.minPage, minPageForThisPart);
    data.maxPage = Math.max(data.maxPage, maxPageForThisPart);
    data.hasRubricStamp = data.hasRubricStamp || hasRubricStampForPart;
    if (Array.isArray(qr.annotations) && qr.annotations.length > 0) {
      data.annotations.push(...qr.annotations);
    }
    const qrSubMap = extractSubQuestionMaxScoresMap(qr);
    qrSubMap.forEach((v, k) => {
      if (!data.subMaxScores.has(k)) data.subMaxScores.set(k, v);
    });
  });

  // 2. Aggregate per Page (splitting multi-page questions by sub-question when reconciled cleanly)
  const pageAggregates = new Map<number, { awarded: number; total: number }>();
  const addPageScore = (pageIndex: number, awarded: number, total: number) => {
    if (!pageAggregates.has(pageIndex)) {
      pageAggregates.set(pageIndex, { awarded: 0, total: 0 });
    }
    const pageStats = pageAggregates.get(pageIndex)!;
    pageStats.awarded += awarded;
    pageStats.total += total;
  };

  baseQData.forEach((data, baseQNum) => {
    const distinctPages = new Set<number>();
    data.annotations.forEach(a => {
      if (typeof a?.pageIndex === 'number' && a.pageIndex >= 0) {
        distinctPages.add(a.pageIndex);
      }
    });

    // Attempt exact sub-question split ONLY when a question physically spans multiple pages
    // and sub-question max scores + awarded marks reconcile 100% with the question's totals.
    let splitApplied = false;
    if (distinctPages.size > 1 && data.subMaxScores.size > 1) {
      const subGroups = new Map<string, { texts: string[]; minPage: number }>();
      let allHaveSubKey = true;

      for (const a of data.annotations) {
        const rawSub = String(a?.subQuestion || '').trim();
        const pageIdx = typeof a?.pageIndex === 'number' && a.pageIndex >= 0 ? a.pageIndex : data.minPage;
        if (!rawSub) {
          allHaveSubKey = false;
          break;
        }
        const combined = rawSub.toLowerCase().startsWith(baseQNum.toLowerCase())
          ? rawSub
          : combineQuestionAndPart(baseQNum, rawSub);
        const nk = normalizeSubQuestionKeyForSplit(combined);
        if (!nk) {
          allHaveSubKey = false;
          break;
        }
        if (!subGroups.has(nk)) {
          subGroups.set(nk, { texts: [], minPage: pageIdx });
        }
        const grp = subGroups.get(nk)!;
        grp.texts.push(String(a?.text || ''));
        grp.minPage = Math.min(grp.minPage, pageIdx);
      }

      if (allHaveSubKey && subGroups.size > 1) {
        let sumMax = 0;
        let sumAwarded = 0;
        let allMatched = true;
        const perSubContributions: Array<{ pageIndex: number; awarded: number; total: number }> = [];

        subGroups.forEach((grp, nk) => {
          const maxForSub =
            data.subMaxScores.get(nk) ??
            data.subMaxScores.get(nk.replace(new RegExp(`^${baseQNum.toLowerCase()}`), ''));
          if (!maxForSub || maxForSub <= 0) {
            allMatched = false;
            return;
          }
          const awardedForSub = countAwardedMarksFromAnnotationTexts(grp.texts, maxForSub);
          if (awardedForSub < 0 || awardedForSub > maxForSub) {
            allMatched = false;
            return;
          }
          sumMax += maxForSub;
          sumAwarded += awardedForSub;
          perSubContributions.push({ pageIndex: grp.minPage, awarded: awardedForSub, total: maxForSub });
        });

        // Zero-drift guarantee: only split when sub-question totals match the base question totals exactly
        if (allMatched && sumMax === data.total && sumAwarded === data.awarded) {
          perSubContributions.forEach(c => addPageScore(c.pageIndex, c.awarded, c.total));
          splitApplied = true;
        }
      }
    }

    if (!splitApplied) {
      const pageIndex = (data.hasRubricStamp && Number.isFinite(data.maxPage) && data.maxPage >= 0)
        ? data.maxPage
        : (data.minPage === Infinity ? 0 : data.minPage);
      addPageScore(pageIndex, data.awarded, data.total);
    }
  });

  // 3. Convert to Output Format (Single Circle per Page)
  pageAggregates.forEach((stats, pageIndex) => {
    pageToScores.set(pageIndex, [{
      questionNumber: "Page Total", // Generic label since it's aggregated
      awarded: stats.awarded,
      total: stats.total,
      scoreText: `${stats.awarded}/${stats.total}`
    }]);
  });

  return pageToScores;
}

/**
 * Calculate per-page scores from question results
 * Groups by page index and avoids double-counting sub-questions
 */
export function calculatePerPageScores(
  allQuestionResults: QuestionResult[],
  classificationResult: any
): { [pageIndex: number]: { awarded: number; total: number; scoreText: string } } {
  const pageScores: { [pageIndex: number]: { awarded: number; total: number; scoreText: string } } = {};

  // First pass: Calculate awarded marks per page
  allQuestionResults.forEach((qr) => {
    if ((qr as any).isOmittedFromSeparateAnswer === true || (typeof qr.pageIndex === 'number' && qr.pageIndex < 0)) {
      return;
    }
    const pageIndex = getPageIndexFromQuestionResult(qr, classificationResult);

    if (!pageScores[pageIndex]) {
      pageScores[pageIndex] = { awarded: 0, total: 0, scoreText: '' };
    }

    pageScores[pageIndex].awarded += qr.score?.awardedMarks || 0;
    // Don't add totalMarks here - we'll calculate it after grouping by base question number
  });

  // Second pass: Calculate total marks per page by grouping by base question number (avoid double-counting sub-questions)
  const pageBaseQuestionToTotalMarks = new Map<number, Map<string, number>>(); // pageIndex -> baseQNum -> totalMarks
  allQuestionResults.forEach((qr) => {
    if ((qr as any).isOmittedFromSeparateAnswer === true || (typeof qr.pageIndex === 'number' && qr.pageIndex < 0)) {
      return;
    }
    const pageIndex = getPageIndexFromQuestionResult(qr, classificationResult);

    if (!pageBaseQuestionToTotalMarks.has(pageIndex)) {
      pageBaseQuestionToTotalMarks.set(pageIndex, new Map<string, number>());
    }

    const baseQNum = getScopedBaseQuestionNumber(String(qr.questionNumber || ''));
    const pageBaseQMap = pageBaseQuestionToTotalMarks.get(pageIndex)!;
    if (!pageBaseQMap.has(baseQNum)) {
      const qTotalMarks = resolveQuestionTotalMarks(qr);
      pageBaseQMap.set(baseQNum, qTotalMarks);
    }
  });

  // Set total marks per page from grouped data
  pageBaseQuestionToTotalMarks.forEach((baseQMap, pageIndex) => {
    const pageTotal = Array.from(baseQMap.values()).reduce((sum, marks) => sum + marks, 0);
    if (pageScores[pageIndex]) {
      pageScores[pageIndex].total = pageTotal;
    }
  });

  // Generate score text for each page
  Object.keys(pageScores).forEach(pageIndex => {
    const pageScore = pageScores[parseInt(pageIndex)];
    pageScore.scoreText = `${pageScore.awarded}/${pageScore.total}`;
  });

  return pageScores;
}

/**
 * Split classification result into two clean buckets:
 * - Marking: Only questions that appear on questionAnswer pages
 * - Question-Only: Only questions that appear on questionOnly pages
 * 
 * This prevents cross-contamination where a question appears on both page types.
 */
export function splitClassificationByCategory(
  classificationResult: any,
  allClassificationResults: any[]
): {
  markingClassificationResult: any;
  questionOnlyClassificationResult: any;
} {
  if (!classificationResult?.questions || !Array.isArray(classificationResult.questions)) {
    return {
      markingClassificationResult: { ...classificationResult, questions: [] },
      questionOnlyClassificationResult: { ...classificationResult, questions: [] }
    };
  }

  const markingQuestions: any[] = [];
  const questionOnlyQuestions: any[] = [];



  classificationResult.questions.forEach((q: any) => {
    const questionPages = q.sourceImageIndices || [q.sourceImageIndex];
    const qNum = q.questionNumber || '?';



    // Split pages by category
    const questionAnswerPages: number[] = [];
    const questionOnlyPages: number[] = [];

    questionPages.forEach((pageIdx: number) => {
      const pageResult = allClassificationResults.find(r => r.pageIndex === pageIdx);
      const category = pageResult?.result?.category || pageResult?.mapperCategory;

      if (category === 'questionAnswer') {
        questionAnswerPages.push(pageIdx);
      } else if (category === 'questionOnly') {
        questionOnlyPages.push(pageIdx);
      }
    });

    // Helper function to filter studentWorkLines by page
    const filterLinesByPages = (lines: any[], pageIndices: number[]): any[] => {
      if (!lines || lines.length === 0) return [];
      return lines.filter((line: any) => {
        if (line.position && line.position.pageIndex !== undefined) {
          return pageIndices.includes(line.position.pageIndex);
        }
        // If no pageIndex, keep it (fallback for legacy data)
        return true;
      });
    };

    // Helper function to filter sub-questions by page
    const filterSubQuestionsByPages = (subQs: any[], pageIndices: number[]): any[] => {
      if (!subQs || subQs.length === 0) return [];
      return subQs.map((subQ: any) => {
        // Filter the sub-question's studentWorkLines
        const filteredLines = filterLinesByPages(subQ.studentWorkLines || [], pageIndices);
        return {
          ...subQ,
          studentWorkLines: filteredLines
        };
      }).filter((subQ: any) =>
        // Only keep sub-questions that have lines after filtering
        subQ.studentWorkLines && subQ.studentWorkLines.length > 0
      );
    };

    // Add to marking bucket if appears on questionAnswer pages
    if (questionAnswerPages.length > 0) {
      const filteredStudentWorkLines = filterLinesByPages(q.studentWorkLines || [], questionAnswerPages);
      const filteredSubQuestions = filterSubQuestionsByPages(q.subQuestions || [], questionAnswerPages);



      markingQuestions.push({
        ...q,
        sourceImageIndices: questionAnswerPages,
        sourceImageIndex: questionAnswerPages[0],
        studentWorkLines: filteredStudentWorkLines,
        subQuestions: filteredSubQuestions
      });
    }

    // Add to question-only bucket if appears on questionOnly pages
    if (questionOnlyPages.length > 0) {
      const filteredStudentWorkLines = filterLinesByPages(q.studentWorkLines || [], questionOnlyPages);
      const filteredSubQuestions = filterSubQuestionsByPages(q.subQuestions || [], questionOnlyPages);

      // CRITICAL FIX: Extract page-specific question text from allClassificationResults
      // When a question appears on multiple pages (e.g., Q1 on both questionAnswer and questionOnly pages),
      // we need to use the CORRECT question text from the questionOnly page, not the merged text
      const pageIdx = questionOnlyPages[0]; // Use first questionOnly page
      const pageResult = allClassificationResults.find(r => r.pageIndex === pageIdx);
      let pageSpecificText = q.text; // Fallback to merged text

      if (pageResult?.result?.questions) {
        // Find the question in this page's classification result
        const pageQuestion = pageResult.result.questions.find((pq: any) =>
          String(pq.questionNumber || '') === String(q.questionNumber || '')
        );
        if (pageQuestion?.text) {
          pageSpecificText = pageQuestion.text;
          if (pageQuestion?.text) {
            pageSpecificText = pageQuestion.text;
          }
        }
      }



      questionOnlyQuestions.push({
        ...q,
        text: pageSpecificText, // Use page-specific text instead of merged text
        sourceImageIndices: questionOnlyPages,
        sourceImageIndex: questionOnlyPages[0],
        studentWorkLines: filteredStudentWorkLines,
        subQuestions: filteredSubQuestions
      });
    }
  });



  return {
    markingClassificationResult: {
      ...classificationResult,
      questions: markingQuestions,
      category: 'questionAnswer'
    },
    questionOnlyClassificationResult: {
      ...classificationResult,
      questions: questionOnlyQuestions,
      category: 'questionOnly'
    }
  };
}

/**
 * Merge questions with same questionNumber across pages (for multi-page questions)
 * Extracted from MarkingPipelineService to support bucket-based processing
 */
export function mergeQuestionsFromPages(
  allClassificationResults: Array<{ pageIndex: number; result: any }>,
  standardizedPages: any[]
): any[] {
  const questionsByNumber = new Map<string, Array<{ question: any; pageIndex: number }>>();
  const questionsWithoutNumber: Array<{ question: any; pageIndex: number }> = [];

  allClassificationResults.forEach(({ pageIndex, result }) => {
    if (result.questions && Array.isArray(result.questions)) {
      result.questions.forEach((question: any) => {
        const qNum = question.questionNumber;

        // Only merge if questionNumber exists and is not null/undefined
        if (qNum && qNum !== 'null' && qNum !== 'undefined') {
          const qNumStr = String(qNum);
          if (!questionsByNumber.has(qNumStr)) {
            questionsByNumber.set(qNumStr, []);
          }
          questionsByNumber.get(qNumStr)!.push({
            question,
            pageIndex
          });
        } else {
          // No question number - can't merge, keep as separate entry
          questionsWithoutNumber.push({
            question,
            pageIndex
          });
        }
      });
    }
  });


  // Merge questions with same questionNumber
  const allQuestions: any[] = [];

  // Process merged questions
  questionsByNumber.forEach((questionInstances, questionNumber) => {

    if (questionInstances.length === 1) {
      // Single page - no merge needed
      const { question, pageIndex } = questionInstances[0];
      // Ensure sourceImage is found
      const sourceImage = standardizedPages[pageIndex]?.originalFileName || 'unknown';
      allQuestions.push({
        ...question,
        sourceImage: sourceImage,
        sourceImageIndex: pageIndex,
        // Ensure sourceImageIndices is set even for single page
        sourceImageIndices: [pageIndex]
      });
    } else {
      // Multiple pages with same questionNumber - merge them
      
      // 🛑 THE FIX: Sort instances and concatenate ALL text so Q2.9 isn't lost
      const sortedInstances = [...questionInstances].sort((a, b) => a.pageIndex - b.pageIndex);

      const combinedQuestionText = sortedInstances
        .map(({ question }) => question.text)
        .filter(text => text && text !== 'null' && text.trim().length > 0)
        .join('\n');

      const pageWithText = sortedInstances.find(({ question }) =>
        question.text && question.text !== 'null' && question.text.trim().length > 0
      ) || sortedInstances[0];

      // Combine student work from all pages
      const combinedStudentWork = sortedInstances
        .map(({ question }) => question.studentWork)
        .filter(sw => sw && sw !== 'null' && sw.trim().length > 0)
        .join('\n');

      // Merge sub-questions if present (group by part, combine student work)
      // Also track which pages each sub-question came from
      const mergedSubQuestions = new Map<string, any>();
      const subQuestionPageIndices = new Set<number>(); // Track pages that have sub-questions

      questionInstances.forEach(({ question, pageIndex }) => {
        if (question.subQuestions && Array.isArray(question.subQuestions)) {
          question.subQuestions.forEach((subQ: any) => {
            const part = subQ.part || '';
            // Track that this page has sub-questions
            subQuestionPageIndices.add(pageIndex);

            if (!mergedSubQuestions.has(part)) {
              mergedSubQuestions.set(part, {
                part: subQ.part,
                text: subQ.text && subQ.text !== 'null' ? subQ.text : null,
                studentWork: null,
                confidence: subQ.confidence || 0.9,
                pageIndex: pageIndex, // Track which page this sub-question came from
                studentWorkLines: subQ.studentWorkLines || [], // Preserve lines
                hasStudentDrawing: subQ.hasStudentDrawing // Preserve drawing flag
              });
            }

            // Combine student work for same sub-question part
            if (subQ.studentWork && subQ.studentWork !== 'null' && subQ.studentWork.trim().length > 0) {
              const existing = mergedSubQuestions.get(part)!;
              if (existing.studentWork) {
                existing.studentWork += '\n' + subQ.studentWork;
              } else {
                existing.studentWork = subQ.studentWork;
              }
              // Merge lines if present
              if (subQ.studentWorkLines && Array.isArray(subQ.studentWorkLines)) {
                existing.studentWorkLines = [...(existing.studentWorkLines || []), ...subQ.studentWorkLines];
              }
              // Merge drawing flag
              if (subQ.hasStudentDrawing) {
                existing.hasStudentDrawing = true;
                // Ensure [DRAWING] token exists in text if flag is true
                if (existing.studentWork) {
                  if (!existing.studentWork.includes('[DRAWING]')) {
                    existing.studentWork += '\n[DRAWING]';
                  }
                } else {
                  existing.studentWork = '[DRAWING]';
                }
              }
            }
            // Use text from sub-question that has it
            if (subQ.text && subQ.text !== 'null' && !mergedSubQuestions.get(part)!.text) {
              mergedSubQuestions.get(part)!.text = subQ.text;
            }
          });
        }
      });

      // Collect all page indices for this merged question
      // Include both question instance pages AND pages that have sub-questions
      const questionInstancePageIndices = questionInstances.map(({ pageIndex }) => pageIndex);
      const allPageIndices = [...new Set([...questionInstancePageIndices, ...Array.from(subQuestionPageIndices)])].sort((a, b) => a - b);


      const merged = {
        ...pageWithText.question,
        questionNumber: questionNumber,
        // 🛑 THE FIX: Inject the fully combined text
        text: combinedQuestionText || null,
        // Combine student work from all pages
        studentWork: combinedStudentWork || pageWithText.question.studentWork || null,
        // Use sourceImageIndex from page with text, or first page (for backward compatibility)
        sourceImage: standardizedPages[pageWithText.pageIndex]?.originalFileName || 'unknown',
        sourceImageIndex: pageWithText.pageIndex,
        // Store all page indices this question spans (for multi-page questions)
        sourceImageIndices: allPageIndices,
        // Merge sub-questions if present
        subQuestions: mergedSubQuestions.size > 0
          ? Array.from(mergedSubQuestions.values())
          : pageWithText.question.subQuestions || [],
        // Use highest confidence
        confidence: Math.max(...questionInstances.map(({ question }) => question.confidence || 0.9))
      };


      allQuestions.push(merged);
    }
  });

  // Add questions without question number (can't be merged)
  questionsWithoutNumber.forEach(({ question, pageIndex }) => {
    allQuestions.push({
      ...question,
      sourceImage: standardizedPages[pageIndex]?.originalFileName || 'unknown',
      sourceImageIndex: pageIndex,
      // Ensure sourceImageIndices is set even if not merged
      sourceImageIndices: [pageIndex]
    });
  });

  // Sort questions by question number (natural sort for numbers like 1, 2, 3, 10, 11)
  allQuestions.sort((a, b) => {
    const numA = parseInt(a.questionNumber) || 0;
    const numB = parseInt(b.questionNumber) || 0;
    return numA - numB;
  });

  return allQuestions;
}


/**
 * Log a clean audit report for question detection
 * Provides mapping from AI Mapper Input -> Detection Result
 */
export function logDetectionAudit(detectionResults: any[]): void {
  if (!detectionResults || detectionResults.length === 0) return;

  // 0. Build Search Context Summary
  const firstRes = detectionResults[0]?.detectionResult;
  const poolSize = firstRes?.hintMetadata?.poolSize || 0;
  const hintUsed = firstRes?.hintMetadata?.hintUsed || 'Global Search';
  const papersMatched = firstRes?.hintMetadata?.matchedPapersCount || 0;

  console.log('\n🔍 [DETECTION CONTEXT]');
  console.log(`   Strategy: ${hintUsed}`);
  console.log(`   Pool Size: ${papersMatched} papers, ${poolSize} total question candidates`);
  console.log('------------------------------------------------------------------------------------------------------------------------------------');

  console.log('\n📋 [DETECTION AUDIT REPORT]');
  console.log('------------------------------------------------------------------------------------------------------------------------------------');
  console.log('| Q#   | Input Text (Fragment)                       | Match Result / Paper Title                         | Score | Status        |');
  console.log('------------------------------------------------------------------------------------------------------------------------------------');

  detectionResults.forEach(item => {
    const question = item.question;
    const result = item.detectionResult;
    const match = result.match;

    // 1. Q#
    const qNum = String(question.questionNumber || '?').padEnd(4);

    // 2. Input Text Fragment (WIDER: 45 chars)
    let inputText = (question.text || '').replace(/\n/g, ' ').trim();
    if (inputText.length > 45) {
      inputText = inputText.substring(0, 42) + '...';
    }
    const paddedInput = inputText.padEnd(45);

    // 3. Match Result / Paper Title (WIDER: 50 chars)
    let matchTitle = 'N/A';
    let scoreStr = '0.000';
    let status = '\x1b[31m❌ FAILED\x1b[0m';

    if (result.found && match) {
      // Construct Paper Title robustly (Fixing "undefined" issue)
      const b = match.board === 'Pearson Edexcel' ? 'Edexcel' : (match.board && match.board !== 'undefined' ? match.board : '');
      const q = match.qualification && match.qualification !== 'undefined' ? match.qualification : '';
      const c = match.paperCode && match.paperCode !== 'undefined' ? match.paperCode : '';
      const s = match.examSeries && match.examSeries !== 'undefined' ? match.examSeries : '';

      const parts = [b, q, c, s].filter(Boolean);
      matchTitle = parts.length > 0 ? `${parts.join(' ')} Q${match.questionNumber || ''}` : `Q${match.questionNumber || ''}`;

      if (matchTitle.length > 50) {
        matchTitle = matchTitle.substring(0, 47) + '...';
      }

      scoreStr = (match.confidence || 0).toFixed(3);

      // Determine Status (Simplified & More Accurate)
      if (match.isRescued) {
        status = '\x1b[33m⚠️  RESCUED\x1b[0m';
      } else if (match.confidence >= 0.8) {
        status = '\x1b[32m✅ SUCCESS\x1b[0m';
      } else if (match.confidence >= 0.7) {
        status = '\x1b[32m✅ MATCH\x1b[0m';
      } else {
        status = '\x1b[33m⚠️  WEAK MATCH\x1b[0m';
      }
    } else {
      // Failure Reason
      let failureReason = (question.text || '').trim().length === 0 ? 'No Text' : 'Low Similarity';

      // Check top audit trail entry for semantic failure if available
      if (result.hintMetadata?.auditTrail?.[0]?.reason === 'Semantic Fail') {
        failureReason = 'Semantic Fail';
      }

      status = `\x1b[31m❌ FAILED (${failureReason})\x1b[0m`;
    }

    console.log(`| ${qNum} | ${paddedInput} | ${matchTitle.padEnd(50)} | ${scoreStr} | ${status.padEnd(23)} |`);

    // --- ADD AUDIT TRAIL LOGGING (if weak or failed) ---
    const isWeakOrFailed = !result.found || (match && match.confidence < 0.8);
    if (isWeakOrFailed && result.hintMetadata?.auditTrail?.length > 0) {
      console.log('   └─ Runners Up (Audit Trail):');
      result.hintMetadata.auditTrail.slice(0, 3).forEach((candidate: any) => {
        const checkMark = candidate.score >= 0.7 ? '\x1b[32m○\x1b[0m' : '○';
        console.log(`      ${checkMark} [${candidate.score.toFixed(3)}] ${candidate.candidateId.padEnd(30)} | ${candidate.scoreBreakdown}`);
      });
    }
  });

  console.log('------------------------------------------------------------------------------------------------------------------------------------\n');

  // Log full extracted question text per detected/undetected question (Point 3)
  if (detectionResults.length > 0) {
    console.log('📝 [DETECTION FULL EXTRACTED TEXT]');
    detectionResults.forEach((item, idx) => {
      const qNum = item.question?.questionNumber || `${idx + 1}`;
      const fullText = (item.question?.text || '').trim();
      console.log(`--- Q${qNum} (Extracted Full Text) ---\n${fullText || '(empty)'}`);
    });
    console.log('------------------------------------------------------------------------------------------------------------------------------------\n');
  }
}
/**
 * Generates a diagnostic table comparing Student Work vs. AI Selection vs. Actual OCR Content
 */
/**
 * Generates a diagnostic table comparing Student Work vs. AI Selection vs. Actual OCR Content
 * [UPDATED DESIGN]: Focuses on the Lifecycle of the annotation (AI -> Pipeline -> Final)
 */
export function generateDiagnosticTable(
  annotations: any[],
  ocrBlocks: any[]
): string {
  const headers = [
    "Q#".padEnd(4),
    "Student Snippet".padEnd(20),
    "AI Status".padEnd(10),
    "Pipeline Action".padEnd(25),
    "Final Status".padEnd(12),
    "Verdict".padEnd(20)
  ];

  let table = `\n📊 [DIAGNOSTIC] VERIFICATION CHECKLIST\n`;
  table += `-${"-".repeat(headers.join(" | ").length)}\n`;
  table += `${headers.join(" | ")}\n`;
  table += `-${"-".repeat(headers.join(" | ").length)}\n`;

  annotations.forEach(anno => {
    // 1. Q Number
    const subQ = `[${anno.subQuestion || '?'}]`.padEnd(4);

    // 2. Student Snippet (First 20 chars)
    const rawStudentText = anno.student_text || anno.meta?.studentText || anno.studentText || "";
    const studentSnippet = (rawStudentText.length > 18
      ? rawStudentText.substring(0, 15) + "..."
      : rawStudentText).replace(/\n/g, ' ').padEnd(20);

    // 3. AI Status (Raw)
    // If we didn't capture it (old code path), assume it was MATCHED if it ever arrived here
    const aiStatusRaw = (anno as any).ai_raw_status || 'UNKNOWN';
    const aiStatus = aiStatusRaw.padEnd(10);
    const aiColor = aiStatusRaw === 'MATCHED' ? '\x1b[32m' : '\x1b[31m'; // Green/Red console codes don't render in string buffer but logic stands

    // 4. Final Status
    const finalStatusRaw = anno.ocr_match_status || "UNMATCHED";
    const finalStatus = finalStatusRaw.padEnd(12);

    // 5. Pipeline Action Inference
    let action = (anno as any)._pipeline_action || "---";
    if (action === "---") {
      if (aiStatusRaw === 'MATCHED' && finalStatusRaw === 'UNMATCHED') {
        action = "🛡️ IRON DOME REJECT";
      } else if (aiStatusRaw === 'MATCHED' && finalStatusRaw === 'MATCHED') {
        if ((anno.reasoning || '').includes('System Verified')) {
          action = "🔧 LINKER RESTORED";
        } else if ((anno.reasoning || '').includes('Fuzzy')) {
          action = "✨ FUZZY ACCEPT";
        } else {
          action = "✅ PASSED";
        }
      } else if (aiStatusRaw === 'UNMATCHED' && finalStatusRaw === 'MATCHED') {
        action = "✨ LINKER RESCUE";
      }
    }
    action = action.padEnd(25);

    // 6. Verdict / Comment
    let verdict = "";
    if (finalStatusRaw === 'UNMATCHED') verdict = "SAFETY (Hidden)";
    else if (finalStatusRaw === 'MATCHED') verdict = `Linked: ${anno.linked_ocr_id || '---'}`;
    else if (finalStatusRaw === 'VISUAL') verdict = "Visual Only";

    table += `${subQ} | ${studentSnippet} | ${aiStatus} | ${action} | ${finalStatus} | ${verdict}\n`;
  });

  table += `-${"-".repeat(headers.join(" | ").length)}\n`;
  return table;
}