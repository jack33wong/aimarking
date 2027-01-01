/**
 * Marking Scheme Orchestration Service
 * Handles question detection, grouping, and marking scheme lookup/merging
 * * * CRITICAL FIX: ENSURE CONTEXT PROPAGATION
 * 1. Guarantees that if the Group Anchor Text matches, all sub-questions inherit that match.
 * 2. Prevents "Weak Match" errors on short sub-questions (e.g. "Complete diagram").
 * 3. Keeps "Sequential Rubric" and "Dynamic Totals".
 */

import { logDetectionAudit, getQuestionSortValue, cleanSubjectAndQualification } from './MarkingHelpers.js';
import { questionDetectionService, hasSeriesConflict } from './questionDetectionService.js';
import { getBaseQuestionNumber, getScopedBaseQuestionNumber, stripQuestionScopePrefix, extractQuestionScopePrefix, normalizeSubQuestionPart, combineQuestionAndPart } from '../../utils/TextNormalizationUtils.js';
import {
  resolveSubjectProfile,
  buildUniversalEnglishRubricFallback,
  resolvePaperSubjectKey,
  type SubjectProfile,
  type SubjectGate
} from '../../config/subjectProfiles.js';
import {
  inferExamBoardFromCode,
  inferSubjectFromCode,
  inferQualificationFromCode,
  normalizeExamBoardName,
  parseExamPaperHintCanonical,
  type CoverExamMetadata
} from '../../domain/curriculum/index.js';
import {
  resolveGenericGroupBudget,
  lookupCanonicalSubQuestionMark,
  type DigitalPaperStructure
} from '../../domain/marking/QuestionBudgetResolver.js';

export type { CoverExamMetadata };

// --- CONFIGURATION ---
/** Minimum raw text similarity for a lone matched question to set the dominant paper on 1–2 question uploads. */
export const SINGLE_MATCH_MIN_TEXT_SIMILARITY = 0.75;
const GENERIC_EXAMINER_INSTRUCTION = `
⚠️ NO OFFICIAL MARKING SCHEME AVAILABLE (GENERIC MODE).
1. You are the CHIEF EXAMINER. Determine the marking criteria based on the question text.
2. GRADING STRATEGY:
   - Use M1, M2, M3... for sequential Method steps (correct approach).
   - Use A1, A2, A3... for sequential Accuracy steps (correct values).
   - Use B1, B2, B3... for Independent statements/reasons.
   - Use M0/A0/B0 ONLY to explicitly flag incorrect steps.
3. SCORING LIMITS:
   - Strictly respect the printed [MAX SCORE] / allocated marks for each question and sub-question.
   - Do NOT award marks exceeding the printed maximum for a question or sub-question.
`;

const UNIVERSAL_GENERIC_EXAMINER_INSTRUCTION = `
⚠️ NO OFFICIAL MARKING SCHEME AVAILABLE (UNIVERSAL SUBJECT GENERIC MODE).
1. You are the CHIEF EXAMINER for this subject. Determine clear, syllabus-appropriate marking criteria directly from the question text.
2. GRADING STRATEGY:
   - Award +1 point-based marks for each distinct valid marking point, definition, explanation, code/logic step, calculation step, or evidence-backed argument.
   - Do NOT use Maths-only codes (M1/A1/B1) unless the question is genuinely a mathematical calculation; use "+1" / "1 mark" point codes (or "0" / "Incorrect" / "Missing" to flag gaps).
   - Give concise, constructive feedback anchored to the student's actual phrasing.
3. SCORING LIMITS:
   - Strictly respect the printed [MAX SCORE] / allocated marks for each question and sub-question.
   - Do NOT award marks exceeding the printed maximum for a question or sub-question.
`;

export interface DetectionStatistics {
  totalQuestions: number;
  detected: number;
  notDetected: number;
  withMarkingScheme: number;
  withoutMarkingScheme: number;
  bySimilarityRange: { high: number; medium: number; low: number; };
  questionDetails: Array<{
    questionNumber: string | null | undefined;
    detected: boolean;
    similarity?: number;
    hasMarkingScheme: boolean;
    matchedPaperTitle?: string;
  }>;
  skippedReason?: string;
  hintInfo?: {
    hintUsed: string;
    matchedPapersCount: number;
    matchedPaperTitle?: string;
    thresholdRelaxed: boolean;
    deepSearchActive?: boolean;
    poolSize?: number;
    rescuedQuestions?: string[];
  };
}

export interface MarkingSchemeOrchestrationResult {
  markingSchemesMap: Map<string, any>;
  detectionStats: DetectionStatistics;
  updatedClassificationResult: any;
  detectionResults: Array<{
    question: { text: string; questionNumber?: string | null; sourceImageIndex?: number; parentText?: string; studentWork?: string; marks?: number };
    detectionResult: any;
  }>;
}

/**
 * Parses an examPaperHint string that may contain a WJEC, 3-segment, 2-segment, or bare
 * paper code followed optionally by an exam series (e.g. "8464/B/1F June 2022").
 * Delegates to the single canonical PaperIdentity parser.
 */
export function parseExamPaperHint(examPaperHint?: string): { paperCode?: string; examSeries?: string } {
  return parseExamPaperHintCanonical(examPaperHint);
}

const UNNUMBERED_MS_STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'from', 'have', 'will', 'into', 'than', 'then',
  'they', 'them', 'their', 'there', 'when', 'what', 'which', 'where', 'while', 'also', 'such',
  'only', 'more', 'most', 'some', 'many', 'very', 'could', 'would', 'should', 'because', 'since',
  'these', 'those', 'about', 'other', 'being', 'been', 'were', 'does', 'both', 'each', 'over',
  'under', 'between', 'after', 'before', 'high', 'higher', 'low', 'lower', 'question', 'answer',
  'marks', 'mark', 'level', 'candidate', 'response', 'students', 'student', 'explain', 'evaluate',
  'discuss', 'analyse', 'analyze', 'credit', 'award', 'points', 'point', 'content', 'indicative',
]);

function extractSubstantiveTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const matches = String(text || '').toLowerCase().match(/[a-z0-9]{4,}/g) || [];
  for (const tok of matches) {
    if (!UNNUMBERED_MS_STOPWORDS.has(tok)) {
      tokens.add(tok);
    }
  }
  return tokens;
}

function collectSchemeEntryText(qObj: any): string {
  if (!qObj || typeof qObj !== 'object') return '';
  const parts: string[] = [];
  const pushText = (val: any) => {
    if (typeof val === 'string' && val.trim()) parts.push(val);
    else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string' && item.trim()) parts.push(item);
        else if (item && typeof item === 'object') {
          if (item.answer) parts.push(String(item.answer));
          if (item.comments) parts.push(String(item.comments));
          if (item.guidance) parts.push(String(item.guidance));
          if (item.descriptor) parts.push(String(item.descriptor));
          if (item.description) parts.push(String(item.description));
          if (Array.isArray(item.descriptors)) parts.push(item.descriptors.join(' '));
        }
      }
    }
  };
  pushText(qObj.questionText);
  pushText(qObj.indicativeContent);
  pushText(qObj.indicativeStandard);
  pushText(qObj.aoContentBullets);
  pushText(qObj.marks);
  pushText(qObj.answer);
  pushText(qObj.guidance);
  pushText(qObj.levels);
  pushText(qObj.levelDescriptors);
  pushText(qObj.bands);
  return parts.join(' ');
}

export function matchUnnumberedUploadedSchemeKeyByContent(params: {
  allQuestions: Record<string, any>;
  studentContextText: string;
  alreadyNumberMatchedKeys?: Set<string>;
  studentMarksHint?: number;
}): string | null {
  const { allQuestions, studentContextText, alreadyNumberMatchedKeys, studentMarksHint } = params;
  if (!allQuestions || typeof allQuestions !== 'object') return null;

  const studentTokens = extractSubstantiveTokens(studentContextText);
  if (studentTokens.size < 6) return null;

  let bestKey: string | null = null;
  let bestShared = 0;
  let runnerUpShared = 0;

  for (const [rawKey, qObj] of Object.entries(allQuestions)) {
    if (alreadyNumberMatchedKeys?.has(rawKey)) continue;
    if (!qObj || typeof qObj !== 'object') continue;
    const candidateTotal = Number(qObj.totalMarks || qObj.maxMarks || 0);
    if (studentMarksHint && studentMarksHint <= 2 && candidateTotal >= 8) continue;

    const entryTokens = extractSubstantiveTokens(collectSchemeEntryText(qObj));
    if (entryTokens.size === 0) continue;

    let shared = 0;
    for (const tok of studentTokens) {
      if (entryTokens.has(tok)) shared++;
    }

    if (shared > bestShared) {
      runnerUpShared = bestShared;
      bestShared = shared;
      bestKey = rawKey;
    } else if (shared > runnerUpShared) {
      runnerUpShared = shared;
    }
  }

  if (
    bestKey &&
    bestShared >= 4 &&
    (runnerUpShared === 0 || bestShared >= runnerUpShared * 2 || bestShared - runnerUpShared >= 3)
  ) {
    return bestKey;
  }
  return null;
}

export class MarkingSchemeOrchestrationService {

  // [HELPER] Smart Estimate from Text (Supports Edexcel "(3 marks)" / "(5)", AQA "[3 marks]", WJEC/OCR/CIE "[3]", and US "(5 pts)"/"[4 points]")
  private static smartEstimateMaxMarks(text: string): number {
    if (!text) return 0;
    const patterns: Array<{ re: RegExp; min: number; max: number }> = [
      { re: /\(\s*Total\s*for\s*Question\s*\d+\s*(?:is|=)\s*(\d+)\s*(?:marks?|pts?|points?)\s*\)/i, min: 1, max: 100 },
      { re: /\(\s*Total\s*:?\s*(\d+)\s*(?:marks?|pts?|points?)\s*\)/i, min: 1, max: 100 },
      { re: /\[\s*Total\s*:?\s*(\d+)\s*(?:marks?|pts?|points?)?\s*\]/i, min: 1, max: 100 },
      { re: /\[\s*(\d{1,3})\s*(?:marks?|pts?|points?)\s*\]/i, min: 1, max: 100 },
      { re: /Total\s*:?\s*(\d{1,3})\s*(?:marks?|pts?|points?)/i, min: 1, max: 100 },
      { re: /\(\s*(\d{1,3})\s*(?:marks?|pts?|points?)\s*\)/i, min: 1, max: 100 },
      { re: /\b(\d{1,3})\s*[-]?\s*marker\b/i, min: 1, max: 100 },
      { re: /\b(?:received\s*:?\s*)?\d{1,3}\s+out\s+of\s+(\d{1,3})\b/i, min: 1, max: 100 },
      { re: /\[\s*(\d{1,2})\s*\]\s*$/m, min: 1, max: 40 },
      { re: /(?:^|[\s.,;:!?])\(\s*(\d{1,2})\s*\)\s*$/m, min: 1, max: 30 }
    ];
    for (const { re, min, max } of patterns) {
      const match = text.match(re);
      if (match && match[1]) {
        const marks = parseInt(match[1], 10);
        if (!isNaN(marks) && marks >= min && marks <= max) return marks;
      }
    }
    return 0;
  }

  // [HELPER] Generate Universal Non-Maths Point-Based Rubric (+1 placeholders instead of M1..M10/A1..A10/B1..B10)
  private static generateUniversalGenericRubric(detectedMax: number): any[] {
    const count = detectedMax > 0 ? Math.min(detectedMax, 40) : 6;
    const rubric = [];
    for (let i = 1; i <= count; i++) {
      rubric.push({
        mark: `+1`,
        value: 1,
        guidance: `Point ${i}: Valid subject-accurate marking point directly answering the question.`,
        comments: 'Valid marking point',
        notes: `Point ${i}`,
        details: 'Credit-worthy point'
      });
    }
    rubric.push({
      mark: '0',
      value: 0,
      guidance: 'Incorrect, irrelevant, or missing key marking point.',
      comments: 'Mark not awarded'
    });
    return rubric;
  }

  // [HELPER] Generate Sequential Rubric
  private static generateSequentialRubric(detectedMax: number): any[] {
    const rubric = [];
    const count = detectedMax > 0 ? detectedMax + 3 : 10;

    for (let i = 1; i <= count; i++) {
      rubric.push({
        mark: `M${i}`, value: 1,
        guidance: 'Method: Correct approach, substitution, or rearrangement.',
        comments: 'Method mark', notes: 'Method', details: 'Method'
      });
    }
    for (let i = 1; i <= count; i++) {
      rubric.push({
        mark: `A${i}`, value: 1,
        guidance: 'Accuracy: Correct final answer or intermediate precision.',
        comments: 'Accuracy mark', notes: 'Accuracy', details: 'Accuracy'
      });
    }
    for (let i = 1; i <= count; i++) {
      rubric.push({
        mark: `B${i}`, value: 1,
        guidance: 'Independent: Correct statement, definition, or property.',
        comments: 'Independent mark', notes: 'Independent', details: 'Independent'
      });
    }

    rubric.push({ mark: 'M0', value: 0, guidance: 'Method: Incorrect approach.', comments: 'Method lost' });
    rubric.push({ mark: 'A0', value: 0, guidance: 'Accuracy: Incorrect value.', comments: 'Accuracy lost' });
    rubric.push({ mark: 'B0', value: 0, guidance: 'Independent: Invalid statement.', comments: 'Mark lost' });

    return rubric;
  }

  static async orchestrateMarkingSchemeLookup(
    individualQuestions: Array<{ text: string; questionNumber?: string | null; sourceImageIndex?: number; parentText?: string; studentWork?: string; marks?: number }>,
    classificationResult: any,
    examPaperHint?: string | null,
    inputMarkingScheme?: any,
    guardContaminatedStems?: boolean,
    subjectProfile?: SubjectProfile,
    subjectGate?: SubjectGate | null,
    coverMeta?: CoverExamMetadata,
    orchestrationOptions?: {
      skipDbDetectionReason?: string;
      excludedPaperIds?: string[];
      digitalPaperStructure?: DigitalPaperStructure | null;
    }
  ): Promise<MarkingSchemeOrchestrationResult> {
    const markingSchemesMap: Map<string, any> = new Map();
    const excludedPaperIds = orchestrationOptions?.excludedPaperIds || [];
    const requiredSeriesHint = coverMeta?.examSeries && !/^n\/a$/i.test(String(coverMeta.examSeries).trim())
      ? String(coverMeta.examSeries).trim()
      : null;
    const hasCustomSchemeQuestions = Boolean(
      inputMarkingScheme &&
      inputMarkingScheme.questions &&
      Object.keys(inputMarkingScheme.questions).length > 0
    );
    const skipDbDetectionReason = !hasCustomSchemeQuestions ? orchestrationOptions?.skipDbDetectionReason : undefined;
    if (skipDbDetectionReason) {
      console.log(`⚡ [QUESTION DETECTION SKIPPED] ${skipDbDetectionReason} — proceeding directly to Generic Rubric Mode (${individualQuestions.length} question(s)).`);
    }
    // Only enforce the subject gate when upstream page evidence is confident.
    const subjectGateKey = (subjectGate?.confident && subjectGate.key) ? subjectGate.key : null;
    if (!skipDbDetectionReason) {
      if (subjectGateKey) {
        console.log(`🛡️ [SUBJECT-GATE] DB detection restricted to ${subjectGateKey} papers (${subjectGate!.reason})`);
      } else if (subjectGate && !subjectGate.confident) {
        console.log(`🛡️ [SUBJECT-GATE] Not enforced: ${subjectGate.reason}`);
      }
    }



    const isSubQuestion = (questionNumber: string | null | undefined): boolean => {
      if (!questionNumber) return false;
      const qNumStr = String(questionNumber);
      const subQPartMatch = qNumStr.match(/^(\d+)(\(?[a-zivx]+\)?)?$/i);
      if (subQPartMatch && subQPartMatch[2]) {
        const normalizedPart = normalizeSubQuestionPart(subQPartMatch[2]);
        return normalizedPart.length > 0;
      }
      return false;
    };

    // --- STEP 0: BUILD CLEAN TEXT MAP & PARENT MAP ---
    const cleanQuestionsMap = new Map<string, string>();
    const parentTextMap = new Map<string, string>();

    // Helper to detect if a candidate question.text actually duplicates that page's studentWorkLines
    const isContaminatedStem = (q: any): boolean => {
      if (!q || !q.text) return false;
      const norm = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const stem = norm(q.text);
      if (stem.length < 15) return false;
      const work = norm((q.studentWorkLines || []).map((l: any) => l?.t || '').join(' ') || q.studentWork || '');
      return work.length > 0 && work.includes(stem.slice(0, 40));
    };

    // Use either pages structure (original classification) or flat questions (merged result)
    const questionsToProcess: any[] = [];
    if (classificationResult && classificationResult.pages) {
      classificationResult.pages.forEach((p: any) => {
        if (p.questions) questionsToProcess.push(...p.questions);
      });
    } else if (classificationResult && classificationResult.questions) {
      questionsToProcess.push(...classificationResult.questions);
    }

    questionsToProcess.forEach((q: any) => {
      const qNum = q.questionNumber ? String(q.questionNumber).trim().replace(/^0+(?=\d)/, '') : '';
      if (qNum && q.text) {
        if (!guardContaminatedStems || !isContaminatedStem(q)) {
          // Keep the first non-empty question stem in page order instead of overwriting with later continuation pages
          if (!cleanQuestionsMap.has(qNum)) {
            cleanQuestionsMap.set(qNum, q.text);
          }
          const baseNum = getScopedBaseQuestionNumber(qNum);
          if (!parentTextMap.has(baseNum)) {
            parentTextMap.set(baseNum, q.text);
          }
        }
      }
      // Deeply check sub-questions for the map
      const processSubQs = (subs: any[]) => {
        subs.forEach((sq: any) => {
          const subPart = sq.part || sq.label || '';
          if (subPart) {
            // Use safe combiner so AQA decimal parts map correctly ("1" + ".1"/"1" -> "1.1", not "11"/"1")
            const fullKey = qNum ? combineQuestionAndPart(String(qNum), String(subPart)).toLowerCase() : String(subPart).toLowerCase();
            if (sq.text) cleanQuestionsMap.set(fullKey, sq.text);
          }
          if (sq.subQuestions) processSubQs(sq.subQuestions);
        });
      };
      if (q.subQuestions) processSubQs(q.subQuestions);
    });


    // --- STEP 1: PREPARE QUESTIONS (CONTEXT INJECTION) ---
    const questionGroups = new Map<string, typeof individualQuestions>();

    for (const q of individualQuestions) {
      const baseNum = getScopedBaseQuestionNumber(q.questionNumber) || 'General';

      if (q.questionNumber) {
        // A. SMART SWAP
        const cleanText = cleanQuestionsMap.get(q.questionNumber) ||
          cleanQuestionsMap.get(q.questionNumber.toLowerCase());

        let effectiveText = (cleanText && cleanText.length > 5) ? cleanText : q.text;

        /* [UPSTREAM-FIX]: Concatenating student work here is redundant and harmful to detection.
           Student work is already passed to the AI in the classificationStudentWork section.
        if (q.studentWork) {
          effectiveText = `${effectiveText}\n\n${q.studentWork}`;
        }
        */

        // IMPORTANT: Update the question object itself so subsequent logs use this rich text
        q.text = effectiveText;
      }

      if (!questionGroups.has(baseNum)) questionGroups.set(baseNum, []);
      questionGroups.get(baseNum)!.push(q);
    }

    // --- STEP 2: DETECT PER GROUP ---
    const detectionResults: Array<{
      question: { text: string; questionNumber?: string | null; sourceImageIndex?: number; parentText?: string; studentWork?: string; marks?: number };
      detectionResult: any;
    }> = [];

    const detectionStats: DetectionStatistics = {
      totalQuestions: individualQuestions.length,
      detected: 0, notDetected: 0, withMarkingScheme: 0, withoutMarkingScheme: 0,
      bySimilarityRange: { high: 0, medium: 0, low: 0 },
      questionDetails: [], hintInfo: undefined
    };

    const groupCombinedAnchors = new Map<string, string>();

    const cloneAndExtractSubQuestionMatch = (
      question: { questionNumber?: string | null },
      sourceResult: any,
      baseNum: string,
      isRescued: boolean = false
    ) => {
      const effectiveResult = { ...sourceResult };

      // [V28 FIX] DEEP CLONE MATCH to avoid shared state poisoning across sub-questions
      if (effectiveResult.match) {
        effectiveResult.match = { ...effectiveResult.match };
        if (isRescued) {
          effectiveResult.match.isRescued = true;
        }
        if (effectiveResult.match.markingScheme) {
          effectiveResult.match.markingScheme = { ...effectiveResult.match.markingScheme };
        }
      }

      // --- CLEANUP: Extract Clean Marking Scheme Array ---
      // If we have a composite object (raw DB dump), parse it now to save only relevant data.
      if (effectiveResult.found && effectiveResult.match?.markingScheme?.questionMarks?.isComposite) {
        const qNum = question.questionNumber || effectiveResult.match.questionNumber; // e.g. "5a"
        const composite = effectiveResult.match.markingScheme.questionMarks;

        if (qNum && composite.subQuestionMarks && composite.subQuestionMarks[qNum]) {
          // Found specific marks! Overwrite with simple array.
          const partData = composite.subQuestionMarks[qNum];
          effectiveResult.match.markingScheme.questionMarks = partData.marks || partData || [];
        } else {
          // Fallback: If specific marks are missing, default to empty to avoid saving "messy" data.
          effectiveResult.match.markingScheme.questionMarks = [];
        }
      }

      if (effectiveResult.found && effectiveResult.match) {
        effectiveResult.message = isRescued
          ? `Rescued via Group ${baseNum}`
          : `Matched via Group ${baseNum}`;
      }

      return effectiveResult;
    };

    // Pre-compute condensed anchors for all groups so we know totalNonEmptyGroups upfront
    // for fail-fast threshold: min 5 non-empty questions, or at least half when > 5.
    const precomputedAnchors = new Map<string, string>();
    let totalNonEmptyGroups = 0;
    for (const [baseNum, group] of questionGroups.entries()) {
      const uniqueFragments = new Set<string>();
      group.forEach(q => { if (q.text) uniqueFragments.add(q.text.trim()); });
      const fragments = Array.from(uniqueFragments);
      const condensedFragments = fragments.filter((f, idx) => {
        if (f.length < 5) return false;
        return !fragments.some((other, otherIdx) =>
          idx !== otherIdx &&
          other.length >= f.length &&
          other.toLowerCase().includes(f.toLowerCase())
        );
      });
      const anchor = condensedFragments.join('\n\n');
      precomputedAnchors.set(baseNum, anchor);
      if (anchor.trim().length > 0 && !anchor.includes('MANUAL_REVIEW_REQUIRED_JSON_ERROR')) {
        totalNonEmptyGroups++;
      }
    }

    // Cap Global Search fail-fast at 6 consecutive non-empty misses (min 5) so any non-DB paper
    // (practice papers, shadow sets, custom worksheets) exits cleanly into Generic Rubric Mode
    // without wasting ~10-15s scanning every remaining question sequentially.
    const failFastMinChecks = Math.min(6, Math.max(5, Math.ceil(totalNonEmptyGroups / 2)));
    let checkedNonEmptyGroups = 0;
    let matchedGroupsCount = 0;
    let sawGlobalSearch = false;
    let failFastTriggered = false;

    for (const [baseNum, group] of questionGroups.entries()) {
      const combinedAnchor = precomputedAnchors.get(baseNum) || '';
      groupCombinedAnchors.set(baseNum, combinedAnchor);

      // 👇 THE CLEAN INTERCEPTION SWITCH 👇
      let groupDetectionResult;

      // Detect if the user explicitly opted into Generic AI Rubric Mode (no official scheme)
      const isExplicitGenericRubricMode = Boolean(
        examPaperHint && /general\s+rubric|no\s+official\s+marking\s+scheme|generic\s+mode/i.test(examPaperHint)
      );

      // Physical user-uploaded marking schemes ALWAYS take precedence over generic-rubric hint wording.
      if (hasCustomSchemeQuestions) {
        const allQKeys = Object.keys(inputMarkingScheme.questions);
        const msHasScopedKeys = allQKeys.some((key) => Boolean(extractQuestionScopePrefix(key)));
        const unscopedBaseNum = stripQuestionScopePrefix(baseNum) || getBaseQuestionNumber(baseNum) || baseNum;
        const hasExactScopedMatch = allQKeys.some((key) => {
          const keyBase = getScopedBaseQuestionNumber(key) || key.match(/^0*(\d+)/)?.[1] || key.replace(/\D/g, '');
          return keyBase === baseNum;
        });
        // If the student question has a scope prefix (e.g. S2-1, S5-2) while the uploaded custom scheme
        // is a normal single-paper scheme with unscoped keys (1.1, 2.1, ...), match by unscoped base number.
        const hasUnscopedFallbackMatch = !hasExactScopedMatch && !msHasScopedKeys && unscopedBaseNum !== baseNum && allQKeys.some((key) => {
          const keyBase = getScopedBaseQuestionNumber(key) || key.match(/^0*(\d+)/)?.[1] || key.replace(/\D/g, '');
          return keyBase === unscopedBaseNum;
        });
        const hasMatchingSchemeKey = hasExactScopedMatch || hasUnscopedFallbackMatch;
        const effectiveSchemeBase = hasExactScopedMatch ? baseNum : unscopedBaseNum;
        const soleKey = allQKeys.length === 1 ? allQKeys[0] : '';
        const soleObj = soleKey ? inputMarkingScheme.questions[soleKey] : null;
        const soleKeyIsNumbered = Boolean(soleKey && /^\d+/.test(soleKey.trim()));
        const isSoleHolistic = Boolean(
          allQKeys.length === 1 &&
          (
            (inputMarkingScheme.isHolisticRubric && !soleKeyIsNumbered) ||
            questionGroups.size <= 1
          ) &&
          (
            inputMarkingScheme.isHolisticRubric ||
            (soleObj && typeof soleObj === 'object' && (
              String(soleObj.paradigm || '').toUpperCase() === 'LEVEL_OF_RESPONSE' ||
              (Array.isArray(soleObj.levels) && soleObj.levels.length > 0)
            ))
          )
        );

        let contentMatchedKey: string | null = null;
        if (!hasMatchingSchemeKey && !isSoleHolistic && allQKeys.length >= 1) {
          const alreadyNumberMatchedKeys = new Set<string>();
          for (const otherBaseNum of questionGroups.keys()) {
            if (otherBaseNum === baseNum) continue;
            const otherUnscoped = stripQuestionScopePrefix(otherBaseNum);
            for (const key of allQKeys) {
              const keyBase = getScopedBaseQuestionNumber(key) || key.match(/^0*(\d+)/)?.[1] || key.replace(/\D/g, '');
              if (keyBase === otherBaseNum || (!msHasScopedKeys && otherUnscoped && keyBase === otherUnscoped)) {
                alreadyNumberMatchedKeys.add(key);
              }
            }
          }
          const contextParts: string[] = [];
          let studentMarksHint = 0;
          for (const qItem of group) {
            if (qItem.text) contextParts.push(String(qItem.text));
            if ((qItem as any).studentWork) contextParts.push(String((qItem as any).studentWork));
            if ((qItem as any).ocrText) contextParts.push(String((qItem as any).ocrText));
            if (Array.isArray((qItem as any).subQuestions)) {
              for (const sq of (qItem as any).subQuestions) {
                if (sq?.text) contextParts.push(String(sq.text));
                if (sq?.studentWork) contextParts.push(String(sq.studentWork));
              }
            }
            const m = Number((qItem as any).marks || (qItem as any).maxMarks || 0);
            if (m > studentMarksHint) studentMarksHint = m;
          }
          contentMatchedKey = matchUnnumberedUploadedSchemeKeyByContent({
            allQuestions: inputMarkingScheme.questions,
            studentContextText: contextParts.join(' '),
            alreadyNumberMatchedKeys,
            studentMarksHint: studentMarksHint > 0 ? studentMarksHint : undefined,
          });
          if (contentMatchedKey) {
            console.log(`🔗 [USER-MS-CONTENT-MATCH] Matched unnumbered/cropped scheme key "${contentMatchedKey}" to Q${baseNum} via topic keyword overlap.`);
          }
        }

        const matchedSchemeKey = isSoleHolistic
          ? soleKey
          : (contentMatchedKey || undefined);

        if (!hasMatchingSchemeKey && !isSoleHolistic && !contentMatchedKey) {
          groupDetectionResult = {
            found: false,
            message: `Question ${baseNum} not found in uploaded marking scheme`
          };
        } else {
        // Build deterministic subQuestionTexts map for this baseNum group
        const extractedSubQuestionTexts: Record<string, string> = {};
        group.forEach(qItem => {
          const rawQNum = String(qItem.questionNumber || '').trim().replace(/^0+(?=\d)/, '');
          if (rawQNum && rawQNum !== baseNum && qItem.text) {
            const relativePart = rawQNum.startsWith(baseNum) ? rawQNum.slice(baseNum.length).replace(/^\./, '') : rawQNum;
            if (relativePart && !extractedSubQuestionTexts[relativePart]) {
              extractedSubQuestionTexts[relativePart] = qItem.text.trim();
            }
          }
        });
        // Dynamically reconcile the parent question total mark pool 
        // by summing up the parts that belong to the current baseNum group (e.g. 1a + 1b).
        // Ignore a bare parent key (e.g. "6") when child sub-question keys ("6a", "6b", "6c") exist.
        let parentTotalMarks = 0;
        const subScores = inputMarkingScheme.subQuestionMaxScores || {};
        const matchingScoreEntries = Object.entries(subScores).filter(([key]) => {
          const keyBase = getScopedBaseQuestionNumber(key) || key.match(/^0*(\d+)/)?.[1] || key.replace(/\D/g, '');
          return keyBase === effectiveSchemeBase;
        });
        const hasChildScoreKeys = matchingScoreEntries.some(([key]) => key.trim().replace(/^0+(?=\d)/, '') !== effectiveSchemeBase);
        for (const [key, val] of matchingScoreEntries) {
          const cleanKey = key.trim().replace(/^0+(?=\d)/, '');
          if (hasChildScoreKeys && cleanKey === effectiveSchemeBase) continue;
          parentTotalMarks += Number(val);
        }
        // Standalone holistic rubric fallback: if the uploaded scheme has a single Level-of-Response rubric
        // (e.g. IB Paper 1C / essay rubric table) or content-matched key, reuse its max score.
        if (parentTotalMarks === 0 && (isSoleHolistic || contentMatchedKey)) {
          const fallbackKey = contentMatchedKey || soleKey;
          const fallbackObj = fallbackKey ? inputMarkingScheme.questions[fallbackKey] : soleObj;
          parentTotalMarks = Number(subScores[fallbackKey] || fallbackObj?.totalMarks || fallbackObj?.maxMarks || 0);
        }

        const { subject: cleanSubj, qualification: cleanQual } = cleanSubjectAndQualification(
          inputMarkingScheme.examDetails?.subject,
          inputMarkingScheme.examDetails?.qualification
        );
        const rawCustomPaperCode = String(inputMarkingScheme.examDetails?.paperCode || '').trim();
        const resolvedCustomPaperCode = (rawCustomPaperCode && !/^(uploaded|unknown|n\/a|none)$/i.test(rawCustomPaperCode))
          ? rawCustomPaperCode
          : (coverMeta?.paperCode || rawCustomPaperCode || 'Uploaded');
        groupDetectionResult = {
          found: true,
          match: {
            board: inputMarkingScheme.examDetails?.board || coverMeta?.examBoard || 'Custom',
            qualification: cleanQual || inputMarkingScheme.examDetails?.qualification || coverMeta?.qualification || 'GCSE',
            paperCode: resolvedCustomPaperCode,
            examSeries: inputMarkingScheme.examDetails?.exam_series || coverMeta?.examSeries || 'N/A',
            tier: inputMarkingScheme.examDetails?.tier || coverMeta?.tier || 'N/A',
            ...(coverMeta?.paperNumber ? { paperNumber: coverMeta.paperNumber } : {}),
            subject: cleanSubj || inputMarkingScheme.examDetails?.subject || coverMeta?.subject || subjectProfile?.displayName || 'General Subject',
            ...(subjectProfile?.key ? { detectedSubject: subjectProfile.key } : {}),
            paperTitle: 'Custom Uploaded Marking Scheme',
            questionNumber: baseNum,
            confidence: 1.0,
            marks: parentTotalMarks,
            subQuestionMaxScores: subScores, // Directly feeds the budget map downstream
            subQuestionTexts: Object.keys(extractedSubQuestionTexts).length > 0 ? extractedSubQuestionTexts : undefined,
            markingScheme: {
              allQuestions: inputMarkingScheme.questions, // Matches Database Payload mapping
              generalMarkingGuidance: inputMarkingScheme.generalMarkingGuidance || "",
              ...(matchedSchemeKey ? { matchedSchemeKey } : {}),
              ...(inputMarkingScheme.isHolisticRubric ? { isHolisticRubric: true } : {}),
            }
          }
        };
        }
      } else if (isExplicitGenericRubricMode) {
        groupDetectionResult = {
          found: false,
          message: 'Explicit Generic Rubric Mode requested by user'
        };
      } else {
        // Normal Database Path
        if (skipDbDetectionReason) {
          groupDetectionResult = {
            found: false,
            message: skipDbDetectionReason
          };
        } else if (combinedAnchor.includes('MANUAL_REVIEW_REQUIRED_JSON_ERROR')) {
          // If the AI parsing completely failed, do NOT attempt to find a marking scheme
          // because searching the error message will lead to random/false positive matches.
          groupDetectionResult = { found: false };
        } else if (failFastTriggered) {
          groupDetectionResult = {
            found: false,
            message: `Fail-fast: 0/${checkedNonEmptyGroups} non-empty questions matched in Global Search`,
            hintMetadata: detectionStats.hintInfo
              ? { ...detectionStats.hintInfo, auditTrail: [] }
              : undefined
          };
        } else {
          groupDetectionResult = await questionDetectionService.detectQuestion(
            combinedAnchor,
            baseNum,
            examPaperHint,
            {
              allowCroppedQ1Exemption: individualQuestions.length <= 1,
              subjectGateKey,
              excludedPaperIds,
              requiredSeriesHint
            }
          );

          if (groupDetectionResult.found) {
            matchedGroupsCount++;
          }
          if (groupDetectionResult.hintMetadata?.deepSearchActive) {
            sawGlobalSearch = true;
          }
          if (combinedAnchor.trim().length > 0) {
            checkedNonEmptyGroups++;
            if (
              sawGlobalSearch &&
              matchedGroupsCount === 0 &&
              checkedNonEmptyGroups >= failFastMinChecks &&
              checkedNonEmptyGroups < totalNonEmptyGroups
            ) {
              failFastTriggered = true;
              console.log(
                `⚡ [DETECTION FAIL-FAST] 0/${checkedNonEmptyGroups} non-empty questions matched in Global Search (threshold: ${failFastMinChecks}/${totalNonEmptyGroups}). Skipping remaining ${totalNonEmptyGroups - checkedNonEmptyGroups} non-empty group(s).`
              );
            }
          }
        }
      }
      // 👆 END OF INTERCEPTION SWITCH 👆

      // 🔍 [DEBUG] Question Detection Result for the group
      if (process.env.LOG_QUESTION_DETECTION === 'true') {
        console.log(`\n🔍 [QUESTION DETECTION] Group Q${baseNum}:`);
        console.log(`   Found: ${groupDetectionResult.found}`);
        if (groupDetectionResult.match) {
          console.log(`   Paper: ${groupDetectionResult.match.paperCode} (${groupDetectionResult.match.paperTitle})`);
          console.log(`   Confidence: ${groupDetectionResult.match.confidence?.toFixed(3) || 'N/A'}`);
          console.log(`   Marks: ${groupDetectionResult.match.marks}`);
          console.log(`   Is Generic: ${groupDetectionResult.match.isGeneric || false}`);
        } else {
          console.log(`   Match: NULL - Will trigger Generic Mode`);
        }
        if (groupDetectionResult.hintMetadata?.auditTrail) {
          console.log(`   Top Candidates:`);
          groupDetectionResult.hintMetadata.auditTrail.slice(0, 3).forEach((c: any) => {
            console.log(`     ${c.rank}. ${c.candidateId}: ${c.score} (${c.scoreBreakdown})`);
          });
        }
      }

      for (const question of group) {
        const effectiveResult = cloneAndExtractSubQuestionMatch(question, groupDetectionResult, baseNum, false);

        detectionResults.push({ question, detectionResult: effectiveResult });

        const similarity = effectiveResult.match?.confidence || 0;
        const hasScheme = !!effectiveResult.match?.markingScheme;

        if (effectiveResult.found) {
          detectionStats.detected++;
          if (hasScheme) detectionStats.withMarkingScheme++; else detectionStats.withoutMarkingScheme++;
          if (similarity >= 0.9) detectionStats.bySimilarityRange.high++;
          else if (similarity >= 0.7) detectionStats.bySimilarityRange.medium++;
          else if (similarity >= 0.4) detectionStats.bySimilarityRange.low++;
        } else {
          detectionStats.notDetected++;
        }

        detectionStats.questionDetails.push({
          questionNumber: question.questionNumber,
          detected: effectiveResult.found,
          similarity,
          hasMarkingScheme: hasScheme,
          matchedPaperTitle: effectiveResult.match?.paperTitle
        });
      }

      if (groupDetectionResult.hintMetadata && !detectionStats.hintInfo) {
        detectionStats.hintInfo = { ...groupDetectionResult.hintMetadata, rescuedQuestions: [] };
      }
    }

    // --- STEP 2.4: SUBJECT GATE SAFETY NET ---
    // Strip any DB match whose paper subject conflicts with the confidently-detected upload subject
    // BEFORE it can become the dominant paper, drive rescue hints, or supply a marking scheme.
    if (subjectGateKey && !inputMarkingScheme) {
      for (const dr of detectionResults) {
        const match = dr.detectionResult?.match;
        if (!dr.detectionResult?.found || !match || match.isGeneric) continue;
        const paperMeta = match.examPaper?.metadata || {
          subject: match.subject,
          qualification: match.qualification,
          exam_code: match.paperCode
        };
        const paperKey = resolvePaperSubjectKey(paperMeta);
        if (paperKey && paperKey !== subjectGateKey) {
          console.log(`🛡️ [SUBJECT-GATE] Dropped Q${dr.question.questionNumber} match "${match.paperTitle || match.paperCode}" (paper subject ${paperKey} ≠ upload ${subjectGateKey})`);
          dr.detectionResult = {
            ...dr.detectionResult,
            found: false,
            match: null,
            message: `Match stripped: paper subject ${paperKey} conflicts with upload subject ${subjectGateKey}`
          };
        }
      }
    }

    // --- STEP 2.4b: COVER SERIES CONFLICT SAFETY NET ---
    // Never allow a DB paper from a conflicting exam series (e.g. January 2024) when the cover page
    // explicitly verified a different series (e.g. October 2024).
    if (requiredSeriesHint && !inputMarkingScheme) {
      for (const dr of detectionResults) {
        const match = dr.detectionResult?.match;
        if (!dr.detectionResult?.found || !match || match.isGeneric) continue;
        const dbSeries = String(match.examSeries || match.examPaper?.metadata?.exam_series || '').trim();
        const dbBoard = String(match.board || match.examPaper?.metadata?.exam_board || '').trim();
        if (dbSeries && hasSeriesConflict(requiredSeriesHint, dbSeries, dbBoard)) {
          console.log(
            `🛡️ [SERIES-GATE] Dropped Q${dr.question.questionNumber} match "${match.paperTitle || match.paperCode}" (DB series "${dbSeries}" conflicts with cover series "${requiredSeriesHint}")`
          );
          dr.detectionResult = {
            ...dr.detectionResult,
            found: false,
            match: null,
            message: `Match stripped: DB series ${dbSeries} conflicts with cover series ${requiredSeriesHint}`
          };
        }
      }
    }

    // --- STEP 2.5: 1-TO-1 TARGET DE-DUPLICATION (The Unique Lock) ---
    // Lock by parent question group (baseNum) so sub-questions (e.g. 10, 10a, 10bi, 10bii)
    // share the lock for Q10 while still blocking different parent questions from claiming the same DB question.
    const targetClaims = new Map<string, { groupKey: string, score: number }>();
    
    // First pass: Find the highest scoring uploaded parent question group for each specific DB question
    for (const dr of detectionResults) {
      if (dr.detectionResult.found && dr.detectionResult.match) {
        const match = dr.detectionResult.match;
        const targetId = `${match.paperTitle || match.paperCode}_${match.questionNumber}`;
        const groupKey = getScopedBaseQuestionNumber(dr.question.questionNumber) || String(dr.question.questionNumber);
        const currentBest = targetClaims.get(targetId);
        
        if (!currentBest || match.confidence > currentBest.score) {
          targetClaims.set(targetId, { 
            groupKey, 
            score: match.confidence 
          });
        }
      }
    }
    
    // Second pass: Invalidate "losers" from OTHER parent question groups who tried to claim an already-locked DB question
    for (const dr of detectionResults) {
      if (dr.detectionResult.found && dr.detectionResult.match) {
        const match = dr.detectionResult.match;
        const targetId = `${match.paperTitle || match.paperCode}_${match.questionNumber}`;
        const groupKey = getScopedBaseQuestionNumber(dr.question.questionNumber) || String(dr.question.questionNumber);
        const bestClaim = targetClaims.get(targetId);
        
        if (bestClaim && bestClaim.groupKey !== groupKey) {
           if (process.env.LOG_QUESTION_DETECTION === 'true') {
             console.log(`   🔒 [1-TO-1 LOCK] Q${dr.question.questionNumber} (Group ${groupKey}) lost claim to ${targetId} (Beaten by Group Q${bestClaim.groupKey})`);
           }
           dr.detectionResult.found = false;
           dr.detectionResult.match = null;
           dr.detectionResult.message = "Lost 1-to-1 target lock collision";
        }
      }
    }

    // Re-calculate detection stats after the cull
    detectionStats.detected = detectionResults.filter(r => r.detectionResult.found).length;
    detectionStats.notDetected = detectionStats.totalQuestions - detectionStats.detected;
    detectionStats.questionDetails = detectionResults.map(r => ({
      questionNumber: r.question.questionNumber,
      detected: r.detectionResult.found,
      similarity: r.detectionResult.match?.confidence || 0,
      matchedPaperTitle: r.detectionResult.match?.paperTitle,
      hasMarkingScheme: !!r.detectionResult.match?.markingScheme
    }));

    // --- STEP 3 & 4: CONSENSUS RULE (Dynamic Proportional Gate) + HINT RECOVERY ---
    // Count DISTINCT unique parent DB questions matched per paper, and compare against
    // the number of uploaded parent question groups (questionGroups.size) so sub-questions
    // (e.g. 10a, 10bi, 10bii) neither penalize single-question uploads nor inflate vote counts.
    const paperUniqueQuestions = new Map<string, Set<string>>();
    const paperMaxConfidence = new Map<string, number>();
    const paperMaxTextSimilarity = new Map<string, number>();
    const paperToMatch = new Map<string, any>();
    
    detectionResults.forEach(dr => {
      if (dr.detectionResult.found && dr.detectionResult.match?.paperTitle) {
        const title = dr.detectionResult.match.paperTitle;
        if (!paperUniqueQuestions.has(title)) paperUniqueQuestions.set(title, new Set());
        // Track the DB question number to ensure they are distinct parts of the paper
        paperUniqueQuestions.get(title)!.add(dr.detectionResult.match.questionNumber);
        const conf = dr.detectionResult.match.confidence || 0;
        if (conf > (paperMaxConfidence.get(title) || 0)) {
          paperMaxConfidence.set(title, conf);
        }
        const textSim = dr.detectionResult.match.textSimilarity;
        if (typeof textSim === 'number' && textSim > (paperMaxTextSimilarity.get(title) ?? -1)) {
          paperMaxTextSimilarity.set(title, textSim);
        }
        if (!paperToMatch.has(title)) paperToMatch.set(title, dr.detectionResult.match);
      }
    });

    const paperCounts = paperUniqueQuestions;

    let dominantPaper: string | null = null;
    const totalParentQuestionsUploaded = questionGroups.size;
    const totalDistinctVotes = Array.from(paperUniqueQuestions.values()).reduce((sum, set) => sum + set.size, 0);

    if (process.env.LOG_QUESTION_DETECTION === 'true') {
      console.log(`\n🗳️ [CONSENSUS CHECK - DYNAMIC GATE] Total Uploaded Parent Questions: ${totalParentQuestionsUploaded} (Sub-items: ${detectionStats.totalQuestions})`);
    }

    for (const [title, uniqueQs] of paperUniqueQuestions.entries()) {
      const distinctCount = uniqueQs.size;
      const maxConf = paperMaxConfidence.get(title) || 0;
      let meetsDynamicGate = false;

      // The Dynamic Threshold Logic (measured in parent questions, with strict confidence guard for single matches)
      if (totalParentQuestionsUploaded <= 2) {
        // For 1-2 question uploads, a single matched question must also have high confidence (>= 0.75) to prevent false positives.
        // It must ALSO have strong raw text similarity: structure (question number) + numeric overlap can inflate the
        // combined confidence of an unrelated question (e.g. Maths mechanics Q2 vs English Language Q2 scored 0.848 on text 0.69).
        const maxText = paperMaxTextSimilarity.get(title);
        const hasStrongText = maxText === undefined || maxText >= SINGLE_MATCH_MIN_TEXT_SIMILARITY;
        meetsDynamicGate = (distinctCount >= 2) || (distinctCount === 1 && maxConf >= 0.75 && hasStrongText);
      } else if (totalParentQuestionsUploaded <= 10) {
        meetsDynamicGate = distinctCount >= 2;
      } else {
        const ratio = distinctCount / totalParentQuestionsUploaded;
        meetsDynamicGate = (ratio >= 0.20) || (distinctCount >= 3);
      }

      // Check percentage of distinct parent question votes against competing papers
      const percentage = totalDistinctVotes > 0 ? (distinctCount / totalDistinctVotes) : 0;
      const meetsThreshold = percentage >= 0.8;

      if (process.env.LOG_QUESTION_DETECTION === 'true') {
        console.log(`   🔍 Checking "${title}":`);
        console.log(`      Distinct DB Questions Matched: ${distinctCount} (Max Conf: ${maxConf.toFixed(3)})`);
        console.log(`      Passes Dynamic Gate: ${meetsDynamicGate}`);
        console.log(`      Vote Dominance: ${(percentage * 100).toFixed(1)}% (need >= 80%)`);
      }

      if (meetsDynamicGate && meetsThreshold) {
        dominantPaper = title;
        if (process.env.LOG_QUESTION_DETECTION === 'true') {
          console.log(`   ✅ DOMINANT PAPER SET: "${dominantPaper}"`);
        }
        break;
      }
    }

    // --- STEP 3 RECOVERY FALLBACK (Only if examPaperHint was a weak footer guess, NOT an explicit paper code or generic rubric mode) ---
    const hasExplicitPaperCodeInHint = Boolean(
      examPaperHint &&
      (/\b(?:(?=[0-9A-Z]*\d)[0-9A-Z]{3,7}\/[0-9A-Z]{1,4}|[A-Z]\d{3}[A-Z]\d{2}-\d|(?!19\d{2}|20\d{2})\d{4}|(?=[0-9A-Z]*[A-Z])(?=[0-9A-Z]*\d)(?!\d+(?:st|nd|rd|th)$)(?!(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\d{2,4}$)[0-9A-Z]{4,7})\b/i.test(examPaperHint) ||
       /general\s+rubric|no\s+official\s+marking\s+scheme|generic\s+mode/i.test(examPaperHint))
    );
    const isExplicitFullPaperSelection = hasExplicitPaperCodeInHint;

    const hintInfo = detectionStats.hintInfo;
    if (hintInfo && !hintInfo.deepSearchActive && Boolean(examPaperHint) && !isExplicitFullPaperSelection) {
      const matchedPapersCount = hintInfo.matchedPapersCount || 0;
      const detectedCount = detectionStats.detected;
      const totalCount = detectionStats.totalQuestions;
      const detectionRate = totalCount > 0 ? detectedCount / totalCount : 0;

      const shouldRestartGlobalSearch =
        !dominantPaper ||
        (matchedPapersCount === 1 && detectionRate < 0.8) ||
        (matchedPapersCount > 1 && detectionRate < 0.5);

      if (shouldRestartGlobalSearch) {
        if (process.env.LOG_QUESTION_DETECTION === 'true') {
          console.log(`   🔄 [HINT FALLBACK] Hint "${examPaperHint}" did not yield strong consensus (dominantPaper=${dominantPaper || 'NONE'}, detectionRate=${(detectionRate * 100).toFixed(1)}%). Restarting in Global Search...`);
        }
        return this.orchestrateMarkingSchemeLookup(
          individualQuestions,
          classificationResult,
          null,
          inputMarkingScheme,
          guardContaminatedStems,
          subjectProfile,
          subjectGate,
          coverMeta,
          orchestrationOptions
        );
      }
    }

    if (process.env.LOG_QUESTION_DETECTION === 'true') {
      console.log(`\n🚑 [RESCUE MODE CHECK]:`);
      console.log(`   Dominant paper: ${dominantPaper || 'NONE'}`);
      console.log(`   Multiple papers detected: ${paperCounts.size > 1}`);
      console.log(`   Failed detections: ${detectionStats.notDetected}`);
      console.log(`   Will trigger rescue: ${!!(dominantPaper && (paperCounts.size > 1 || detectionStats.notDetected > 0))}`);
    }

    if (!hasCustomSchemeQuestions && dominantPaper && (paperCounts.size > 1 || detectionStats.notDetected > 0)) {
      const dominantMatchBase = paperToMatch.get(dominantPaper);
      const processedGroups = new Set<string>();

      if (process.env.LOG_QUESTION_DETECTION === 'true') {
        console.log(`\n🚑 [RESCUE MODE ACTIVATED] Attempting to rescue failed questions...`);
        console.log(`   Using forced hint from: ${dominantPaper}`);
      }

      for (const dr of detectionResults) {
        const baseNum = getScopedBaseQuestionNumber(dr.question.questionNumber);
        const needsRescue = (dr.detectionResult.match?.paperTitle !== dominantPaper || !dr.detectionResult.found);
        const notProcessed = !processedGroups.has(baseNum);

        if (needsRescue && notProcessed) {
          const forcedHint = `${dominantMatchBase.board} ${dominantMatchBase.paperCode} ${dominantMatchBase.examSeries} ${dominantMatchBase.tier}`;
          const rescueAnchorText = groupCombinedAnchors.get(baseNum) || dr.question.text;

          if (process.env.LOG_QUESTION_DETECTION === 'true') {
            console.log(`\n   🔄 Attempting rescue for Q${dr.question.questionNumber} (Group ${baseNum}):`);
            console.log(`      Forced hint: "${forcedHint}"`);
          }

          const rescuedResult = await questionDetectionService.detectQuestion(
            rescueAnchorText,
            baseNum || dr.question.questionNumber,
            forcedHint,
            {
              allowCroppedQ1Exemption: false,
              subjectGateKey,
              excludedPaperIds,
              requiredSeriesHint
            }
          );

          if (process.env.LOG_QUESTION_DETECTION === 'true') {
            console.log(`      Rescue result: ${rescuedResult.found ? '✅ SUCCESS' : '❌ STILL FAILED'}`);
            if (rescuedResult.found) {
              console.log(`      Rescued paper: ${rescuedResult.match?.paperTitle}`);
            }
          }

          // [UPSTREAM-FIX]: Only mark as processed IF the rescue actually found a match for the dominant paper!
          // This allows the loop to try the NEXT sub-question in the group if this one failed.
          if (rescuedResult.found && rescuedResult.match?.paperTitle === dominantPaper) {
            processedGroups.add(baseNum);
            detectionResults.filter(d => getScopedBaseQuestionNumber(d.question.questionNumber) === baseNum)
              .forEach(d => {
                d.detectionResult = cloneAndExtractSubQuestionMatch(d.question, rescuedResult, baseNum, true);
                if (detectionStats.hintInfo?.rescuedQuestions && d.question.questionNumber) {
                  detectionStats.hintInfo.rescuedQuestions.push(String(d.question.questionNumber));
                }
              });

            if (process.env.LOG_QUESTION_DETECTION === 'true') {
              console.log(`      ✅ Applied rescue to all Q${baseNum} variants`);
            }
          } else if (rescuedResult.isModifiedQuestion) {
            processedGroups.add(baseNum);
            detectionResults.filter(d => getScopedBaseQuestionNumber(d.question.questionNumber) === baseNum)
              .forEach(d => {
                if (d.detectionResult) {
                  d.detectionResult.isModifiedQuestion = true;
                }
              });
          }
        }
      }

      // 🔍 [RE-AUDIT]: Update detection stats after rescue pass to ensure logs/reporting are accurate
      const finalDetected = detectionResults.filter(r => r.detectionResult.found).length;
      detectionStats.detected = finalDetected;
      detectionStats.notDetected = detectionStats.totalQuestions - finalDetected;
      detectionStats.questionDetails = detectionResults.map(r => ({
        questionNumber: r.question.questionNumber,
        detected: r.detectionResult.found,
        similarity: r.detectionResult.match?.confidence,
        matchedPaperTitle: r.detectionResult.match?.paperTitle,
        hasMarkingScheme: !!r.detectionResult.match?.markingScheme
      }));
    }

    // --- STEP 4.5: TEARDOWN ROGUE MATCHES ---
    // If the document failed the Dynamic Gate (no dominant paper), 
    // invalidate any isolated coincidental DB matches to force Generic Mode.
    // Never tear down user-uploaded custom mark scheme matches (they are authoritative, not coincidental DB hits).
    if (!hasCustomSchemeQuestions && !dominantPaper && detectionStats.detected > 0) {
      if (process.env.LOG_QUESTION_DETECTION === 'true') {
        console.log(`   🚨 [TEARDOWN] Consensus failed. Stripping official identities from ${detectionStats.detected} rogue match(es).`);
      }
      
      for (const dr of detectionResults) {
        if (dr.detectionResult.found) {
          dr.detectionResult.found = false;
          dr.detectionResult.match = null;
          dr.detectionResult.message = "Match stripped: Document failed consensus gate";
        }
      }
      
      // Reset stats since everything is now Generic
      detectionStats.detected = 0;
      detectionStats.notDetected = detectionStats.totalQuestions;
      detectionStats.questionDetails = detectionResults.map(r => ({
        questionNumber: r.question.questionNumber,
        detected: false,
        similarity: 0,
        matchedPaperTitle: undefined,
        hasMarkingScheme: false
      }));
    }

    // --- STEP 5: MERGE & FORMAT OUTPUT (SIMPLIFIED PREFIX-FIRST) ---

    // 0. Pre-processing: Create "Virtual Matches" for Generic Questions
    const isMeaningfulMetaField = (v?: string | null): boolean =>
      Boolean(v && !/^(n\/a|unknown|none|general|generic question)$/i.test(String(v).trim()));
    const parsedHint = parseExamPaperHint(examPaperHint);
    const explicitHintCode = parsedHint.paperCode;
    const effectiveHintCode =
      explicitHintCode ||
      (isMeaningfulMetaField(coverMeta?.paperCode) ? coverMeta!.paperCode!.trim() : undefined);

    const inferredBoardFromCode = inferExamBoardFromCode(effectiveHintCode);
    const inferredHintBoard = inferredBoardFromCode
      ? inferredBoardFromCode
      : (isMeaningfulMetaField(coverMeta?.examBoard) ? (normalizeExamBoardName(coverMeta!.examBoard) || coverMeta!.examBoard!.trim()) : 'Unknown');
    const inferredHintSubject = (effectiveHintCode && /^(8FM0|9FM0|WFM\d+|7366|7367|H235|H245|9231)\b/i.test(effectiveHintCode))
      ? 'Further Mathematics'
      : (inferSubjectFromCode(effectiveHintCode) || (isMeaningfulMetaField(coverMeta?.subject) ? coverMeta!.subject!.trim() : undefined));
    const inferredHintSeries = (isMeaningfulMetaField(coverMeta?.examSeries) ? coverMeta!.examSeries!.trim() : undefined) || parsedHint.examSeries || 'N/A';
    const inferredHintTier = isMeaningfulMetaField(coverMeta?.tier) ? coverMeta!.tier!.trim() : 'N/A';
    const inferredHintPaperNumber = isMeaningfulMetaField(coverMeta?.paperNumber) ? coverMeta!.paperNumber!.trim() : undefined;
    const inferredHintQualification =
      (isMeaningfulMetaField(coverMeta?.qualification) ? coverMeta!.qualification!.trim() : undefined) ||
      inferQualificationFromCode(effectiveHintCode);

    const buildNoMatchPaperTitle = (fallbackLabel: string): string => {
      const boardLabel = inferredHintBoard !== 'Unknown'
        ? (/^pearson\s+edexcel$/i.test(inferredHintBoard) ? 'Edexcel' : inferredHintBoard)
        : '';
      const identityParts = [boardLabel, inferredHintSubject || (effectiveHintCode ? undefined : fallbackLabel), effectiveHintCode].filter(Boolean);
      return identityParts.length > 0 ? `${identityParts.join(' ')} (No Match)` : `${fallbackLabel} (No Match)`;
    };

    // Paper-wide text sample so generic fallback subject detection sees the whole paper
    // (not just Q1's short 1-line stem) when a cover page or DB match is missing.
    const combinedPaperQuestionText = detectionResults
      .map(dr => String(dr?.question?.text || ''))
      .filter(Boolean)
      .join(' ')
      .substring(0, 3000);
    const paperWideResolvedProfile = (subjectProfile && subjectProfile.key !== 'MATHS')
      ? subjectProfile
      : resolveSubjectProfile({
          paperCode: examPaperHint || undefined,
          subject: inferredHintSubject,
          rawTextHint: combinedPaperQuestionText
        });
    const hasPositiveMathsSignal =
      Boolean(inferredHintSubject && /math/i.test(inferredHintSubject)) ||
      /\b(solve|simplify|factorise|factorize|expand|work out|calculate the value|differentiate|integrate|gradient|equation|simultaneous|quadratic|trigonometr|pythagoras|histogram|cumulative frequency|probability|vector|matrix|matrices|polynomial|inequality|circumference|perimeter|area of|volume of|standard form|significant figures|decimal places)\b|\\frac|\\sqrt|\\pi|\\theta|\\int/i.test(combinedPaperQuestionText);

    for (const item of detectionResults) {
      if (!item.detectionResult.match) {
        const qNum = item.question.questionNumber || '1';
        const llmClassifiedMarks = Number(item.question.marks || 0);
        const detectedMarks = (Number.isFinite(llmClassifiedMarks) && llmClassifiedMarks >= 1 && llmClassifiedMarks <= 200)
          ? Math.round(llmClassifiedMarks)
          : this.smartEstimateMaxMarks(item.question.text);
        const effectiveProfile = (paperWideResolvedProfile && paperWideResolvedProfile.key !== 'MATHS')
          ? paperWideResolvedProfile
          : resolveSubjectProfile({
              paperCode: examPaperHint || undefined,
              rawTextHint: item.question.text
            });

        if (effectiveProfile.paradigm === 'LEVEL_OF_RESPONSE') {
          const universalEnglishGuidance = buildUniversalEnglishRubricFallback({
            subjectKey: effectiveProfile.key,
            questionNumber: qNum,
            questionText: item.question.text,
            paperCode: effectiveHintCode,
            board: inferredHintBoard,
            qualification: inferredHintQualification,
            totalMarks: detectedMarks
          });

          if (process.env.LOG_QUESTION_DETECTION === 'true') {
            console.log(`\n🔴 [GENERIC MODE ACTIVATED - ${effectiveProfile.key}] Q${qNum}: No match found, using Level-of-Response English rubric (${detectedMarks} marks)`);
          }

          item.detectionResult.match = {
            board: inferredHintBoard,
            qualification: inferredHintQualification || 'GCSE',
            paperCode: effectiveHintCode || 'Generic Question',
            examSeries: inferredHintSeries,
            tier: inferredHintTier,
            ...(inferredHintPaperNumber ? { paperNumber: inferredHintPaperNumber } : {}),
            subject: inferredHintSubject || effectiveProfile.displayName,
            detectedSubject: effectiveProfile.key,
            paperTitle: buildNoMatchPaperTitle(effectiveProfile.displayName),
            questionNumber: qNum,
            confidence: 0,
            marks: detectedMarks,
            parentQuestionMarks: detectedMarks,
            isGeneric: true,
            markingScheme: {
              questionMarks: { marks: [], subQuestionMarks: { [qNum]: [] } },
              generalMarkingGuidance: universalEnglishGuidance
            }
          };
          item.detectionResult.found = false;
        } else {
          const isUniversalGeneric = effectiveProfile.key === 'UNIVERSAL_BYOMS';
          const sequentialRubric = isUniversalGeneric
            ? this.generateUniversalGenericRubric(detectedMarks)
            : this.generateSequentialRubric(detectedMarks);
          const genericGuidance = isUniversalGeneric
            ? UNIVERSAL_GENERIC_EXAMINER_INSTRUCTION
            : GENERIC_EXAMINER_INSTRUCTION;
          const subQMarks = { [qNum]: sequentialRubric };

          if (process.env.LOG_QUESTION_DETECTION === 'true') {
            console.log(`\n🔴 [GENERIC MODE ACTIVATED${isUniversalGeneric ? ' - UNIVERSAL' : ''}] Q${qNum}: No match found, creating fallback scheme with ${detectedMarks} marks`);
          }

          const fallbackSubject =
            inferredHintSubject ||
            (effectiveHintCode
              ? effectiveProfile.displayName
              : (effectiveProfile.key !== 'MATHS'
                  ? effectiveProfile.displayName
                  : (hasPositiveMathsSignal ? 'Mathematics' : 'General')));

          item.detectionResult.match = {
            board: inferredHintBoard,
            qualification: inferredHintQualification || 'General',
            paperCode: effectiveHintCode || 'Generic Question',
            examSeries: inferredHintSeries,
            tier: inferredHintTier,
            ...(inferredHintPaperNumber ? { paperNumber: inferredHintPaperNumber } : {}),
            subject: fallbackSubject,
            ...(effectiveProfile.key === 'UNIVERSAL_BYOMS' ? { detectedSubject: effectiveProfile.key } : {}),
            paperTitle: buildNoMatchPaperTitle(fallbackSubject),
            questionNumber: qNum,
            confidence: 0,
            marks: detectedMarks,
            parentQuestionMarks: detectedMarks,
            isGeneric: true,
            markingScheme: { questionMarks: { marks: sequentialRubric, subQuestionMarks: subQMarks }, generalMarkingGuidance: genericGuidance }
          };
          item.detectionResult.found = false;
        }
      } else if (!item.detectionResult.match.markingScheme) {
        // Standalone cataloged Question Paper match (hasMarkingScheme: false in fullExamPapers):
        // Preserve official paper identity, question text, and DB marks, and synthesize a Generic Rubric scheme
        // so downstream CASE A runs cleanly without crashing on undefined markingScheme.
        const match = item.detectionResult.match;
        const qNum = match.questionNumber || item.question.questionNumber || '1';
        const detectedMarks =
          Number(match.marks) ||
          (Number(item.question.marks) >= 1 && Number(item.question.marks) <= 200 ? Math.round(Number(item.question.marks)) : 0) ||
          this.smartEstimateMaxMarks(match.databaseQuestionText || item.question.text) ||
          0;
        const effectiveProfile = (paperWideResolvedProfile && paperWideResolvedProfile.key !== 'MATHS')
          ? paperWideResolvedProfile
          : resolveSubjectProfile({
              paperCode: match.paperCode || examPaperHint || undefined,
              subject: match.subject,
              rawTextHint: match.databaseQuestionText || item.question.text
            });

        if (effectiveProfile.paradigm === 'LEVEL_OF_RESPONSE') {
          const universalEnglishGuidance = buildUniversalEnglishRubricFallback({
            subjectKey: effectiveProfile.key,
            questionNumber: qNum,
            questionText: match.databaseQuestionText || item.question.text,
            paperCode: match.paperCode || effectiveHintCode,
            board: match.board || inferredHintBoard,
            qualification: match.qualification || inferredHintQualification,
            totalMarks: detectedMarks
          });
          match.markingScheme = {
            questionMarks: { marks: [], subQuestionMarks: { [qNum]: [] } },
            generalMarkingGuidance: universalEnglishGuidance
          };
        } else {
          const isUniversalGeneric = effectiveProfile.key === 'UNIVERSAL_BYOMS';
          const sequentialRubric = isUniversalGeneric
            ? this.generateUniversalGenericRubric(detectedMarks)
            : this.generateSequentialRubric(detectedMarks);
          match.markingScheme = {
            questionMarks: { marks: sequentialRubric, subQuestionMarks: { [qNum]: sequentialRubric } },
            generalMarkingGuidance: isUniversalGeneric
              ? UNIVERSAL_GENERIC_EXAMINER_INSTRUCTION
              : GENERIC_EXAMINER_INSTRUCTION
          };
        }
        match.isGeneric = true;
        if (!match.marks && detectedMarks > 0) {
          match.marks = detectedMarks;
          match.parentQuestionMarks = detectedMarks;
        }
        if (process.env.LOG_QUESTION_DETECTION === 'true') {
          console.log(
            `\n🟡 [QP-ONLY DB MATCH] Q${qNum}: Matched "${match.paperTitle || match.paperCode}" (${detectedMarks}m) without official MS — synthesized Generic Rubric.`
          );
        }
      }
    }

    // 1. Grouping Loop
    const groupedResults = new Map<string, any[]>();
    for (const { question, detectionResult } of detectionResults) {
      const actualQuestionNumber = detectionResult.match.questionNumber;
      const questionNumberForGrouping = question.questionNumber || actualQuestionNumber;
      const baseQuestionNumber = getScopedBaseQuestionNumber(questionNumberForGrouping);
      const board = detectionResult.match.board || 'Unknown';
      const code = detectionResult.match.paperCode || 'Unknown';
      const groupKey = `${baseQuestionNumber}_${board}_${code}`;

      if (!groupedResults.has(groupKey)) groupedResults.set(groupKey, []);
      groupedResults.get(groupKey)!.push({ question, detectionResult, actualQuestionNumber, examBoard: board, paperCode: code });
    }

    // 2. Simplified Merge Logic
    for (const [groupKey, group] of groupedResults.entries()) {
      const baseQuestionNumber = groupKey.split('_')[0];
      const examBoard = group[0].examBoard;
      const paperCode = group[0].paperCode;
      const groupSourceImageIndex = group[0].question.sourceImageIndex ?? 0;
      const masterMatch = group[0].detectionResult.match;
      const parentScheme = masterMatch?.markingScheme?.questionMarks || masterMatch?.markingScheme;
      const uniqueKey = `${baseQuestionNumber}_${examBoard}_${paperCode}`;

      // CASE A: GENERIC QUESTION (Discovery Mode)
      if (masterMatch?.isGeneric || paperCode === 'Generic Question') {
        const questionNumbers: string[] = [];
        const subQMarksMap: any = {};
        const groupBudgetItems: Array<{
          rawQNum: string;
          questionText?: string;
          itemMatch?: any;
          estimatedTextMarks?: number;
        }> = [];

        group.forEach(item => {
          const rawQNum = String(item.question.questionNumber || item.actualQuestionNumber || '').trim().replace(/^0+(?=\d)/, '');
          if (!rawQNum) return;
          const itemMatch = item.detectionResult?.match;
          const itemSchemeMarks = itemMatch?.markingScheme?.questionMarks?.marks || parentScheme?.marks || [];

          if (!questionNumbers.includes(rawQNum)) {
            questionNumbers.push(rawQNum);
          }
          subQMarksMap[rawQNum] = itemSchemeMarks;
          groupBudgetItems.push({
            rawQNum,
            questionText: item.question.text,
            itemMatch,
            estimatedTextMarks: this.smartEstimateMaxMarks(item.question.text) || 0,
          });
        });

        const budget = resolveGenericGroupBudget({
          baseQuestionNumber,
          groupItems: groupBudgetItems,
          masterMatch,
          digitalPaperStructure: orchestrationOptions?.digitalPaperStructure,
        });

        const rawAns = parentScheme?.answer || '';
        const subAns = rawAns.includes('\n') ? rawAns.split('\n') : [rawAns];

        markingSchemesMap.set(uniqueKey, {
          questionMarks: { marks: parentScheme?.marks || [], subQuestionMarks: subQMarksMap },
          totalMarks: budget.totalMarks,
          parentQuestionMarks: budget.totalMarks,
          questionNumber: baseQuestionNumber,
          subject: masterMatch.subject || undefined,
          questionDetection: group[0].detectionResult,
          databaseQuestionText: masterMatch.databaseQuestionText || '',
          subQuestionNumbers: questionNumbers.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })),
          subQuestionAnswers: subAns,
          isGeneric: true,
          hasIncompleteSubQuestionBudgets: budget.hasIncompleteSubQuestionBudgets,
          subQuestionMaxScores: budget.subQuestionMaxScores,
          subQuestionTexts: Object.keys(budget.subQuestionTexts).length > 0 ? budget.subQuestionTexts : undefined,
          generalMarkingGuidance: masterMatch.markingScheme?.generalMarkingGuidance,
          sourceImageIndex: groupSourceImageIndex
        });
        continue;
      }

      // CASE B: PAST PAPER (Prefix-First Strategy)
      const allPaperQuestions = masterMatch.markingScheme?.allQuestions || {};



      const subQuestionMarksMap: any = {};
      const subQuestionMetadataMap: Record<string, any> = {};
      const subQuestionGuidanceMap: Record<string, any> = {};
      const subQuestionNumbers: string[] = [];
      const subQuestionAnswers: string[] = [];
      const subQuestionAnswersMap: Record<string, string> = {};

      const baseNumRegex = new RegExp(`^0*${baseQuestionNumber}([^0-9]|$)`, 'i');

      // Prepare Final Max Scores Map (Start with existing or empty)
      const finalSubQuestionMaxScores = masterMatch.subQuestionMaxScores ? { ...masterMatch.subQuestionMaxScores } : {};

      let matchingPaperKeys = Object.keys(allPaperQuestions).filter(rawKey => baseNumRegex.test(rawKey));
      let effectiveBaseForScheme = baseQuestionNumber;
      if (matchingPaperKeys.length === 0) {
        const unscopedBase = stripQuestionScopePrefix(baseQuestionNumber);
        if (unscopedBase && unscopedBase !== baseQuestionNumber) {
          const unscopedRegex = new RegExp(`^0*${unscopedBase}([^0-9]|$)`, 'i');
          const unscopedMatches = Object.keys(allPaperQuestions).filter(rawKey => unscopedRegex.test(rawKey));
          if (unscopedMatches.length > 0) {
            matchingPaperKeys = unscopedMatches;
            effectiveBaseForScheme = unscopedBase;
          }
        }
      }
      if (matchingPaperKeys.length === 0) {
        const explicitMatchedKey = (masterMatch.markingScheme as any)?.matchedSchemeKey;
        if (explicitMatchedKey && explicitMatchedKey in allPaperQuestions) {
          matchingPaperKeys = [explicitMatchedKey];
        } else {
          const allKeys = Object.keys(allPaperQuestions);
          if (allKeys.length === 1) {
            const soleKeyStr = String(allKeys[0] || '').trim();
            const soleObj = allPaperQuestions[allKeys[0]];
            const soleKeyIsNumbered = /^\d+/.test(soleKeyStr);
            const isHolisticFlag = Boolean((masterMatch.markingScheme as any)?.isHolisticRubric);
            const isSoleHolisticRubric = Boolean(
              (!soleKeyIsNumbered || questionGroups.size <= 1) &&
              soleObj && typeof soleObj === 'object' && (
                isHolisticFlag ||
                String(soleObj.paradigm || '').toUpperCase() === 'LEVEL_OF_RESPONSE' ||
                (Array.isArray(soleObj.levels) && soleObj.levels.length > 0) ||
                (Array.isArray(soleObj.levelDescriptors) && soleObj.levelDescriptors.length > 0) ||
                (Array.isArray(soleObj.bands) && soleObj.bands.length > 0)
              )
            );
            if (isSoleHolisticRubric) {
              matchingPaperKeys = [allKeys[0]];
            }
          }
        }
      }
      const unscopedBaseCheck = stripQuestionScopePrefix(baseQuestionNumber);
      const isSingleRemappedStandalone =
        matchingPaperKeys.length === 1 &&
        !baseNumRegex.test(matchingPaperKeys[0]) &&
        !(
          unscopedBaseCheck &&
          new RegExp(`^0*${unscopedBaseCheck}([^0-9]|$)`, 'i').test(matchingPaperKeys[0])
        );
      const hasChildPaperKeys =
        !isSingleRemappedStandalone &&
        matchingPaperKeys.some(rawKey => rawKey.trim().replace(/^0+(?=\d)/, '') !== effectiveBaseForScheme);

      matchingPaperKeys.forEach(rawKey => {
        const key = rawKey.trim().replace(/^0+(?=\d)/, '');
        if (hasChildPaperKeys && key === effectiveBaseForScheme) {
          return;
        }
        const targetKey = isSingleRemappedStandalone ? baseQuestionNumber : key;
        {
          const qObj = allPaperQuestions[rawKey];
          const partMarks = qObj?.marks || qObj;
          subQuestionMarksMap[targetKey] = partMarks;
          if (qObj && typeof qObj === 'object' && !Array.isArray(qObj)) {
            subQuestionMetadataMap[targetKey] = {
              paradigm: qObj.paradigm,
              scoringType: qObj.scoringType,
              levels: qObj.levels || qObj.levelDescriptors || qObj.bands,
              indicativeContent: qObj.indicativeContent,
              indicativeStandard: qObj.indicativeStandard,
              aoContentBullets: qObj.aoContentBullets,
              dualAoBreakdown: qObj.dualAoBreakdown,
              spagMaxMarks: qObj.spagMaxMarks,
              contentMaxMarks: qObj.contentMaxMarks,
              answer: qObj.answer,
              guidance: qObj.guidance
            };
            if (Array.isArray(qObj.guidance) && qObj.guidance.length > 0) {
              subQuestionGuidanceMap[targetKey] = qObj.guidance;
              const suffix = targetKey.replace(/^\d+/, '');
              if (suffix && suffix !== targetKey) {
                subQuestionGuidanceMap[suffix] = qObj.guidance;
              }
            }
          }
          subQuestionNumbers.push(targetKey);
          const ans = qObj?.answer;
          if (ans) {
            subQuestionAnswers.push(`(${targetKey}) ${ans}`);
            subQuestionAnswersMap[targetKey] = ans;
          }

          const strippedKey = key.replace(/^0+/, '');
          let dbScore =
            lookupCanonicalSubQuestionMark(effectiveBaseForScheme, key, masterMatch.subQuestionMaxScores) ??
            lookupCanonicalSubQuestionMark(effectiveBaseForScheme, rawKey, masterMatch.subQuestionMaxScores) ??
            (typeof masterMatch.subQuestionMaxScores?.[rawKey] === 'number' ? masterMatch.subQuestionMaxScores[rawKey] : undefined) ??
            (typeof masterMatch.subQuestionMaxScores?.[key] === 'number' ? masterMatch.subQuestionMaxScores[key] : undefined) ??
            (typeof qObj?.totalMarks === 'number' ? qObj.totalMarks : undefined) ??
            (typeof qObj?.maxMarks === 'number' ? qObj.maxMarks : undefined);

          // [TRUTH RECONCILIATION] 
          if ((strippedKey === effectiveBaseForScheme || isSingleRemappedStandalone) && masterMatch.marks !== undefined) {
            dbScore = masterMatch.marks;
          }

          if (dbScore !== undefined) {
            finalSubQuestionMaxScores[targetKey] = dbScore;

            const isCalcPart = qObj?.paradigm === 'CALCULATION_STEP' || (
              Array.isArray(partMarks) &&
              partMarks.length > 0 &&
              qObj?.paradigm !== 'LEVEL_OF_RESPONSE' &&
              partMarks.some((m: any) => /^M\d+$/i.test(String(m?.mark || '').trim()))
            );
            if (isCalcPart && Array.isArray(partMarks) && partMarks.length > 0 && dbScore > 0) {
              const parseMarkWeight = (code: string): number => {
                const m = String(code || '').trim().match(/^[BMAPC](\d+)$/i);
                return m ? parseInt(m[1], 10) : 1;
              };
              const currentMarkSum = partMarks.reduce((sum: number, m: any) => sum + parseMarkWeight(m?.mark), 0);
              if (currentMarkSum > 0 && currentMarkSum < dbScore) {
                const deficit = dbScore - currentMarkSum;
                const lastIdx = partMarks.length - 1;
                const lastMarkObj = { ...partMarks[lastIdx] };
                const lastCode = String(lastMarkObj.mark || 'A1').trim();
                const prefixMatch = lastCode.match(/^([BMAPC])(\d+)$/i);
                const prefix = prefixMatch ? prefixMatch[1].toUpperCase() : 'A';
                const oldWeight = prefixMatch ? parseInt(prefixMatch[2], 10) : 1;
                const newWeight = oldWeight + deficit;
                lastMarkObj.mark = `${prefix}${newWeight}`;
                lastMarkObj.comments = [
                  lastMarkObj.comments,
                  `Award full ${dbScore} marks if final numerical answer is correct`
                ].filter(Boolean).join(' | ');
                subQuestionMarksMap[key] = [...partMarks.slice(0, lastIdx), lastMarkObj];
                console.log(`⚖️  [CALC-RECONCILE] Q${key}: upgraded final mark ${lastCode} -> ${lastMarkObj.mark} so calculation marks sum to ${dbScore} (was ${currentMarkSum}).`);
              }
            }
          } else if (Array.isArray(partMarks)) {
            // Sum mark weights (e.g. B1 + B2 + B1 = 4) instead of partMarks.length (3)
            const weightSum = partMarks.reduce((sum: number, m: any) => {
              const code = String(m?.mark || '').trim();
              const match = code.match(/^[A-Za-z]*\s*(\d+)$/);
              return sum + (match ? parseInt(match[1], 10) : 1);
            }, 0);
            finalSubQuestionMaxScores[key] = weightSum || partMarks.length;
          }

        }
      });

      // ✂️ [PARTIAL-UPLOAD TRIM]: If the student only uploaded some parts of a multi-part question
      // (e.g. a cropped photo of 2a–2c out of 2a–2h), restrict the scheme to the contiguous range of uploaded parts so the
      // question is graded out of the uploaded parts' max (3/5) instead of the full question total (3/30).
      // Guardrails:
      // 1. Do NOT trim on multi-question / full-paper uploads (questionGroups.size >= 3), where the Mapper may label
      //    a first or last sub-part (like 01.1 or 03.3) with the bare parent question number ("1" or "3").
      // 2. Do NOT trim when the group contains a bare parent question number detection ("1", "3"), since that
      //    detection represents an un-suffixed sub-part on the page.
      let trimmedTotalMarks: number | null = null;
      const isMultiQuestionPaperUpload = questionGroups.size >= 3;
      const hasBareParentDetection = group.some(
        item => String(item.question.questionNumber || '').trim() === baseQuestionNumber
      );
      if (subQuestionNumbers.length > 1 && !isMultiQuestionPaperUpload && !hasBareParentDetection) {
        const partOf = (k: string) => normalizeSubQuestionPart(String(k).replace(/^0*\d+/, '')).toLowerCase();
        // Extract specific sub-question parts (e.g. "a", "b", "c"), ignoring bare parent number ("2" -> "")
        const specificParts = Array.from(new Set(
          group
            .map(item => String(item.question.questionNumber || ''))
            .filter(q => getScopedBaseQuestionNumber(q) === baseQuestionNumber)
            .map(partOf)
            .filter(p => p !== '')
        ));

        if (specificParts.length > 0) {
          const schemeOrder = [...subQuestionNumbers];
          const matchesDetected = (key: string) => {
            const sp = partOf(key);
            return !!sp && specificParts.some(dp => sp === dp || sp.startsWith(dp) || dp.startsWith(sp));
          };
          const matchedIdx = schemeOrder.map((k, idx) => (matchesDetected(k) ? idx : -1)).filter(idx => idx >= 0);
          if (matchedIdx.length > 0) {
            const first = Math.min(...matchedIdx);
            const last = Math.max(...matchedIdx);
            const keep = new Set(schemeOrder.slice(first, last + 1));
            const dropped = schemeOrder.filter(k => !keep.has(k));
            if (dropped.length > 0) {
              const keptSum = Array.from(keep).reduce((s, k) => s + (Number(finalSubQuestionMaxScores[k]) || 0), 0);
              if (keptSum > 0) {
                dropped.forEach(k => {
                  delete subQuestionMarksMap[k];
                  delete subQuestionMetadataMap[k];
                  delete subQuestionGuidanceMap[k];
                  delete subQuestionAnswersMap[k];
                  delete finalSubQuestionMaxScores[k];
                });
                const keptNumbers = schemeOrder.filter(k => keep.has(k));
                subQuestionNumbers.length = 0;
                subQuestionNumbers.push(...keptNumbers);
                const keptAnswers = subQuestionAnswers.filter(a => keptNumbers.some(k => a.startsWith(`(${k}) `)));
                subQuestionAnswers.length = 0;
                subQuestionAnswers.push(...keptAnswers);
                trimmedTotalMarks = keptSum;
                console.log(`✂️  [PARTIAL-UPLOAD TRIM] Q${baseQuestionNumber}: graded on uploaded parts [${keptNumbers.join(', ')}] = ${keptSum} marks (dropped ${dropped.length} un-uploaded part(s): ${dropped.join(', ')}).`);
              }
            }
          }
        }
      }

      if (trimmedTotalMarks !== null) {
        if (masterMatch) {
          masterMatch.marks = trimmedTotalMarks;
          masterMatch.parentQuestionMarks = trimmedTotalMarks;
        }
        group.forEach(item => {
          if (item.detectionResult?.match) {
            item.detectionResult.match.marks = trimmedTotalMarks;
            item.detectionResult.match.parentQuestionMarks = trimmedTotalMarks;
          }
        });
      }

      if (Object.keys(subQuestionMarksMap).length === 0) {
        subQuestionMarksMap[masterMatch.questionNumber] = parentScheme?.marks || parentScheme || [];
        subQuestionNumbers.push(masterMatch.questionNumber);
        if (parentScheme && typeof parentScheme === 'object' && !Array.isArray(parentScheme)) {
          const pLevels = parentScheme.levels || parentScheme.levelDescriptors || parentScheme.bands;
          if (
            parentScheme.paradigm ||
            pLevels ||
            parentScheme.indicativeContent ||
            parentScheme.indicativeStandard ||
            parentScheme.aoContentBullets ||
            parentScheme.dualAoBreakdown ||
            parentScheme.guidance ||
            parentScheme.answer
          ) {
            subQuestionMetadataMap[masterMatch.questionNumber] = {
              paradigm: parentScheme.paradigm,
              scoringType: parentScheme.scoringType,
              levels: pLevels,
              indicativeContent: parentScheme.indicativeContent,
              indicativeStandard: parentScheme.indicativeStandard,
              aoContentBullets: parentScheme.aoContentBullets,
              dualAoBreakdown: parentScheme.dualAoBreakdown,
              spagMaxMarks: parentScheme.spagMaxMarks,
              contentMaxMarks: parentScheme.contentMaxMarks,
              answer: parentScheme.answer,
              guidance: parentScheme.guidance,
            };
          }
        }

        // 🔧 SIMPLE QUESTION FIX: Manually inject the max score for this flat question
        if (masterMatch.marks) {
          finalSubQuestionMaxScores[masterMatch.questionNumber] = masterMatch.marks;
        } else {
          // If somehow missing (e.g. Generic), we permit the naive sum downstream? No, we removed it. 
          // We must define it.
          finalSubQuestionMaxScores[masterMatch.questionNumber] = 0; // Will trigger generic handling or be overwritten
        }
      } else {
      }

      markingSchemesMap.set(uniqueKey, {
        questionMarks: {
          ...(typeof parentScheme === 'object' && !Array.isArray(parentScheme) ? parentScheme : {}),
          marks: parentScheme?.marks || parentScheme,
          subQuestionMarks: subQuestionMarksMap,
          subQuestionAnswersMap: subQuestionAnswersMap,
          subQuestionMetadata: subQuestionMetadataMap,
          subQuestionGuidanceMap: subQuestionGuidanceMap,
          guidance: parentScheme?.guidance || masterMatch.markingScheme?.guidance
        },
        totalMarks: trimmedTotalMarks !== null ? trimmedTotalMarks : (masterMatch.marks || parentScheme?.totalMarks || (typeof parentScheme?.marks === 'number' ? parentScheme.marks : 0) || 0),
        parentQuestionMarks: trimmedTotalMarks !== null ? trimmedTotalMarks : (masterMatch.parentQuestionMarks || masterMatch.marks || parentScheme?.totalMarks || (typeof parentScheme?.marks === 'number' ? parentScheme.marks : 0) || 0),
        questionNumber: baseQuestionNumber,
        subject: masterMatch.subject || masterMatch.markingScheme?.examDetails?.subject || undefined,
        examDetails: masterMatch.markingScheme?.examDetails || undefined,
        questionDetection: group[0].detectionResult,
        databaseQuestionText: masterMatch.databaseQuestionText || '',
        subQuestionNumbers: subQuestionNumbers.sort((a, b) =>
          a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
        ),
        subQuestionAnswers: subQuestionAnswers,
        subQuestionMaxScores: finalSubQuestionMaxScores,
        subQuestionTexts: (() => {
          const rawMap = masterMatch.subQuestionTexts || {};
          const cleanedMap: Record<string, string> = {};
          for (const [k, v] of Object.entries(rawMap)) {
            if (typeof v === 'string' && v.trim()) {
              // Strip trailing "[2 marks]" noise so DB stems and live stems are identical
              cleanedMap[k] = v.replace(/\s*\[\s*\d+\s*marks?\s*\]\s*$/i, '').trim();
            }
          }
          return Object.keys(cleanedMap).length > 0 ? cleanedMap : undefined;
        })(),
        subQuestionMetadata: subQuestionMetadataMap,
        subQuestionGuidanceMap: subQuestionGuidanceMap,
        guidance: parentScheme?.guidance || masterMatch.markingScheme?.guidance,
        isGeneric: false, generalMarkingGuidance: masterMatch.markingScheme?.generalMarkingGuidance, sourceImageIndex: groupSourceImageIndex,
        scoringType: parentScheme?.scoringType,
        paradigm: parentScheme?.paradigm,
        levels: parentScheme?.levels || parentScheme?.levelDescriptors || parentScheme?.bands,
        indicativeContent: parentScheme?.indicativeContent,
        indicativeStandard: parentScheme?.indicativeStandard,
        aoContentBullets: parentScheme?.aoContentBullets,
        dualAoBreakdown: parentScheme?.dualAoBreakdown,
        sourceExtracts: parentScheme?.sourceExtracts,
        examinerReport: parentScheme?.examinerReport,
        assessmentObjectives: parentScheme?.assessmentObjectives
      });
    }

    // ========================= ⚓ [POINTER SYNCHRONIZATION] =========================
    // CRITICAL FIX (Design Bible 1.2): We must propagate the 'Truth' back to the master list.
    // If the Truth Stage (Stage 3) found the question on a specific page, we MUST update 
    // the sourceImageIndex so the Sorter (Stage 4) and Zone Detector (Stage 5) have the same Map.
    for (const { question, detectionResult } of detectionResults) {
      if (detectionResult.found && detectionResult.match?.questionNumber) {

        // [SAFETY FIX] Use Strict Location Matching (Global Page ID)
        // Do NOT use text.includes() as it causes "Generic Text Overlap" (Q5 vs Q11c 'Use your graph...')
        const matchingQuestion = classificationResult.questions.find((q: any) =>
          q === question ||
          (q.sourceImageIndex !== undefined && q.sourceImageIndex === question.sourceImageIndex)
        );

        if (matchingQuestion) {
          // [SOFT DISABLE]: User requested to keep logs but disable the actual override (Risk Management).
          // 1. Logically link the question number (Database Verification)
          // matchingQuestion.questionNumber = detectionResult.match.questionNumber;
          // console.log(`⚓ [SYNC-DISABLED] Safe Match Found on P${question.sourceImageIndex}. AI: Q${matchingQuestion.questionNumber} -> DB: ${detectionResult.match.questionNumber}. (Override prevented)`);

          /* [DISABLED] "Identity Helper" - Page Anchor Update
          // 2. Physical Anchor Update (Source of Ordering Chaos fix)
          // 🛡️ [LOGICAL ANCHOR]: Stick to the page with the LOWEST weight (Earliest logical part).
          // If we find Q11 on Page 1 (as "11a") and Page 0 (as "11c"), we should anchor to Page 1.
          if (question.sourceImageIndex !== undefined) {
            const currentIdx = matchingQuestion.sourceImageIndex;
            const newQNum = detectionResult.match.questionNumber || '';
            const currentQNum = matchingQuestion.questionNumber || '';

            const newWeight = getQuestionSortValue(newQNum);
            const currentWeight = currentIdx !== undefined ? getQuestionSortValue(currentQNum) : Infinity;

            if (currentIdx === undefined || newWeight < currentWeight) {
              if (currentIdx !== undefined) {
                console.log(`⚓ [SYNC] Q${matchingQuestion.questionNumber}: Lower weight ${newQNum}(${newWeight}) found at P${question.sourceImageIndex}. Moving anchor from P${currentIdx}.`);
              } else {
                console.log(`⚓ [SYNC] Anchoring Q${matchingQuestion.questionNumber} -> Physical Page ${question.sourceImageIndex} (Weight ${newWeight})`);
                matchingQuestion.sourceImageIndex = question.sourceImageIndex;
              }
              matchingQuestion.sourceImageIndex = question.sourceImageIndex;

              // 3. Propagate to sub-questions (Bible 1.2) - ONLY if we anchor/re-anchor the parent
              if (matchingQuestion.subQuestions && Array.isArray(matchingQuestion.subQuestions)) {
                matchingQuestion.subQuestions.forEach((sub: any) => {
                  sub.sourceImageIndex = question.sourceImageIndex;
                });
              }
            }
          }
          */
        }
      }
    }
    // ===============================================================================

    if (skipDbDetectionReason) {
      detectionStats.skippedReason = skipDbDetectionReason;
    }
    return { markingSchemesMap, detectionStats, updatedClassificationResult: classificationResult, detectionResults };
  }

  static logDetectionStatistics(detectionStats: DetectionStatistics, detectionResults?: any[]): void {
    if (detectionStats.skippedReason) {
      console.log(`⚡ [QUESTION DETECTION] Skipped: ${detectionStats.skippedReason} (${detectionStats.totalQuestions} question(s) routed to Generic Rubric Mode)`);
      return;
    }
    if (detectionResults) logDetectionAudit(detectionResults);
    console.log(`\n📊 [QUESTION DETECTION STATISTICS]`);
    console.log(`   Total questions: ${detectionStats.totalQuestions}`);
    console.log(`   Detected: ${detectionStats.detected}/${detectionStats.totalQuestions}`);
    console.log(`   Not detected: ${detectionStats.notDetected}`);
    if (detectionStats.hintInfo) {
      console.log(`   [HINT] Hint Used: "${detectionStats.hintInfo.hintUsed}"`);
      console.log(`   [HINT] Matched Papers: ${detectionStats.hintInfo.matchedPapersCount}`);
    }
  }
}
