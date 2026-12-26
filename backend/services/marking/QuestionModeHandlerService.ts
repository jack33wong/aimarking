/**
 * Question Mode Handler Service
 * Handles question-only mode processing: detection, AI responses, and database persistence
 */

import type { Response } from 'express';
import type { ModelType } from '../../types/index.js';
import type { StandardizedPage } from '../../types/markingRouter.js';

import {
  extractQuestionsFromClassification,
  convertMarkingSchemeToPlainText,
  extractCanonicalBaseKey,
  getShortSubjectName,
  getShortExamBoard
} from './MarkingHelpers.js';
import { MarkingSchemeOrchestrationService } from './MarkingSchemeOrchestrationService.js';
import { getSuggestedFollowUps } from './MarkingHelpers.js';
import { createAIMessage } from '../../utils/messageUtils.js';
import { calculateTotalMarks, buildExamPaperStructure, extractExamMetadata } from './questionDetectionService.js'; // ✅ Import utility
import { calculateMessageProcessingStats } from '../../utils/messageUtils.js';
import { sendSseUpdate, createProgressData } from '../../utils/sseUtils.js';
import { SessionManagementService } from '../sessionManagementService.js';
import type { QuestionSessionContext } from '../../types/sessionManagement.js';
import type { Express } from 'express-serve-static-core';
import UsageTracker from '../../utils/UsageTracker.js';
import { resolveSubjectProfile, type SubjectProfile } from '../../config/subjectProfiles.js';
import { resolveExecutionPlan } from '../../config/aiModels.js';
import {
  normQuestionKey,
  compareCanonicalQuestionKeys,
  type CoverExamMetadata
} from '../../domain/curriculum/index.js';
import type { UserInstructionProfile } from './MarkingScopeUtils.js';

const MULTI_IMAGE_STEPS = [
  'Input Validation',
  'Standardization',
  'Preprocessing',
  'OCR & Classification',
  'Question Detection',
  'Segmentation',
  'Marking',
  'Output Generation'
];

export interface QuestionModeResult {
  success: boolean;
  message: any;
  sessionId: string;
  mode: 'Question';
  unifiedSession: any;
}

export interface QuestionModeThinkingDecision {
  thinkingLevel?: 'LOW';
  forceThinkingLevel?: boolean;
  reason: string;
}

/**
 * Selects question-aware thinking budget for Question Mode on the default `fast` tier:
 * - Keeps `MEDIUM` (or higher on `thinking`/`pro`) for essays, Level-of-Response rubrics
 *   (English Language/Lit, Biology 6-mark `*`, Humanities), `>= 6`-mark sub-questions, and
 *   no-scheme first-principles questions.
 * - Drops structured point-based questions backed by an official mark scheme to `LOW`
 *   to avoid unnecessary thought-token burn without sacrificing accuracy.
 */
export function resolveQuestionModeThinkingOverride(params: {
  hasOfficialScheme: boolean;
  combinedMarkingScheme: string;
  combinedQuestionText: string;
  paradigm?: string;
  maxSubQuestionMarks?: number;
  standaloneTotalMarks?: number;
  isGrouped?: boolean;
  isFastTier: boolean;
}): QuestionModeThinkingDecision {
  if (!params.isFastTier) {
    return { reason: 'non_fast_tier' };
  }
  if (!params.hasOfficialScheme) {
    return { reason: 'no_official_scheme' };
  }
  if (params.paradigm === 'LEVEL_OF_RESPONSE') {
    return { reason: 'lor_paradigm' };
  }
  if (
    /\b(level\s+of\s+response|level\s+descriptors?|indicative\s+content|ao[1-6]|band\s+\d)\b/i.test(
      params.combinedMarkingScheme || ''
    )
  ) {
    return { reason: 'lor_or_essay_scheme' };
  }
  const qText = params.combinedQuestionText || '';
  if (
    /\*\s*\([a-z0-9]+\)/i.test(qText) ||
    (params.maxSubQuestionMarks || 0) >= 6 ||
    (!params.isGrouped &&
      (params.standaloneTotalMarks || 0) >= 6 &&
      /\b(evaluate|assess|discuss|to\s+what\s+extent|justify|analyse|analyze|compare\s+and\s+contrast|write\s+(?:an?\s+)?(?:essay|article|speech|letter|story|report))\b/i.test(
        qText
      ))
  ) {
    return { reason: 'extended_or_essay_question' };
  }
  return {
    thinkingLevel: 'LOW',
    forceThinkingLevel: true,
    reason: 'official_point_based_scheme',
  };
}

export class QuestionModeHandlerService {
  /**
   * Handle question mode processing
   */
  static async handleQuestionMode({
    classificationResult,
    standardizedPages,
    files,
    actualModel,
    userId,
    submissionId,
    req,
    res,
    startTime,
    logStep,
    usageTracker,  // Add tracker parameter
    suppressSseCompletion = false,  // Skip SSE completion in mixed mode
    examPaperHint = null, // ✅ Accept optional paper hint
    subjectProfile, // ✅ Optional SubjectProfile from MarkingPipelineService
    coverMeta,
    referencePassagePages = [], // Optional reading passage / source insert pages preserved before ModeSplit
    customMarkingScheme, // Optional user-attached parsed marking scheme
    customText,
    userInstructionProfile
  }: {
    classificationResult: any;
    standardizedPages: StandardizedPage[];
    files: Express.Multer.File[];
    actualModel: string;
    userId: string | null;
    submissionId: string;
    req: any;
    res: Response;
    startTime: number;
    logStep: (stepName: string, modelInfo: string) => () => void;
    usageTracker: UsageTracker;  // Add tracker type
    suppressSseCompletion?: boolean;  // Optional flag for mixed mode
    examPaperHint?: string | null; // ✅ Optional hint for mixed mode
    subjectProfile?: SubjectProfile;
    coverMeta?: CoverExamMetadata;
    referencePassagePages?: StandardizedPage[];
    customMarkingScheme?: any;
    customText?: string;
    userInstructionProfile?: UserInstructionProfile | null;
  }): Promise<QuestionModeResult> {
    console.log(
      `📚 [QUESTION MODE] Processing ${standardizedPages.length} question-only image(s)` +
      (referencePassagePages.length > 0 ? ` + ${referencePassagePages.length} reference passage/insert page(s)` : '') +
      (customMarkingScheme ? ' (with attached mark scheme)' : '')
    );

    // Step 1: Enhanced Question Detection for Multiple Questions
    sendSseUpdate(res, createProgressData(4, 'Detecting question types...', MULTI_IMAGE_STEPS));
    const logQuestionDetectionComplete = logStep('Question Detection', 'question-detection');

    // Extract individual questions from classification result (skip pure parent section headers/stems that have sub-questions)
    let individualQuestions = extractQuestionsFromClassification(
      classificationResult,
      standardizedPages[0]?.originalFileName,
      { skipParentContainers: true }
    );


    // Use unified orchestration service (same as Marking Mode)
    const orchestrationResult = await MarkingSchemeOrchestrationService.orchestrateMarkingSchemeLookup(
      individualQuestions,
      classificationResult,
      examPaperHint, // ✅ Pass paper hint for consistent detection
      customMarkingScheme, // ✅ Pass user-attached mark scheme when provided
      subjectProfile?.ocrStrategy === 'VISION_VERBATIM',
      subjectProfile,
      undefined,
      coverMeta
    );

    const { detectionStats, detectionResults, markingSchemesMap } = orchestrationResult;

    const firstMatch = detectionResults.find((dr: any) => dr?.detectionResult?.found && dr?.detectionResult?.match)?.detectionResult?.match;
    const rawQuestionTextHint = individualQuestions.map(q => q.text || '').join(' ').slice(0, 2000);
    let resolvedProfile: SubjectProfile = subjectProfile || resolveSubjectProfile({
      paperCode: examPaperHint || undefined,
      rawTextHint: rawQuestionTextHint
    });
    if (firstMatch) {
      const matchSubjectStr = firstMatch.subject && !/^(general|general subject|unknown|n\/a)$/i.test(String(firstMatch.subject).trim())
        ? firstMatch.subject
        : undefined;
      const matchPaperCode = firstMatch.paperCode && !/^(uploaded|unknown|n\/a|generic question)$/i.test(String(firstMatch.paperCode).trim())
        ? firstMatch.paperCode
        : (coverMeta?.paperCode || examPaperHint || undefined);
      const dbResolvedProfile = resolveSubjectProfile({
        detectedSubject: (firstMatch as any).detectedSubject,
        subject: matchSubjectStr,
        paperCode: matchPaperCode,
        paperTitle: firstMatch.paperTitle,
        rawTextHint: rawQuestionTextHint
      });
      // Never downgrade an already-resolved non-MATHS profile (e.g. ENGLISH_LANGUAGE from Subject Gate)
      // back to the default MATHS fallback unless the match explicitly confirms Mathematics.
      const matchExplicitlyConfirmsMaths =
        (firstMatch as any).detectedSubject === 'MATHS' ||
        /\bmath/i.test(String(matchSubjectStr || ''));
      if (
        dbResolvedProfile.key !== resolvedProfile.key &&
        (dbResolvedProfile.key !== 'MATHS' || resolvedProfile.key === 'MATHS' || matchExplicitlyConfirmsMaths)
      ) {
        resolvedProfile = dbResolvedProfile;
      }
    }

    // Log detection statistics
    MarkingSchemeOrchestrationService.logDetectionStatistics(detectionStats, detectionResults);

    // === DB TRUTH vs CALCULATED COMPARISON (User Requested) ===
    // Group by base question number to compare DB marks vs calculated marks
    const comparisonMap = new Map<string, { dbParentMarks: number; calculatedMarks: number; detections: any[] }>();

    detectionResults.forEach((dr: any) => {
      const baseNum = extractCanonicalBaseKey(dr.question.questionNumber) || String(dr.question.questionNumber);
      const match = dr.detectionResult.match;
      let schemeMapParentMarks = 0;
      if (markingSchemesMap instanceof Map) {
        const directEntry = markingSchemesMap.get(baseNum);
        if (directEntry) {
          schemeMapParentMarks = Number(directEntry.parentQuestionMarks || directEntry.totalMarks || 0);
        } else {
          for (const entry of markingSchemesMap.values()) {
            if (entry && extractCanonicalBaseKey(entry.questionNumber) === baseNum) {
              schemeMapParentMarks = Math.max(
                schemeMapParentMarks,
                Number(entry.parentQuestionMarks || entry.totalMarks || 0)
              );
            }
          }
        }
      }
      const matchLevelParentMarks =
        Number(match?.parentQuestionMarks) ||
        schemeMapParentMarks ||
        (!match?.subQuestionNumber && Number(match?.marks) > 0 ? Number(match.marks) : 0);

      if (!comparisonMap.has(baseNum)) {
        comparisonMap.set(baseNum, {
          dbParentMarks: matchLevelParentMarks,
          calculatedMarks: 0,
          detections: []
        });
      } else {
        const existing = comparisonMap.get(baseNum)!;
        existing.dbParentMarks = Math.max(existing.dbParentMarks, matchLevelParentMarks);
      }
      comparisonMap.get(baseNum)!.detections.push(dr);
    });

    // Calculate marks using parent marks from database (not sum of individual detections)
    comparisonMap.forEach((data, baseNum) => {
      // Use parent marks for main question (e.g., Q10 = 3, not 3+3+3=9)
      data.calculatedMarks = data.dbParentMarks;
    });

    // Map orchestration results to Question Mode format
    const allQuestionDetections = detectionResults.map((dr, index) => ({
      questionIndex: index,
      questionText: dr.question.text,
      classificationQuestionNumber: dr.question.questionNumber, // Preserve original classification Q# (e.g., "9i", "9ii", "19ai")
      detection: dr.detectionResult,
      sourceImageIndex: dr.question.sourceImageIndex ?? index,
      parentText: (dr.question as any).parentText // Pass parent text through
    }));

    // Build exam paper structure using common function (ensures consistency with Marking Mode)
    const { examPapers, multipleExamPapers, totalMarks } = buildExamPaperStructure(detectionResults);

    // SMART DEDUPLICATION
    // Goal: Merge over-split questions (Q10a,b,c → Q10) while preserving genuine sub-questions (Q9i,ii,iii)
    // 
    // Strategy:
    // 1. Group by base question number (10a, 10b, 10c → "10")
    // 2. For each group, check if ALL parts matched to SAME database question using FALLBACK (low similarity ~0.700)
    // 3. If yes → merge into ONE question (mapper over-split)
    // 4. If no → keep separate (genuine sub-questions with high similarity to database)

    // Group questions by base number
    const questionsByBaseNumber = new Map<string, typeof allQuestionDetections>();
    allQuestionDetections.forEach(qd => {
      const baseNumber = extractCanonicalBaseKey(qd.classificationQuestionNumber) || 'unknown';
      if (!questionsByBaseNumber.has(baseNumber)) {
        questionsByBaseNumber.set(baseNumber, []);
      }
      questionsByBaseNumber.get(baseNumber)!.push(qd);
    });

    const deduplicatedDetections: typeof allQuestionDetections = [];

    for (const [baseNumber, questions] of questionsByBaseNumber.entries()) {
      if (questions.length === 1) {
        // Single question, no deduplication needed
        deduplicatedDetections.push(questions[0]);
        continue;
      }

      // Multiple parts - check if they should be merged
      const allMatchedToSameDbQuestion = questions.every(q =>
        q.detection.found &&
        q.detection.match?.questionNumber === questions[0].detection.match?.questionNumber
      );

      // Check if all used fallback (low similarity, typically 0.700-0.800)
      const allUsedFallback = questions.every(q =>
        q.detection.match?.confidence !== undefined &&
        q.detection.match.confidence < 0.85 // Threshold to detect fallback
      );

      const shouldMerge = allMatchedToSameDbQuestion && allUsedFallback;

      if (shouldMerge) {
        // MERGE: Mapper over-split (e.g., Q10a, Q10b, Q10c → Q10)
        const mergedQuestion = {
          ...questions[0],
          // Use base number without suffix for merged questions
          classificationQuestionNumber: baseNumber,
          // Combine question texts with line breaks
          questionText: questions.map(q => q.questionText).join('\n\n')
        };
        deduplicatedDetections.push(mergedQuestion);
      } else {
        // KEEP SEPARATE: Genuine sub-questions (e.g., Q9i, Q9ii, Q9iii)
        deduplicatedDetections.push(...questions);
      }
    }




    // Create enhanced question detection result using common function results
    const questionDetection = {
      found: examPapers.length > 0 && examPapers.some(ep => ep.questions.length > 0),
      multipleExamPapers,
      examPapers,
      totalMarks,  // Use total from buildExamPaperStructure (ensures database parent marks)
      multipleQuestions: deduplicatedDetections.length > 1,
      // Legacy questions array for AI generation (still needed for response generation)
      questions: deduplicatedDetections.map(qd => {
        // Use database question text if available, fallback to classification text, while preserving both
        const extractedQuestionText = qd.questionText || '';
        const databaseQuestionText = qd.detection.match?.databaseQuestionText || undefined;
        const questionText = databaseQuestionText || extractedQuestionText;

        // Extract marking scheme and convert to plain text if needed
        let markingSchemePlainText = '';
        if (qd.detection.match?.markingScheme) {
          const scheme = qd.detection.match.markingScheme;
          if (typeof scheme === 'string') {
            markingSchemePlainText = scheme;
          } else {
            // Convert object to plain text
            markingSchemePlainText = convertMarkingSchemeToPlainText(scheme, qd.detection.match.questionNumber || '');
          }
        }

        const metadata = extractExamMetadata(qd.detection.match); // ✅ Use utility function
        // Fallback: extract printed mark allocation from question text when DB match has no marks
        let extractedPrintedMarks = 0;
        if (!metadata.marks && extractedQuestionText) {
          const totalMatch = extractedQuestionText.match(/total\s+for\s+question\s+\d+\s*(?:is|=|:)\s*(\d+)\s*marks?/i);
          const explicitMarksMatch = extractedQuestionText.match(/[\[(]\s*(\d{1,2})\s*marks?\s*[\])]/i);
          const trailingBracketMatch = extractedQuestionText.match(/(?:\s|^)[\[(]\s*(\d{1,2})\s*[\])]\s*$/);
          const rawParsed = totalMatch?.[1] || explicitMarksMatch?.[1] || trailingBracketMatch?.[1];
          if (rawParsed) {
            const parsedNum = parseInt(rawParsed, 10);
            if (parsedNum > 0 && parsedNum <= 50) {
              extractedPrintedMarks = parsedNum;
            }
          }
        }
        // Use database match question number if available (e.g. "21") + sub-part (e.g. "a")
        // fallback to classification number (e.g. "1")
        let effectiveQuestionNumber = qd.classificationQuestionNumber || metadata.questionNumber || `${qd.questionIndex + 1}`;

        if (qd.detection.match?.questionNumber) {
          const matchBase = extractCanonicalBaseKey(qd.detection.match.questionNumber);
          const classBase = extractCanonicalBaseKey(qd.classificationQuestionNumber);
          if (qd.detection.match.subQuestionNumber) {
            effectiveQuestionNumber = `${qd.detection.match.questionNumber}${qd.detection.match.subQuestionNumber}`;
          } else if (
            qd.classificationQuestionNumber &&
            classBase &&
            matchBase &&
            classBase === matchBase &&
            normQuestionKey(qd.classificationQuestionNumber) !== normQuestionKey(qd.detection.match.questionNumber)
          ) {
            // Preserve sub-part suffix from classification (e.g. "2a", "3ai", "4.1") when DB match only carries base Q#
            effectiveQuestionNumber = qd.classificationQuestionNumber;
          } else {
            effectiveQuestionNumber = qd.detection.match.questionNumber;
          }
        }

        return {
          // Use determined effective question number
          questionNumber: effectiveQuestionNumber,
          questionText: questionText,
          extractedQuestionText,
          ...(databaseQuestionText ? { databaseQuestionText } : {}),
          marks: metadata.marks || extractedPrintedMarks || 0,
          markingScheme: markingSchemePlainText,
          examBoard: metadata.examBoard,
          examCode: metadata.examCode,
          paperTitle: qd.detection.match ? `${qd.detection.match.examSeries} ${getShortExamBoard(qd.detection.match.board)} ${getShortSubjectName(metadata.subject)} ${metadata.tier || ''}`.replace(/\s+/g, ' ').trim() : '',
          subject: metadata.subject, // ✅ From utility (always match.subject)
          tier: metadata.tier,
          examSeries: metadata.examSeries,
          sourceImageIndex: qd.sourceImageIndex,
          parentText: (qd as any).parentText, // Pass parent text for AI prompt
          detection: qd.detection // ✅ Pass full detection result for guidance extraction
        };
      })
    };

    logQuestionDetectionComplete();

    // Step 2: Enhanced AI Response Generation for Multiple Questions
    sendSseUpdate(res, createProgressData(6, 'Generating responses...', MULTI_IMAGE_STEPS));
    const logAiResponseComplete = logStep('AI Response Generation', actualModel);
    const { MarkingServiceLocator } = await import('./MarkingServiceLocator.js');
    const { ChatContextBuilder } = await import('./ChatContextBuilder.js'); // Import Builder

    // GROUP SUB-QUESTIONS by main question before AI generation
    // This preserves nested structure and reduces API calls
    // Example: Q9i, Q9ii, Q9iii → ONE request for Q9 with all parts

    const groupedQuestions = new Map<string, typeof questionDetection.questions>();
    questionDetection.questions.forEach(q => {
      // Extract canonical base key (e.g., "9i" -> "9", "19ai" -> "19", "4.5.1" -> "4", "A1a" -> "a1")
      const baseNumber = extractCanonicalBaseKey(q.questionNumber) || String(q.questionNumber);

      if (!groupedQuestions.has(baseNumber)) {
        groupedQuestions.set(baseNumber, []);
      }
      groupedQuestions.get(baseNumber)!.push(q);
    });



    // Generate AI responses for each MAIN question (with all sub-parts combined)
    const aiResponses = await Promise.all(
      Array.from(groupedQuestions.entries()).map(async ([baseNumber, subQuestions], groupIndex) => {
        const orderedSubQuestions = [...subQuestions].sort((a, b) =>
          compareCanonicalQuestionKeys(String(a.questionNumber), String(b.questionNumber))
        );
        const isGrouped = orderedSubQuestions.length > 1;
        const extractSubPartLabel = (rawQNum: string): string => {
          const nk = normQuestionKey(rawQNum);
          const normBase = normQuestionKey(baseNumber);
          if (normBase && nk.startsWith(normBase)) {
            return nk.slice(normBase.length).replace(/^[.\-_]+/, '');
          }
          return '';
        };

        // Combine question texts and marking schemes for grouped questions
        const subTexts = isGrouped
          ? orderedSubQuestions.map((sq) => {
            const subPart = extractSubPartLabel(String(sq.questionNumber));
            const label = subPart ? `(${subPart})` : '';
            return `${label ? label + ' ' : ''}${sq.questionText}`;
          }).join('\n\n')
          : orderedSubQuestions[0].questionText;


        let combinedMarkingScheme = '';

        // Smart Deduplication for "Buffet Rubric"
        // 1. Collect all schemes
        const allSchemes = subQuestions.map(sq => sq.markingScheme).filter(ms => ms);

        // 2. Check if they are virtually identical (Generic Rubric case)
        // If the first scheme is large (>100 chars) and virtually matches the others (ignoring whitespace), use ONLY the first one.
        const firstScheme = allSchemes[0] || '';
        const isGenericRubricReuse = allSchemes.length > 1 &&
          firstScheme.length > 100 &&
          allSchemes.every(s => s.replace(/\s/g, '') === firstScheme.replace(/\s/g, ''));

        if (isGenericRubricReuse) {
          // DEDUPLICATED: Use the first instance only
          combinedMarkingScheme = firstScheme;
        } else {
          // STANDARD: Join distinct schemes
          combinedMarkingScheme = Array.from(new Set(allSchemes)).join('\n\n');
        }
        // Extract general marking guidance (Chief Examiner Instruction)
        // Since it's usually the same for the whole paper/question, taking the first one is sufficient
        // or join unique ones if they differ.
        const guidanceSet = new Set<string>();
        subQuestions.forEach(sq => {
          if (sq.detection.match?.markingScheme?.generalMarkingGuidance) {
            guidanceSet.add(sq.detection.match.markingScheme.generalMarkingGuidance);
          }
        });
        const combinedGuidance = Array.from(guidanceSet).join('\n\n');

        const dbParentMarks = comparisonMap.get(baseNumber)?.dbParentMarks || 0;
        const totalMarks = dbParentMarks > 0
          ? dbParentMarks
          : subQuestions.reduce((sum, sq) => sum + (sq.marks || 0), 0);

        // Prepend explicit total marks to guide AI (prevents hallucination/miscalculation)
        // INSTRUCTION: Explicitly state this is the ceiling/limit
        const marksDisplay = totalMarks > 0 ? `MAXIMUM MARKS: ${totalMarks}` : `MAXIMUM MARKS: Not specified`;
        const ceilingDisplay = totalMarks > 0 ? `(Ceiling limit: Do not award more than ${totalMarks} marks)` : `(Solve and provide full justification as appropriate)`;
        // Determine display question number
        // - If grouped (Q9i, Q9ii, Q9iii), show as "9(i, ii, iii)"
        // - If single question with suffix (Q1a alone), strip suffix to show "1" (mapper error)
        // - If single question without suffix (Q2), keep as "2"
        const distinctSubParts = orderedSubQuestions
          .map((sq) => extractSubPartLabel(String(sq.questionNumber)))
          .filter(Boolean);
        const mainQuestionNumber = isGrouped && distinctSubParts.length > 0
          ? `${baseNumber}(${Array.from(new Set(distinctSubParts)).join(', ')})`
          : baseNumber; // Use base number without suffix for single questions or empty sub-part labels

        // Determine if there's a lead-in text to repeat once
        const mainLeadIn = subQuestions[0].parentText || '';

        // Inject Guidance if available
        const guidanceSection = combinedGuidance ? `\n\n## GENERAL MARKING GUIDANCE (CHIEF EXAMINER INSTRUCTION)\n${combinedGuidance}\n` : '';

        // Attach preserved reading passage / source insert images when relevant,
        // and attach the question's own page image when the question references visual elements (diagrams/graphs/tables).
        const combinedQuestionBlob = `${mainLeadIn}\n${subTexts}`;
        const referencesPassageOrSource =
          resolvedProfile.paradigm === 'LEVEL_OF_RESPONSE' ||
          /\b(lines?\s+\d+|passage|extract|source\s+[a-z0-9]|article|insert|poem|case\s+study|text\s+[a-z0-9]|the\s+writer|the\s+author)\b/i.test(combinedQuestionBlob);
        const referencesVisualElement =
          /\[Diagram:/i.test(combinedQuestionBlob) ||
          /\b(diagram|graph|figure\s*\d*|fig\.?\s*\d*|table\s*\d*|chart|histogram|grid|circuit|map|sketch|not\s+drawn\s+accurately|shown\s+(?:below|above))\b/i.test(combinedQuestionBlob);

        const attachedRefImages: string[] = [];
        const attachedRefSet = new Set<string>();
        const pushUniqueImage = (img?: string) => {
          if (typeof img === 'string' && img.length > 0 && !attachedRefSet.has(img) && attachedRefImages.length < 6) {
            attachedRefSet.add(img);
            attachedRefImages.push(img);
          }
        };

        let hasAttachedPassage = false;
        if (referencePassagePages.length > 0 && referencesPassageOrSource) {
          for (const rp of referencePassagePages.slice(0, 6)) {
            pushUniqueImage(rp?.imageData);
          }
          hasAttachedPassage = attachedRefImages.length > 0;
        }

        if (referencesVisualElement) {
          const visualSrcIndices = Array.from(
            new Set(
              orderedSubQuestions
                .map((sq) => sq?.sourceImageIndex)
                .filter((idx): idx is number => typeof idx === 'number')
            )
          ).slice(0, 3);
          for (const srcIdx of visualSrcIndices) {
            if (attachedRefImages.length >= 6) break;
            const matchingPage = standardizedPages.find(
              (p) => p.pageIndex === srcIdx || (p as any).originalPageIndex === srcIdx
            ) || standardizedPages[srcIdx];
            pushUniqueImage(matchingPage?.imageData);
          }
        }

        const attachedContextDirective = hasAttachedPassage
          ? `\n\n[SOURCE PASSAGE / READING INSERT ATTACHED]\nThe attached image(s) contain the actual reading passage / source insert (including line numbers). You MUST read directly from the attached passage, quote accurately where required, and paraphrase in your own words where instructed. NEVER claim the Reading Insert was not uploaded and NEVER output "[Insert ...]" placeholders.`
          : '';

        const boardContextLine = coverMeta?.examBoard || coverMeta?.qualification
          ? `\nExam Context: ${[coverMeta?.examBoard, coverMeta?.qualification, coverMeta?.paperCode, coverMeta?.examSeries].filter(Boolean).join(' · ')}`
          : '';

        // Respect explicit user instructions in Question Mode (e.g. hints only, step-by-step, language, focus)
        const trimmedUserInstruction = String(customText || '').trim();
        const isSubstantiveUserInstruction = Boolean(
          trimmedUserInstruction &&
          !/^(?:uploaded\s+(?:document|file|image|pdf)|i\s+have\s+uploaded\s+\d+\s+file)/i.test(trimmedUserInstruction)
        );
        const qmInstructionLines: string[] = [];
        if (isSubstantiveUserInstruction) {
          qmInstructionLines.push(`MANDATORY USER INSTRUCTION (FOLLOW STRICTLY): "${trimmedUserInstruction}"`);
          if (userInstructionProfile?.detailLevel === 'hints_only') {
            qmInstructionLines.push('- Provide guiding hints ONLY. Do NOT reveal the final answer.');
          } else if (userInstructionProfile?.detailLevel === 'step_by_step' || userInstructionProfile?.detailLevel === 'detailed') {
            qmInstructionLines.push('- Provide a clear, thorough step-by-step explanation.');
          } else if (userInstructionProfile?.detailLevel === 'concise') {
            qmInstructionLines.push('- Keep the response brief and direct.');
          }
          if (userInstructionProfile?.responseLanguage) {
            qmInstructionLines.push(`- Write your explanation in ${userInstructionProfile.responseLanguage} (keep mathematical notation and mark codes intact).`);
          }
          if (userInstructionProfile?.customRubricText) {
            qmInstructionLines.push(`- Follow the user-provided marking scheme criteria:\n${userInstructionProfile.customRubricText.slice(0, 1200)}`);
          }
        }
        const effectiveInstructionBlock = qmInstructionLines.length > 0
          ? qmInstructionLines.join('\n')
          : 'INSTRUCTION: Provide a simple, clean solution to get full marks. Do not provide excessive details or tutorials. Go straight to the point.';

        // Simplify: Instructions are now completely centralized in the 'marking.questionOnly.user' prompt.
        const questionTextWithInstruction = `Lead-in Context:
${mainLeadIn}${boardContextLine}

Sub-Questions to Solve:
${subTexts}
${guidanceSection}${attachedContextDirective}
${effectiveInstructionBlock}`;

        // Ensure we tell the AI to solve from first principles AND apply appropriate subject criteria if missing
        const isPointBasedEnglishRubric =
          resolvedProfile.paradigm === 'LEVEL_OF_RESPONSE' &&
          (
            /\bPOINT_BASED\b|\bSQA\b|\bRUAE\b/i.test(combinedGuidance) ||
            /\bSQA\b/i.test(String(coverMeta?.examBoard || '')) ||
            /^(?:X824|X724|C824)\b/i.test(String(coverMeta?.paperCode || examPaperHint || ''))
          );
        const noSchemeInstruction = isPointBasedEnglishRubric
          ? `No official marking scheme available. Follow the point-based marking scheme above (e.g. 1 mark per distinct own-words point, or 1 mark textual reference + 1 mark analytical comment) and match the exact number of points/examples requested in the question stem. Use concise point badges like <span class="marking-code">[1: brief point/skill]</span> — NEVER use Maths codes ([M1], [A1], [B1]) or GCSE AO5/AO6 writing codes on reading questions.`
          : resolvedProfile.paradigm === 'LEVEL_OF_RESPONSE'
            ? 'No official marking scheme available. Write a full-mark (Level 4 / Grade 9) exemplar response following GCSE English Assessment Objectives (e.g. [AO2 L4], [AO5 L4], [AO6 L4]) — NEVER use Maths codes ([M1], [A1], [B1]).'
            : resolvedProfile.key === 'UNIVERSAL_BYOMS'
              ? `No marking scheme available. Solve from first principles as an expert ${resolvedProfile.displayName} examiner using standard subject mark allocations.`
              : 'No marking scheme available. You MUST solve from first principles as an expert examiner AND apply your own standard mark codes ([M1], [A1], [B1]).';

        const finalMarkingScheme = combinedMarkingScheme
          ? `[${marksDisplay}] ${ceilingDisplay}\n\n${combinedMarkingScheme}`
          : `[${marksDisplay}] ${ceilingDisplay} ${noSchemeInstruction}`;


        // REMOVED DUPLICATE LOGGING: Logs are now handled by MarkingServiceLocator only ("actual" prompt)
        /*
        console.log('\n[AI PROMPT DEBUG] (FULL CONTENT)');
        console.log(`Question: ${mainQuestionNumber} (Marks: ${totalMarks})`);
        console.log(`Prompt Text:\n${questionTextWithInstruction}`);
        console.log(`Marking Scheme:\n${finalMarkingScheme || 'No marking scheme'}`);
        console.log('----------------------------\n');
        */

        const hasOfficialScheme = Boolean(
          combinedMarkingScheme &&
          !orderedSubQuestions.every((sq) => Boolean(sq.detection?.match?.isGeneric))
        );
        let maxSubQuestionMarks = 0;
        for (const sq of orderedSubQuestions) {
          const rawKey = String(sq.questionNumber || '');
          const normKey = normQuestionKey(rawKey);
          const subScoresMap = sq.detection?.match?.subQuestionMaxScores;
          let partMarks = 0;
          if (subScoresMap && typeof subScoresMap === 'object') {
            for (const [sk, sv] of Object.entries(subScoresMap)) {
              if (normQuestionKey(sk) === normKey) {
                const n = Number(sv);
                if (Number.isFinite(n) && n > partMarks) partMarks = n;
              }
            }
          }
          if (partMarks === 0) {
            const printedMatch = String(sq.questionText || '').match(/(?:[\[(]\s*(\d{1,2})\s*marks?\s*[\])]|(?:\s|^)[\[(]\s*(\d{1,2})\s*[\])]\s*$)/i);
            const parsed = parseInt(printedMatch?.[1] || printedMatch?.[2] || '0', 10);
            if (Number.isFinite(parsed) && parsed > 0 && parsed <= 50) partMarks = parsed;
          }
          if (!isGrouped && partMarks === 0) {
            partMarks = Number(sq.marks) || 0;
          }
          if (partMarks > maxSubQuestionMarks) maxSubQuestionMarks = partMarks;
        }
        const isFastTier = resolveExecutionPlan(actualModel, 'questionMode').tierId === 'fast';
        const thinkingDecision = resolveQuestionModeThinkingOverride({
          hasOfficialScheme,
          combinedMarkingScheme,
          combinedQuestionText: combinedQuestionBlob,
          paradigm: resolvedProfile.paradigm,
          maxSubQuestionMarks,
          standaloneTotalMarks: totalMarks,
          isGrouped,
          isFastTier,
        });

        const response = await MarkingServiceLocator.generateChatResponse(
          questionTextWithInstruction, // Use instructed text
          questionTextWithInstruction,
          actualModel as ModelType,
          "questionOnly",
          false, // debug DISABLED (Restore Real AI)
          undefined, // onProgress
          true, // useOcrText (first arg is plain text; visual/passage images go via attachedRefImages)
          usageTracker,
          finalMarkingScheme, // ✅ Use final scheme with total marks
          resolvedProfile,
          attachedRefImages.length > 0 ? attachedRefImages : undefined,
          thinkingDecision.thinkingLevel
            ? {
                thinkingLevelOverride: thinkingDecision.thinkingLevel,
                forceThinkingLevel: thinkingDecision.forceThinkingLevel,
              }
            : undefined
        );

        // Reuse parent marks from comparison table (already calculated correctly)
        const parentMarks = comparisonMap.get(baseNumber)?.dbParentMarks || 0;

        // POST-PROCESS:
        // 1. Remove AI-generated "Question X" header to avoid duplication
        // 2. PREPEND markdown header with question number and marks
        // 3. Insert blank lines after marking codes
        let formattedResponse = response.response;

        // Step 1: Remove plain text "Question X" at the start (AI sometimes generates this)
        formattedResponse = formattedResponse.replace(/^Question\s+\d+\s*\n*/i, '');

        // Step 1.5: Convert any [Diagram: ...] hints into <script class="ai-diagram-data"> blocks for SVG rendering
        const { DiagramBridgeService } = await import('../diagram/DiagramBridgeService.js');
        formattedResponse = await DiagramBridgeService.processDiagramHints(
          formattedResponse,
          actualModel,
          usageTracker,
          `QUESTION-MODE-Q${baseNumber}`
        );

        // Step 2: Prepend markdown header with parent marks
        // For generic questions (marks = 0), show "Marks: Not specified" to avoid confusing AI/User
        // FALLBACK: If database parent marks are missing, use sum of sub-question marks
        const effectiveMarks = parentMarks > 0 ? parentMarks : totalMarks;
        const marksText = effectiveMarks > 0 ? `(${effectiveMarks} ${effectiveMarks === 1 ? 'mark' : 'marks'})` : '(Marks: Not specified)';

        // Use HTML Flexbox for alignment: Question Number (Left) - Marks (Right)
        // Add padding-bottom to separate from content
        const header = `<div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; font-weight: bold; font-size: 1.1em;">
  <span>Question ${baseNumber}</span>
  <span class="question-marks">${marksText}</span>
</div>\n\n`;

        // CRITICAL: Save raw response BEFORE adding header (for Mixed Mode)
        const rawResponseWithoutHeader = formattedResponse;
        formattedResponse = header + formattedResponse;

        // console.log(`[GENERATOR DEBUG] Q${baseNumber} Raw Response Start: "${rawResponseWithoutHeader.substring(0, 100)}..."`);

        // Step 3: Insert blank lines after bare (non-HTML) marking codes for visual separation.
        // Skip codes already wrapped inside <span class="marking-code">...</span> so we don't inject
        // stray newlines inside HTML span tags.
        formattedResponse = formattedResponse
          .replace(/(\[M\d+(?:dep)?\])(?!\s*<\/span>)/g, '$1\n\n')  // [M1], [M1dep], [M2], etc.
          .replace(/(\[A\d+\])(?!\s*<\/span>)/g, '$1\n\n')          // [A1], [A2], etc.
          .replace(/(\[B\d+\])(?!\s*<\/span>)/g, '$1\n\n');         // [B1], [B2], etc.

        return {
          questionIndex: groupIndex,
          questionNumber: mainQuestionNumber,
          rawResponse: rawResponseWithoutHeader, // RAW for Mixed Mode (no header)
          response: formattedResponse, // Formatted for Pure Question Mode (has header)
          apiUsed: response.apiUsed,
          usageTokens: response.usageTokens,
          inputTokens: response.inputTokens,
          outputTokens: response.outputTokens,
          isGrouped,
          subQuestions: isGrouped ? subQuestions.map(sq => sq.questionNumber) : undefined
        };
      })
    );

    // Combine all responses with separators (no "Question X" prefix - already in response)
    const combinedResponse = aiResponses.map((ar, index) =>
      ar.response
    ).join('\n\n' + '_'.repeat(80) + '\n\n');

    const aiResponse = {
      response: combinedResponse,
      apiUsed: aiResponses[0]?.apiUsed || 'Unknown',
      usageTokens: aiResponses.reduce((sum, ar) => sum + (ar.usageTokens || 0), 0) + (classificationResult.usageTokens || 0),
      inputTokens: aiResponses.reduce((sum, ar) => sum + (ar.inputTokens || 0), 0) + (classificationResult.llmInputTokens || 0),
      outputTokens: aiResponses.reduce((sum, ar) => sum + (ar.outputTokens || 0), 0) + (classificationResult.llmOutputTokens || 0)
    };



    logAiResponseComplete();

    // Log usage tracker summary (tokens, confidence, image size)
    if (usageTracker) {
      console.log(usageTracker.getSummary(actualModel, 0)); // 0 mathpix calls in question mode
    }


    // Generate suggested follow-ups (same as marking mode)
    const suggestedFollowUps = await getSuggestedFollowUps();

    // Complete progress
    sendSseUpdate(res, createProgressData(7, 'Question analysis complete!', MULTI_IMAGE_STEPS));

    // Create AI message for question mode with real processing stats
    const globalQuestionText = classificationResult?.questions && classificationResult.questions.length > 0
      ? classificationResult.questions[0].text
      : classificationResult?.extractedQuestionText;

    // Calculate real processing stats with accurate cost from UsageTracker
    const { total: totalCost, mathpix: mathpixCost } = usageTracker
      ? usageTracker.calculateCost(actualModel)
      : { total: 0, mathpix: 0 };
    const costBreakdown = { llmCost: totalCost - mathpixCost, mathpixCost };

    const realProcessingStats = calculateMessageProcessingStats(
      aiResponse,
      actualModel,
      Date.now() - startTime,
      [], // No annotations in question mode
      standardizedPages[0]?.imageData?.length || 0,
      [], // No question results in question mode
      totalCost,
      costBreakdown
    );



    // Transform question detection result to match frontend DetectedQuestion structure.
    // Strip heavy nested `detection` payloads (e.g. synthetic generic rubrics) before attaching to
    // the persisted AI message, preserving only `{ found }` which downstream consumers check.
    const compactPersistedQuestions = Array.isArray(questionDetection?.questions)
      ? questionDetection.questions.map((q: any) => {
          const { detection, ...rest } = q;
          return {
            ...rest,
            ...(detection !== undefined ? { detection: { found: Boolean(detection?.found) } } : {})
          };
        })
      : undefined;

    const transformedDetectedQuestion = questionDetection ? {
      found: questionDetection.found,
      multipleExamPapers: questionDetection.multipleExamPapers,
      multipleQuestions: questionDetection.multipleQuestions,
      totalMarks: questionDetection.totalMarks,
      examPapers: questionDetection.examPapers,
      questions: compactPersistedQuestions // Ensure all individual questions are passed to frontend without heavy rubric bloat
    } : undefined;

    const aiMessage = createAIMessage({
      content: aiResponse.response,
      imageDataArray: undefined, // No annotation means question mode - no image data returned to frontend
      category: 'questionOnly', // Ensure message type is set to question_response
      progressData: {
        currentStepDescription: 'Question analysis complete',
        allSteps: MULTI_IMAGE_STEPS,
        currentStepIndex: 7,
        isComplete: true
      },
      suggestedFollowUps: suggestedFollowUps,
      processingStats: realProcessingStats,
      detectedQuestion: transformedDetectedQuestion // FIXED: Include transformed detected question for exam paper tab display
    });

    // === NEW: Build and Attach Marking Context for Question Mode ===
    // This enables "Right-Side Context" in follow-up chat
    try {
      const questionModeContext = await ChatContextBuilder.buildQuestionModeContext({
        detectedQuestion: questionDetection,
        subjectProfile: resolvedProfile,
        examPaperHint
      });
      // console.log('📝 [QUESTION MODE] Built MarkingContext for Chat:', questionModeContext.totalQuestionsMarked, 'questions');
      aiMessage.markingContext = questionModeContext;
    } catch (ctxError) {
      console.error('❌ [QUESTION MODE] Failed to build chat context:', ctxError);
      // Continue without context - non-fatal
    }

    // ========================= DATABASE PERSISTENCE FOR QUESTION MODE =========================
    let persistenceResult: any = null;
    let userMessage: any = null;
    try {
      // Upload original files for authenticated users
      const uploadResult = await SessionManagementService.uploadOriginalFiles(
        files,
        userId || 'anonymous',
        submissionId,
        !!userId
      );

      // Detect PDF files so Question Mode stores PDFs in `pdfContexts` instead of `imageDataArray`
      const pdfFileEntries = files
        .map((file, fileIndex) => ({ file, fileIndex }))
        .filter(({ file }) => file.mimetype === 'application/pdf' || file.originalname?.toLowerCase().endsWith('.pdf'));
      const isPdfUpload = pdfFileEntries.length > 0;
      const isMultiplePdfs = pdfFileEntries.length > 1;
      const questionPdfContext = isPdfUpload
        ? (isMultiplePdfs
            ? {
                isMultiplePdfs: true,
                pdfContexts: pdfFileEntries.map(({ file, fileIndex }) => ({
                  fileIndex,
                  originalPdfLink: uploadResult.originalImageLinks[fileIndex] || null,
                  originalFileName: file.originalname || `document-${fileIndex + 1}.pdf`,
                  fileSize: file.size || 0
                }))
              }
            : {
                isMultiplePdfs: false,
                originalPdfLink: uploadResult.originalImageLinks[pdfFileEntries[0].fileIndex] || null,
                originalFileName: pdfFileEntries[0].file.originalname || 'document.pdf',
                fileSize: pdfFileEntries[0].file.size || 0
              })
        : undefined;

      // Create structured data
      const { structuredImageDataArray, structuredPdfContexts } = SessionManagementService.createStructuredData(
        files,
        isPdfUpload,
        isMultiplePdfs,
        questionPdfContext
      );

      // Create user message for question mode
      userMessage = SessionManagementService.createUserMessageForDatabase(
        {
          content: `I have uploaded ${files.length} file(s) for analysis.`,
          files,
          isPdf: isPdfUpload,
          isMultiplePdfs,
          sessionId: req.body?.sessionId || submissionId,
          model: req.body?.model || 'auto',
          pdfContext: questionPdfContext
        },
        structuredImageDataArray,
        structuredPdfContexts,
        uploadResult.originalImageLinks
      );

      // Override timestamp for database consistency (same as marking mode)
      const userTimestamp = new Date(Date.now() - 1000).toISOString(); // User message 1 second earlier
      const aiTimestamp = new Date().toISOString(); // AI message current time
      (userMessage as any).timestamp = userTimestamp;
      (aiMessage as any).timestamp = aiTimestamp;

      // Persist question session
      const questionContext: QuestionSessionContext = {
        req,
        submissionId,
        startTime,
        userMessage,
        aiMessage,
        questionDetection,
        globalQuestionText: globalQuestionText || '',
        mode: 'Question',
        usageTokens: aiResponse.usageTokens, // CRITICAL: Pass tokens for database persistence
        llmInputTokens: aiResponse.inputTokens,
        llmOutputTokens: aiResponse.outputTokens,
        model: actualModel,
        files: files,
        detectionResults  // Pass detection results for title generation
      };
      persistenceResult = await SessionManagementService.persistQuestionSession(questionContext);

      // Update the AI message with session data
      (aiMessage as any).sessionId = persistenceResult.sessionId;

    } catch (dbError) {
      console.error('❌ [QUESTION MODE] Database persistence failed:', dbError);
      // Continue with response even if database fails
    }

    // Create unifiedSession for unauthenticated users (same as marking mode)
    const isAuthenticated = !!(req as any)?.user?.uid;
    let unifiedSession = persistenceResult?.unifiedSession;

    if (!isAuthenticated && !unifiedSession) {
      // For unauthenticated users, create a temporary session structure
      unifiedSession = SessionManagementService.createUnauthenticatedSession(
        submissionId,
        userMessage,
        aiMessage,
        [], // No question results in question mode
        startTime,
        actualModel,
        files,
        'Question'
      );
    }

    // Add questionResponses to unifiedSession for mixed mode
    // Use ar.response which has the markdown headers: "### Question 1 (1 mark)\n\n<answer>"
    // Mixed Mode will reuse these AS-IS without adding more headers
    if (unifiedSession) {
      unifiedSession.questionResponses = aiResponses.map((ar: any) => ({
        questionNumber: ar.questionNumber,
        questionText: questionDetection.questions[ar.questionIndex]?.questionText || '',
        response: ar.response, // Formatted response WITH markdown headers
        apiUsed: ar.apiUsed,
        usageTokens: ar.usageTokens,
        llmInputTokens: ar.inputTokens,
        llmOutputTokens: ar.outputTokens
      }));
    }

    // Send final result
    const finalResult: QuestionModeResult = {
      success: true,
      message: aiMessage,
      sessionId: submissionId,
      mode: 'Question',
      unifiedSession: unifiedSession // Include unified session data for both user types
    };

    // Send final result with completion flag (skip in mixed mode)
    if (!suppressSseCompletion) {
      const finalProgressData = createProgressData(7, 'Complete!', MULTI_IMAGE_STEPS);
      finalProgressData.isComplete = true;
      sendSseUpdate(res, finalProgressData);

      // Send completion event in the format expected by frontend
      const completionEvent = {
        type: 'complete',
        result: finalResult
      };
      res.write(`data: ${JSON.stringify(completionEvent)}\n\n`);
    } else {
      console.log('   [MIXED MODE] Suppressed SSE completion - MarkingPipeline will send combined result');
    }
    // Don't call res.end() here - let Pipeline/Aggregator handle response ending

    return finalResult;
  }
}

