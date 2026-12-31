/**
 * Session Management Service
 * Handles all session-related operations for marking and question modes
 * Extracted from markingRouter.ts for better maintainability
 */

import type { Request } from 'express';
import { generateSessionTitle, getShortSubjectName, getShortExamBoard, getQuestionSortValue, calculateQuestionFirstPageScores } from '../services/marking/MarkingHelpers.js';
import { createUserMessage, createAIMessage, calculateMessageProcessingStats, calculateSessionStats } from '../utils/messageUtils.js';
import { ImageStorageService } from './imageStorageService.js';
import { getBaseQuestionNumber, sanitizePaperCodeForTitle } from '../utils/TextNormalizationUtils.js';
import { formatMarkingSchemeAsBullets } from '../config/prompts.js';
import { generateSessionTitleFromDetectionResults } from './marking/questionDetectionService.js';
import { parseMarkingScope, extractDeterministicInstructionProfile } from './marking/MarkingScopeUtils.js';
import type {
  SessionContext,
  MarkingSessionContext,
  QuestionSessionContext,
  SessionResult,
  SessionStats,
  CreateSessionData
} from '../types/sessionManagement.js';
import type { QuestionResult } from '../types/marking.js';
import type { Express } from 'express';

// Interfaces moved from DatabasePersistenceService
export interface FileUploadResult {
  originalImageLinks: string[];
  structuredImageDataArray?: Array<{ url: string; originalFileName: string; fileSize: number }>;
  structuredPdfContexts?: Array<{ url: string; originalFileName: string; fileSize: number }>;
}

export interface UserMessageData {
  content: string;
  files: Express.Multer.File[];
  isPdf: boolean;
  isMultiplePdfs: boolean;
  customText?: string;
  sessionId: string;
  model: string;
  pdfContext?: any;
}

export interface AIMessageData {
  allQuestionResults: QuestionResult[];
  finalAnnotatedOutput: string[];
  files?: Express.Multer.File[];
  actualModel: string;
  startTime: number;
  markingSchemesMap?: Map<string, any>;
  detectionResults?: any[];  // Add detection results for Exam Tab building
  globalQuestionText: string;
  resolvedAIMessageId: string;
  questionOnlyResponses?: string[];
  studentScore?: {
    totalMarks: number;
    awardedMarks: number;
    scoreText: string;
  };
  grade?: string | null;
  predictedGrade?: string | null;
  gradeBoundaryType?: 'Paper-Specific' | 'Overall-Total' | null;
  gradeBoundaries?: { [grade: string]: number };
  markingContext?: import('../types/index.js').MarkingContext;
  usageTracker?: any;
  stepTimings?: any;
  standardizedPages?: import('../types/markingRouter.js').StandardizedPage[]; // NEW: For metadata sync
  precomputedPerformanceSummaryPromise?: Promise<{ summary: string | undefined; durationMs: number; startTime: number }>;
  customText?: string;
}

/**
 * Builds a concise direct chat reply when the user typed a custom marking instruction
 * (e.g. asking for AO5/AO6 marks or short positive/improvement feedback) on a Level-of-Response
 * essay/question, instead of replying with the generic "Marking completed - see results below".
 */
export function buildLoRCustomPromptSummary(
  allQuestionResults: QuestionResult[],
  customText?: string
): string {
  const prompt = String(customText || '').trim();
  if (!prompt) return '';

  const asksForBreakdownOrFeedback =
    /\b(ao\s*[1-6]|mark\s*(?:out\s*of|breakdown|split)|sub[\s-]?score|feedback|positive|strength|improv|level|band)\b/i.test(
      prompt
    );
  if (!asksForBreakdownOrFeedback) return '';

  const lorResults = (allQuestionResults || []).filter((qr: any) => Boolean(qr?.rubricEvaluation));
  if (lorResults.length === 0) return '';

  const asksForFeedback = /\b(feedback|positive|strength|improv|weakness|better|advice|tip)\b/i.test(prompt);

  const sections: string[] = [];
  for (const qr of lorResults as any[]) {
    const rubric = qr.rubricEvaluation;
    const qNum = String(qr.questionNumber || '').trim();
    const awarded = rubric.awardedMarks ?? qr.studentScore?.awardedMarks ?? 0;
    const maxMarks = rubric.maxMarks ?? qr.studentScore?.totalMarks ?? 0;
    const levelLabel = String(rubric.levelLabel || '').trim();

    const lines: string[] = [];
    const headerScore = maxMarks > 0 ? `${awarded}/${maxMarks}` : `${awarded}`;
    lines.push(
      qNum
        ? `**Question ${qNum} — ${headerScore}**${levelLabel ? ` (${levelLabel})` : ''}`
        : `**Score — ${headerScore}**${levelLabel ? ` (${levelLabel})` : ''}`
    );

    const aoBreakdown = Array.isArray(rubric.aoBreakdown) ? rubric.aoBreakdown : [];
    for (const aoItem of aoBreakdown) {
      if (!aoItem?.ao) continue;
      const aoScore = `${aoItem.awardedMarks ?? 0}/${aoItem.maxMarks ?? 0}`;
      const aoLevel = aoItem.levelLabel ? ` (${aoItem.levelLabel})` : (aoItem.level ? ` (Level ${aoItem.level})` : '');
      lines.push(`- **${aoItem.ao}**: **${aoScore}**${aoLevel}`);
    }

    const coaching = rubric.coaching;
    if (coaching && (asksForFeedback || aoBreakdown.length === 0)) {
      if (coaching.rationale) {
        const cleanPos = String(coaching.rationale).replace(/\s*\|\s*/g, '; ').trim();
        lines.push(`- **What worked:** ${cleanPos}`);
      }
      if (coaching.nextLevelGap) {
        const cleanImp = String(coaching.nextLevelGap).replace(/\s*\|\s*/g, '; ').trim();
        lines.push(`- **To improve:** ${cleanImp}`);
      }
    }

    sections.push(lines.join('\n'));
  }

  return sections.join('\n\n');
}

const RADAR_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'over', 'your', 'about',
  'what', 'work', 'out', 'find', 'show', 'give', 'write', 'down', 'total', 'mark', 'marks',
  'question', 'using', 'must', 'state', 'explain', 'describe', 'calculate', 'value', 'number',
  'of', 'in', 'on', 'to', 'by', 'as', 'at', 'is', 'are', 'or', 'an', 'a', 'ao1', 'ao2', 'ao3', 'ao4', 'ao5', 'ao6'
]);

const RADAR_DOMAIN_KEYWORDS: Array<{ axisPattern: RegExp; textPattern: RegExp }> = [
  {
    axisPattern: /\b(ratio|proportion|rate|scaling|recipe|exchange|compound)\b/i,
    textPattern: /\b(ratio|proportion|ingredient|biscuit|recipe|scale\s+factor|speed|distance|density|pressure|force|area|newtons|exchange\s+rate|best\s+buy|share\s+in|direct(?:ly)?\s+proportional|inverse(?:ly)?\s+proportional|unit\s+price)\b/i
  },
  {
    axisPattern: /\b(probability|chance|tree|venn|set)\b/i,
    textPattern: /\b(probability|probabilit|tree\s+diagram|venn|random|bag|counter|dice|coin|spinner|likely|certain|impossible|mutually\s+exclusive|independent|universal\s+set|complement|intersection|union|outcomes?)\b/i
  },
  {
    axisPattern: /\b(statistics?|data|chart|graph|average|correlation|distribution|hypothesis|regression)\b/i,
    textPattern: /\b(mean|median|mode|range|frequency\s+polygon|scatter\s+graph|histogram|bar\s+chart|pie\s+chart|stem\s+and\s+leaf|box\s+plot|cumulative|interquartile|outlier|correlation|line\s+of\s+best\s+fit|table|rainfall|survey|sample|distribution|binomial|normal|hypothesis|regression|standard\s+deviation)\b/i
  },
  {
    axisPattern: /\b(geometry|shape|measure|angle|trigonomet|vector|circle|coordinate|bearing|transformation)\b/i,
    textPattern: /\b(angle|acute|obtuse|reflex|triangle|circle|radius|diameter|circumference|chord|tangent|cube|cuboid|cylinder|prism|cone|sphere|surface\s+area|volume|perimeter|area|cm\^2|cm\^3|midpoint|coordinates?|plot\s+the\s+point|reflection|rotation|translation|enlargement|bearing|parallel|perpendicular|polygon|pythagoras|sin|cos|tan|trigonomet|vector|congruent|similar|locus|constructions?)\b/i
  },
  {
    axisPattern: /\b(algebra|equation|expression|formula|sequence|function|graph|inequalit|quadrat|simultaneous|indices)\b/i,
    textPattern: /\b(simplify|factorise|factorize|expand|solve|formula|expression|equation|simultaneous|quadratic|linear|nth\s+term|arithmetic\s+sequence|geometric\s+sequence|inequalit|subject\s+of|substitute|substitution|gradient|intercept|y\s*=|graphs?\s+to\s+solve|rearrange|function|inverse\s+function|composite)\b/i
  },
  {
    axisPattern: /\b(number|arithmetic|fraction|decimal|percent|indices|standard\s+form|estimation|factor|multiple|prime|surd|bound)\b/i,
    textPattern: /\b(decimal|percent|percentage|fraction|mixed\s+number|factors?\s+of|multiple|prime|hcf|lcm|estimate|round(?:ed|ing)?|significant\s+figure|sig\s+fig|smallest|largest|order|negative|add|subtract|multiply|divide|sum|product|quotient|indices|power|4\^|square\s+root|cube\s+root|standard\s+form|surd|bounds?|special\s+offer|price|money|£|pence|tickets?\s+sold)\b/i
  },
  {
    axisPattern: /\b(calculus|differentiat|integrat)\b/i,
    textPattern: /\b(differentiat|dy\/dx|derivative|stationary\s+point|turning\s+point|tangent|normal\s+to|integrat|∫|area\s+under|trapezium\s+rule)\b/i
  },
  {
    axisPattern: /\b(kinematics|mechanics|force|motion|moment|newton)\b/i,
    textPattern: /\b(velocity|acceleration|displacement|suvat|projectile|particle|friction|tension|pulley|newton|equilibrium|moment|pivot|impulse|momentum|mass|weight)\b/i
  },
  {
    axisPattern: /\b(cell|organ|biology|bioenerget|enzyme|transport|infection|ecology|genetics|homeostasis)\b/i,
    textPattern: /\b(cell|membrane|nucleus|mitochondria|ribosome|enzyme|substrate|osmosis|diffusion|active\s+transport|mitosis|photosynthesis|respiration|xylem|phloem|artery|vein|pathogen|antibody|vaccine|ecosystem|food\s+web|allele|dna|hormone|insulin|neuron)\b/i
  },
  {
    axisPattern: /\b(atom|bond|mole|quant|rate|equilib|organic|acid|alkali|electro|periodic|energ)\b/i,
    textPattern: /\b(atom|proton|neutron|electron|isotope|ionic|covalent|metallic|mole|molar|titration|ph|acid|alkali|neutralis|electrolysis|exothermic|endothermic|catalyst|equilibrium|alkane|alkene|polymer|fractional\s+distillation|halogens?|noble\s+gas)\b/i
  },
  {
    axisPattern: /\b(energy|circuit|electric|wave|magnet|radioact|nuclear|matter|thermal)\b/i,
    textPattern: /\b(kinetic|potential|joule|watt|voltage|current|resistance|ohm|series|parallel|wavelength|frequency|amplitude|refraction|reflection|magnetic|motor|transformer|alpha|beta|gamma|half-life|density|specific\s+heat)\b/i
  }
];

function normalizeAxisKey(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function tokenizeRadarText(raw: string): string[] {
  return normalizeAxisKey(raw)
    .split(/\s+/)
    .filter(tok => tok.length >= 2 && !RADAR_STOPWORDS.has(tok));
}

function resolveMatchingAxis(rawAxis: string, axesList: string[]): string | undefined {
  const trimmed = String(rawAxis || '').trim();
  if (!trimmed || axesList.length === 0) return undefined;

  // 1. Exact case-insensitive match
  const exact = axesList.find(a => a.toLowerCase() === trimmed.toLowerCase());
  if (exact) return exact;

  // 2. Normalized punctuation/& match (e.g. "Ratio and Proportion" -> "Ratio & Proportion")
  const normRaw = normalizeAxisKey(trimmed);
  if (normRaw) {
    const normalized = axesList.find(a => normalizeAxisKey(a) === normRaw);
    if (normalized) return normalized;

    // 3. Substring / prefix match (e.g. "Geometry & Measures" <-> "Geometry")
    const substr = axesList.find(a => {
      const normA = normalizeAxisKey(a);
      return normA.length >= 3 && (normA.includes(normRaw) || normRaw.includes(normA));
    });
    if (substr) return substr;
  }

  // 4. Highest meaningful token overlap (>= 1 token)
  const rawTokens = new Set(tokenizeRadarText(trimmed));
  if (rawTokens.size === 0) return undefined;
  let bestAxis: string | undefined;
  let bestOverlap = 0;
  for (const axis of axesList) {
    const axisTokens = tokenizeRadarText(axis);
    const overlap = axisTokens.filter(t => rawTokens.has(t)).length;
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      bestAxis = axis;
    }
  }
  return bestOverlap >= 1 ? bestAxis : undefined;
}

function classifyQuestionToAxisFallback(
  qr: any,
  axesList: string[],
  axisTotals: Map<string, { awarded: number; total: number; count: number }>
): string {
  const textParts: string[] = [];
  if (qr?.databaseQuestionText) textParts.push(String(qr.databaseQuestionText));
  if (qr?.questionText) textParts.push(String(qr.questionText));
  if (Array.isArray(qr?.annotations)) {
    for (const ann of qr.annotations) {
      if (ann?.reasoning) textParts.push(String(ann.reasoning));
    }
  }
  const combinedText = textParts.join(' ');
  const combinedLower = combinedText.toLowerCase();
  const textTokens = new Set(tokenizeRadarText(combinedText));

  let bestAxis: string | undefined;
  let bestScore = 0;

  for (const axis of axesList) {
    let score = 0;
    // Direct meaningful token matches against the dynamic axis name itself
    const axisTokens = tokenizeRadarText(axis);
    for (const tok of axisTokens) {
      if (textTokens.has(tok)) {
        score += 3;
      } else if (tok.length >= 4 && combinedLower.includes(tok.slice(0, Math.min(tok.length, 5)))) {
        score += 1;
      }
    }

    // Domain keyword matching (Maths, Stats, Mechanics, Sciences)
    for (const rule of RADAR_DOMAIN_KEYWORDS) {
      if (rule.axisPattern.test(axis)) {
        const globalRe = new RegExp(rule.textPattern.source, 'gi');
        const matches = combinedText.match(globalRe);
        if (matches) {
          score += Math.min(matches.length, 4) * 2;
        }
      }
    }

    if (score > bestScore) {
      bestScore = score;
      bestAxis = axis;
    }
  }

  if (bestAxis && bestScore > 0) return bestAxis;

  // Deterministic tie-break: pick the axis with the fewest mapped questions so far
  let leastAxis = axesList[0];
  let leastCount = Infinity;
  for (const axis of axesList) {
    const c = axisTotals.get(axis)?.count ?? 0;
    if (c < leastCount) {
      leastCount = c;
      leastAxis = axis;
    }
  }
  return leastAxis;
}

export class SessionManagementService {
  /**
   * Persist marking session to database
   */
  static async persistMarkingSession(context: MarkingSessionContext): Promise<SessionResult> {
    const { FirestoreService } = await import('../services/firestoreService.js');

    // Extract request data
    const userId = (context.req as any)?.user?.uid || 'anonymous';
    const userEmail = (context.req as any)?.user?.email || 'anonymous@example.com';
    const isAuthenticated = !!(context.req as any)?.user?.uid;
    const sessionId = context.req.body.sessionId || context.submissionId;
    const currentSessionId = sessionId.startsWith('temp-') ? context.submissionId : sessionId;

    // Create database AI message with detected question data
    const dbAiMessage = this.prepareMarkingAiMessage(context);

    // Generate session title using common function (or explicit override for rejections/custom flows)
    let sessionTitle = context.sessionTitleOverride
      ? context.sessionTitleOverride
      : (context.detectionResults && context.detectionResults.length > 0
        ? generateSessionTitleFromDetectionResults(context.detectionResults, 'Marking')
        : this.generateMarkingSessionTitle(context));  // Fallback to old method

    if (context.allQuestionResults?.some((qr: any) => qr.isError && qr.errorMessage === 'Too Dense')) {
      sessionTitle = `⚠️ ${sessionTitle}`;
    }

    // FIXED: Create separate database and response objects
    const { MessageFactory } = await import('./messageFactory.js');
    const dbMessages = MessageFactory.createForDatabase(context.userMessage, dbAiMessage);

    // Persist to database for authenticated users
    if (isAuthenticated) {
      await this.persistAuthenticatedSession(
        FirestoreService,
        currentSessionId,
        sessionTitle,
        userId,
        context,
        dbMessages[1] // Use database AI message
      );
    }

    // Create unified session data for frontend
    const unifiedSession = isAuthenticated ? await this.createUnifiedSessionData(
      currentSessionId,
      sessionTitle,
      userId,
      context,
      dbMessages[1] // Use database AI message
    ) : undefined;

    return {
      sessionId: currentSessionId,
      sessionTitle,
      unifiedSession
    };
  }

  /**
   * Persist question session to database
   */
  static async persistQuestionSession(context: QuestionSessionContext): Promise<SessionResult> {
    const { FirestoreService } = await import('../services/firestoreService.js');

    // Extract request data
    const userId = (context.req as any)?.user?.uid || 'anonymous';
    const userEmail = (context.req as any)?.user?.email || 'anonymous@example.com';
    const isAuthenticated = !!(context.req as any)?.user?.uid;
    const sessionId = context.req.body.sessionId || context.submissionId;
    const currentSessionId = sessionId.startsWith('temp-') ? context.submissionId : sessionId;

    // Create database AI message with detected question data
    const dbAiMessage = this.prepareQuestionAiMessage(context);

    // Generate session title using common function
    const sessionTitle = context.detectionResults && context.detectionResults.length > 0
      ? generateSessionTitleFromDetectionResults(context.detectionResults, 'Question')
      : generateSessionTitle(context.questionDetection, context.globalQuestionText || '', 'Question');  // Fallback

    // Persist to database for authenticated users
    if (isAuthenticated) {
      await this.persistAuthenticatedSession(
        FirestoreService,
        currentSessionId,
        sessionTitle,
        userId,
        context,
        dbAiMessage
      );
    }

    // Create unified session data for frontend
    const unifiedSession = isAuthenticated ? await this.createUnifiedSessionData(
      currentSessionId,
      sessionTitle,
      userId,
      context,
      dbAiMessage
    ) : undefined;

    return {
      sessionId: currentSessionId,
      sessionTitle,
      unifiedSession
    };
  }

  /**
   * Prepare AI message for marking mode
   */
  private static prepareMarkingAiMessage(context: MarkingSessionContext): any {
    const dbAiMessage = { ...context.aiMessage };

    // ==================================================================================
    // [V2 CLEAN PASS] PROTECTION RULE
    // If the engine already built a clean-string structure, we respect it.
    // ==================================================================================
    if (dbAiMessage.detectedQuestion) {
      return dbAiMessage;
    }

    // Default: Empty if not provided by engine
    dbAiMessage.detectedQuestion = {
      found: false,
      multipleExamPapers: false,
      multipleQuestions: false,
      totalMarks: 0,
      examPapers: []
    };

    return dbAiMessage;
  }

  /**
   * Prepare AI message for question mode
   */
  private static prepareQuestionAiMessage(context: QuestionSessionContext): any {
    const dbAiMessage = { ...context.aiMessage };

    // Transform question detection result to match frontend DetectedQuestion structure
    if (context.questionDetection?.found) {
      const match = context.questionDetection.match;
      if (match) {
        // Extract question text - use database question text (not classification text)
        const questionText = match.databaseQuestionText || context.questionDetection.questionText || '';

        // markingScheme must be plain text (fail-fast for old format)
        let plainTextMarkingScheme = '';
        if (context.questionDetection.markingScheme) {
          if (typeof context.questionDetection.markingScheme !== 'string') {
            throw new Error(`[QUESTION MODE] Invalid marking scheme format: expected plain text string, got ${typeof context.questionDetection.markingScheme}. Please clear old data and create new sessions.`);
          }
          // Fail-fast if it looks like JSON (old format)
          if (context.questionDetection.markingScheme.trim().startsWith('{') || context.questionDetection.markingScheme.trim().startsWith('[')) {
            throw new Error(`[QUESTION MODE] Invalid marking scheme format: expected plain text, got JSON. Please clear old data and create new sessions.`);
          }
          plainTextMarkingScheme = context.questionDetection.markingScheme;
        }

        // Get subject from fullExamPapers.metadata.subject (source of truth via match.subject)
        // Fallback to markingScheme.examDetails.subject, then qualification
        const markingSchemeMatch = match.markingScheme;
        const actualSubject = match.subject || // Primary: from fullExamPapers.metadata.subject
          markingSchemeMatch?.examDetails?.subject ||
          match.qualification ||
          '';

        // Create single exam paper structure
        const examPapers = [{
          examBoard: match.board || '',
          examCode: match.paperCode || '',
          examSeries: match.examSeries || '',
          tier: match.tier || '',
          subject: actualSubject, // Use subject from fullExamPapers.metadata.subject (via match.subject)
          paperTitle: `${match.examSeries} ${getShortExamBoard(match.board)} ${getShortSubjectName(actualSubject)} ${match.tier || ''}`.replace(/\s+/g, ' ').trim(),
          questions: [{
            questionNumber: match.questionNumber || '',
            questionText: questionText,
            marks: match.marks || 0,
            markingScheme: plainTextMarkingScheme // [V2 CLEAN FIX] Pure string, no wrapping
          }],
          totalMarks: match.marks || 0
        }];

        const transformedDetectedQuestion = {
          found: context.questionDetection.found,
          multipleExamPapers: false,
          multipleQuestions: false,
          totalMarks: match.marks || 0,
          examPapers
        };

        dbAiMessage.detectedQuestion = transformedDetectedQuestion;
      }
    }

    return dbAiMessage;
  }

  /**
   * Generate session title for marking mode
   */
  private static generateMarkingSessionTitle(context: MarkingSessionContext): string {
    if (context.markingSchemesMap) {
      const allQuestionNumbers = Array.from(context.markingSchemesMap.keys());
      const totalMarks = Array.from(context.markingSchemesMap.values()).reduce((sum, scheme) => sum + (scheme.totalMarks || 0), 0);
      const firstQuestionScheme = allQuestionNumbers.length > 0 ? context.markingSchemesMap.get(allQuestionNumbers[0]) : null;

      if (allQuestionNumbers.length > 0 && firstQuestionScheme) {
        // Extract base question numbers, sort, and check for sequence
        const baseNumbers = allQuestionNumbers
          .map(key => {
            const qNum = key.split('_')[0];
            const baseNum = getBaseQuestionNumber(qNum);
            // getBaseQuestionNumber returns string, convert to number
            const num = parseInt(baseNum, 10);
            return isNaN(num) ? 0 : num;
          })
          .filter(num => num > 0)
          .sort((a, b) => a - b);

        const uniqueNumbers = Array.from(new Set(baseNumbers));

        // Format question number display
        let questionNumberDisplay: string;
        if (uniqueNumbers.length === 0) {
          // Fallback: show all question numbers as-is
          questionNumberDisplay = allQuestionNumbers.map(key => key.split('_')[0]).join(', ');
        } else if (uniqueNumbers.length === 1) {
          questionNumberDisplay = `Q${uniqueNumbers[0]}`;
        } else {
          // Check if in sequence
          const isSequence = uniqueNumbers.every((num, index) =>
            index === 0 || num === uniqueNumbers[index - 1] + 1
          );

          if (isSequence) {
            questionNumberDisplay = `Q${uniqueNumbers[0]}–Q${uniqueNumbers[uniqueNumbers.length - 1]}`;
          } else {
            questionNumberDisplay = uniqueNumbers.map(num => `Q${num}`).join(', ');
          }
        }

        // Check if any question was detected as teacher-modified vs. official past paper
        const hasModifiedQuestion = Array.from(context.markingSchemesMap.values()).some(
          scheme => scheme.questionDetection?.isModifiedQuestion === true
        );
        if (hasModifiedQuestion) {
          const subjectFallback = firstQuestionScheme.questionDetection?.match?.subject ||
            firstQuestionScheme.subjectProfile?.displayName ||
            '';
          const subjectShort = subjectFallback ? getShortSubjectName(subjectFallback) : '';
          return subjectShort
            ? `${subjectShort} (Modified) · ${questionNumberDisplay}`.replace(/\s+/g, ' ').trim()
            : `Modified Paper · ${questionNumberDisplay}`.replace(/\s+/g, ' ').trim();
        }

        // Check if we have multiple exam papers
        const examBoards = new Set();
        const examCodes = new Set();
        const examSeriesSet = new Set();

        Array.from(context.markingSchemesMap.values()).forEach(scheme => {
          const questionDetection = scheme.questionDetection;
          if (questionDetection?.match) {
            examBoards.add(questionDetection.match.board);
            examCodes.add(questionDetection.match.paperCode);
            examSeriesSet.add(questionDetection.match.examSeries);
          }
        });

        // If different exam boards, codes, or exam series, use simplified title
        if (examBoards.size > 1 || examCodes.size > 1 || examSeriesSet.size > 1) {
          return `Past Paper · ${questionNumberDisplay}`;
        }

        // Same exam paper - use canonical front-loaded title
        const firstQuestionDetection = firstQuestionScheme.questionDetection;
        if (firstQuestionDetection?.match) {
          const { board, examSeries, tier, subject, qualification, paperCode, paperNumber } = firstQuestionDetection.match;
          const isMeaningful = (v: any) => Boolean(v && !/^(n\/a|unknown|none|general|generic question)$/i.test(String(v).trim()));

          if (!isMeaningful(paperCode) && !isMeaningful(board) && !isMeaningful(examSeries) && !isMeaningful(paperNumber)) {
            return generateSessionTitle(firstQuestionDetection, context.globalQuestionText || '', 'Marking');
          }

          const boardShort = isMeaningful(board) ? getShortExamBoard(board) : '';
          const subjectShort = isMeaningful(subject || qualification) ? getShortSubjectName(subject || qualification || '') : '';
          const cleanCode = isMeaningful(paperCode) ? sanitizePaperCodeForTitle(paperCode) : '';
          const paperNumPart = !cleanCode && isMeaningful(paperNumber) ? String(paperNumber).trim() : '';
          const seriesPart = isMeaningful(examSeries) ? String(examSeries).trim() : '';
          const tierPart = isMeaningful(tier) ? String(tier).trim() : '';

          let primary = [boardShort, subjectShort, cleanCode || paperNumPart].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
          if (!primary && (seriesPart || tierPart)) {
            primary = 'Past Paper';
          }
          const secondary = [seriesPart, tierPart, questionNumberDisplay].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
          if (primary && secondary) return `${primary} · ${secondary}`;
          if (primary) return primary;
        }
      }
    }

    return generateSessionTitle(context.questionDetection || null, context.globalQuestionText || '', context.mode || 'Marking');
  }

  /**
   * Persist session for authenticated users
   */
  private static async persistAuthenticatedSession(
    FirestoreService: any,
    currentSessionId: string,
    sessionTitle: string,
    userId: string,
    context: SessionContext,
    dbAiMessage: any
  ): Promise<void> {
    if (context.req.body.sessionId && !context.req.body.sessionId.startsWith('temp-')) {
      // Check if session exists before trying to add messages
      try {
        const sessionExists = await FirestoreService.getUnifiedSession(currentSessionId);
        if (sessionExists) {
          // Adding to existing session
          await FirestoreService.addMessageToUnifiedSession(currentSessionId, context.userMessage, context.mode);
          await FirestoreService.addMessageToUnifiedSession(currentSessionId, dbAiMessage, context.mode);

          // Upgrade fallback session title (e.g. "Marking - 11/10/2026", "Upload Issue", "Unsupported Page Layout") when a descriptive title is generated
          const existingTitle = String(sessionExists.title || '').trim();
          const isFallbackTitle = (t: string): boolean =>
            !t ||
            t === 'Processing...' ||
            t === 'Chat Session' ||
            t === 'Marking Session' ||
            t === 'Rejected Document' ||
            t === 'Rejected Upload' ||
            t === 'Upload Issue' ||
            t === 'Untitled Paper' ||
            t === 'Untitled Question' ||
            t === 'Unsupported Page Layout' ||
            t === 'Unreadable Upload' ||
            t === 'Non-Exam Upload' ||
            t === 'Page Too Dense' ||
            t === 'Mark Scheme Needed' ||
            /·\s*Mark Scheme Needed$/i.test(t) ||
            /^(Marking|Question|Single Message|Batch Session)\s*-\s*\d/i.test(t);
          const isFallbackExistingTitle = isFallbackTitle(existingTitle);
          const isMeaningfulNewTitle = !isFallbackTitle(String(sessionTitle || '').trim());
          if (isFallbackExistingTitle && isMeaningfulNewTitle) {
            await FirestoreService.updateUnifiedSession(currentSessionId, { title: sessionTitle });
          }
        } else {
          // Session doesn't exist, create new one
          console.log(`🔍 [PERSISTENCE] Session ${currentSessionId} not found, creating new session`);
          await this.createNewSession(FirestoreService, currentSessionId, sessionTitle, userId, context, dbAiMessage);
        }
      } catch (error) {
        console.error(`❌ [PERSISTENCE] Error checking session existence:`, error);
        // Fallback: create new session
        await this.createNewSession(FirestoreService, currentSessionId, sessionTitle, userId, context, dbAiMessage);
      }
    } else {
      // Creating new session
      await this.createNewSession(FirestoreService, currentSessionId, sessionTitle, userId, context, dbAiMessage);
    }
  }

  /**
   * Create new session in database
   */
  private static async createNewSession(
    FirestoreService: any,
    currentSessionId: string,
    sessionTitle: string,
    userId: string,
    context: SessionContext,
    dbAiMessage: any
  ): Promise<void> {
    const sessionStats = this.createSessionStats(context);

    const usageMode = context.mode === 'Marking' ? 'marking' :
      context.mode === 'Question' ? 'question' :
        'unknown';

    const modelTier = (context as any).model || 'fast';
    await FirestoreService.createUnifiedSessionWithMessages({
      sessionId: currentSessionId,
      title: sessionTitle,
      userId: userId,
      messageType: context.mode,
      messages: [context.userMessage, dbAiMessage],
      isPastPaper: false,
      sessionStats: {
        ...sessionStats,
        selectedModel: modelTier
      },
      selectedModel: modelTier,
      detectedQuestion: dbAiMessage.detectedQuestion, // Pass explicitly for session-level denormalization
      usageMode
    });
  }

  /**
   * Create session statistics using calculateSessionStats
   */
  private static createSessionStats(context: SessionContext): SessionStats {
    const additionalData = (context as any).allQuestionResults ? context as MarkingSessionContext : null;

    let stats: SessionStats;
    if (additionalData) {
      // For marking mode, use calculateSessionStats with allQuestionResults
      // CRITICAL: Use actual mathpix count from context if available
      const mathpixCount = (additionalData as any).mathpixCallCount ??
        additionalData.allQuestionResults.reduce((sum, q) => sum + (q.mathpixCalls || 0), 0);

      stats = calculateSessionStats(
        additionalData.allQuestionResults,
        Date.now() - context.startTime,
        additionalData.model || 'auto',
        additionalData.files || [],
        additionalData.usageTokens, // Pass the total from UsageTracker
        additionalData.llmInputTokens, // NEW
        additionalData.llmOutputTokens // NEW
      );

      // Override mathpix count with actual value
      stats.totalMathpixCalls = mathpixCount;
      stats.totalTokens = (additionalData.usageTokens || 0) + mathpixCount;
    } else {
      stats = calculateSessionStats(
        [], // No question results in question mode
        Date.now() - context.startTime,
        (context as QuestionSessionContext).model || 'auto',
        (context as QuestionSessionContext).files || [],
        (context as QuestionSessionContext).usageTokens || 0,
        (context as QuestionSessionContext).llmInputTokens,
        (context as QuestionSessionContext).llmOutputTokens
      );
    }

    // Add API request counts if available in context
    if ((context as MarkingSessionContext).apiRequests !== undefined) {
      stats.apiRequests = (context as MarkingSessionContext).apiRequests;
      stats.apiRequestBreakdown = (context as MarkingSessionContext).apiRequestBreakdown;
    }

    // CRITICAL: Use UsageTracker cost if available (single source of truth)
    // This ensures logged cost matches credit deduction
    if ((context as any).totalCost !== undefined) {
      stats.totalCost = (context as any).totalCost;
      stats.costBreakdown = (context as any).costBreakdown;
    }

    return stats;
  }

  /**
   * Get real model name from model type
   */
  private static getRealModelName(modelType: string): string {
    if (modelType === 'auto') {
      return 'gemini-2.5-flash'; // Default model for backward compatibility
    }
    return modelType; // Return the actual model name
  }

  /**
   * Get real API name from model
   */
  private static getRealApiName(modelName: string): string {
    if (modelName.includes('gemini')) {
      return 'Google Gemini API';
    }
    // Add other API mappings as needed
    return 'Unknown API';
  }

  /**
   * Create unified session data for frontend
   * FIXED: Uses database objects and creates proper response objects
   * FIXED: Fetches sessionStats from database to include cost calculation
   */
  private static async createUnifiedSessionData(
    currentSessionId: string,
    sessionTitle: string,
    userId: string,
    context: SessionContext,
    dbAiMessage: any
  ): Promise<any> {
    const additionalData = (context as any).allQuestionResults ? context as MarkingSessionContext : null;

    // FIXED: Create response objects from database objects
    const { MessageFactory } = await import('./messageFactory.js');
    const dbMessages = MessageFactory.createForDatabase(context.userMessage, dbAiMessage);
    const responseMessages = MessageFactory.createForResponse(dbMessages);

    // FIXED: Fetch sessionStats from database to include cost (calculated in createUnifiedSessionWithMessages)
    const { FirestoreService } = await import('../services/firestoreService.js');
    const dbSession = await FirestoreService.getUnifiedSession(currentSessionId);
    const dbSessionStats = dbSession?.sessionStats || this.createSessionStats(context);

    // [V2 CLEAN FIX] 🏗️ Building UI Structure directly from Engine Results
    // If we are in marking mode, we take the clean strings from allQuestionResults
    // and jam them directly into the response message structure.
    if (context.mode === 'Marking' && additionalData?.allQuestionResults) {
      console.log(`[V2 CLEAN FIX] 🏗️ Building UI Structure directly from ${additionalData.allQuestionResults.length} Engine Results...`);
      const responseAiMessage = responseMessages[1];
      if (responseAiMessage) {
        responseAiMessage.questionResponses = additionalData.allQuestionResults.map(qr => ({
          questionNumber: String(qr.questionNumber || ''),
          questionText: qr.questionText || '', // CLEAN STRING
          markingScheme: qr.markingScheme || '', // CLEAN STRING
          score: qr.score,
          // [SORT FIX] Guarantee UI annotations are always mathematically sorted (Sub-question -> Page -> Y)
          annotations: Array.isArray(qr.annotations)
            ? [...qr.annotations].sort((a, b) => {
                const subDiff = getQuestionSortValue(a.subQuestion) - getQuestionSortValue(b.subQuestion);
                if (subDiff !== 0) return subDiff;
                const pageDiff = Number(a.pageIndex ?? 0) - Number(b.pageIndex ?? 0);
                if (pageDiff !== 0) return pageDiff;
                return Number(a.bbox?.[1] ?? 0) - Number(b.bbox?.[1] ?? 0);
              })
            : qr.annotations,
          studentWork: qr.studentWork,
          pageIndex: qr.pageIndex, // [SYNC FIX] Ensure navigator knows where this question is
          overallPerformanceSummary: qr.overallPerformanceSummary || qr.feedback,
          ...(Array.isArray((qr as any).excludedSubQuestions) && (qr as any).excludedSubQuestions.length > 0
            ? { excludedSubQuestions: (qr as any).excludedSubQuestions }
            : {})
        }));
        
        // [SORT FIX] Sort the overall array by questionNumber so UI tabs are perfectly sequential
        // (Solves the "q2.2 appears after q5" bug caused by worker pool async completion)
        responseAiMessage.questionResponses.sort((a, b) => {
          return getQuestionSortValue(a.questionNumber) - getQuestionSortValue(b.questionNumber);
        });

        console.log(`[V2 CLEAN FIX] ✅ UI Structure ready (Strings preserved)`);
        console.log(`[UI DEBUG] 🔍 Final Payload to Frontend (Question / Annotation Sort Order):`);
        responseAiMessage.questionResponses.forEach(qr => {
          const annos = qr.annotations || [];
          console.log(`[UI DEBUG] Q${qr.questionNumber} | Page: ${qr.pageIndex} | Annotations (${annos.length}): ${annos.map((a: any) => a.subQuestion || '?').join(', ')}`);
          annos.forEach((a: any, idx: number) => {
            const sym = a.action === 'tick' ? '✓' : (a.action === 'cross' ? '✗' : (a.action || '?'));
            const code = a.text || '';
            const bbox = a.snappedBbox || a.bbox;
            const posStr = Array.isArray(bbox) && bbox.length >= 2 ? `(${Math.round(bbox[0])},${Math.round(bbox[1])})` : '(no-bbox)';
            const comment = a.reasoning ? ` "${String(a.reasoning).replace(/\s+/g, ' ').trim()}"` : '';
            console.log(`   [${idx + 1}] ${sym} ${code} @ ${posStr}${comment}`);
          });
        });

        console.log(`\n======================================================`);
        console.log(`[FRONTEND UI SORT SIMULATION] How the UI will order the tabs/rendering based on pageIndex:`);
        const uiSortOrder = [...responseAiMessage.questionResponses].sort(
          (a, b) =>
            (a.pageIndex || 0) - (b.pageIndex || 0) ||
            getQuestionSortValue(a.questionNumber) - getQuestionSortValue(b.questionNumber)
        );
        uiSortOrder.forEach(qr => {
          console.log(`   -> Renders on Page: ${qr.pageIndex} | Q${qr.questionNumber}`);
        });
        console.log(`======================================================\n`);
      }
    }

    return {
      id: currentSessionId,
      sessionId: currentSessionId, // ADDED: For backward compatibility and credit deduction
      title: sessionTitle,
      messages: responseMessages, // Use response messages (follows design)
      userId: userId,
      messageType: context.mode,
      createdAt: context.userMessage.timestamp,
      updatedAt: dbAiMessage.timestamp,
      isPastPaper: false,
      sessionStats: dbSessionStats // Use sessionStats from database (includes cost)
    };
  }

  // ============================================================================
  // METHODS MOVED FROM DatabasePersistenceService
  // ============================================================================

  /**
   * Upload original files to Firebase Storage for authenticated users
   */
  static async uploadOriginalFiles(
    files: Express.Multer.File[],
    userId: string,
    submissionId: string,
    isAuthenticated: boolean,
    existingPdfContext?: any
  ): Promise<FileUploadResult> {
    const result: FileUploadResult = {
      originalImageLinks: []
    };

    if (!isAuthenticated) {
      return result; // No upload needed for unauthenticated users
    }

    try {
      // Upload with bounded concurrency (5 at a time) to avoid Firebase 503 rate limits
      // while avoiding a 35s+ sequential 1-by-1 bottleneck on 25-file uploads.
      const UPLOAD_CONCURRENCY = 5;
      const uploadedLinks: string[] = new Array(files.length).fill('');

      // Map any already-uploaded PDF links from Stage 1 (`pdfContext`) by originalFileName
      const existingPdfLinkByName = new Map<string, string>();
      if (existingPdfContext?.originalPdfLink && existingPdfContext?.originalFileName) {
        existingPdfLinkByName.set(existingPdfContext.originalFileName, existingPdfContext.originalPdfLink);
      }
      if (Array.isArray(existingPdfContext?.pdfContexts)) {
        for (const ctx of existingPdfContext.pdfContexts) {
          if (ctx?.originalPdfLink && ctx?.originalFileName) {
            existingPdfLinkByName.set(ctx.originalFileName, ctx.originalPdfLink);
          }
        }
      }

      for (let batchStart = 0; batchStart < files.length; batchStart += UPLOAD_CONCURRENCY) {
        const batchIndices = Array.from(
          { length: Math.min(UPLOAD_CONCURRENCY, files.length - batchStart) },
          (_, k) => batchStart + k
        );

        await Promise.all(batchIndices.map(async (index) => {
          const file = files[index];
          try {
            const isPdf = file.mimetype === 'application/pdf';

            if (isPdf) {
              const originalName = file.originalname || `document-${index + 1}.pdf`;
              const preUploadedLink = existingPdfLinkByName.get(originalName);
              if (preUploadedLink) {
                uploadedLinks[index] = preUploadedLink;
                return;
              }
              const pdfLink = await ImageStorageService.uploadPdf(
                `data:application/pdf;base64,${file.buffer.toString('base64')}`,
                userId,
                `multi-${submissionId}`,
                originalName
              );
              uploadedLinks[index] = pdfLink;

              // Back-fill existingPdfContext if PDF upload was deferred from Stage 1 to background
              if (existingPdfContext) {
                if (!existingPdfContext.isMultiplePdfs && !existingPdfContext.originalPdfLink) {
                  existingPdfContext.originalPdfLink = pdfLink;
                } else if (Array.isArray(existingPdfContext.pdfContexts)) {
                  const matchingCtx = existingPdfContext.pdfContexts.find(
                    (c: any) => c.fileIndex === index || (!c.originalPdfLink && c.originalFileName === originalName)
                  );
                  if (matchingCtx) {
                    matchingCtx.originalPdfLink = pdfLink;
                  }
                }
              }
            } else {
              const imageLink = await ImageStorageService.uploadImage(
                file.buffer.toString('base64'),
                userId,
                `multi-${submissionId}`,
                'original'
              );
              uploadedLinks[index] = imageLink;
            }
          } catch (uploadError) {
            const fileName = file.originalname || `file-${index + 1}`;
            const fileSizeMB = (file.size / (1024 * 1024)).toFixed(2);
            const errorMessage = uploadError instanceof Error ? uploadError.message : String(uploadError);
            console.error(`❌ [UPLOAD] Failed to upload original file ${index} (${fileName}):`);
            console.error(`  - File size: ${fileSizeMB}MB`);
            console.error(`  - Error: ${errorMessage}`);
            if (uploadError instanceof Error && uploadError.stack) {
              console.error(`  - Stack: ${uploadError.stack}`);
            }
            uploadedLinks[index] = '';
          }
        }));
      }

      result.originalImageLinks = uploadedLinks;
    } catch (error) {
      console.error('❌ [UPLOAD] Failed to upload original files:', error);
    }

    return result;
  }

  /**
   * Create structured data for images and PDFs
   */
  static createStructuredData(
    files: Express.Multer.File[],
    isPdf: boolean,
    isMultiplePdfs: boolean,
    pdfContext?: any
  ): { structuredImageDataArray?: any[]; structuredPdfContexts?: any[] } {
    let structuredImageDataArray: any[] | undefined = undefined;
    let structuredPdfContexts: any[] | undefined = undefined;


    if (isPdf || isMultiplePdfs) {
      // For PDFs, use pdfContexts for all users - simplified structure matching imageDataArray
      // CRITICAL: Only use Firebase Storage URLs, never base64 fallback
      if (pdfContext?.isMultiplePdfs && pdfContext.pdfContexts) {
        // Multiple PDFs case - only use originalPdfLink (Firebase URL)
        structuredPdfContexts = pdfContext.pdfContexts.map((ctx: any) => {
          if (!ctx.originalPdfLink) {
            // Log warning instead of throwing error since anonymous users won't have a Firebase URL
            console.warn(`⚠️ [PDF UPLOAD DIAGNOSTIC] Multiple PDFs - Missing Firebase URL for ${ctx.originalFileName || 'unknown'} (Likely anonymous user)`);
          }
          return {
            url: ctx.originalPdfLink || null, // Only Firebase URL, no base64 fallback
            originalFileName: ctx.originalFileName,
            fileSize: ctx.fileSize || 0
          };
        });
      } else if (pdfContext && !pdfContext.isMultiplePdfs) {
        // Single PDF case - only use originalPdfLink (Firebase URL)
        if (!pdfContext.originalPdfLink) {
          // Log warning instead of throwing error since anonymous users won't have a Firebase URL
          console.warn(`⚠️ [PDF UPLOAD DIAGNOSTIC] Single PDF - Missing Firebase URL for ${pdfContext.originalFileName || 'unknown'} (Likely anonymous user)`);
        }
        structuredPdfContexts = [{
          url: pdfContext.originalPdfLink || null, // Only Firebase URL, no base64 fallback
          originalFileName: pdfContext.originalFileName,
          fileSize: pdfContext.fileSize || 0
        }];
      } else {
        // No pdfContext provided - this should not happen if upload succeeded
        console.error(`❌ [PDF UPLOAD DIAGNOSTIC] PDF context missing:`);
        console.error(`  - isPdf: ${isPdf}`);
        console.error(`  - isMultiplePdfs: ${isMultiplePdfs}`);
        console.error(`  - pdfContext: ${pdfContext ? 'exists but invalid structure' : 'null/undefined'}`);
        if (pdfContext) {
          console.error(`  - pdfContext keys: ${Object.keys(pdfContext).join(', ')}`);
        }
        throw new Error('PDF context missing: PDF upload may have failed');
      }

      // MIXED UPLOAD SUPPORT: If the batch also includes non-PDF images alongside PDFs,
      // populate structuredImageDataArray for those image files as well.
      const nonPdfEntries = files
        .map((file, fileIndex) => ({ file, fileIndex }))
        .filter(entry => entry.file.mimetype !== 'application/pdf');
      if (nonPdfEntries.length > 0) {
        structuredImageDataArray = nonPdfEntries.map((entry, idx) => ({
          url: null, // Will be updated to Firebase URL for authenticated users
          originalFileName: entry.file.originalname,
          fileSize: entry.file.size,
          pageIndex: idx,
          _fileIndex: entry.fileIndex
        }));
      }

    } else {
      // For images, use imageDataArray for all users
      if (files.length === 1) {
        structuredImageDataArray = [{
          url: null, // Will be updated to Firebase URL for authenticated users
          originalFileName: files[0].originalname,
          fileSize: files[0].size,
          pageIndex: 0
        }];
      } else {
        structuredImageDataArray = files.map((f, idx) => ({
          url: null, // Will be updated to Firebase URL for authenticated users
          originalFileName: f.originalname,
          fileSize: f.size,
          pageIndex: idx
        }));
      }
    }

    return { structuredImageDataArray, structuredPdfContexts };
  }

  /**
   * Update structured data with Firebase URLs for authenticated users
   */
  static updateStructuredDataWithFirebaseUrls(
    structuredImageDataArray: any[] | undefined,
    structuredPdfContexts: any[] | undefined,
    originalImageLinks: string[]
  ): void {
    if (structuredPdfContexts) {
      // For PDFs, update the URLs in pdfContexts (preserve existing ctx.url if already uploaded as PDF)
      structuredPdfContexts.forEach((ctx, index) => {
        if (!ctx.url && originalImageLinks[index]) {
          ctx.url = originalImageLinks[index];
        }
      });
    }
    if (structuredImageDataArray) {
      // For images (including images in mixed PDF + image uploads), update the URLs in imageDataArray
      structuredImageDataArray.forEach((item, index) => {
        const linkIdx = typeof item._fileIndex === 'number' ? item._fileIndex : index;
        if (originalImageLinks[linkIdx]) {
          item.url = originalImageLinks[linkIdx];
        }
        if ('_fileIndex' in item) {
          delete item._fileIndex;
        }
      });
    }
  }

  /**
   * Create user message for database
   */
  static createUserMessageForDatabase(
    userData: UserMessageData,
    structuredImageDataArray?: any[],
    structuredPdfContexts?: any[],
    originalImageLinks?: string[]
  ): any {
    const { content, files, isPdf, isMultiplePdfs, customText, sessionId, model, pdfContext } = userData;
    const isAuthenticated = !!originalImageLinks && originalImageLinks.length > 0;

    const dbUserMessage = createUserMessage({
      content,
      imageData: !isAuthenticated && files.length === 1 && !isPdf ? files[0].buffer.toString('base64') : undefined,
      imageDataArray: structuredImageDataArray,
      pdfContexts: structuredPdfContexts,
      sessionId,
      model,
      originalFileType: isPdf || isMultiplePdfs ? 'pdf' : undefined
    });

    // Add image links for authenticated users
    if (isAuthenticated && originalImageLinks) {
      if (files.length === 1) {
        (dbUserMessage as any).imageLink = originalImageLinks[0];
      }

      // Update structured data with Firebase URLs (ALWAYS do this, even for single files)
      this.updateStructuredDataWithFirebaseUrls(
        structuredImageDataArray,
        structuredPdfContexts,
        originalImageLinks
      );
    }

    return dbUserMessage;
  }

  /**
   * Create AI message for database
   */
  static async createAIMessageForDatabase(
    aiData: AIMessageData
  ): Promise<any> {
    const {
      allQuestionResults,
      finalAnnotatedOutput,
      files,
      actualModel,
      startTime,
      markingSchemesMap,
      globalQuestionText,
      resolvedAIMessageId,
      questionOnlyResponses,
      studentScore,
      grade,
      predictedGrade,
      gradeBoundaryType,
      gradeBoundaries,
      markingContext,
      usageTracker,
      standardizedPages // NEW
    } = aiData;

    // Calculate real processing stats for the AI message using the tracker for accuracy
    const { total: totalCost, mathpix: mathpixCost } = usageTracker
      ? usageTracker.calculateCost(actualModel)
      : { total: 0, mathpix: 0 };
    const costBreakdown = { llmCost: totalCost - mathpixCost, mathpixCost };

    const totalAnnotations = allQuestionResults.reduce((sum, q) => sum + (q.annotations?.length || 0), 0);
    const totalLlmTokens = allQuestionResults.reduce((sum, q) => sum + (q.usageTokens || 0), 0);
    const mockAiResponse = { usageTokens: totalLlmTokens, confidence: 0.85 };

    const realProcessingStats = calculateMessageProcessingStats(
      mockAiResponse,
      actualModel,
      Date.now() - startTime,
      allQuestionResults.flatMap(q => q.annotations || []),
      files.reduce((sum, f) => sum + f.size, 0),
      allQuestionResults,
      totalCost,
      costBreakdown
    );

    // Create structured imageDataArray for AI message
    // DIAGNOSTIC: Check for base64 in finalAnnotatedOutput (causes Firestore payload size error) - REMOVED to reduce log noise

    const structuredAiImageDataArray = finalAnnotatedOutput.map((annotatedImage, index) => {
      // FIX: Use actual standardized page metadata if available, fallback to indexed files
      const page = standardizedPages?.[index];
      let fileName = page?.originalFileName || files[index]?.originalname || `annotated-image-${index + 1}.png`;
      if (fileName.toLowerCase().endsWith('.pdf')) {
        const baseName = fileName.replace(/\.pdf$/i, '');
        fileName = `${baseName}_page_${index + 1}.jpg`;
      }
      const size = page?.fileSize || annotatedImage.length;

      return {
        url: annotatedImage,
        originalFileName: fileName,
        fileSize: size,
        pageIndex: index // Important: sync with original page
      };
    });

    // ==================================================================================
    // [V2 CLEAN FIX] REUSE EXISTING WORKING DATA FROM ENGINE
    // We stop relying on schema-based structure builders when we have actual engine results.
    // This ensures markingScheme and questionText ARE THE STRINGS used in the AI prompt.
    // ==================================================================================
    let detectedQuestion: any;

    if (allQuestionResults && allQuestionResults.length > 0) {
      console.log(`[V2 CLEAN FIX] 🏗️ Building UI Structure directly from ${allQuestionResults.length} Engine Results...`);

      // Calculate total marks from engine results
      const syncTotal = allQuestionResults.reduce((sum, r) => sum + (r.totalMarks || r.marks || 0), 0);

      // Build a simple flat exam paper structure
      const questions = allQuestionResults.map(r => {
        // [V2 CLEAN FIX] 1. Select the best source (Prompt > DB)
        let rawScheme = r.promptMarkingScheme || r.markingScheme || '';

        // [V2 CLEAN FIX] 2. Apply cleanup (Remove Chief Examiner Preamble)
        if (typeof rawScheme === 'string' && rawScheme.includes('[OFFICIAL SCHEME]')) {
          rawScheme = rawScheme.split('[OFFICIAL SCHEME]')[1].trim();
        }

        const totalQMarks = r.totalMarks || r.score?.totalMarks || (typeof r.marks === 'number' && r.marks > 0 ? r.marks : 0);
        const awardedQMarks = r.score?.awardedMarks ?? (typeof r.marks === 'number' ? r.marks : 0);

        return {
          questionNumber: String(r.questionNumber),
          questionText: r.promptQuestionText || r.questionText || '', // [V2 CLEAN FIX] Prioritize exact prompt text
          markingScheme: rawScheme, // [V2 CLEAN FIX] Cleaned scheme

          marks: totalQMarks,
          totalMarks: totalQMarks,
          awardedMarks: awardedQMarks,
          pageIndex: r.pageIndex, // [SYNC FIX]
          sourceImageIndex: r.pageIndex // [SYNC FIX] For ribbon navigation
        };
      });

      // Extract metadata from first valid past paper detection result if available (even if one question is modified)
      const isModifiedPaper = aiData.detectionResults?.some((r: any) => r.detectionResult?.isModifiedQuestion === true) || false;
      const validDetectionEntry = aiData.detectionResults?.find((r: any) => {
        const m = r?.detectionResult?.match;
        return r?.detectionResult?.found === true && m?.board && m.board !== 'Unknown' && m.board !== 'N/A' && m?.paperCode !== 'Generic Question';
      });
      const firstDetection = validDetectionEntry?.detectionResult?.match || aiData.detectionResults?.[0]?.detectionResult?.match || {};
      const firstQuestionMetadata = validDetectionEntry?.question || aiData.detectionResults?.[0]?.question || {};
      
      const isAnyQuestionFound = aiData.detectionResults?.some((r: any) => r.detectionResult?.found === true) || false;

      // Check if questions belong to multiple paper buckets (e.g. "P1·1", "P2·1")
      const paperPrefixes = Array.from(
        new Set(
          questions
            .map(q => q.questionNumber.match(/^(P\d+)[·-]/i)?.[1]?.toUpperCase())
            .filter((p): p is string => Boolean(p))
        )
      );

      if (paperPrefixes.length > 1) {
        const examPapers = paperPrefixes.map((prefix) => {
          const paperQuestions = questions.filter(q =>
            q.questionNumber.toUpperCase().startsWith(`${prefix}·`) ||
            q.questionNumber.toUpperCase().startsWith(`${prefix}-`)
          );
          const paperDetections = (aiData.detectionResults || []).filter((r: any) => {
            const qn = String(r?.question?.questionNumber || '').toUpperCase();
            return qn.startsWith(`${prefix}·`) || qn.startsWith(`${prefix}-`);
          });
          const validPaperDet = paperDetections.find((r: any) => {
            const m = r?.detectionResult?.match;
            return r?.detectionResult?.found === true && m?.board && m.board !== 'Unknown' && m.board !== 'N/A' && m?.paperCode !== 'Generic Question';
          });
          const pMatch = validPaperDet?.detectionResult?.match || paperDetections[0]?.detectionResult?.match || firstDetection;
          const pTotalMarks = paperQuestions.reduce((sum, q) => sum + (Number(q.totalMarks || q.marks) || 0), 0);

          return {
            examBoard: pMatch.board || '',
            examCode: pMatch.paperCode || prefix,
            examSeries: pMatch.examSeries || pMatch.year || '',
            tier: pMatch.tier || '',
            subject: pMatch.subject || pMatch.qualification || '',
            qualification: pMatch.qualification || pMatch.level || '',
            paperTitle: pMatch.paperTitle || `${pMatch.board || ''} ${pMatch.paperCode || prefix}`.trim() || prefix,
            totalMarks: pTotalMarks,
            questions: paperQuestions
          };
        });

        detectedQuestion = {
          found: isAnyQuestionFound,
          isModifiedPaper,
          multipleExamPapers: true,
          multipleQuestions: questions.length > 1,
          totalMarks: syncTotal,
          examPapers
        };
      } else {
        detectedQuestion = {
          found: isAnyQuestionFound,
          isModifiedPaper,
          multipleExamPapers: false,
          multipleQuestions: questions.length > 1,
          totalMarks: syncTotal,
          examPapers: [{
            examBoard: firstDetection.board || '',
            examCode: firstDetection.paperCode || '',
            examSeries: firstDetection.examSeries || firstDetection.year || '',
            tier: firstDetection.tier || '',
            subject: firstDetection.subject || firstDetection.qualification || '',
            qualification: firstDetection.qualification || firstDetection.level || '',
            paperTitle: firstDetection.paperTitle || firstQuestionMetadata.paperTitle || (isModifiedPaper ? 'Modified Paper' : 'Annotated Paper'),
            totalMarks: syncTotal,
            questions: questions
          }]
        };
      }

      console.log(`[V2 CLEAN FIX] ✅ UI Structure ready (Strings preserved)`);
    } else {
      // Default: Empty
      detectedQuestion = {
        found: false,
        multipleExamPapers: false,
        multipleQuestions: false,
        totalMarks: 0,
        examPapers: []
      };
    }
    // ==================================================================================
    // ==================================================================================

    // Aggregated Summaries Redesign: Distilled Data Pass (uses precomputed parallel promise if started alongside Output Generation)
    let summaryStartTime = Date.now();
    let summaryDurationMs = 0;
    let overallPerformanceSummary: string | undefined;

    if (aiData.precomputedPerformanceSummaryPromise) {
      const precomputed = await aiData.precomputedPerformanceSummaryPromise;
      overallPerformanceSummary = precomputed.summary;
      summaryStartTime = precomputed.startTime;
      summaryDurationMs = precomputed.durationMs;
    } else {
      const firstExamPaper = detectedQuestion?.examPapers?.[0];
      const isPastPaper = firstExamPaper && firstExamPaper.examBoard && firstExamPaper.examBoard !== 'Unknown' && detectedQuestion?.found === true;
      const isModifiedPaper = Boolean(detectedQuestion?.isModifiedPaper);

      const examInfo = firstExamPaper ? {
        examBoard: firstExamPaper.examBoard,
        examSeries: firstExamPaper.examSeries || (firstExamPaper as any).year,
        subject: firstExamPaper.subject,
        examCode: firstExamPaper.examCode,
        tier: firstExamPaper.tier,
        ...(isModifiedPaper ? { isModified: true } : {})
      } : undefined;

      overallPerformanceSummary = await this.generateMasterPerformanceSummary(
        allQuestionResults, 
        actualModel, 
        aiData.usageTracker,
        isPastPaper && !isModifiedPaper ? grade : undefined,
        isPastPaper && !isModifiedPaper ? predictedGrade : undefined,
        isPastPaper && !isModifiedPaper ? gradeBoundaries : undefined,
        studentScore,
        isPastPaper ? examInfo : undefined,
        undefined,
        undefined,
        aiData.customText
      );
      summaryDurationMs = Date.now() - summaryStartTime;
    }

    // Record timing if stepTimings is provided
    if (aiData.stepTimings) {
      aiData.stepTimings['performance_summary'] = {
        start: summaryStartTime,
        duration: summaryDurationMs
      };

      const green = '\x1b[32m';
      const bold = '\x1b[1m';
      const reset = '\x1b[0m';
      const durationSec = (summaryDurationMs / 1000).toFixed(1);
      console.log(`${bold}${green}✅ [PERFORMANCE SUMMARY AI]${reset} ${bold}COMPLETED${reset} in ${bold}${durationSec}s${reset} (${green}${bold}${actualModel.toUpperCase()}${reset})`);
    }


    // Use direct LoR summary when user explicitly asked for AO breakdown / short feedback in customText;
    // otherwise use fallback text for content field (hidden by frontend when performanceSummary is shown)
    const lorCustomSummary = buildLoRCustomPromptSummary(allQuestionResults, aiData.customText);
    let aiContent = lorCustomSummary || 'Marking completed - see results below';

    if (questionOnlyResponses && questionOnlyResponses.length > 0) {
      aiContent += '\n\n' + questionOnlyResponses.join('\n\n');
    }

    const dbAiMessage = createAIMessage({
      content: aiContent,
      messageId: resolvedAIMessageId,
      imageData: finalAnnotatedOutput.length === 1 ? finalAnnotatedOutput[0] : undefined,
      imageDataArray: structuredAiImageDataArray,
      progressData: {
        currentStepDescription: 'Marking completed',
        allSteps: ['Input Validation', 'Standardization', 'Preprocessing', 'OCR & Classification', 'Question Detection', 'Segmentation', 'Marking', 'Output Generation'],
        currentStepIndex: 7,
        isComplete: true
      },
      processingStats: realProcessingStats,
      suggestedFollowUps: [], // Will be populated by caller
      detectedQuestion: detectedQuestion,
      markingContext: markingContext // FIXED: Pass markingContext to message creation
    });

    // Add AI performance summary as separate field
    if (overallPerformanceSummary) {
      (dbAiMessage as any).performanceSummary = overallPerformanceSummary;
      // Sync estimated/resolved grading from AI_SUMMARY_V2 into markingContext.grade
      // so follow-up chat sees the exact same Grade & boundaries displayed on the Summary card.
      if ((dbAiMessage as any).markingContext && !(dbAiMessage as any).markingContext.grade) {
        try {
          const parsedSummary = typeof overallPerformanceSummary === 'string'
            ? JSON.parse(overallPerformanceSummary)
            : overallPerformanceSummary;
          if (parsedSummary?._type === 'AI_SUMMARY_V2' && parsedSummary?.grading?.boundaries) {
            (dbAiMessage as any).markingContext.grade = {
              achieved: parsedSummary.grading.grade,
              predicted: parsedSummary.grading.predictedGrade,
              boundaryType: parsedSummary.grading.boundariesSource === 'estimated' ? 'Estimated' : 'Official',
              boundaries: parsedSummary.grading.boundaries
            };
          }
        } catch {
          // Ignore non-JSON summary formats
        }
      }
    }

    // Add questionOnlyResponses if provided (for mixed content)
    if (questionOnlyResponses && questionOnlyResponses.length > 0) {
      (dbAiMessage as any).questionOnlyResponses = questionOnlyResponses;
    }

    // Add studentScore if provided
    if (studentScore) {
      (dbAiMessage as any).studentScore = studentScore;
    }

    // [FIRESTORE SIZE OPTIMIZATION]
    // We no longer persist 'allQuestionResults' because 'markingContext' contains the distilled summary.
    // This significantly reduces the document size in Firestore.
    // (allQuestionResults is still used in-memory for stats calculation before this point)

    // [SIZE OPTIMIZATION] Explicitly remove markingSchemesMap - it's massive and redundant
    // The distilled logic survives in 'markingContext'
    delete (dbAiMessage as any).markingSchemesMap;
    delete (dbAiMessage as any).allQuestionResults; // Safety cleanup if it was somehow attached earlier

    // Add grade if provided (or backfill from AI performance summary when LLM estimated missing DB boundaries)
    if (grade) {
      (dbAiMessage as any).grade = grade;
      (dbAiMessage as any).gradeBoundaryType = gradeBoundaryType;
      if (gradeBoundaries) {
        (dbAiMessage as any).gradeBoundaries = gradeBoundaries;
      }
    } else if (overallPerformanceSummary && typeof overallPerformanceSummary === 'string' && overallPerformanceSummary.trim().startsWith('{')) {
      try {
        const parsedSummary = JSON.parse(overallPerformanceSummary);
        if (parsedSummary?.grading?.boundaries && Object.keys(parsedSummary.grading.boundaries).length > 0) {
          if (parsedSummary.grading.grade && parsedSummary.grading.grade !== 'N/A') {
            (dbAiMessage as any).grade = parsedSummary.grading.grade;
          }
          if (parsedSummary.grading.predictedGrade && parsedSummary.grading.predictedGrade !== 'N/A') {
            (dbAiMessage as any).predictedGrade = parsedSummary.grading.predictedGrade;
          }
          (dbAiMessage as any).gradeBoundaryType = 'Paper-Specific';
          (dbAiMessage as any).gradeBoundaries = parsedSummary.grading.boundaries;
        }
      } catch {}
    }

    return dbAiMessage;
  }

  /**
   * Create unified session for unauthenticated users
   */
  static createUnauthenticatedSession(
    submissionId: string,
    userMessage: any,
    aiMessage: any,
    allQuestionResults: QuestionResult[],
    startTime: number,
    actualModel: string,
    files: Express.Multer.File[],
    mode: 'Marking' | 'Question'
  ): any {
    // Validate required parameters and throw descriptive errors
    if (!userMessage) {
      throw new Error(`createUnauthenticatedSession: userMessage is null or undefined. submissionId: ${submissionId}`);
    }
    if (!aiMessage) {
      throw new Error(`createUnauthenticatedSession: aiMessage is null or undefined. submissionId: ${submissionId}`);
    }
    if (userMessage.timestamp === null || userMessage.timestamp === undefined) {
      throw new Error(`createUnauthenticatedSession: userMessage.timestamp is null or undefined. userMessage: ${JSON.stringify(userMessage)}`);
    }
    if (aiMessage.timestamp === null || aiMessage.timestamp === undefined) {
      throw new Error(`createUnauthenticatedSession: aiMessage.timestamp is null or undefined. aiMessage: ${JSON.stringify(aiMessage)}`);
    }

    return {
      id: submissionId,
      sessionId: submissionId, // Ensure sessionId is present for consistency
      title: generateSessionTitle(null, '', 'Question'),
      messages: [userMessage, aiMessage],
      userId: null,
      messageType: mode,
      createdAt: userMessage.timestamp,
      updatedAt: aiMessage.timestamp,
      isPastPaper: false,
      sessionStats: calculateSessionStats(
        allQuestionResults,
        Date.now() - startTime,
        actualModel,
        files
      )
    };
  }

  /**
   * Generates a cohesive master performance summary based on distilled results of all questions.
   * For 1–2 question uploads, builds a deterministic compact summary in <1ms (skipping the ~3–5s LLM call).
   */
  public static async generateMasterPerformanceSummary(
    allQuestionResults: any[],
    model: string,
    tracker?: any,
    grade?: string | null,
    predictedGrade?: string | null,
    gradeBoundaries?: any,
    studentScore?: any,
    examInfo?: any,
    markingSource?: {
      type: 'official' | 'user_uploaded' | 'modified' | 'general';
      label?: string;
      fileName?: string;
      uncoveredQuestions?: string[];
    },
    handwritingAnalysis?: import('./marking/HandwritingQualityService.js').HandwritingAnalysisResult | null,
    customText?: string,
    photoQuality?: import('./marking/PhotoQualityService.js').PhotoQualitySummaryPayload | null
  ): Promise<string | undefined> {
    if (!allQuestionResults || allQuestionResults.length === 0) return undefined;

    const preAwardedMarks = studentScore?.awardedMarks ?? allQuestionResults.reduce((s, q) => s + Number(q.score?.awardedMarks ?? 0), 0);
    const preTotalMarks = studentScore?.totalMarks ?? allQuestionResults.reduce((s, q) => s + Number(q.score?.totalMarks ?? 0), 0);
    const preOverallPct = preTotalMarks > 0 ? Math.round((preAwardedMarks / preTotalMarks) * 100) : 0;
    const hasDbBoundaries = Boolean(gradeBoundaries && typeof gradeBoundaries === 'object' && Object.keys(gradeBoundaries).length > 0);
    const hasTooDenseWarning = allQuestionResults.some((qr: any) => qr.isError && qr.errorMessage === 'Too Dense');

    // Resolve marking source provenance for UI trust badge (exam meta format, never raw filenames)
    const cleanCodeForLabel = examInfo?.examCode ? sanitizePaperCodeForTitle(examInfo.examCode) : '';
    const shortSubjectForLabel = examInfo?.subject && !/^(unknown|n\/a|general|generic question)$/i.test(String(examInfo.subject))
      ? getShortSubjectName(examInfo.subject)
      : '';
    const resolvedMarkingSource = markingSource || (() => {
      if (examInfo?.isModified) {
        return {
          type: 'modified' as const,
          label: [examInfo.examBoard, shortSubjectForLabel, cleanCodeForLabel].filter(Boolean).join(' ') || 'Official Scheme'
        };
      }
      if (
        examInfo?.examBoard &&
        !/^(unknown|n\/a)$/i.test(String(examInfo.examBoard)) &&
        cleanCodeForLabel &&
        !/^(generic question|unknown|n\/a)$/i.test(cleanCodeForLabel)
      ) {
        const seriesStr = examInfo.examSeries && !/^(n\/a|unknown|general)$/i.test(String(examInfo.examSeries))
          ? ` (${examInfo.examSeries})`
          : '';
        return {
          type: 'official' as const,
          label: `${[examInfo.examBoard, shortSubjectForLabel, cleanCodeForLabel].filter(Boolean).join(' ')}${seriesStr}`.trim()
        };
      }
      return {
        type: 'general' as const,
        label: 'General Mark Scheme'
      };
    })();

    const buildAppliedInstructions = () => {
      const raw = String(customText || '').trim();
      if (!raw || raw.length < 3) return undefined;
      if (
        /^(?:Uploaded\s+(?:document|file|image|pdf)|I have uploaded\s+\d+\s+file|Attached\s+(?:Marking\s+Scheme|Student\s+Paper)|Marking\s+with\s+AI|Retrying\s+upload)/i.test(raw)
      ) {
        return undefined;
      }
      const tags: string[] = [];
      if (/\b(?:strict(?:ly)?|harsh(?:ly)?|no\s+benefit\s+of\s+the\s+doubt)\b/i.test(raw)) tags.push('Strict');
      const scopeMatch = raw.match(/\b((?:Q(?:uestions?)?\s*\d+(?:\s*[-–to,]+\s*Q?\d+)*)|(?:Pages?\s*\d+(?:\s*[-–to]+\s*\d+)?)|attempted\s+(?:questions?\s+)?only)\b/i);
      if (scopeMatch) tags.push(scopeMatch[1].trim());
      if (/\b(?:ignore|disregard)\s+(?:the\s+|any\s+)?(?:red|green|teacher)/i.test(raw)) tags.push('Ignore teacher marks');
      if (/\b(?:detailed|thorough|step[\s-]by[\s-]step)\b/i.test(raw)) tags.push('Detailed');
      if (/\b(?:hints?\s+only)\b/i.test(raw)) tags.push('Hints only');
      const compactSummary = tags.length > 0
        ? tags.join(' · ')
        : (raw.replace(/\s+/g, ' ').length > 68 ? `${raw.replace(/\s+/g, ' ').slice(0, 65).trimEnd()}…` : raw.replace(/\s+/g, ' '));
      return {
        summary: compactSummary,
        ...(tags.includes('Strict') ? { strictness: 'strict' } : {}),
        ...(scopeMatch ? { scope: scopeMatch[1].trim() } : {}),
        raw: raw.slice(0, 300)
      };
    };
    const appliedInstructions = buildAppliedInstructions();

    // Build deterministic per-question breakdown (used by Compact/Standard tiers and to enrich Focus Next with marksLost)
    let quickFullMarksCount = 0;
    let quickAttemptedCount = 0;
    const questionBreakdown = allQuestionResults.map(qr => {
      const qNum = String(qr.questionNumber || '').replace(/^Q/i, '').trim();
      const awarded = Number(qr.score?.awardedMarks ?? qr.marks ?? 0);
      const total = Number(qr.score?.totalMarks ?? qr.totalMarks ?? 0);
      const lost = Math.max(0, total - awarded);
      if (total > 0 && awarded >= total) quickFullMarksCount++;
      if (awarded > 0 || (qr.studentWork && String(qr.studentWork).trim().length > 0) || (qr.annotations && qr.annotations.length > 0)) {
        quickAttemptedCount++;
      }
      const annotations = Array.isArray(qr.annotations) ? qr.annotations : [];
      const missedNote = annotations.find((a: any) =>
        a.reasoning && String(a.reasoning).trim() &&
        (a.action === 'cross' || a.action === 'circle' || a.action === 'partial' || /^0\b|missing|incorrect|error|flaw/i.test(String(a.text || '')))
      )?.reasoning;
      const anyNote = annotations.find((a: any) => a.reasoning && String(a.reasoning).trim())?.reasoning;
      const subRubricsObj = (qr as any).subQuestionRubrics && typeof (qr as any).subQuestionRubrics === 'object'
        ? (qr as any).subQuestionRubrics
        : null;
      const subRubricEntries = subRubricsObj ? Object.entries(subRubricsObj) : [];
      const subRubricGap = subRubricEntries
        .map(([subK, sr]: [string, any]) => {
          const gap = sr?.coaching?.nextLevelGap || sr?.audit?.flaws?.[0] || sr?.audit?.bandJustification || sr?.coaching?.rationale;
          return gap ? `Q${subK}: ${gap}` : '';
        })
        .find(Boolean);
      const rubricGap = (qr as any).rubricEvaluation?.coaching?.nextLevelGap
        || (qr as any).rubricEvaluation?.coaching?.rationale
        || subRubricGap;
      const overallSummary = typeof (qr as any).overallPerformanceSummary === 'string'
        ? (qr as any).overallPerformanceSummary.trim()
        : '';
      // Never fall back to a green-tick first annotation (e.g. "Correct answer D") when marks were lost!
      // Prefer the concise holistic overallSummary whenever present so deterministic headlines summarize the attempt
      // instead of surfacing a single raw [Flaw] snippet; fall back to rubricGap or missedNote when absent.
      const rawNote = String(
        (lost > 0
          ? (overallSummary || rubricGap || missedNote)
          : (overallSummary || anyNote || '')) || ''
      )
        .replace(/\*\*/g, '')
        .replace(/\s*\|\s*/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const maxFeedbackLen = allQuestionResults.length === 1 ? 260 : 110;
      const truncateCleanly = (text: string, limit: number) => {
        if (text.length <= limit) return text;
        const slice = text.slice(0, limit - 1);
        const lastSpace = slice.lastIndexOf(' ');
        return (lastSpace > limit * 0.6 ? slice.slice(0, lastSpace) : slice).trimEnd() + '…';
      };
      const feedback = truncateCleanly(rawNote, maxFeedbackLen);
      return {
        q: qNum,
        awarded,
        total,
        lost,
        ...(feedback ? { feedback } : {})
      };
    });

    // Build deterministic per-page score badges ($0 LLM cost) for Nano Banana filmstrip & filter pills
    const buildPageScores = () => SessionManagementService.buildPageScoresFromResults(allQuestionResults as any[]);

    // Build deterministic mark chips ($0 LLM cost) for compact 1-3 question Science/Maths Nano Banana cards
    const buildMarkChips = () => {
      const chips: Array<{ mark: string; status: 'tick' | 'cross' | 'partial'; label: string; q: string; pageIndex?: number }> = [];
      for (const qr of allQuestionResults as any[]) {
        const qNum = String(qr.questionNumber || '').replace(/^Q/i, '').trim();
        const anns = Array.isArray(qr.annotations) ? qr.annotations : [];
        for (const a of anns) {
          if (chips.length >= 6) break;
          if (!a || a.action === 'not_attempted' || a.isUnattempted) continue;
          const reasoning = String(a.reasoning || '').trim();
          const mark = String(a.text || '').trim();
          if (!reasoning && !mark) continue;
          const action = String(a.action || '').toLowerCase();
          const status: 'tick' | 'cross' | 'partial' =
            action === 'tick' || /^\+\d|^[BMAP][1-9]/.test(mark)
              ? 'tick'
              : action === 'partial'
                ? 'partial'
                : 'cross';
          chips.push({
            mark: mark || (status === 'tick' ? '+1' : status === 'partial' ? '½' : '0'),
            status,
            label: reasoning.length > 58 ? reasoning.slice(0, 55).trimEnd() + '…' : reasoning,
            q: qNum,
            ...(typeof a.pageIndex === 'number' && a.pageIndex >= 0 ? { pageIndex: a.pageIndex } : {})
          });
        }
        if (chips.length >= 6) break;
      }
      return chips;
    };

    const pageScores = buildPageScores();

    // Build 3-part coaching block if any standalone OR composite (subQuestionRubrics) rubric questions exist
    const buildQuestionCoaching = () => {
      const items: any[] = [];
      for (const qr of allQuestionResults as any[]) {
        const qContext = {
          questionText: String(qr.databaseQuestionText || qr.questionText || '').trim().slice(0, 1500),
          studentWork: String(qr.studentWork || '').trim().slice(0, 1500),
          subject: String(examInfo?.subject || '').trim()
        };
        if (qr.rubricEvaluation && qr.rubricEvaluation.coaching) {
          const r = qr.rubricEvaluation;
          const hasRewrite = Boolean(r.coaching?.upgradeRewrite?.originalQuote && r.coaching?.upgradeRewrite?.upgradedVersion);
          items.push({
            q: String(qr.questionNumber || '').replace(/^Q/i, '').trim(),
            rubricStamp: r.rubricStamp || `Level ${r.awardedLevel || 0} (${r.awardedMarks}/${r.maxMarks})`,
            awardedLevel: r.awardedLevel || 0,
            levelLabel: r.levelLabel || '',
            awardedMarks: Number(qr.score?.awardedMarks ?? r.awardedMarks ?? 0),
            maxMarks: Number(qr.score?.totalMarks ?? r.maxMarks ?? 0),
            aoBreakdown: Array.isArray(r.aoBreakdown) ? r.aoBreakdown : [],
            coaching: {
              rationale: r.coaching?.rationale || '',
              nextLevelGap: r.coaching?.nextLevelGap || '',
              upgradeRewrite: r.coaching?.upgradeRewrite || null
            },
            ...(!hasRewrite ? { coachingContext: qContext } : {})
          });
        }
        if (qr.subQuestionRubrics && typeof qr.subQuestionRubrics === 'object') {
          for (const [subKey, srRaw] of Object.entries(qr.subQuestionRubrics)) {
            const sr: any = srRaw;
            if (!sr || typeof sr !== 'object' || !sr.coaching) continue;
            const contentAwarded = Number(sr.awardedMarks || 0);
            const contentMax = Number(sr.maxMarks || 0);
            const spagAwarded = sr.spag ? Number(sr.spag.awardedMarks || 0) : 0;
            const spagMax = sr.spag ? Number(sr.spag.maxMarks || 0) : 0;
            const combinedAwarded = contentAwarded + spagAwarded;
            const combinedMax = contentMax + spagMax;
            const aoBreakdown = Array.isArray(sr.aoBreakdown) && sr.aoBreakdown.length > 0
              ? sr.aoBreakdown
              : [
                  {
                    ao: 'Content',
                    level: sr.awardedLevel || 0,
                    levelLabel: sr.levelLabel || '',
                    awardedMarks: contentAwarded,
                    maxMarks: contentMax
                  },
                  ...(spagMax > 0
                    ? [{
                        ao: 'SPaG',
                        level: spagAwarded,
                        levelLabel: sr.spag?.feedback || 'SPaG',
                        awardedMarks: spagAwarded,
                        maxMarks: spagMax
                      }]
                    : [])
                ];
            items.push({
              q: String(subKey).replace(/^Q/i, '').trim(),
              rubricStamp: sr.rubricStamp || (spagMax > 0
                ? `[${combinedAwarded}/${combinedMax} · L${sr.awardedLevel || 0} (${contentAwarded}/${contentMax}) + SPaG ${spagAwarded}/${spagMax}]`
                : `[${contentAwarded}/${contentMax} · Level ${sr.awardedLevel || 0}]`),
              awardedLevel: sr.awardedLevel || 0,
              levelLabel: sr.levelLabel || '',
              awardedMarks: combinedAwarded,
              maxMarks: combinedMax,
              aoBreakdown,
              coaching: {
                rationale: sr.coaching?.rationale || '',
                nextLevelGap: sr.coaching?.nextLevelGap || '',
                upgradeRewrite: sr.coaching?.upgradeRewrite || null
              },
              ...(!(sr.coaching?.upgradeRewrite?.originalQuote && sr.coaching?.upgradeRewrite?.upgradedVersion)
                ? { coachingContext: qContext }
                : {})
            });
          }
        }
      }
      return items;
    };

    const summaryPolicyProfile = extractDeterministicInstructionProfile(customText);
    const hasCustomResponseLanguage = Boolean(summaryPolicyProfile.responseLanguage);

    // ⚡ FAST DETERMINISTIC PATH FOR 1–3 SHORT QUESTIONS ($0.00 summary LLM cost):
    // Skips the 3–5s LLM summary call for small uploads (unless it's a large-mark full paper missing DB boundaries
    // or the user requested a non-English responseLanguage).
    const needsLlmBoundaryEstimate = !hasDbBoundaries && Boolean(examInfo) && !examInfo?.isModified && preTotalMarks >= 40;
    const isSmallDeterministicUpload =
      (allQuestionResults.length <= 2 || (allQuestionResults.length <= 3 && preTotalMarks < 25)) &&
      !needsLlmBoundaryEstimate &&
      !hasCustomResponseLanguage;
    if (isSmallDeterministicUpload) {
      const isFullScore = preTotalMarks > 0 && preAwardedMarks >= preTotalMarks;
      const markChips = buildMarkChips();
      const topReasoningSnippets = markChips
        .map(c => c.label.replace(/…$/, '').replace(/\.$/, '').trim())
        .filter(Boolean)
        .slice(0, 2);

      let headline = '';
      if (isFullScore) {
        if (allQuestionResults.length === 1 && questionBreakdown[0]?.feedback && !/^full marks/i.test(questionBreakdown[0].feedback)) {
          headline = `Full marks — ${questionBreakdown[0].feedback}`;
        } else if (topReasoningSnippets.length > 0) {
          headline = `Full marks — ${topReasoningSnippets.join('; ')}.`;
        } else {
          headline = allQuestionResults.length === 1
            ? 'Full marks achieved — all required working shown.'
            : 'Full marks achieved across all questions.';
        }
      } else if (allQuestionResults.length === 1) {
        headline = questionBreakdown[0]?.feedback || `Review the marked steps below to recover ${Math.max(0, preTotalMarks - preAwardedMarks)} ${preTotalMarks - preAwardedMarks === 1 ? 'mark' : 'marks'}.`;
      } else {
        headline = quickFullMarksCount > 0
          ? `${quickFullMarksCount} of ${allQuestionResults.length} at full marks — review the missed step below.`
          : 'Review the missed steps below to recover lost marks.';
      }

      const coaching = buildQuestionCoaching();
      const summaryPayload = {
        _type: 'AI_SUMMARY_V2',
        level: /a[- ]?level|9ma0|wma/i.test(`${examInfo?.examCode || ''} ${examInfo?.subject || ''}`) ? 'ALEVEL' : 'GCSE',
        headline,
        tooDenseWarning: hasTooDenseWarning,
        examInfo: examInfo || null,
        markingSource: resolvedMarkingSource,
        ...(appliedInstructions ? { appliedInstructions } : {}),
        questionBreakdown,
        pageScores,
        markChips: markChips.length > 0 ? markChips : undefined,
        score: {
          awardedMarks: preAwardedMarks,
          totalMarks: preTotalMarks,
          percentage: preOverallPct,
          questionsTotal: allQuestionResults.length,
          questionsFullMarks: quickFullMarksCount,
          questionsAttempted: quickAttemptedCount
        },
        grading: hasDbBoundaries ? {
          grade: grade || 'Partial Paper',
          predictedGrade: predictedGrade || 'N/A',
          boundaries: gradeBoundaries,
          boundariesSource: 'official' as const
        } : null,
        radar: [],
        mastered: [],
        focusNext: [],
        questionCoaching: coaching.length > 0 ? coaching : undefined,
        ...(handwritingAnalysis?.summary ? { handwriting: handwritingAnalysis.summary } : {}),
        ...(photoQuality && !photoQuality.isDigitalPdf ? { photoQuality } : {})
      };

      return JSON.stringify(summaryPayload);
    }

    const distilledData = allQuestionResults.map(qr => {
      const qNum = String(qr.questionNumber || 'Unknown');
      let topic = qr.databaseQuestionText || qr.questionText || 'Topic unknown';
      if (topic.length > 120) {
        topic = topic.substring(0, 117) + '...';
      }
      const awarded = qr.score?.awardedMarks ?? qr.marks ?? 0;
      const total = qr.score?.totalMarks ?? qr.totalMarks ?? 0;
      const rubric = (qr as any).rubricEvaluation;
      // Keep only compact level stamp in masterSummary input (skip duplicate coaching prose to trim input tokens)
      const rubricInfo = rubric
        ? ` [Level: ${rubric.rubricStamp || `L${rubric.awardedLevel || 0}`}]`
        : '';
      const feedback = qr.annotations
        ?.filter((a: any) => a.reasoning && a.reasoning.trim() !== '')
        .map((a: any) => `${a.text}: ${a.reasoning}`)
        .slice(0, 4)
        .join(', ') || 'No specific feedback';

      const anns = Array.isArray(qr.annotations) ? qr.annotations : [];
      const isUnattemptedQ =
        awarded === 0 &&
        (!qr.studentWork || String(qr.studentWork).trim() === '' || /^student'?s\s*work\s*:?\s*$/i.test(String(qr.studentWork).trim())) &&
        (anns.length === 0 || anns.every((a: any) => a.action === 'not_attempted' || a.isUnattempted === true));
      const attemptTag = isUnattemptedQ ? '[UNATTEMPTED]' : '[ATTEMPTED]';

      return `Q${qNum} ${attemptTag} (${topic}): Score ${awarded}/${total}.${rubricInfo} Key Points: ${feedback}`;
    }).join('\n');

    const requiredQuestionIds = allQuestionResults
      .map(qr => String(qr.questionNumber || '').replace(/^Q/i, '').trim())
      .filter(Boolean);

    let promptData = `DISTILLED QUESTION RESULTS:\n${distilledData}\n\n`;
    promptData += `REQUIRED QUESTION IDS TO MAP (${requiredQuestionIds.length} total — include EVERY ONE in "questionTopics", including full-mark and unattempted questions): ${requiredQuestionIds.join(', ')}\n\n`;
    promptData += `STUDENT SCORE: ${preAwardedMarks}/${preTotalMarks} (${preOverallPct}%)\n`;
    if (examInfo) {
      promptData += `EXAM INFO: ${examInfo.examBoard || ''} | ${examInfo.subject || ''} | ${examInfo.examCode || ''} | ${examInfo.examSeries || ''} | ${examInfo.tier || ''}\n`;
    }
    const trimmedCustomText = (customText || '').trim();
    const isGenericUploadPlaceholder =
      !trimmedCustomText ||
      /^Uploaded\s+(?:document|file|image|pdf)/i.test(trimmedCustomText) ||
      /^I have uploaded\s+\d+\s+file/i.test(trimmedCustomText);
    if (!isGenericUploadPlaceholder) {
      const safeRequest = trimmedCustomText.replace(/\s+/g, ' ').slice(0, 400);
      promptData += `STUDENT REQUEST / GOAL: "${safeRequest}"\n(Directly address this goal in your summary — e.g. if they mention upcoming mocks/exams or wanting to see weaknesses, prioritize their highest-impact mark-loss areas and urgent revision priorities.)\n`;
      if (summaryPolicyProfile.responseLanguage) {
        promptData += `RESPONSE LANGUAGE: Write ALL prose fields (headline, feedback, topic labels, mastered, focusNext) in ${summaryPolicyProfile.responseLanguage} (override default English wording).\n`;
      }
      if (summaryPolicyProfile.detailLevel) {
        promptData += `DETAIL LEVEL: ${summaryPolicyProfile.detailLevel}\n`;
      }
      if (summaryPolicyProfile.strictness) {
        promptData += `STRICTNESS: ${summaryPolicyProfile.strictness}\n`;
      }
      if (resolvedMarkingSource.type === 'general' && /\bmark(?:ing)?\s*scheme\b/i.test(safeRequest)) {
        promptData += `MARKING SCHEME NOTE: No official mark scheme was found in the database for this paper, so marking used standard exam-board marking scheme criteria. Briefly and transparently note this so the student knows.\n`;
      }
    }
    const canEstimateExamBoundaries = !hasDbBoundaries && Boolean(examInfo) && !examInfo?.isModified && preTotalMarks > 0;
    if (canEstimateExamBoundaries) {
      promptData += `DB_GRADE_BOUNDARIES: MISSING (Estimate realistic official raw-mark grade boundaries out of ${preTotalMarks} marks for this paper and populate "estimatedGrading.boundaries")\n`;
    }
    if (handwritingAnalysis && !handwritingAnalysis.summary.isTyped && handwritingAnalysis.summary.source !== 'vision_llm') {
      const { HandwritingQualityService } = await import('./marking/HandwritingQualityService.js');
      promptData += '\n' + HandwritingQualityService.formatForSummaryPrompt(handwritingAnalysis);
    } else {
      promptData += '\n';
    }

    try {
      const { ModelProvider } = await import('../utils/ModelProvider.js');
      const { getPrompt } = await import('../config/prompts.js');
      const {
        resolveSubjectProfile,
        mapAoToRadarAxis,
        isPaper2EnglishLanguage,
        ENGLISH_LANGUAGE_P1_RADAR_AXES,
        ENGLISH_LANGUAGE_P2_RADAR_AXES
      } = await import('../config/subjectProfiles.js');

      const hasRubricQuestions = allQuestionResults.some((qr: any) => Boolean(qr.rubricEvaluation));
      const subjectProfile = resolveSubjectProfile({
        subject: examInfo?.subject || (hasRubricQuestions ? 'English Language' : undefined),
        paperCode: examInfo?.examCode || examInfo?.paperCode,
        paperTitle: examInfo?.paperTitle
      });
      const isLoRSubject = subjectProfile.paradigm === 'LEVEL_OF_RESPONSE' || hasRubricQuestions;

      const systemPrompt = getPrompt('masterSummary.system');
      const userPrompt = getPrompt('masterSummary.user', promptData);

      const response = await ModelProvider.callText(systemPrompt, userPrompt, model as any, true, tracker, 'performanceSummary');
      const rawContent = (response.content || '').trim();

      let aiParsed: any = null;
      try {
        const jsonMatch = rawContent.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          aiParsed = JSON.parse(jsonMatch[0]);
        }
      } catch (e) {
        console.warn('[MASTER SUMMARY] Failed to parse structured JSON, falling back to raw text:', e);
      }

      // If AI didn't return structured JSON, return raw text for legacy fallback
      if (!aiParsed || (!aiParsed.questionTopics && !aiParsed.headline)) {
        return rawContent;
      }

      // Determine Radar Axes dynamically from SubjectProfile (for English LoR) or AI's paper-aware selection (for Maths)
      const isEnglishLanguage = subjectProfile.key === 'ENGLISH_LANGUAGE';
      const isEnglishP2 = isEnglishLanguage && (
        isPaper2EnglishLanguage({
          examCode: examInfo?.examCode,
          paperCode: examInfo?.paperCode,
          paperTitle: examInfo?.paperTitle,
          questions: allQuestionResults
        }) ||
        allQuestionResults.some((qr: any) => {
          const rubric = qr.rubricEvaluation;
          return rubric?.aoBreakdown?.some((a: any) => /AO3/i.test(String(a.ao || '')) || /comparison/i.test(String(a.radarAxis || '')));
        })
      );
      const englishRadarAxes = isEnglishP2 ? ENGLISH_LANGUAGE_P2_RADAR_AXES : ENGLISH_LANGUAGE_P1_RADAR_AXES;

      const isEnglishLit = subjectProfile.key === 'ENGLISH_LITERATURE';
      const isStrictEnglishLoR = isEnglishLanguage || isEnglishLit;
      const examCodeStr = String(examInfo?.examCode || examInfo?.paperCode || '');
      const examMetaText = `${examInfo?.subject || ''} ${examInfo?.tier || ''} ${examInfo?.paperTitle || ''} ${examCodeStr}`;
      const isASLevel = !isStrictEnglishLoR && (
        /\b(?:CIE\s+)?AS[\s-]?Level\b|\bIAS\b/i.test(examMetaText) && !/\bAS\s*(?:&|and|\/)\s*A[\s-]?Level\b/i.test(examMetaText) ||
        /(?:^|\b)(?:9700|9701|9702|9708|9618|9609)\s*[\/_-]\s*[123]\d\b/i.test(examCodeStr)
      );
      const isALevel = !isStrictEnglishLoR && (isASLevel || aiParsed.level === 'ALEVEL' || (examInfo?.examCode && /^9|^8MA|^735|^740|^H2|^H4/i.test(examInfo.examCode)));
      const defaultAxes = isStrictEnglishLoR
        ? (isEnglishLanguage ? englishRadarAxes : subjectProfile.radarAxes)
        : (subjectProfile.key !== 'MATHS' && subjectProfile.radarAxes?.length >= 4
            ? subjectProfile.radarAxes
            : (isALevel
                ? ['Algebra & Functions', 'Coordinate Geometry', 'Sequences & Series', 'Trigonometry', 'Exponentials & Logs', 'Differentiation', 'Integration', 'Proof & Vectors']
                : ['Number', 'Algebra', 'Ratio & Proportion', 'Geometry', 'Probability', 'Statistics']));

      const rawAiAxes = Array.isArray(aiParsed.radarAxes)
        ? aiParsed.radarAxes
            .map((a: any) => String(a || '').trim())
            .filter(Boolean)
            .filter((axis: string, idx: number, arr: string[]) => arr.findIndex(x => x.toLowerCase() === axis.toLowerCase()) === idx)
        : [];

      const axesList: string[] = isStrictEnglishLoR
        ? (isEnglishLanguage ? englishRadarAxes : subjectProfile.radarAxes)
        : (rawAiAxes.length >= 3
            ? rawAiAxes.slice(0, 7)
            : defaultAxes);

      // Map question numbers to scores and retain references for deterministic reconciliation
      const qScoreMap = new Map<string, { awarded: number; total: number }>();
      const qKeyLowerMap = new Map<string, string>();
      const qrByNum = new Map<string, any>();
      let fullMarksCount = 0;
      let attemptedCount = 0;

      allQuestionResults.forEach(qr => {
        const qNum = String(qr.questionNumber || '').replace(/^Q/i, '').trim();
        const awarded = Number(qr.score?.awardedMarks ?? (qr as any).studentScore?.awardedMarks ?? qr.marks ?? 0);
        const total = Number(qr.score?.totalMarks ?? (qr as any).studentScore?.totalMarks ?? qr.totalMarks ?? 0);
        qScoreMap.set(qNum, { awarded, total });
        qKeyLowerMap.set(qNum.toLowerCase(), qNum);
        qrByNum.set(qNum, qr);
        if (total > 0 && awarded >= total) fullMarksCount++;
        if (awarded > 0 || (qr.studentWork && String(qr.studentWork).trim().length > 0) || (qr.annotations && qr.annotations.length > 0)) {
          attemptedCount++;
        }
      });

      // Aggregate marks per Radar Axis
      const axisTotals = new Map<string, { awarded: number; total: number; count: number }>();
      axesList.forEach(axis => axisTotals.set(axis, { awarded: 0, total: 0, count: 0 }));

      // Refinement 3: For Level-of-Response / Dual-AO questions, populate radar axes directly from aoBreakdown sub-scores
      // ONLY for strict English LoR papers OR when the AO radar axis genuinely matches an axis in axesList.
      const questionsMappedViaAo = new Set<string>();
      if (isLoRSubject) {
        allQuestionResults.forEach((qr: any) => {
          const qNum = String(qr.questionNumber || '').replace(/^Q/i, '').trim();
          const rubric = qr.rubricEvaluation;
          if (rubric && Array.isArray(rubric.aoBreakdown) && rubric.aoBreakdown.length > 0) {
            const resolvedEntries: Array<{ targetAxis: string; awdM: number; maxM: number }> = [];
            let allMatched = true;
            for (const aoItem of rubric.aoBreakdown) {
              const maxM = Number(aoItem.maxMarks || 0);
              const awdM = Number(aoItem.awardedMarks || 0);
              if (maxM <= 0) continue;
              const directAxisMatch = aoItem.radarAxis
                ? resolveMatchingAxis(String(aoItem.radarAxis), axesList)
                : undefined;
              const candidateFromAo =
                (directAxisMatch && !(isEnglishP2 && qNum === '2' && directAxisMatch === 'AO1 Retrieval'))
                  ? directAxisMatch
                  : (isStrictEnglishLoR
                      ? mapAoToRadarAxis(String(aoItem.ao || ''), subjectProfile, qNum, String(aoItem.skill || ''), { radarAxes: axesList, isPaper2: isEnglishP2 })
                      : resolveMatchingAxis(String(aoItem.skill || aoItem.ao || ''), axesList));
              if (candidateFromAo && axesList.includes(candidateFromAo)) {
                resolvedEntries.push({ targetAxis: candidateFromAo, awdM, maxM });
              } else if (isStrictEnglishLoR) {
                resolvedEntries.push({ targetAxis: axesList[0], awdM, maxM });
              } else {
                allMatched = false;
              }
            }
            if (resolvedEntries.length > 0 && (isStrictEnglishLoR || allMatched)) {
              resolvedEntries.forEach(({ targetAxis, awdM, maxM }) => {
                const prev = axisTotals.get(targetAxis);
                if (prev) {
                  prev.awarded += awdM;
                  prev.total += maxM;
                  prev.count += 1;
                }
              });
              questionsMappedViaAo.add(qNum);
            }
          } else if (isStrictEnglishLoR && qNum === '1' && Number(qr.score?.totalMarks ?? (qr as any).studentScore?.totalMarks ?? qr.totalMarks ?? 0) === 4) {
            // Point-based Q1 Retrieval (AO1) on English Language paper
            const resolvedAxis = mapAoToRadarAxis('AO1', subjectProfile, qNum, 'Retrieval', { radarAxes: axesList, isPaper2: isEnglishP2 });
            const prev = axisTotals.get(resolvedAxis);
            if (prev) {
              prev.awarded += Number(qr.score?.awardedMarks ?? (qr as any).studentScore?.awardedMarks ?? qr.marks ?? 0);
              prev.total += Number(qr.score?.totalMarks ?? (qr as any).studentScore?.totalMarks ?? qr.totalMarks ?? 0);
              prev.count += 1;
              questionsMappedViaAo.add(qNum);
            }
          }
        });
      }

      const mappedQuestions = new Set<string>(questionsMappedViaAo);
      const topicMappings = Array.isArray(aiParsed.questionTopics) ? aiParsed.questionTopics : [];
      topicMappings.forEach((item: any) => {
        const rawQKey = String(item?.q || '').replace(/^Q/i, '').trim();
        if (!rawQKey) return;
        const baseQKey = rawQKey.replace(/[a-z]+$/i, '');
        const resolvedQKey = qScoreMap.has(rawQKey)
          ? rawQKey
          : (qKeyLowerMap.get(rawQKey.toLowerCase())
            ?? (baseQKey && qScoreMap.has(baseQKey) ? baseQKey : qKeyLowerMap.get(baseQKey.toLowerCase())));
        if (!resolvedQKey || mappedQuestions.has(resolvedQKey)) return;

        const matchedAxis = resolveMatchingAxis(String(item?.axis || ''), axesList);
        const qScore = qScoreMap.get(resolvedQKey);
        if (matchedAxis && qScore && qScore.total > 0) {
          const prev = axisTotals.get(matchedAxis)!;
          prev.awarded += qScore.awarded;
          prev.total += qScore.total;
          prev.count += 1;
          mappedQuestions.add(resolvedQKey);
        }
      });

      // Deterministic Reconciliation Pass: guarantee every question with marks > 0 is mapped to an axis
      let rescuedCount = 0;
      qScoreMap.forEach((qScore, qNum) => {
        if (qScore.total > 0 && !mappedQuestions.has(qNum)) {
          const fallbackAxis = classifyQuestionToAxisFallback(qrByNum.get(qNum), axesList, axisTotals);
          const prev = axisTotals.get(fallbackAxis);
          if (prev) {
            prev.awarded += qScore.awarded;
            prev.total += qScore.total;
            prev.count += 1;
            mappedQuestions.add(qNum);
            rescuedCount += 1;
          }
        }
      });

      const awardedMarks = studentScore?.awardedMarks ?? allQuestionResults.reduce((s, q) => s + Number(q.score?.awardedMarks ?? (q as any).studentScore?.awardedMarks ?? 0), 0);
      const totalMarks = studentScore?.totalMarks ?? allQuestionResults.reduce((s, q) => s + Number(q.score?.totalMarks ?? (q as any).studentScore?.totalMarks ?? 0), 0);
      const overallPct = totalMarks > 0 ? Math.round((awardedMarks / totalMarks) * 100) : 0;
      // Provisional baseline for unassessed topics (clamped 40-75% so radar polygon looks balanced on single/partial uploads)
      const provisionalPct = Math.min(75, Math.max(40, overallPct || 50));

      const rawRadarData = axesList.map(axis => {
        const stat = axisTotals.get(axis)!;
        const assessed = stat.total > 0;
        const scorePct = assessed ? Math.min(100, Math.max(0, Math.round((stat.awarded / stat.total) * 100))) : provisionalPct;
        return {
          axis,
          score: scorePct,
          awarded: stat.awarded,
          total: stat.total,
          assessed
        };
      });

      // Deterministic guard: On multi-topic / full-paper uploads where >= 3 axes are already assessed,
      // drop stray unassessed (0-question) axes so papers never show a false "Provisional" dent.
      const assessedAxesOnly = rawRadarData.filter(d => d.assessed);
      const radarData = (!isStrictEnglishLoR && assessedAxesOnly.length >= 3)
        ? assessedAxesOnly
        : rawRadarData;

      const mappedAwardedSum = radarData.filter(d => d.assessed).reduce((s, d) => s + d.awarded, 0);
      const mappedTotalSum = radarData.filter(d => d.assessed).reduce((s, d) => s + d.total, 0);
      if (rescuedCount > 0) {
        console.warn(`⚠️ [RADAR-SUMMARY] Reconciled ${rescuedCount} unmapped question(s) into topic axes (mapped ${mappedAwardedSum}/${mappedTotalSum} vs overall ${awardedMarks}/${totalMarks}).`);
      }
      console.log(
        `📊 [RADAR-SUMMARY] ${radarData.map(d => `${d.axis}: ${d.assessed ? `${d.awarded}/${d.total} (${d.score}%)` : `provisional (${d.score}%)`}`).join(' | ')} | Total mapped: ${mappedAwardedSum}/${mappedTotalSum} vs ${awardedMarks}/${totalMarks}`
      );

      let resolvedBoundaries: Record<string, number> | undefined =
        gradeBoundaries && typeof gradeBoundaries === 'object' && Object.keys(gradeBoundaries).length > 0
          ? gradeBoundaries
          : undefined;
      let resolvedGrade = grade;
      let resolvedPredictedGrade = predictedGrade;

      // 🎓 [LLM GRADE BOUNDARY FALLBACK]:
      // Only estimate grade boundaries for identified real exam papers (`examInfo` present and not modified)
      // when official boundaries are not in the database (e.g. Biology, Chemistry, Physics, History, Geography, or a new series).
      // Never synthesize grade boundaries for non-exam homework sheets, worksheets, or generic uploads.
      if (Boolean(examInfo) && !examInfo?.isModified && !resolvedBoundaries && totalMarks > 0) {
        const rawEst = aiParsed?.estimatedGrading?.boundaries;
        const sanitizedEst: Record<string, number> = {};
        if (rawEst && typeof rawEst === 'object') {
          for (const [k, v] of Object.entries(rawEst)) {
            const key = String(k).trim();
            if (isASLevel && key.toUpperCase() === 'A*') continue;
            const num = Math.round(Number(v));
            if (!isNaN(num) && num > 0 && num <= Math.max(totalMarks, 100)) {
              sanitizedEst[key] = num;
            }
          }
        }

        if (Object.keys(sanitizedEst).length >= 4) {
          resolvedBoundaries = sanitizedEst;
        } else {
          // Calibrated UK exam board fallback scale proportional to totalMarks
          const scale = (pct: number) => Math.max(1, Math.round((pct / 100) * totalMarks));
          const tierNorm = String(examInfo?.tier || '').toLowerCase();
          const boardNorm = String(examInfo?.examBoard || '').toLowerCase();
          const codeNorm = String(examInfo?.examCode || '').trim();
          // Cambridge IGCSE 0xxx syllabuses (0000–0899, e.g. 0580, 0625) use A*–G letter grades;
          // Cambridge 09xx (e.g. 0980), Edexcel International GCSE (4MA1), and OxfordAQA use 9–1.
          const isCambridgeLetterIGCSE =
            !isALevel &&
            (boardNorm.includes('cambridge') || boardNorm.includes('cie') || boardNorm.includes('caie')) &&
            /\b0[0-8]\d{2}\b/.test(codeNorm);

          if (isALevel) {
            resolvedBoundaries = isASLevel
              ? {
                'A': scale(64),
                'B': scale(53),
                'C': scale(42),
                'D': scale(32),
                'E': scale(22)
              }
              : {
                'A*': scale(76),
                'A': scale(64),
                'B': scale(53),
                'C': scale(42),
                'D': scale(32),
                'E': scale(22)
              };
          } else if (isCambridgeLetterIGCSE) {
            resolvedBoundaries = tierNorm.includes('core')
              ? {
                'C': scale(62),
                'D': scale(50),
                'E': scale(38),
                'F': scale(27),
                'G': scale(16)
              }
              : {
                'A*': scale(82),
                'A': scale(70),
                'B': scale(58),
                'C': scale(46),
                'D': scale(35),
                'E': scale(24)
              };
          } else if (tierNorm.includes('foundation')) {
            resolvedBoundaries = {
              '5': scale(67),
              '4': scale(55),
              '3': scale(41),
              '2': scale(27),
              '1': scale(13)
            };
          } else {
            resolvedBoundaries = {
              '9': scale(68),
              '8': scale(60),
              '7': scale(52),
              '6': scale(43),
              '5': scale(35),
              '4': scale(26),
              '3': scale(18)
            };
          }
        }

        const sortedEntries = Object.entries(resolvedBoundaries)
          .map(([g, m]) => ({ grade: g, mark: Number(m) }))
          .filter(e => !isNaN(e.mark))
          .sort((a, b) => b.mark - a.mark);
        const matched = sortedEntries.find(e => awardedMarks >= e.mark);
        resolvedGrade = matched ? matched.grade : 'U';
        resolvedPredictedGrade = resolvedGrade;
      }

      const hasBoundaries = Boolean(resolvedBoundaries && Object.keys(resolvedBoundaries).length > 0);

      // Refinement 4: Surface Coaching Block (with compact context for on-demand lite upgrade rewrite)
      const questionCoaching = buildQuestionCoaching();

      const parsedScope = parseMarkingScope(customText);
      let finalPredictedGrade = resolvedPredictedGrade && String(resolvedPredictedGrade).trim() !== '' ? String(resolvedPredictedGrade) : 'N/A';
      const isPartialUpload = hasBoundaries && resolvedBoundaries && totalMarks > 0 && (() => {
        const maxB = Math.max(...Object.values(resolvedBoundaries).map((v: any) => Number(v) || 0));
        const fullPaperMax = maxB > 100 ? 160 : (maxB > 45 ? 80 : 100);
        return (
          (maxB > 0 && totalMarks < maxB * 0.65) ||
          (Boolean(parsedScope) && totalMarks < fullPaperMax)
        );
      })();

      if (isPartialUpload && resolvedBoundaries) {
        const maxBoundaryMark = Math.max(...Object.values(resolvedBoundaries).map((v: any) => Number(v) || 0));
        const boundariesAlreadyScaledToUpload = totalMarks > 0 && maxBoundaryMark <= totalMarks;
        const fullPaperMax = maxBoundaryMark > 100 ? 160 : (maxBoundaryMark > 45 ? 80 : 100);
        if (finalPredictedGrade === 'N/A' || finalPredictedGrade === 'U') {
          const comparableMark = boundariesAlreadyScaledToUpload
            ? awardedMarks
            : Math.round((overallPct / 100) * fullPaperMax);
          const sorted = Object.entries(resolvedBoundaries)
            .map(([g, m]) => ({ grade: g, mark: Number(m) }))
            .sort((a, b) => b.mark - a.mark);
          const match = sorted.find(b => comparableMark >= b.mark);
          finalPredictedGrade = match ? `~Grade ${match.grade}` : 'N/A';
        } else if (!finalPredictedGrade.startsWith('~')) {
          finalPredictedGrade = `~Grade ${finalPredictedGrade.replace(/^Grade\s+/i, '').trim()}`;
        }
      }

      const finalGrade = isPartialUpload
        ? 'Partial Paper'
        : (resolvedGrade && String(resolvedGrade).trim() !== '' && String(resolvedGrade).trim() !== 'N/A'
          ? String(resolvedGrade)
          : (hasBoundaries ? 'U' : 'N/A'));

      const unattemptedQSet = new Set<string>();
      for (const qr of allQuestionResults as any[]) {
        const qk = String(qr.questionNumber || '').replace(/^Q/i, '').trim();
        const aw = Number(qr.score?.awardedMarks ?? qr.marks ?? 0);
        const anns = Array.isArray(qr.annotations) ? qr.annotations : [];
        const blankWork = !qr.studentWork || String(qr.studentWork).trim() === '' || /^student'?s\s*work\s*:?\s*$/i.test(String(qr.studentWork).trim());
        if (qk && aw === 0 && blankWork && (anns.length === 0 || anns.every((a: any) => a.action === 'not_attempted' || a.isUnattempted === true))) {
          unattemptedQSet.add(qk);
        }
      }

      const isFullPaperScore = totalMarks > 0 && awardedMarks >= totalMarks;
      const enrichedFocusNext = isFullPaperScore
        ? []
        : (Array.isArray(aiParsed.focusNext) ? aiParsed.focusNext : [])
            .map((item: any) => {
              const qKey = item?.q ? String(item.q).replace(/^Q/i, '').trim() : '';
              const qScore = qKey ? qScoreMap.get(qKey) : undefined;
              const marksLost = qScore ? Math.max(0, qScore.total - qScore.awarded) : undefined;
              const isAttempted = qKey ? !unattemptedQSet.has(qKey) : true;
              return {
                ...item,
                ...(marksLost && marksLost > 0 ? { marksLost } : {}),
                _isAttempted: isAttempted
              };
            })
            .filter((item: any) => item.marksLost === undefined || item.marksLost > 0)
            .sort((a: any, b: any) => {
              if (a._isAttempted !== b._isAttempted) return a._isAttempted ? -1 : 1;
              return (b.marksLost || 0) - (a.marksLost || 0);
            })
            .map(({ _isAttempted, ...rest }: any) => rest)
            .slice(0, 3);

      // Merge deterministic Option-2 handwriting rating with LLM-refined tip & confirmed issues
      // (strictly grounding ocrText/intendedText to deterministic OCR pairs to prevent LLM hallucinations)
      const resolvedHandwriting = handwritingAnalysis?.summary
        ? (await import('./marking/HandwritingQualityService.js')).HandwritingQualityService.mergeSummaryHandwritingFeedback(
            handwritingAnalysis.summary,
            aiParsed.handwritingTip,
            aiParsed.handwritingIssues
          )
        : undefined;

      const summaryPayload = {
        _type: 'AI_SUMMARY_V2',
        level: isALevel ? 'ALEVEL' : 'GCSE',
        subjectKey: subjectProfile.key,
        headline: aiParsed.headline || '',
        tooDenseWarning: hasTooDenseWarning,
        examInfo: examInfo || null,
        markingSource: resolvedMarkingSource,
        ...(appliedInstructions ? { appliedInstructions } : {}),
        questionBreakdown,
        pageScores,
        score: {
          awardedMarks,
          totalMarks,
          percentage: overallPct,
          questionsTotal: allQuestionResults.length,
          questionsFullMarks: fullMarksCount,
          questionsAttempted: attemptedCount
        },
        grading: hasBoundaries ? {
          grade: finalGrade,
          predictedGrade: finalPredictedGrade,
          boundaries: resolvedBoundaries,
          boundariesSource: hasDbBoundaries ? 'official' : 'estimated'
        } : null,
        radar: radarData,
        mastered: Array.isArray(aiParsed.mastered) ? aiParsed.mastered.slice(0, 3) : [],
        focusNext: enrichedFocusNext,
        questionCoaching: questionCoaching.length > 0 ? questionCoaching : undefined,
        ...(resolvedHandwriting ? { handwriting: resolvedHandwriting } : {}),
        ...(photoQuality && !photoQuality.isDigitalPdf ? { photoQuality } : {})
      };

      return JSON.stringify(summaryPayload);
    } catch (error) {
      console.error('[MASTER SUMMARY] Error generating summary:', error);
      return undefined;
    }
  }

  /**
   * Builds deterministic per-page score badges ($0 LLM cost) for the Nano Banana filmstrip & filter pills.
   * Reads `sourceImageIndices` (the canonical QuestionResult property) as well as legacy `sourcePages`,
   * and delegates multi-page sub-question splitting to `calculateQuestionFirstPageScores`.
   */
  public static buildPageScoresFromResults(
    allQuestionResults: any[]
  ): Array<{ pageIndex: number; awarded: number; max: number; lost: number; questions: string[] }> {
    if (!Array.isArray(allQuestionResults) || allQuestionResults.length === 0) return [];

    const normalizedResults = allQuestionResults.map((qr: any) => {
      const sourceImageIndices =
        Array.isArray(qr?.sourceImageIndices) && qr.sourceImageIndices.length > 0
          ? qr.sourceImageIndices.filter((p: any) => typeof p === 'number' && p >= 0)
          : Array.isArray(qr?.sourcePages) && qr.sourcePages.length > 0
            ? qr.sourcePages.filter((p: any) => typeof p === 'number' && p >= 0)
            : [];
      return {
        ...qr,
        sourceImageIndices: sourceImageIndices.length > 0 ? sourceImageIndices : qr?.sourceImageIndices,
      };
    });

    const pageToScores = calculateQuestionFirstPageScores(normalizedResults as any[], null);
    const pageQuestionsMap = new Map<number, string[]>();

    const addQuestionToPage = (pageIdx: number, qNum: string) => {
      if (!qNum || typeof pageIdx !== 'number' || pageIdx < 0) return;
      const list = pageQuestionsMap.get(pageIdx) || [];
      if (!list.includes(qNum)) list.push(qNum);
      pageQuestionsMap.set(pageIdx, list);
    };

    for (const qr of normalizedResults) {
      const qNum = String(qr.questionNumber || '').replace(/^Q/i, '').trim();
      if (!qNum) continue;
      const anns = Array.isArray(qr.annotations) ? qr.annotations : [];
      const annPages = anns
        .map((a: any) => (typeof a?.pageIndex === 'number' && a.pageIndex >= 0 ? a.pageIndex : null))
        .filter((p: number | null): p is number => p !== null);

      if (annPages.length > 0) {
        new Set<number>(annPages).forEach((p) => addQuestionToPage(p, qNum));
      } else {
        const fallbackPage =
          (Array.isArray(qr.sourceImageIndices) && qr.sourceImageIndices[0] >= 0 ? qr.sourceImageIndices[0] : undefined) ??
          (typeof qr.pageIndex === 'number' && qr.pageIndex >= 0 ? qr.pageIndex : 0);
        addQuestionToPage(fallbackPage, qNum);
      }
    }

    const result: Array<{ pageIndex: number; awarded: number; max: number; lost: number; questions: string[] }> = [];
    for (const [pageIndex, entries] of pageToScores.entries()) {
      const entry = entries[0];
      if (!entry) continue;
      const awarded = Number(entry.awarded || 0);
      const max = Number(entry.total || 0);
      const lost = Math.max(0, max - awarded);
      result.push({
        pageIndex,
        awarded,
        max,
        lost,
        questions: pageQuestionsMap.get(pageIndex) || []
      });
    }

    return result.sort((a, b) => a.pageIndex - b.pageIndex);
  }
}
