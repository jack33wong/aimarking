import type { ModelType, ProcessedImageResult, MarkingInstructions } from '../../types/index.js';
import type { NormalizedMarkingScheme, MarkingInputs, MarkingExecutionResult } from '../../types/marking.js';
import { getPrompt } from '../../config/prompts.js';
import { normalizeLatexDelimiters, sanitizeOcrArtifacts, normalizeTextForComparison, normalizeSubQuestionPart, combineQuestionAndPart, getBaseQuestionNumber } from '../../utils/TextNormalizationUtils.js';
import * as stringSimilarity from 'string-similarity';
import { MarkingPromptService } from './MarkingPromptService.js';
import { MarkingResultParser } from './MarkingResultParser.js';
import { MarkingZoneService } from './MarkingZoneService.js';
import { MarkingPromptAdapter } from './core/MarkingPromptAdapter.js';
import { getQuestionSortValue } from './MarkingHelpers.js';
import {
  resolveSubjectProfile,
  resolveSubjectFamily,
  hasLevelOfResponseSubQuestion,
  isLevelOfResponseQuestion,
  type SubjectProfile,
  type SubjectFamily,
  type RubricEvaluation
} from '../../config/subjectProfiles.js';
import { inferTaskPrimitives } from '../../domain/marking/MarkingPrimitives.js';

// ========================= NEW: IMMUTABLE PAGE INDEX ARCHITECTURE =========================
/**
 * Determines whether a question has genuine sub-questions in its scheme or metadata,
 * so standalone holistic essays (e.g. English Q4) strip hallucinated AO-derived labels ("4.4")
 * while chunked LoR sub-questions (e.g. Q10d) preserve their real sub-question label.
 */
export function hasRealSubQuestionsForSanitizer(params: {
  baseQNum: string;
  subQuestionMaxScores?: Record<string, any> | null;
  subQuestionPageMap?: Record<string, any> | null;
  subQuestionMetadata?: { hasSubQuestions?: boolean; subQuestions?: any[] } | null;
}): boolean {
  const cleanBase = String(params.baseQNum || '').trim().replace(/^Q/i, '').replace(/^0+(?=\d)/, '');
  const normKey = (k: string) => String(k || '').trim().replace(/^Q/i, '').replace(/^0+(?=\d)/, '');

  const hasScoredChild = Object.entries(params.subQuestionMaxScores || {}).some(([k, v]) => {
    const nk = normKey(k);
    return Boolean(nk) && nk !== cleanBase && Number(v) > 0;
  });
  if (hasScoredChild) return true;

  const hasMappedChild = Object.keys(params.subQuestionPageMap || {}).some((k) => {
    const nk = normKey(k);
    return Boolean(nk) && nk !== cleanBase;
  });
  if (hasMappedChild) return true;

  if (
    params.subQuestionMetadata?.hasSubQuestions === true &&
    Array.isArray(params.subQuestionMetadata?.subQuestions) &&
    params.subQuestionMetadata.subQuestions.length > 0
  ) {
    return params.subQuestionMetadata.subQuestions.some((sq: any) => {
      const partKey = typeof sq === 'string' ? sq : sq?.part ?? sq?.questionNumber ?? sq?.label ?? '';
      const nk = normKey(partKey);
      return Boolean(nk) && nk !== cleanBase;
    });
  }

  return false;
}

import {
  ImmutableAnnotation,
  GlobalPageIndex,
  RelativePageIndex,
  PageCoordinates
} from './PageIndexTypes.js';
import {
  RawAIAnnotation,
  OCRBlock,
  processAnnotations,
  toLegacyFormat,
  fromLegacyFormat
} from './AnnotationTransformers.js';
// ========================================================================================

// ========================= START: NORMALIZATION FUNCTION =========================
export function normalizeMarkingScheme(input: any): NormalizedMarkingScheme | null {
  if (!input || typeof input !== 'object') {
    return null;
  }
  // [Single Image Pipeline]
  if (input.markingScheme && typeof input.markingScheme === 'string') {
    try {
      const parsed = JSON.parse(input.markingScheme);
      const normalized = {
        marks: parsed.marks || [],
        totalMarks: input.match?.marks || 0,
        questionNumber: input.match?.questionNumber || '1',
        questionLevelAnswer: input.answer || input.match?.answer || parsed.answer || undefined,
        parentQuestionMarks: input.match?.parentQuestionMarks || input.match?.marks,
        isGeneric: input.isGeneric === true
      };
      return expandMarkingScheme(normalized);
    } catch (error) { return null; }
  }
  // [DB Record]
  if (input.marks || input.question_marks) {
    const totalMarks = typeof input.marks === 'number' ? input.marks : (typeof input.question_marks === 'number' ? input.question_marks : 0);
    const normalized = {
      marks: Array.isArray(input.marks) ? input.marks : [],
      totalMarks: totalMarks,
      questionNumber: input.question_number || input.questionNumber || '1',
      questionLevelAnswer: input.answer || input.question_answer || undefined,
      parentQuestionMarks: totalMarks,
      isGeneric: input.isGeneric === true
    };
    return expandMarkingScheme(normalized);
  }
  // [Unified Pipeline]
  if (input.questionMarks && input.totalMarks !== undefined) {
    let questionMarksData = input.questionMarks;
    let hasAlternatives = false;
    let alternativeMethod = null;
    if (questionMarksData.hasAlternatives && questionMarksData.main && questionMarksData.alt) {
      hasAlternatives = true;
      alternativeMethod = questionMarksData.alt;
      questionMarksData = questionMarksData.main;
    }
    const marksArray = questionMarksData.marks || [];
    const questionLevelAnswer = input.answer || questionMarksData.answer || undefined;

    // [Sub-question logic]
    let marksWithAnswers: string[] | undefined = undefined;
    if (input.subQuestionAnswers && Array.isArray(input.subQuestionAnswers) && input.subQuestionAnswers.length > 0) {
      const validAnswers = input.subQuestionAnswers.filter((a: any) => a && typeof a === 'string' && a.trim() !== '');
      if (validAnswers.length > 0) marksWithAnswers = validAnswers;
    } else if (questionMarksData?.subQuestionAnswers && Array.isArray(questionMarksData.subQuestionAnswers)) {
      const validAnswers = questionMarksData.subQuestionAnswers.filter((a: any) => a && typeof a === 'string' && a.trim() !== '');
      if (validAnswers.length > 0) marksWithAnswers = validAnswers;
    }

    const subQuestionNumbers = input.subQuestionNumbers || questionMarksData?.subQuestionNumbers || (input as any).subQuestionNumbers;
    const subQuestionMarks = questionMarksData?.subQuestionMarks || (input as any).subQuestionMarks;
    let subQuestionMaxScores = input.subQuestionMaxScores || (input as any).subQuestionMaxScores;
    let subQuestionAnswersMap = questionMarksData?.subQuestionAnswersMap || (input as any).subQuestionAnswersMap;

    if (!subQuestionAnswersMap && subQuestionMarks) {
      subQuestionAnswersMap = {};
      for (const [key, val] of Object.entries(subQuestionMarks)) {
        if (val && typeof val === 'object' && (val as any).answer) {
          subQuestionAnswersMap[key] = (val as any).answer;
          const suffix = key.replace(/^\d+/, '');
          if (suffix && suffix !== key) subQuestionAnswersMap[suffix] = (val as any).answer;
        }
      }
    }

    const subQuestionTexts = input.subQuestionTexts || (input as any).subQuestionTexts;

    // Max Score Handling (Never populate 0 into subQuestionMaxScores so Guillotine never caps at 0)
    let explicitMaxScores = input.subQuestionMaxScores || (input as any).subQuestionMaxScores;
    if (explicitMaxScores && typeof explicitMaxScores === 'object') {
      subQuestionMaxScores = {};
      for (const [key, value] of Object.entries(explicitMaxScores)) {
        const numVal = Number(value);
        if (!(numVal > 0)) continue;
        subQuestionMaxScores[key] = numVal;
        const suffix = key.replace(/^\d+/, '');
        if (suffix && suffix !== key) {
          subQuestionMaxScores[suffix] = numVal;
          if (suffix.startsWith('.')) subQuestionMaxScores[suffix.substring(1)] = numVal;
        }
        if (key === suffix && input.questionNumber) subQuestionMaxScores[`${input.questionNumber}${key}`] = numVal;
      }
    }
    if (!subQuestionMaxScores && subQuestionMarks) {
      // 🛡️ FAIL FAST: Do NOT try to sum the array items.
      // Summing is dangerous because it treats "OR" blocks as marks (e.g. 3 + OR + 3 = 7).
      // We must demand explicit max scores from the upstream Orchestrator.
      throw new Error(`[CRITICAL] Missing subQuestionMaxScores for questions: ${Object.keys(subQuestionMarks).join(', ')}. System refuses to guess.`);
    }

    const normalized: any = {
      marks: Array.isArray(marksArray) ? marksArray : [],
      totalMarks: input.totalMarks,
      questionNumber: input.questionNumber || '1',
      questionLevelAnswer: questionLevelAnswer,
      marksWithAnswers: marksWithAnswers,
      subQuestionNumbers: subQuestionNumbers,
      subQuestionMarks: subQuestionMarks,
      subQuestionMaxScores: subQuestionMaxScores,
      subQuestionAnswersMap: subQuestionAnswersMap,
      subQuestionMetadata: input.subQuestionMetadata || questionMarksData?.subQuestionMetadata,
      subQuestionTexts: subQuestionTexts,
      alternativeMethod: alternativeMethod,
      hasAlternatives: hasAlternatives,
      parentQuestionMarks: input.parentQuestionMarks,
      isGeneric: input.isGeneric === true,
      ...((input as any).hasIncompleteSubQuestionBudgets ? { hasIncompleteSubQuestionBudgets: true } : {}),
      guidance: input.guidance || questionMarksData?.guidance,
      subQuestionGuidanceMap: input.subQuestionGuidanceMap || questionMarksData?.subQuestionGuidanceMap,
      scoringType: input.scoringType || questionMarksData?.scoringType,
      paradigm: input.paradigm || questionMarksData?.paradigm,
      levels: input.levels || questionMarksData?.levels || questionMarksData?.levelDescriptors || questionMarksData?.bands,
      indicativeContent: input.indicativeContent || questionMarksData?.indicativeContent,
      indicativeStandard: input.indicativeStandard || questionMarksData?.indicativeStandard,
      aoContentBullets: input.aoContentBullets || questionMarksData?.aoContentBullets,
      dualAoBreakdown: input.dualAoBreakdown || questionMarksData?.dualAoBreakdown,
      sourceExtracts: input.sourceExtracts || questionMarksData?.sourceExtracts,
      examinerReport: input.examinerReport || questionMarksData?.examinerReport,
      assessmentObjectives: input.assessmentObjectives || questionMarksData?.assessmentObjectives,
      subjectProfile: input.subjectProfile || questionMarksData?.subjectProfile
    };

    if (normalized.levels || normalized.scoringType === 'SINGLE_AO_LOR' || normalized.scoringType === 'DUAL_AO_LOR') {
      return normalized;
    }

    return expandMarkingScheme(normalized);
  }
  // [Fallback Match]
  if (input.match?.markingScheme?.questionMarks) {
    let marksArray = [];
    if (input.match.markingScheme.questionMarks.marks) marksArray = input.match.markingScheme.questionMarks.marks;
    else if (Array.isArray(input.match.markingScheme.questionMarks)) marksArray = input.match.markingScheme.questionMarks;
    const normalized = {
      marks: Array.isArray(marksArray) ? marksArray : [],
      totalMarks: input.match.marks || 0,
      questionNumber: input.match.questionNumber || '1',
      questionLevelAnswer: input.answer || input.match.answer || input.match.markingScheme.answer,
      parentQuestionMarks: input.match.parentQuestionMarks || input.match.marks,
      subQuestionMetadata: input.subQuestionMetadata || input.match.subQuestionMetadata,
      subQuestionGuidanceMap: input.subQuestionGuidanceMap || input.match.subQuestionGuidanceMap,
      guidance: input.guidance || input.match.guidance,
      scoringType: input.scoringType || input.match.scoringType,
      paradigm: input.paradigm || input.match.paradigm,
      levels: input.levels || input.match.levels || input.match.levelDescriptors || input.match.bands,
      indicativeContent: input.indicativeContent || input.match.indicativeContent,
      indicativeStandard: input.indicativeStandard || input.match.indicativeStandard,
      aoContentBullets: input.aoContentBullets || input.match.aoContentBullets,
      dualAoBreakdown: input.dualAoBreakdown || input.match.dualAoBreakdown,
    };
    return expandMarkingScheme(normalized);
  }
  // [Sub-question Only (Rare but possible)]
  if (input.subQuestionMarks) {
    const normalized = {
      marks: Array.isArray(input.marks) ? input.marks : [],
      totalMarks: input.totalMarks || 0,
      questionNumber: input.questionNumber || input.question_number || '1',
      questionLevelAnswer: input.answer || input.question_answer || undefined,
      subQuestionMarks: input.subQuestionMarks,
      subQuestionMaxScores: input.subQuestionMaxScores,
      subQuestionAnswersMap: input.subQuestionAnswersMap,
      parentQuestionMarks: input.parentQuestionMarks || input.totalMarks,
      subQuestionMetadata: input.subQuestionMetadata,
      subQuestionGuidanceMap: input.subQuestionGuidanceMap,
      guidance: input.guidance,
      scoringType: input.scoringType,
      paradigm: input.paradigm,
      levels: input.levels || input.levelDescriptors || input.bands,
      indicativeContent: input.indicativeContent,
      indicativeStandard: input.indicativeStandard,
      aoContentBullets: input.aoContentBullets,
      dualAoBreakdown: input.dualAoBreakdown,
    };
    return expandMarkingScheme(normalized);
  }
  return null;
}

/**
 * CAO (Correct Answer Only) resolution logic.
 * Replaces 'cao' with the actual answer if available.
 */
function resolveCao(markText: string, normalizedScheme: Partial<NormalizedMarkingScheme>, subKey?: string): string {
  if (!markText) return markText;
  const caoRegex = /\bcao\b/i;
  if (!caoRegex.test(markText)) return markText;

  let replacement: string | undefined;
  if (subKey && normalizedScheme.subQuestionAnswersMap && normalizedScheme.subQuestionAnswersMap[subKey]) {
    replacement = normalizedScheme.subQuestionAnswersMap[subKey];
  }

  if (!replacement && subKey) {
    const label = subKey.replace(/^\d+/, '');
    if (label && normalizedScheme.subQuestionAnswersMap && normalizedScheme.subQuestionAnswersMap[label]) {
      replacement = normalizedScheme.subQuestionAnswersMap[label];
    }
  }

  if (!replacement && (normalizedScheme.questionLevelAnswer || (normalizedScheme as any).answer || (normalizedScheme as any).question_answer)) {
    replacement = normalizedScheme.questionLevelAnswer || (normalizedScheme as any).answer || (normalizedScheme as any).question_answer;
  }

  if (replacement) {
    return markText.replace(caoRegex, replacement);
  }
  return markText;
}

/**
 * Extracts atomic marks (M1, A1, etc.) from a potentially concatenated OCR scheme string.
 */
function extractAtomicMarks(markObj: any, normalizedScheme?: Partial<NormalizedMarkingScheme>, subKey?: string): any[] {
  const mark = String(markObj.mark || '');
  const isNumeric = /^\d+$/.test(mark);
  const comments = String(markObj.comments || '');
  // Support both "B1 for" and "B1:"
  const hasAtomicCodes = /([BMA][1-9]|SC[1-9])\s*(?:for|:)/i.test(comments);

  if (!isNumeric || !hasAtomicCodes) {
    if (normalizedScheme && markObj.answer) {
      markObj.answer = resolveCao(markObj.answer, normalizedScheme, subKey);
    }
    // [OCR-SPECIFIC]: If mark is purely numeric (e.g. "1"), default to "A" prefix (e.g. "A1")
    if (isNumeric && !/^[a-z]/i.test(mark)) {
      return [{ ...markObj, mark: `A${mark}` }];
    }
    return [markObj];
  }

  const results: any[] = [];
  // Updated regex to support both "for" and ":" as separators
  const regex = /([BMA][1-9]|SC[1-9])\s*(?:for|:)\s*((?:(?![BMA][1-9]\s*(?:for|:)|SC[1-9]\s*(?:for|:)|Listing:|Ratios:|Alternative|Fractions).|[\n\r])*)/gi;
  let match;
  let firstPrefix = 'A';

  while ((match = regex.exec(comments)) !== null) {
    const markCode = match[1].toUpperCase();
    if (results.length === 0) {
      firstPrefix = markCode.charAt(0);
    }

    let answerText = match[2].trim().replace(/\n+/g, ' ');
    if (normalizedScheme) {
      answerText = resolveCao(answerText, normalizedScheme, subKey);
    }

    results.push({
      ...markObj, // Preserve existing metadata (question_part, subQuestion)
      mark: markCode,
      value: parseInt(markCode.substring(1)) || 1,
      answer: answerText,
      comments: ''
    });
  }

  const numericTargetMark = parseInt(mark) || 0;
  const currentExtractedTotal = results.reduce((sum, r) => sum + (r.value || 1), 0);
  if (numericTargetMark > currentExtractedTotal) {
    // Use the first prefix found (e.g., B) instead of hardcoded A
    const prefix = firstPrefix || 'A';

    let balancedAnswer = markObj.answer || 'Correct solution.';
    if (normalizedScheme) {
      balancedAnswer = resolveCao(balancedAnswer, normalizedScheme, subKey);
    }

    results.push({
      ...markObj, // Preserve existing metadata (question_part, subQuestion)
      mark: `${prefix}${numericTargetMark - currentExtractedTotal}`,
      value: numericTargetMark - currentExtractedTotal,
      answer: balancedAnswer,
      comments: 'Auto-balanced'
    });
  }
  return results.length > 0 ? results : [markObj];
}

/**
 * Expands a marking scheme by splitting OCR numeric marks into atomic ones
 * while preserving sub-question-level guidance arrays.
 */
function expandMarkingScheme(scheme: NormalizedMarkingScheme): NormalizedMarkingScheme {
  const anyScheme = scheme as any;

  // 1. Expand top-level marks
  const expandedMarks: any[] = [];
  if (scheme.marks) {
    scheme.marks.forEach(m => {
      expandedMarks.push(...extractAtomicMarks(m, scheme));
    });
  }
  scheme.marks = expandedMarks;

  // 2. Expand sub-question marks & preserve sub-question guidance
  if (scheme.subQuestionMarks) {
    const newSubQuestionMarks: { [key: string]: any[] } = {};
    const subQuestionGuidanceMap: { [key: string]: any[] } = anyScheme.subQuestionGuidanceMap || {};

    for (const [subQ, marks] of Object.entries(scheme.subQuestionMarks)) {
      const expandedSubMarks: any[] = [];
      let marksArray = marks;

      if (!Array.isArray(marksArray) && marksArray && typeof marksArray === 'object') {
        if (Array.isArray((marksArray as any).guidance) && (marksArray as any).guidance.length > 0) {
          subQuestionGuidanceMap[subQ] = (marksArray as any).guidance;
        }
        if ((marksArray as any).marks) {
          marksArray = (marksArray as any).marks;
        }
      }

      if (Array.isArray(marksArray)) {
        marksArray.forEach(m => {
          expandedSubMarks.push(...extractAtomicMarks(m, scheme, subQ));
        });
      }
      newSubQuestionMarks[subQ] = expandedSubMarks;
    }

    const subMetaMap = anyScheme.subQuestionMetadata || {};
    for (const [subQ, meta] of Object.entries(subMetaMap)) {
      if ((meta as any)?.guidance && !subQuestionGuidanceMap[subQ]) {
        subQuestionGuidanceMap[subQ] = (meta as any).guidance;
      }
    }

    scheme.subQuestionMarks = newSubQuestionMarks;
    anyScheme.subQuestionGuidanceMap = subQuestionGuidanceMap;
  }

  return scheme;
}
// ========================== END: NORMALIZATION FUNCTION ==========================

// Formatting logic is now handled via MarkingPromptService directly.

export class MarkingInstructionService {
  private static hasLoggedDebugPrompt = false;
  public static lastFullPrompt: { systemPrompt: string; userPrompt: string } | null = null;

  public static resetDebugLog() {
    MarkingInstructionService.hasLoggedDebugPrompt = false;
  }

  /**
   * Helper to extract Y coordinate safely from various block formats
   * */
  private static getBlockY(block: any): number | null {
    if (!block) return null;
    if (block.coordinates?.y !== undefined) return block.coordinates.y;
    if (block.box) {
      if (Array.isArray(block.box) && block.box.length > 1) return block.box[1]; // [x, y, w, h]
      if (block.box.y !== undefined) return block.box.y;
    }
    if (block.geometry?.y !== undefined) return block.geometry.y;
    return null;
  }

  /**
   * DATA INGESTION PROTOCOL (V2 PER-PAGE FENCE)
   * Uses per-page "Fence Post" logic to spatially isolate the current question
   * without letting a start fence on Page N wipe out blocks on Page N+1.
   */
  public static sanitizeOcrBlocks(blocks: any[], questionText: string | null, baseQNum?: string): any[] {
    if (!blocks || !Array.isArray(blocks)) return [];

    // 1. Pre-calculate Y and Sort (Crucial for reading order)
    const sortedBlocks = blocks.map(b => ({
      ...b,
      _y: MarkingInstructionService.getBlockY(b) || 0,
      _pageIdx: (b as any).pageIndex ?? 0,
      _cleanText: (b.text || b.mathpixLatex || b.latex || b.content || '').trim()
    })).sort((a, b) => {
      if (a._pageIdx !== b._pageIdx) return a._pageIdx - b._pageIdx;
      return a._y - b._y;
    });

    const quantityRangeRegex = /^Q\s*\d+\s*(?:to|->|→|–|-|and|,|vs\.?|or|=|<|>|\/)\s*(?:Q\s*\d+|\d)/i;
    const questionWordLandmarkRegex = /^Question\s+0*(\d+)\b/i;
    const strictQLandmarkRegex = /^Q\s*0*(\d+)(?:\s*[.):\]]|\s*$)/i;
    const looseQLandmarkRegex = /^Q\s*0*(\d+)(?!\d|\s*[-·•.]?\s*(?:19|20)\d{2})/i;
    const printedInstrLandmarkRegex = /\[PRINTED_INSTRUCTION\s*\[Q(\d+)[a-z0-9.()]*\]\]/i;
    const extractBlockLandmarkBaseQ = (b: any): string | null => {
      const mPrinted = b._cleanText.match(printedInstrLandmarkRegex);
      if (mPrinted) return mPrinted[1].replace(/^0+(?=\d)/, '');
      if (b._isInstruction && b._associatedQuestion) {
        const mAssoc = String(b._associatedQuestion).trim().match(/^0*(\d+)/);
        if (mAssoc) return mAssoc[1];
      }
      if (!quantityRangeRegex.test(b._cleanText)) {
        const mWord = b._cleanText.match(questionWordLandmarkRegex);
        if (mWord) return mWord[1].replace(/^0+(?=\d)/, '');
        const mStrict = b._cleanText.match(strictQLandmarkRegex);
        if (mStrict) return mStrict[1].replace(/^0+(?=\d)/, '');
        if ((b as any)._isInstruction) {
          const mLoose = b._cleanText.match(looseQLandmarkRegex);
          if (mLoose) return mLoose[1].replace(/^0+(?=\d)/, '');
        }
      }
      return null;
    };
    const normalizedTargetBase = baseQNum
      ? (getBaseQuestionNumber(String(baseQNum)) || String(baseQNum).replace(/^0+(?=\d)/, ''))
      : '';

    // 2. Establish Per-Page Spatial Fences (The "Iron Dome" for Text)
    const isNonFirstSubQuestionLandmark = (b: any, baseQ: string): boolean => {
      if (!baseQ) return false;
      const mPrinted = b._cleanText.match(printedInstrLandmarkRegex);
      const rawTag = mPrinted
        ? b._cleanText.match(/\[PRINTED_INSTRUCTION\s*\[Q([^\]]+)\]\]/i)?.[1]
        : (b._isInstruction && b._associatedQuestion ? String(b._associatedQuestion) : '');
      const cleanTag = String(rawTag || '').trim().replace(/^Q/i, '').replace(/[()\s]/g, '').toLowerCase();
      if (!cleanTag || !cleanTag.startsWith(baseQ)) return false;
      const suffix = cleanTag.slice(baseQ.length);
      if (!suffix) return false;
      // First sub-part (`a`, `i`, `1`, `ai`, `a1`, `.1`) may legitimately start at the top of the question
      if (/^(?:a|i|1)(?![a-z0-9])/i.test(suffix) || /^\.1(?![0-9])/.test(suffix) || /^(?:a|i)[ivx0-9]/i.test(suffix)) {
        return false;
      }
      return true;
    };
    const pageFences = new Map<number, { minValidY: number; maxValidY: number }>();
    const targetHeaderYByPage = new Map<number, number>();
    const hasSeenOtherBaseQOnPage = new Set<number>();
    let hasSeenBaseQ = false;

    if (normalizedTargetBase) {
      for (const b of sortedBlocks) {
        const pageIdx = b._pageIdx;
        if (!pageFences.has(pageIdx)) {
          pageFences.set(pageIdx, { minValidY: 0, maxValidY: Number.MAX_SAFE_INTEGER });
        }
        const fence = pageFences.get(pageIdx)!;
        const foundNum = extractBlockLandmarkBaseQ(b);
        if (foundNum) {
          if (foundNum === normalizedTargetBase) {
            hasSeenBaseQ = true;
            // Do NOT advance minValidY to a non-first sub-question landmark (e.g. `[QT Q1b]`) when no other
            // base question has appeared above it on this page — otherwise Q1a's unheaded diagram is cropped out!
            if (!isNonFirstSubQuestionLandmark(b, normalizedTargetBase) || hasSeenOtherBaseQOnPage.has(pageIdx)) {
              const startY = Math.max(0, b._y - 5);
              fence.minValidY = fence.minValidY === 0 ? startY : Math.min(fence.minValidY, startY);
              if (!targetHeaderYByPage.has(pageIdx) || b._y < targetHeaderYByPage.get(pageIdx)!) {
                targetHeaderYByPage.set(pageIdx, b._y);
              }
            }
          } else {
            hasSeenOtherBaseQOnPage.add(pageIdx);
            if (hasSeenBaseQ && b._y > fence.minValidY) {
              const targetHeaderY = targetHeaderYByPage.get(pageIdx);
              const isSameRowChoiceBoxPeer = targetHeaderY !== undefined && (b._y - targetHeaderY) < 150;
              if (!isSameRowChoiceBoxPeer && b._y < fence.maxValidY) {
                fence.maxValidY = b._y;
              }
            }
          }
        }
      }
    }

    // 3. Filtering & Tagging Pass (with unfenced fail-safe)
    const structuralNoiseRegex = /DO NOT WRITE|Turn over|BLANK PAGE|Total for Question|Barcode|Isbn|Scanned with|CamScanner|^\s*CS\s*$|\\\(\s*_+\s*\\\)|_{3,}|^_+$|^[SP]\s*\d{5}\s*A\s*\d{2,4}$/i;

    const filterPass = (useFences: boolean) => sortedBlocks.map(b => {
      if (useFences && normalizedTargetBase) {
        const fence = pageFences.get(b._pageIdx);
        if (fence && (b._y < fence.minValidY || b._y >= fence.maxValidY)) {
          return null;
        }
      }
      const content = b._cleanText;
      if (!content || structuralNoiseRegex.test(content)) return null;
      const foundLandmarkNum = extractBlockLandmarkBaseQ(b);
      if (foundLandmarkNum && normalizedTargetBase) {
        if (foundLandmarkNum !== normalizedTargetBase) return null;
      }
      if (content.length < 2 && !/\d/.test(content) && !/[a-zA-Z]/.test(content)) return null;
      let isLikelyInstruction = false;
      if ((b as any)._isInstruction) isLikelyInstruction = true;
      const { _y, _pageIdx, _cleanText, ...finalBlock } = b;
      if (isLikelyInstruction) {
        const qLabel = (b as any)._associatedQuestion ? ` [Q${(b as any)._associatedQuestion}]` : '';
        const taggedText = `${content} [PRINTED_INSTRUCTION${qLabel}]`;
        return { ...finalBlock, text: taggedText };
      }
      return { ...finalBlock, text: content };
    }).filter(b => b !== null);

    let result = filterPass(true);
    if (result.length === 0 && sortedBlocks.length > 0) {
      console.warn(`⚠️ [SANITIZE-OCR] Fence pass eliminated all ${sortedBlocks.length} blocks for Q${normalizedTargetBase || baseQNum || 'Unknown'} — falling back to unfenced pass.`);
      result = filterPass(false);
    } else if (sortedBlocks.length > 0 && normalizedTargetBase) {
      // Per-page fail-safe: if fencing wiped all non-instruction content blocks on a page that
      // originally had content (e.g. choice-box header collision), restore that page unfenced.
      const unfenced = filterPass(false);
      const isNonInstr = (b: any) => !String(b?.text || '').includes('[PRINTED_INSTRUCTION');
      const fencedByPage = new Map<number, any[]>();
      const unfencedByPage = new Map<number, any[]>();
      for (const b of result) {
        const pIdx = Number((b as any)?.pageIndex ?? 0);
        if (!fencedByPage.has(pIdx)) fencedByPage.set(pIdx, []);
        fencedByPage.get(pIdx)!.push(b);
      }
      for (const b of unfenced) {
        const pIdx = Number((b as any)?.pageIndex ?? 0);
        if (!unfencedByPage.has(pIdx)) unfencedByPage.set(pIdx, []);
        unfencedByPage.get(pIdx)!.push(b);
      }
      const rescuedPages = new Set<number>();
      for (const [pIdx, pUnfenced] of unfencedByPage.entries()) {
        const unfencedContentCount = pUnfenced.filter(isNonInstr).length;
        const fencedContentCount = (fencedByPage.get(pIdx) || []).filter(isNonInstr).length;
        if (unfencedContentCount > 0 && fencedContentCount === 0) {
          rescuedPages.add(pIdx);
          console.warn(
            `⚠️ [SANITIZE-OCR] Per-page fence eliminated all content blocks on page ${pIdx} for Q${normalizedTargetBase || baseQNum || 'Unknown'} — restoring page unfenced.`
          );
        }
      }
      if (rescuedPages.size > 0) {
        const merged: any[] = [];
        const allPages = Array.from(new Set([...fencedByPage.keys(), ...unfencedByPage.keys()])).sort((a, b) => a - b);
        for (const pIdx of allPages) {
          const pageBlocks = rescuedPages.has(pIdx)
            ? (unfencedByPage.get(pIdx) || [])
            : (fencedByPage.get(pIdx) || []);
          merged.push(...pageBlocks);
        }
        result = merged;
      }
    }

    return result;
  }

  private static extractLiveQuestion(blocks: any[], baseQNum: string): string {
    let questionTextBlocks: string[] = [];
    let foundStart = false;
    const qLandmarkRegex = /^Q\s*(\d+)/i;

    for (const b of blocks) {
      const text = (b.text || b.mathpixLatex || '').trim(); // Robust access
      if (!text) continue;

      if (qLandmarkRegex.test(text)) {
        foundStart = true;
        const content = text.replace(qLandmarkRegex, '').replace(/^[.\s:]+/, '').trim();
        if (content) questionTextBlocks.push(content);
        continue;
      }

      if (foundStart) {
        if (text.startsWith('Q') && /^\d+/.test(text.substring(1))) break;
        if (b.isHandwritten) break;
        if (text.includes('[PRINTED_INSTRUCTION]')) {
          questionTextBlocks.push(text.replace('[PRINTED_INSTRUCTION]', '').trim());
        } else {
          questionTextBlocks.push(text);
        }
        if (questionTextBlocks.length >= 5) break;
      }
    }
    return questionTextBlocks.join(' ').trim();
  }

  // ... (Remaining helper methods unchanged)
  private static extractBudgetFromBlocks(blocks: any[], baseQNum?: string): number | null {
    let active = !baseQNum;
    const qLandmarkRegex = baseQNum ? new RegExp(`^Q\\s*${baseQNum}`, 'i') : null;

    for (const b of blocks) {
      const text = (b.text || '');
      if (qLandmarkRegex && qLandmarkRegex.test(text)) active = true;
      if (!active) continue;

      const match = text.match(/\(Total\s+(\d+)\s+marks\)/i) || text.match(/(\d+)\s+marks/i);
      if (match) return parseInt(match[1]);
    }
    return null;
  }

  private static calculateBasicSimilarity(s1: string, s2: string): number {
    if (!s1 || !s2) return 0;
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim();
    const n1 = norm(s1);
    const n2 = norm(s2);
    if (!n1 || !n2) return 0;
    return stringSimilarity.compareTwoStrings(n1, n2);
  }

  private static formatGeneralMarkingGuidance(guidance: any): string {
    if (!guidance) return '';
    if (typeof guidance === 'string') return guidance;
    let formatted = '## GENERAL MARKING GUIDANCE\n';
    if (guidance.precedence) formatted += `> [!IMPORTANT]\n> **Precedence:** ${guidance.precedence}\n\n`;
    if (guidance.generalPrinciples?.length) {
      formatted += '### General Principles\n';
      guidance.generalPrinciples.forEach((p: string) => formatted += `- ${p}\n`);
      formatted += '\n';
    }
    return formatted;
  }

  // Local helper to format scheme using the original prompt service (with Level-of-Response rubric support)
  public static formatMarkingSchemeForPrompt(
    scheme: NormalizedMarkingScheme,
    options?: {
      subjectFamily?: SubjectFamily;
      paperTitle?: string;
      subjectName?: string;
      examBoard?: string;
      qualification?: string;
      paradigm?: string;
      isMcq?: boolean;
      omitGenericInstructions?: boolean;
      omitOfficialInstructions?: boolean;
    }
  ): string {
    const anyScheme = scheme as any;
    let baseText = MarkingPromptService.formatMarkingSchemeForPrompt(scheme, options);

    if (anyScheme?.levels || anyScheme?.indicativeStandard || anyScheme?.aoContentBullets || anyScheme?.dualAoBreakdown) {
      let lorSection = `\n### LEVEL-OF-RESPONSE MARKING SCHEME (Total Marks: ${scheme.totalMarks || 0})\n`;
      if (anyScheme.scoringType) {
        lorSection += `- **Scoring Mode**: ${anyScheme.scoringType}\n`;
      }
      if (anyScheme.assessmentObjectives) {
        const aoStr = Array.isArray(anyScheme.assessmentObjectives)
          ? anyScheme.assessmentObjectives.join(', ')
          : JSON.stringify(anyScheme.assessmentObjectives);
        lorSection += `- **Assessment Objectives**: ${aoStr}\n`;
      }
      if (anyScheme.dualAoBreakdown) {
        lorSection += `- **Dual-AO Sub-Score Allocation**: ${JSON.stringify(anyScheme.dualAoBreakdown)}\n`;
      }
      if (Array.isArray(anyScheme.levels) && anyScheme.levels.length > 0) {
        lorSection += `\n#### Level Descriptors:\n`;
        anyScheme.levels.forEach((lvl: any) => {
          const range = lvl.minMarks !== undefined && lvl.maxMarks !== undefined
            ? (lvl.minMarks === lvl.maxMarks ? `${lvl.minMarks} marks` : `${lvl.minMarks}–${lvl.maxMarks} marks`)
            : (Array.isArray(lvl.markRange) ? `${lvl.markRange[0]}–${lvl.markRange[1]} marks` : (lvl.marks ? `${lvl.marks} marks` : ''));
          lorSection += `- **Level ${lvl.level ?? ''} (${lvl.label || ''}) [${range}]**:\n`;
          const descList = Array.isArray(lvl.descriptors)
            ? lvl.descriptors
            : (Array.isArray(lvl.skillsDescriptors) ? lvl.skillsDescriptors : []);
          if (descList.length > 0) {
            descList.forEach((d: string) => (lorSection += `  * ${d}\n`));
          } else if (lvl.descriptor) {
            lorSection += `  * ${lvl.descriptor}\n`;
          }
          if (Array.isArray(lvl.indicativeStandard) && lvl.indicativeStandard.length > 0) {
            lorSection += `  * *Indicative Standard*: ${lvl.indicativeStandard.join(' | ')}\n`;
          }
        });
      }
      if (anyScheme.indicativeStandard && typeof anyScheme.indicativeStandard === 'object' && !Array.isArray(anyScheme.indicativeStandard)) {
        lorSection += `\n#### Indicative Standard Exemplars:\n`;
        Object.entries(anyScheme.indicativeStandard).forEach(([levelKey, exemplar]) => {
          lorSection += `- **${levelKey}**:\n  ${String(exemplar).trim()}\n`;
        });
      } else if (Array.isArray(anyScheme.indicativeStandard) && anyScheme.indicativeStandard.length > 0) {
        lorSection += `\n#### Indicative Standard / Content Guidance:\n`;
        anyScheme.indicativeStandard.forEach((item: string) => (lorSection += `- ${item}\n`));
      } else if (typeof anyScheme.indicativeStandard === 'string') {
        lorSection += `\n#### Indicative Standard / Content Guidance:\n${anyScheme.indicativeStandard}\n`;
      }
      if (Array.isArray(anyScheme.aoContentBullets) && anyScheme.aoContentBullets.length > 0) {
        lorSection += `\n#### Indicative Content Bullets:\n`;
        anyScheme.aoContentBullets.forEach((b: string) => (lorSection += `- ${b}\n`));
      }
      baseText = `${ baseText ? baseText + '\n' : '' }${lorSection}`;
    }

    return baseText;
  }

  /**
   * Execute complete marking flow
   */
  static async executeMarking(inputs: MarkingInputs): Promise<MarkingInstructions & {
    usage?: { llmTokens: number };
    cleanedOcrText?: string;
    markingScheme?: any;
    schemeTextForPrompt?: string;
    promptQuestionText?: string; // NEW: Expose the exact prompt text
    overallPerformanceSummary?: string;
    taggedOcrBlocks?: any[];
  }> {
    const { imageData: _imageData, images, model, processedImage, questionDetection, questionText, questionNumber: inputQuestionNumber, sourceImageIndices, tracker, allowedPageUnion } = inputs;

    try {
      let cleanDataForMarking = (processedImage as any).cleanDataForMarking;
      // Robustly get raw OCR text
      const rawOcrText = (processedImage as any).ocrText || (processedImage as any).cleanedOcrText || '';
      const cleanedOcrText = sanitizeOcrArtifacts(rawOcrText);

      if (!cleanDataForMarking || !cleanDataForMarking.steps || cleanDataForMarking.steps.length === 0) {
        console.log('[MARKING INSTRUCTION] No OCR steps found - proceeding with image-only marking');
        cleanDataForMarking = { steps: [], rawOcrText: '' };
      }

      let questionDetectionForNormalization = questionDetection;
      if (questionDetection && Array.isArray(questionDetection)) {
        const currentQNum = inputQuestionNumber || 'Unknown';
        questionDetectionForNormalization = questionDetection.find((q: any) =>
          q.questionNumber === currentQNum ||
          String(q.questionNumber || '').replace(/[a-z]/i, '') === String(currentQNum).replace(/[a-z]/i, '')
        ) || questionDetection[0];
      }

      const normalizedScheme = normalizeMarkingScheme(questionDetectionForNormalization);

      const rawOcrBlocks = (processedImage as any).rawOcrBlocks;
      const classificationStudentWork = (processedImage as any).classificationStudentWork;
      const classificationBlocks = (processedImage as any).classificationBlocks;
      const subQuestionMetadata = (processedImage as any).subQuestionMetadata;

      // Debugs
      /*
      console.log(`\n🔍 [COORD-DEBUG] Inspecting Potential Offset Sources...`);
      let debugQBox = null;
      if (questionDetectionForNormalization) {
        debugQBox = questionDetectionForNormalization.region ||
          questionDetectionForNormalization.box ||
          questionDetectionForNormalization.rect ||
          questionDetectionForNormalization.coordinates;
        console.log(`   👉 QuestionDetection Box:`, debugQBox);
      } else {
        console.log(`   ⚠️ QuestionDetection object is missing or null.`);
      }
      */

      /*
      if (classificationBlocks && classificationBlocks.length > 0) {
        console.log(`   👉 ClassificationBlock[0]:`, classificationBlocks[0]);
      } else {
        console.log(`   ⚠️ ClassificationBlocks array is empty.`);
      }
      */

      let offsetX = 0;
      let offsetY = 0;

      ({ offsetX, offsetY } = MarkingZoneService.calculateGlobalOffset(
        questionDetection,
        questionDetectionForNormalization,
        inputQuestionNumber,
        rawOcrBlocks,
        processedImage
      ));

      const landmarks = (processedImage as any).landmarks || (processedImage as any).zones || [];
      const studentWorkLines = MarkingZoneService.globalizeStudentWorkLines(
        classificationBlocks,
        landmarks,
        cleanDataForMarking,
        offsetX,
        offsetY,
        inputQuestionNumber
      );

      const positionMap = new Map<string, { x: number; y: number; width: number; height: number }>();
      if (studentWorkLines.length > 0) {
        studentWorkLines.forEach(line => {
          positionMap.set(line.text, line.position);
        });
      }

      const normalize = (val: any): string => {
        if (!val) return '';
        return String(val)
          .toLowerCase()
          .replace(/[\s,|+·*∙]+/g, '')   // Remove all spaces, punctuation, and common multiplication dots
          .replace(/[×x✖⨯]/g, 'x')       // Standardize multiplication symbols (including various unicode ones)
          .replace(/\.0+$/g, '')         // Normalize trailing zeros in numbers
          .replace(/(\.\d+?)0+$/g, '$1'); // Normalize deep trailing zeros
      };

      const resolvedExamInfo =
        questionDetection?.match ||
        questionDetection?.questionDetection?.match ||
        (questionDetection as any)?.examDetails ||
        (questionDetection?.subject ? { subject: questionDetection.subject } : undefined);

      const annotationData = await this.generateFromOCR(
        model,
        cleanedOcrText,
        normalizedScheme,
        resolvedExamInfo,
        questionText,
        rawOcrBlocks,
        classificationStudentWork,
        inputQuestionNumber,
        subQuestionMetadata,
        inputs.generalMarkingGuidance,
        _imageData,
        images,
        positionMap,
        sourceImageIndices,
        inputs.subQuestionPageMap,
        allowedPageUnion,
        tracker,
        cleanDataForMarking.steps,
        (processedImage as any).landmarks || [], // Pass landmarks for Sanitization Layer
        inputs.customText,
        (inputs as any).precomputedRawAiResponse,
        inputs.studentInstructionOpts,
        Number((inputs as any).referenceStimulusImageCount || 0)
      );

      if (!annotationData.annotations || !Array.isArray(annotationData.annotations)) {
        throw new Error('AI failed to generate valid annotations array');
      }

      if (annotationData.annotations.length === 0) {
        console.warn(`[MARKING INSTRUCTION] ⚠️ AI returned 0 annotations`);
        return {
          annotations: [],
          usage: {
            llmTokens: annotationData.usage?.llmTokens || 0,
            llmInputTokens: annotationData.usage?.llmInputTokens || 0,
            llmOutputTokens: annotationData.usage?.llmOutputTokens || 0
          },
          cleanedOcrText: cleanedOcrText,
          studentScore: annotationData.studentScore || { totalMarks: 0, awardedMarks: 0, scoreText: '0/0' },
          rubricEvaluation: (annotationData as any).rubricEvaluation,
          subQuestionRubrics: (annotationData as any).subQuestionRubrics,
          scoringMode: (annotationData as any).scoringMode
        } as any;
      }

      const correctedAnnotations = annotationData.annotations;

      // Immutable Pipeline
      const rawAiAnnotations: RawAIAnnotation[] = correctedAnnotations.map((anno: any) => {
        return {
          text: anno.text,
          pageIndex: anno.pageIndex,
          subQuestion: anno.subQuestion,
          visual_position: anno.visual_position,
          line_id: anno.line_id || anno.lineId,
          student_text: anno.student_text,
          classification_text: anno.classification_text,
          action: anno.action,
          reasoning: anno.reasoning,
          line_index: anno.line_index,
          ocr_match_status: anno.ocr_match_status,
          linked_ocr_id: anno.linked_ocr_id,
          linkedOcrId: anno.linkedOcrId,
          bbox: anno.bbox
        };
      });

      const immutableAnnotations = MarkingInstructionService.processAnnotationsImmutable(
        rawAiAnnotations,
        sourceImageIndices || [0],
        annotationData.taggedOcrBlocks || rawOcrBlocks,
        studentWorkLines
      );

      const enrichedAnnotations = MarkingInstructionService.convertToLegacyFormat(immutableAnnotations);

      const { applyVisualStacking } = await import('./AnnotationTransformers.js');
      const stackedAnnotations = applyVisualStacking(enrichedAnnotations);

      stackedAnnotations.sort((a: any, b: any) => {
        const idA = a.line_id || '';
        const idB = b.line_id || '';

        const matchA = idA.match(/block_(\d+)_(\d+)/);
        const matchB = idB.match(/block_(\d+)_(\d+)/);

        if (matchA && matchB) {
          const pageA = parseInt(matchA[1], 10);
          const pageB = parseInt(matchB[1], 10);
          if (pageA !== pageB) return pageA - pageB;
          return parseInt(matchA[2], 10) - parseInt(matchB[2], 10);
        }

        return idA.localeCompare(idB, undefined, { numeric: true, sensitivity: 'base' });
      });

      return {
        step_by_step_evaluation: annotationData.step_by_step_evaluation,
        annotations: stackedAnnotations,
        usage: annotationData.usage || { llmTokens: 0, llmInputTokens: 0, llmOutputTokens: 0 },
        cleanedOcrText: cleanedOcrText,
        studentScore: annotationData.studentScore,
        markingScheme: annotationData.markingScheme,
        schemeTextForPrompt: annotationData.schemeTextForPrompt,
        overallPerformanceSummary: annotationData.overallPerformanceSummary,
        visualObservation: annotationData.visualObservation,
        promptQuestionText: annotationData.promptQuestionText, // [FIX] Clean pass-through
        promptMarkingScheme: annotationData.promptMarkingScheme, // [FIX] Clean pass-through
        globalOffsetX: offsetX,
        globalOffsetY: offsetY,
        taggedOcrBlocks: annotationData.taggedOcrBlocks, // [FIX] Propagate tagged blocks to Executor
        rubricEvaluation: (annotationData as any).rubricEvaluation,
        subQuestionRubrics: (annotationData as any).subQuestionRubrics,
        scoringMode: (annotationData as any).scoringMode,
        handwritingRisks: (annotationData as any).handwritingRisks,
        meta: (annotationData as any).meta,
        _rawAiStatedAwardedMarks: (annotationData as any)._rawAiStatedAwardedMarks,
        hasDensityError: (annotationData as any).hasDensityError,
        schemeMismatchOverride: (annotationData as any).schemeMismatchOverride
      } as any;
    } catch (error) {
      console.error('❌ Marking flow failed:', error);
      throw new Error(`Marking flow failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  // ... (processAnnotationsImmutable, convertToLegacyFormat, replaceCaoWithAnswer, replaceCaoInScheme unchanged) ...
  static processAnnotationsImmutable(
    aiAnnotations: RawAIAnnotation[],
    sourcePages: readonly number[],
    ocrBlocks?: readonly OCRBlock[],
    studentWorkLines?: Array<{ text: string, position?: any }>
  ): readonly ImmutableAnnotation[] {
    const typedSourcePages = sourcePages.map(p => GlobalPageIndex.from(p));
    const immutableAnnotations = processAnnotations(
      aiAnnotations,
      {
        sourcePages: typedSourcePages,
        ocrBlocks,
        studentWorkLines
      }
    );
    return immutableAnnotations;
  }

  static convertToLegacyFormat(
    immutableAnnotations: readonly ImmutableAnnotation[]
  ): any[] {
    return immutableAnnotations.map(toLegacyFormat);
  }


  static async generateFromOCR(
    model: ModelType,
    ocrText: string,
    normalizedScheme?: NormalizedMarkingScheme | null,
    examInfo?: any,
    questionText?: string | null,
    rawOcrBlocks?: Array<{ id: string; text: string; pageIndex: number; coordinates?: { x: number; y: number } }>,
    classificationStudentWork?: string | null,
    inputQuestionNumber?: string,
    subQuestionMetadata?: { hasSubQuestions: boolean; subQuestions: Array<{ part: string; text?: string }>; subQuestionNumbers?: string[] },
    generalMarkingGuidance?: any,
    imageData?: string,
    images?: string[],
    positionMap?: Map<string, { x: number; y: number; width: number; height: number }>,
    sourceImageIndices?: number[],
    subQuestionPageMap?: Record<string, number[]>,
    allowedPageUnion?: number[],
    tracker?: any,
    cleanStudentWorkSteps?: any[],
    landmarks?: Array<{ label: string; y: number }>,
    customText?: string,
    precomputedRawAiResponse?: string,
    studentInstructionOpts?: { isMultiPaperDeferred?: boolean; markedFileName?: string; profile?: import('./MarkingScopeUtils.js').UserInstructionProfile | null },
    referenceStimulusImageCount: number = 0
  ): Promise<MarkingInstructions & { usage?: { llmTokens: number }; cleanedOcrText?: string; markingScheme?: any; schemeTextForPrompt?: string; promptQuestionText?: string; taggedOcrBlocks?: any[] }> {
    const formattedOcrText = MarkingPromptService.formatOcrTextForPrompt(ocrText);
    const formattedGeneralGuidance = this.formatGeneralMarkingGuidance(generalMarkingGuidance);
    const { AI_PROMPTS } = await import('../../config/prompts.js');


    // ❌ REMOVED INJECTION LOGIC
    const currentQNum = inputQuestionNumber || normalizedScheme?.questionNumber || 'Unknown';
    const baseQNum = getBaseQuestionNumber(String(currentQNum)) || String(currentQNum).replace(/[a-z]/gi, '');

    const sanitizedBlocks = this.sanitizeOcrBlocks(rawOcrBlocks || [], questionText || '', baseQNum);

    const anyScheme = normalizedScheme as any;
    const resolvedProfile: SubjectProfile = anyScheme?.subjectProfile || resolveSubjectProfile({
      detectedSubject: examInfo?.detectedSubject,
      subject: examInfo?.subject || examInfo?.qualification,
      paperCode: examInfo?.paperCode || examInfo?.examCode,
      paperTitle: examInfo?.paperTitle,
      rawTextHint: `${questionText || ''} ${anyScheme?.questionLevelAnswer || ''}`
    });

    const isEnglishLoRMode = resolvedProfile.key === 'ENGLISH_LANGUAGE';
    const isUniversalByomsMode =
      resolvedProfile.key === 'UNIVERSAL_BYOMS' ||
      resolvedProfile.key === 'ENGLISH_LITERATURE';

    const hasMarkingScheme = normalizedScheme !== null &&
      normalizedScheme !== undefined &&
      (normalizedScheme.marks.length > 0 ||
        (normalizedScheme.subQuestionMarks && Object.keys(normalizedScheme.subQuestionMarks).length > 0) ||
        Boolean(anyScheme?.levels) ||
        Boolean(anyScheme?.indicativeStandard) ||
        isEnglishLoRMode);

    let systemPrompt: string;
    let userPrompt: string;
    let schemeText: string | undefined;

    // Lifted variables for return scope
    let structuredQuestionText = '';
    let liveQuestion = '';

    const preSubQCorpus = normalizedScheme?.subQuestionTexts
      ? Object.values(normalizedScheme.subQuestionTexts).filter(Boolean).join('\n')
      : '';
    const questionTextCorpusForWire = [questionText || '', preSubQCorpus].filter(Boolean).join('\n');

    // [CLEAN-PROMPT-FIX]: Filter and map sub-question page assignments using the common adapter.
    const {
      filteredSubQuestionPageMap,
      promptBlocks,
      promptStudentWork
    } = MarkingPromptAdapter.prepareRelativePrompt({
      sourceImageIndices,
      subQuestionPageMap,
      questionNumber: inputQuestionNumber,
      model,
      processedImage: {
        rawOcrBlocks: sanitizedBlocks,
        classificationStudentWork,
        questionTextCorpus: questionTextCorpusForWire
      } as any
    });

    if (isEnglishLoRMode) {
      const englishPrompt = AI_PROMPTS.markingInstructions.englishLoR;
      const subjectKey = 'ENGLISH_LANGUAGE';
      systemPrompt = englishPrompt.system(subjectKey);

      schemeText = (normalizedScheme && !normalizedScheme.isGeneric)
        ? this.formatMarkingSchemeForPrompt(normalizedScheme)
        : '';
      liveQuestion = this.extractLiveQuestion(sanitizedBlocks, baseQNum);

      if (questionText) {
        structuredQuestionText += `**[${baseQNum}]**: ${questionText}\n\n`;
      }
      if (normalizedScheme?.subQuestionTexts) {
        Object.keys(normalizedScheme.subQuestionTexts).sort((a, b) => getQuestionSortValue(a) - getQuestionSortValue(b)).forEach(key => {
          const text = normalizedScheme.subQuestionTexts![key];
          if (text) {
            const displayKey = combineQuestionAndPart(baseQNum, key);
            structuredQuestionText += `**[${displayKey}]**: ${text}\n\n`;
          }
        });
      }

      const rawExtracts = anyScheme?.sourceExtracts || examInfo?.sourceExtracts;
      const sourceExtractsText = Array.isArray(rawExtracts)
        ? rawExtracts.map((ex: any) => `### ${ex.id || 'Extract'}: ${ex.title || ''}\n${ex.fullText || ex.text || ''}`).join('\n\n')
        : (typeof rawExtracts === 'string' ? rawExtracts : '');

      const rawExaminerReport = anyScheme?.examinerReport || examInfo?.examinerReport;
      const examinerReportText = MarkingPromptService.formatExaminerReport(rawExaminerReport);

      userPrompt = englishPrompt.user({
        qNum: currentQNum,
        questionText: structuredQuestionText.trim() || questionText || liveQuestion || 'See attached question page(s)',
        schemeText: schemeText || '',
        sourceExtractsText,
        examinerReportText,
        studentWork: promptStudentWork || classificationStudentWork || formattedOcrText || 'No student work text extracted',
        ocrBlocks: promptBlocks,
        pageMap: filteredSubQuestionPageMap,
        generalGuidance: formattedGeneralGuidance,
        subjectKey,
        paperCode: examInfo?.paperCode || examInfo?.examCode || anyScheme?.paperCode || anyScheme?.examDetails?.paperCode,
        totalMarks: normalizedScheme?.totalMarks
      });
    } else if (hasMarkingScheme && normalizedScheme && isUniversalByomsMode) {
      const universalPrompt = AI_PROMPTS.markingInstructions.universalByoms;
      const rawSubject =
        examInfo?.subject ||
        (normalizedScheme as any)?.subject ||
        (normalizedScheme as any)?.examDetails?.subject;
      const effectiveSubjectName =
        (rawSubject && !/universal subject/i.test(rawSubject))
          ? rawSubject
          : (resolvedProfile.displayName || 'General Subject');
      const effectiveBoard = examInfo?.examBoard || (normalizedScheme as any)?.examDetails?.board;
      const effectiveQualification = examInfo?.qualification || (normalizedScheme as any)?.examDetails?.qualification;
      const effectivePaperCode = examInfo?.paperCode || examInfo?.examCode || (normalizedScheme as any)?.examDetails?.paperCode;
      const subjectFamily = resolveSubjectFamily(effectiveSubjectName, effectivePaperCode);

      const activePrimitives = inferTaskPrimitives({
        normalizedScheme,
        questionText: [questionText || '', structuredQuestionText].join('\n'),
        subQuestionTexts: normalizedScheme?.subQuestionTexts,
        hasStudentDrawing: Boolean(promptStudentWork && promptStudentWork.includes('[DRAWING]')),
        subjectFamily
      });

      systemPrompt = universalPrompt.system(effectiveSubjectName, {
        examBoard: effectiveBoard,
        qualification: effectiveQualification,
        subjectFamily,
        activePrimitives
      });

      const looksLikeMcq =
        /\bA\.\s+[\s\S]*\bB\.\s+[\s\S]*\bC\.\s+[\s\S]*\bD\.\s+/i.test(questionText || '') &&
        (!normalizedScheme.totalMarks || normalizedScheme.totalMarks <= 1);

      schemeText = this.formatMarkingSchemeForPrompt(normalizedScheme, {
        subjectFamily,
        paperTitle: examInfo?.paperTitle || (normalizedScheme as any)?.paperTitle,
        subjectName: effectiveSubjectName,
        examBoard: effectiveBoard,
        qualification: effectiveQualification,
        paradigm: looksLikeMcq ? 'POINT_BASED' : undefined,
        isMcq: looksLikeMcq
      });
      liveQuestion = this.extractLiveQuestion(sanitizedBlocks, baseQNum);

      if (questionText) {
        structuredQuestionText += `**[${baseQNum}]**: ${questionText}\n\n`;
      }

      // Always append subQuestionTexts (matching English & Maths branches) because
      // MarkingPromptAdapter compacts printed question lines in RAW OCR BLOCKS to `[QT ...]` dividers.
      if (normalizedScheme?.subQuestionTexts) {
        Object.keys(normalizedScheme.subQuestionTexts).sort((a, b) => getQuestionSortValue(a) - getQuestionSortValue(b)).forEach(key => {
          const text = normalizedScheme.subQuestionTexts![key];
          if (text) {
            const displayKey = combineQuestionAndPart(baseQNum, key);
            if (displayKey === baseQNum && questionText && text.trim() === questionText.trim()) return;
            structuredQuestionText += `**[${displayKey}]**: ${text}\n\n`;
          }
        });
      }

      const rawContextExtracts = anyScheme?.sourceExtracts || anyScheme?.contextInsert || examInfo?.sourceExtracts || examInfo?.contextInsert;
      const contextInsertSection = Array.isArray(rawContextExtracts)
        ? rawContextExtracts.map((ex: any) => `### ${ex.id || 'Source'}: ${ex.title || ''}\n${ex.fullText || ex.text || ''}`).join('\n\n')
        : (typeof rawContextExtracts === 'string' && rawContextExtracts.trim() ? rawContextExtracts.trim() : '');
      const finalUniversalQuestionText = [
        structuredQuestionText.trim() || questionText || liveQuestion || 'See attached question page(s)',
        contextInsertSection ? `\n### SOURCE / DATA INSERT\n${contextInsertSection}` : ''
      ].filter(Boolean).join('\n');

      const rawUniversalEr = anyScheme?.examinerReport || examInfo?.examinerReport;
      const formattedUniversalEr = MarkingPromptService.formatExaminerReport(rawUniversalEr);
      const cappedUniversalEr = formattedUniversalEr.length > 900
        ? `${formattedUniversalEr.slice(0, 897).trimEnd()}...`
        : formattedUniversalEr;

      userPrompt = universalPrompt.user(
        currentQNum,
        schemeText,
        promptStudentWork || 'No student work provided',
        promptBlocks,
        finalUniversalQuestionText,
        filteredSubQuestionPageMap as any,
        formattedGeneralGuidance,
        effectiveSubjectName,
        cappedUniversalEr
      );
    } else if (hasMarkingScheme && normalizedScheme) {
      const prompt = AI_PROMPTS.markingInstructions.withMarkingScheme;
      systemPrompt = typeof prompt.system === 'function' ? prompt.system(normalizedScheme.isGeneric === true) : prompt.system;

      schemeText = this.formatMarkingSchemeForPrompt(normalizedScheme, {
        subjectFamily: 'QUANTITATIVE'
      });
      const rawMathsEr = anyScheme?.examinerReport || examInfo?.examinerReport;
      const formattedMathsEr = MarkingPromptService.formatExaminerReport(rawMathsEr);
      if (formattedMathsEr) {
        const cappedMathsEr = formattedMathsEr.length > 700
          ? `${formattedMathsEr.slice(0, 697).trimEnd()}...`
          : formattedMathsEr;
        schemeText += `\n\n## CHIEF EXAMINER REPORT INSIGHTS\n${cappedMathsEr}`;
      }

      liveQuestion = this.extractLiveQuestion(sanitizedBlocks, baseQNum);

      if (questionText) {
        structuredQuestionText += `**[${baseQNum}]**: ${questionText}\n\n`;
      }

      if (normalizedScheme.subQuestionTexts) {
        Object.keys(normalizedScheme.subQuestionTexts).sort((a, b) => getQuestionSortValue(a) - getQuestionSortValue(b)).forEach(key => {
          const text = normalizedScheme.subQuestionTexts![key];
          if (text) {
            const displayKey = combineQuestionAndPart(baseQNum, key);
            structuredQuestionText += `**[${displayKey}]**: ${text}\n\n`;
          }
        });
      }

      userPrompt = prompt.user(
        currentQNum,
        schemeText,
        promptStudentWork || 'No student work provided',
        promptBlocks,
        structuredQuestionText.trim() || questionText || liveQuestion || 'See attached question page(s)',
        filteredSubQuestionPageMap as any,
        formattedGeneralGuidance,
        normalizedScheme.isGeneric === true
      );
    } else {
      const basicPrompt = AI_PROMPTS.markingInstructions.basic;
      systemPrompt = basicPrompt.system;
      userPrompt = basicPrompt.user(formattedOcrText, classificationStudentWork || 'No student work provided');
    }

    // Inject Mandatory User Instructions prominently near the top of the user prompt with explicit precedence
    const studentInstructionBlock = MarkingPromptService.formatStudentInstruction(customText, studentInstructionOpts);
    if (studentInstructionBlock) {
      systemPrompt += `\n\nINSTRUCTION PRECEDENCE ORDER:\n1. User-uploaded marking scheme (when attached) and \`MANDATORY USER INSTRUCTIONS\` (strictness, focus areas, language, detail level, ignoring teacher ink, custom marking scheme)\n2. Official marking scheme criteria (default exam-board standard where not overridden by #1)\n3. Standard exam-board accuracy guardrails and JSON output schema`;
      userPrompt = `${studentInstructionBlock.trim()}\n\n${userPrompt}`;
    }

    // Note trailing read-only reference stimulus/insert images so the AI inspects them without annotating them
    if (referenceStimulusImageCount > 0 && Array.isArray(images) && images.length > referenceStimulusImageCount) {
      const studentCount = images.length - referenceStimulusImageCount;
      userPrompt += `\n\n> [REFERENCE STIMULUS IMAGES]: The final ${referenceStimulusImageCount} attached image(s) (image #${studentCount + 1}–#${images.length}) are READ-ONLY Source Booklet / Figure reference pages. Inspect them for data/diagrams, NEVER place annotations on them, and keep all \`p0_/\`/\`p1_/\` IDs strictly referencing the first ${studentCount} student answer image(s).`;
    }

    // Append Zero-False-Positive Vision Handwriting Risk instruction on all image-based marking calls
    if (imageData && imageData.trim() !== '') {
      const { HANDWRITING_RISK_SYSTEM_INSTRUCTION } = await import('./HandwritingQualityService.js');
      systemPrompt += HANDWRITING_RISK_SYSTEM_INSTRUCTION;
    }

    const logUserPrompt = process.env.LOG_AI_MARKING_USER_PROMPT === 'true';
    const logSystemPrompt = process.env.LOG_AI_MARKING_SYSTEM_PROMPT === 'true';
    const logResponse = process.env.LOG_AI_MARKING_RESPONSE === 'true';
    const hasPrecomputedBatchResponse =
      typeof precomputedRawAiResponse === 'string' && precomputedRawAiResponse.trim().startsWith('{');

    if ((logUserPrompt || logSystemPrompt) && !hasPrecomputedBatchResponse) {
      console.log('\n🚀 [PROMPT-ALIGNMENT] FINAL AI PROMPT SENT TO MODEL:');
      console.log('==================================================================');
      if (logSystemPrompt) {
        console.log('SYSTEM PROMPT:\n', systemPrompt);
        if (logUserPrompt) console.log('------------------------------------------------------------------');
      } else {
        console.log('SYSTEM PROMPT: [REDACTED] (Set LOG_AI_MARKING_SYSTEM_PROMPT=true to enable)');
        if (logUserPrompt) console.log('------------------------------------------------------------------');
      }

      if (logUserPrompt) {
        console.log('USER PROMPT:\n', userPrompt);
      }
      console.log('==================================================================\n');
    }

    MarkingInstructionService.lastFullPrompt = { systemPrompt, userPrompt };

    const { ModelProvider } = await import('../../utils/ModelProvider.js');
    let res;

    if (typeof precomputedRawAiResponse === 'string' && precomputedRawAiResponse.trim().startsWith('{')) {
      res = {
        content: precomputedRawAiResponse,
        usageTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        isTruncated: false
      };
    } else if (imageData && imageData.trim() !== '') {
      const isOpenAI = model && model.toString().startsWith('openai-');
      
      try {
        if (isOpenAI) {
          let openaiModel = model.toString().replace('openai-', '');
          const visionResult = await ModelProvider.callOpenAIChat(systemPrompt, userPrompt, imageData, openaiModel, true, tracker, 'marking');
          res = { content: visionResult.content, usageTokens: visionResult.usageTokens, inputTokens: visionResult.inputTokens, outputTokens: visionResult.outputTokens };
        } else {
          const { isGenericVisualDiagramMcq } = await import('./MarkingHelpers.js');
          const rawImageList = (images && images.length > 0) ? images : [imageData];
          const schemeBudgetMarks = Number(normalizedScheme?.totalMarks || normalizedScheme?.parentQuestionMarks || 0);
          const isSingleMarkTextOptionMcq =
            schemeBudgetMarks === 1 &&
            Boolean(schemeText && /\b(?:only\s+correct\s+answer\s+is|correct\s+(?:answer|option)\s+is)\s+[A-H]\b/i.test(schemeText)) &&
            !/\b(?:which\s+(?:diagram|graph|drawing|figure|sketch|arrow|circuit|wave|line|picture|image)|draw\s+(?:one\s+)?(?:straight\s+)?line)\b/i.test(questionText || '');
          const needsLoRThinking = isEnglishLoRMode || hasLevelOfResponseSubQuestion(normalizedScheme, 6);
          const diagramCheckText = `${structuredQuestionText || ''}\n${questionText || ''}\n${liveQuestion || ''}`;
          const hasStudentDrawingTag =
            Boolean(promptStudentWork && promptStudentWork.includes('[DRAWING]')) ||
            /\bp\d+_visual_drawing_/.test(userPrompt);
          const subQuestionCountForMcq = Object.entries(normalizedScheme?.subQuestionMaxScores || {}).filter(([k, v]) => {
            const ck = String(k || '').trim().replace(/^Q/i, '').replace(/^0+(?=\d)/, '');
            const baseCk = String(currentQNum || '').trim().replace(/^Q/i, '').replace(/^0+(?=\d)/, '');
            return ck && ck !== baseCk && Number(v) > 0;
          }).length;
          const isGenericVisualMcq = isGenericVisualDiagramMcq({
            isGeneric: Boolean(normalizedScheme?.isGeneric),
            totalMarks: schemeBudgetMarks,
            subQuestionCount: subQuestionCountForMcq,
            questionText: diagramCheckText,
            studentWorkText: promptStudentWork,
            rawOcrBlocks: sanitizedBlocks,
          });
          const needsVisualDiagramThinking =
            isGenericVisualMcq || (
              !isSingleMarkTextOptionMcq && (
                hasStudentDrawingTag ||
                /\bwhich\s+(?:diagram|graph|drawing|figure|sketch|arrow|circuit|wave|line|box|picture|image)\b/i.test(diagramCheckText) ||
                /\bdraw\s+(?:one\s+)?(?:straight\s+)?line\b/i.test(diagramCheckText)
              )
            );

          // Adaptive image sizing: preserve full-res images for relative pages containing [DRAWING]/diagrams,
          // and downscale pure-prose / checkbox pages to crisp 1200px WebP (~50% fewer vision tile tokens, 0 index shift).
          const drawingRelPageSet = new Set<number>();
          if (isGenericVisualMcq) {
            drawingRelPageSet.add(0);
          } else if (needsVisualDiagramThinking) {
            const drawRegex = /\bp(\d+)_visual_drawing_/g;
            let dm: RegExpExecArray | null;
            while ((dm = drawRegex.exec(userPrompt)) !== null) {
              drawingRelPageSet.add(parseInt(dm[1], 10));
            }
            if (drawingRelPageSet.size === 0) {
              rawImageList.forEach((_, idx) => drawingRelPageSet.add(idx));
            }
          }
          const isTestEnv = process.env.NODE_ENV === 'test';
          const { ImageUtils } = await import('../../utils/ImageUtils.js');
          const optimizedImageList = isTestEnv
            ? [...rawImageList]
            : await Promise.all(
                rawImageList.map(async (img, relIdx) => {
                  if (!img || drawingRelPageSet.has(relIdx)) return img;
                  const targetMaxDim = isSingleMarkTextOptionMcq ? 1024 : 1200;
                  return ImageUtils.createLightweightCopy(img, targetMaxDim).catch(() => img);
                })
              );

          // Per-page Gemini 4 mediaResolution: keep ULTRA_HIGH for solo Generic visual-diagram MCQs,
          // HIGH (1,120 tok/page) for [DRAWING] pages/visual tick-box MCQs/pages without clean OCR text,
          // and MEDIUM (560 tok/page) on OCR-backed prose/handwriting pages.
          const hasExtractedTranscript =
            (Array.isArray(cleanStudentWorkSteps) && cleanStudentWorkSteps.length > 0) ||
            Boolean(classificationStudentWork && classificationStudentWork.trim().length > 20);
          const imageMediaResolutions: Array<'MEDIUM' | 'HIGH' | 'ULTRA_HIGH'> = optimizedImageList.map((_, relIdx) =>
            isGenericVisualMcq && relIdx === 0
              ? 'ULTRA_HIGH'
              : (drawingRelPageSet.has(relIdx) || isSingleMarkTextOptionMcq || !hasExtractedTranscript ? 'HIGH' : 'MEDIUM')
          );

          // Zoomed diagram crop attachment (cassette-safe in tests unless FORCE_VISUAL_MCQ_CROP=true)
          let effectiveUserPrompt = userPrompt;
          if (
            isGenericVisualMcq &&
            rawImageList.length === 1 &&
            (!isTestEnv || process.env.FORCE_VISUAL_MCQ_CROP === 'true')
          ) {
            const zoomedCrop = await ImageUtils.cropQuestionBand(rawImageList[0], sanitizedBlocks);
            if (zoomedCrop) {
              optimizedImageList.push(zoomedCrop);
              imageMediaResolutions.push('ULTRA_HIGH');
              effectiveUserPrompt += `\n\n[ZOOMED DIAGRAM CLOSE-UP]: Attached Image 2 is a zoomed-in close-up of Question ${currentQNum}'s diagram and options. Inspect it closely to verify exact arrowhead directions, labels, curves, and symbols; keep all output pageIndex: 0 and p0_... IDs.`;
              console.log(`🔬 [VISUAL-MCQ-ZOOM] Q${currentQNum}: Attached zoomed diagram crop with ULTRA_HIGH resolution & MEDIUM thinking.`);
            }
          }
          const imageInput = optimizedImageList.length === 1 && !(images && images.length > 0)
            ? optimizedImageList[0]
            : optimizedImageList;

          // Adaptive Marking thinking budget (accuracy-first):
          // - Generic visual-diagram MCQs use MEDIUM thinking (ModelProvider rank guard preserves HIGH on thinking/pro).
          // - On fast / gemini-helium, reserve forced MINIMAL thinking strictly for trivial <= 2 mark official-MS items.
          // - 3m+ multi-step, Generic no-MS, LoR essays, diagrams, and proofs keep LOW (and pro/thinking keep HIGH).
          const modelStrLower = String(model || '').toLowerCase();
          const isFastHeliumTier = modelStrLower === 'fast' || modelStrLower === 'auto' || modelStrLower.includes('gemini-helium');
          const isRoutineOfficialShortAnswer =
            process.env.DISABLE_ADAPTIVE_MARKING_THINKING !== 'true' &&
            isFastHeliumTier &&
            Boolean(normalizedScheme && !normalizedScheme.isGeneric) &&
            !needsLoRThinking &&
            !needsVisualDiagramThinking &&
            schemeBudgetMarks > 0 &&
            schemeBudgetMarks <= 2 &&
            !/\b(show\s+that|prove\s+that|hence\s+show|derive|sketch\s+the\s+graph)\b/i.test(diagramCheckText);
          const resolvedThinkingOverride = isGenericVisualMcq
            ? 'MEDIUM'
            : (needsLoRThinking || needsVisualDiagramThinking)
              ? 'LOW'
              : isRoutineOfficialShortAnswer
                ? 'MINIMAL'
                : undefined;
          let visionResult = await ModelProvider.callGeminiChat(
            systemPrompt,
            effectiveUserPrompt,
            imageInput,
            model,
            true,
            tracker,
            'marking',
            resolvedThinkingOverride,
            isTestEnv
              ? (isRoutineOfficialShortAnswer ? { forceThinkingLevel: true } : undefined)
              : { imageMediaResolutions, ...(isRoutineOfficialShortAnswer ? { forceThinkingLevel: true } : {}) }
          );

          // Dynamic MAX_TOKENS recovery: retry once with 32,768 maxOutputTokens whenever output truncated,
          // preserving imageMediaResolutions AND never downgrading paid thinking/pro (HIGH) tiers to LOW.
          if (visionResult.finishReason === 'MAX_TOKENS') {
            console.warn(
              `🔄 [MARKING MAX_TOKENS RETRY] Q${currentQNum} hit MAX_TOKENS — retrying once with maxOutputTokens=32768 (preserving tier thinking & mediaResolution)...`
            );
            const retryThinkingOverride = isRoutineOfficialShortAnswer ? 'LOW' : undefined;
            const retryResult = await ModelProvider.callGeminiChat(
              systemPrompt,
              effectiveUserPrompt,
              imageInput,
              model,
              true,
              tracker,
              'marking',
              retryThinkingOverride,
              {
                maxOutputTokensOverride: 32768,
                ...(isTestEnv ? {} : { imageMediaResolutions })
              }
            );
            visionResult = {
              ...retryResult,
              usageTokens: (visionResult.usageTokens || 0) + (retryResult.usageTokens || 0),
              inputTokens: (visionResult.inputTokens || 0) + (retryResult.inputTokens || 0),
              outputTokens: (visionResult.outputTokens || 0) + (retryResult.outputTokens || 0),
            };
          }

          res = { content: visionResult.content, usageTokens: visionResult.usageTokens, inputTokens: visionResult.inputTokens, outputTokens: visionResult.outputTokens, isTruncated: visionResult.finishReason === 'MAX_TOKENS' };
        }
      } catch (error: any) {
        if (error.message && error.message.includes('MAX_TOKENS_EXCEEDED')) {
          console.warn(`\n\x1b[31m❌ [MARKING] MAX_TOKENS hit. Attempting to salvage partial content.\x1b[0m\n`);
          if (error.partialContent) {
            console.log(`\n=================== TRUNCATED CONTENT DUMP ===================`);
            console.log(error.partialContent.substring(error.partialContent.length - 2000));
            console.log(`==============================================================\n`);
            res = { 
              content: error.partialContent, 
              usageTokens: 8192, 
              inputTokens: 0, 
              outputTokens: 8192, 
              isTruncated: true 
            };
          } else {
            throw new Error("MANUAL_REVIEW_REQUIRED_TOO_DENSE: The student's work or table layout is too dense for auto-marking.");
          }
        } else {
          throw error;
        }
      }
    } else {
      res = await ModelProvider.callText(systemPrompt, userPrompt, model, true, tracker, 'marking');
    }

    if (logResponse) {
      console.log('\n========================================');
      console.log('[LOG-DEBUG] Raw AI MARKING JSON Response');
      console.log('----------------------------------------');
      console.log(res.content);
      console.log('========================================\n');
    }

    const jsonString = MarkingResultParser.extractJsonFromResponse(res.content);
    let parsedResponse;
    try {
      parsedResponse = MarkingResultParser.repairJson(jsonString, (res as any).isTruncated);
    } catch (parseError: any) {
      // 1. Log the EXACT error from the JSON parser
      console.error(`🚨 [JSON PARSE ERROR] ${parseError.message}`);
      
      // 2. Dump the final 1,000 characters of the raw string to see the exact cut-off point
      const stringTail = jsonString.length > 1000 
          ? '...' + jsonString.substring(jsonString.length - 1000) 
          : jsonString;
      
      console.error(`🚨 [RAW LLM TAIL END]:\n${stringTail}\n`);
      console.error(`🚨 [STRING LENGTH]: ${jsonString.length} characters`);

      if ((res as any).isTruncated) {
        throw new Error("MANUAL_REVIEW_REQUIRED_TOO_DENSE: The student's work or table layout is too dense for auto-marking.");
      } else {
        throw new Error(`AI failed to generate valid JSON. Raw output tail: ${stringTail.substring(stringTail.length - 200)}`);
      }
    }

    if ((res as any).isTruncated && parsedResponse?.annotations?.length > 0) {
      // Pop the last annotation because it is highly likely to be partially written and corrupted
      parsedResponse.annotations.pop();
    }

    // [RELATIVE-ADAPTER]: Map relative response indices back to physical truth FIRST,
    // so both `student_text` hydration and postProcessMarkingResponse match physical IDs/pages.
    if (parsedResponse?.annotations && sourceImageIndices) {
      MarkingPromptAdapter.restorePhysicalTruth(parsedResponse.annotations, sourceImageIndices);
      if (Array.isArray(parsedResponse.handwritingRisks) && parsedResponse.handwritingRisks.length > 0) {
        MarkingPromptAdapter.restorePhysicalTruth(parsedResponse.handwritingRisks, sourceImageIndices);
      }
      const isQ23 = String(inputQuestionNumber).includes('23');
      if (isQ23) {
        console.log(`🕵️ [ADAPTER-TRACE] Restored IDs for Q${inputQuestionNumber}:`, parsedResponse.annotations.map((a: any) => ({ line_id: a.line_id, ocr: a.linked_ocr_id, p: a.pageIndex })));
      }
    }

    // Hydrate omitted `student_text` in memory AFTER restorePhysicalTruth, keying on `line_id`/`lineId`/`id` and physical OCR IDs
    if (Array.isArray(parsedResponse?.annotations)) {
      const stepTextById = new Map<string, string>();
      if (Array.isArray(cleanStudentWorkSteps)) {
        for (const st of cleanStudentWorkSteps as any[]) {
          const stepKey = st?.line_id || st?.lineId || st?.id;
          const stepTxt = st?.text || st?.content;
          if (stepKey && stepTxt) stepTextById.set(String(stepKey), String(stepTxt));
        }
      }
      const ocrTextById = new Map<string, string>();
      if (Array.isArray(sanitizedBlocks)) {
        for (const b of sanitizedBlocks as any[]) {
          const ocrKey = b?.globalBlockId || b?.id;
          if (ocrKey && b?.text) ocrTextById.set(String(ocrKey), String(b.text));
          if (b?.id && b?.text) ocrTextById.set(String(b.id), String(b.text));
        }
      }
      for (const anno of parsedResponse.annotations) {
        if (!anno.student_text) {
          const fromStep = anno.line_id ? stepTextById.get(String(anno.line_id)) : undefined;
          const fromOcr = anno.linked_ocr_id ? ocrTextById.get(String(anno.linked_ocr_id)) : undefined;
          if (fromStep || fromOcr) {
            anno.student_text = fromStep || fromOcr || '';
          }
        }
      }
    }

    parsedResponse = MarkingResultParser.postProcessMarkingResponse(parsedResponse, normalizedScheme, subQuestionPageMap || {}, inputQuestionNumber || '');

    // 🛡️ [STANDALONE-LOR-SUBQUESTION-SANITIZER]:
    // If a question has no sub-questions in the scheme or metadata (e.g. English Q2, Q3, Q4, Q5),
    // clear hallucinated AO-derived subQuestion labels like "4.4" (from Q4 + AO4) so they don't spawn phantom sub-rows.
    // Chunked LoR sub-questions (e.g. Q10d) DO have real sub-questions and MUST keep their label.
    const hasRealSubQuestions = hasRealSubQuestionsForSanitizer({
      baseQNum: String(baseQNum || ''),
      subQuestionMaxScores: normalizedScheme?.subQuestionMaxScores,
      subQuestionPageMap,
      subQuestionMetadata,
    });
    if (!hasRealSubQuestions && Array.isArray(parsedResponse?.annotations)) {
      parsedResponse.annotations.forEach((a: any) => {
        a.subQuestion = '';
      });
    }

    if (!parsedResponse || !parsedResponse.annotations) {
      console.error(`🚨 [ANNOTATIONS MISSING] The AI returned this object instead:\n`, JSON.stringify(parsedResponse, null, 2));
      throw new Error('AI failed to generate valid annotations array. See logs for raw output.');
    }

    // [DEBUG] Strict Prompt Text Trace
    const finalPromptText = (hasMarkingScheme && normalizedScheme) ? structuredQuestionText : formattedOcrText;

    const resultObj: any = {
      annotations: parsedResponse.annotations,
      usage: {
        llmTokens: res.usageTokens || 0,
        llmInputTokens: res.inputTokens || 0,
        llmOutputTokens: res.outputTokens || 0
      },
      cleanedOcrText: ocrText,
      markingScheme: normalizedScheme,
      schemeTextForPrompt: schemeText,
      promptMarkingScheme: schemeText,
      studentScore: parsedResponse.studentScore || { totalMarks: 0, awardedMarks: 0, scoreText: '0/0' },
      _rawAiStatedAwardedMarks: (parsedResponse as any)._rawAiStatedAwardedMarks,
      meta: parsedResponse.meta,
      visualObservation: parsedResponse.visualObservation,
      promptQuestionText: finalPromptText,
      taggedOcrBlocks: sanitizedBlocks, // [FIX] Propagate tagged blocks upstream
      rubricEvaluation: parsedResponse.rubricEvaluation,
      scoringMode: parsedResponse.scoringMode,
      subQuestionRubrics: parsedResponse.subQuestionRubrics || undefined,
      handwritingRisks: Array.isArray(parsedResponse.handwritingRisks) ? parsedResponse.handwritingRisks : [],
      schemeMismatchOverride: Boolean(parsedResponse.schemeMismatchOverride),
      overallPerformanceSummary: parsedResponse.overallFeedback || parsedResponse.overallPerformanceSummary || undefined
    };

    if ((res as any).isTruncated) {
      // It was salvaged, so it's NOT a full error, but it has a density error
      resultObj.hasDensityError = true;
    }

    return resultObj;
  }
}