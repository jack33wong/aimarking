/**
 * Question Detection Service
 * Matches extracted question text with exam papers in the database
 * Refactored for:
 * 1. Question-Level Detection (Block Matching)
 * 2. Performance (Singleton Caching)
 * 3. Robustness (Containment Logic for Context Matches)
 */

import { getFirestore } from '../../config/firebase.js';
import {
  normalizeTextForComparison,
  normalizeSubQuestionPart,
  generateGenericTitleFromText,
  stripLatexAndMathForTitle,
  sanitizePaperCodeForTitle,
  getBaseQuestionNumber
} from '../../utils/TextNormalizationUtils.js';
import { getShortSubjectName, getShortExamBoard } from './MarkingHelpers.js';
import * as stringSimilarity from 'string-similarity';
import { isPaperAllowedBySubjectGate, type GateableSubjectKey } from '../../config/subjectProfiles.js';
import { areExamSeriesEquivalent, canonicalizeExamSeries, hasExplicitSittingPeriod, normalizeFullPaperCode } from '../../domain/curriculum/index.js';

import { SimilarityService } from './SimilarityService.js';
import { StemInvertedIndex } from './catalog/StemInvertedIndex.js';

/**
 * Extract normalized exam year + sitting/period from a series/hint string.
 * Supports all 12 calendar months, standard exam seasons, specimen papers,
 * and numbered sittings (e.g. "Series 1 2024", "Term 2 2025", "April 2024", "May/June 2023", "Oct/Nov 2022").
 */
export function extractExamSeriesHint(text: string): { year: string | null; season: string | null } {
  const lower = (text || '').toLowerCase();
  let year: string | null = null;
  const fullYearMatch = lower.match(/\b((?:19|20)\d{2})\b/);
  if (fullYearMatch) {
    year = fullYearMatch[1];
  } else {
    const shortYearMatch = lower.match(
      /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|summer|winter|autumn|spring)[-/\s]*(\d{2})\b/
    );
    if (shortYearMatch) {
      year = `20${shortYearMatch[1]}`;
    }
  }

  let season: string | null = null;
  if (/\bspecimen|sample\b/.test(lower)) season = 'specimen';
  else if (/\boct(?:ober)?\s*[/&-]\s*nov(?:ember)?\b/.test(lower)) season = 'oct_nov';
  else if (/\b(?:june?|may|summer)\b/.test(lower)) season = 'summer';
  else if (/\boct(?:ober)?\b/.test(lower)) season = 'october';
  else if (/\bnov(?:ember)?\b/.test(lower)) season = 'november';
  else if (/\bjan(?:uary)?\b/.test(lower)) season = 'january';
  else if (/\b(?:feb(?:ruary)?|mar(?:ch)?)\b/.test(lower)) season = 'march';
  else if (/\bapr(?:il)?\b/.test(lower)) season = 'april';
  else if (/\bjul(?:y)?\b/.test(lower)) season = 'july';
  else if (/\baug(?:ust)?\b/.test(lower)) season = 'august';
  else if (/\bsep(?:t|tember)?\b/.test(lower)) season = 'september';
  else if (/\bdec(?:ember)?\b/.test(lower)) season = 'december';
  else if (/\bautumn\b/.test(lower)) season = 'oct_nov';
  else if (/\bwinter\b/.test(lower)) season = 'january';
  else if (/\bspring\b/.test(lower)) season = 'spring';
  else {
    const numberedSitting = lower.match(/\b(series|term|session|semester)\s*([0-9a-z]+)\b/);
    if (numberedSitting) {
      season = `${numberedSitting[1]}_${numberedSitting[2]}`;
    }
  }

  return { year, season };
}

const COVID_2020_UK_BOARD_REGEX =
  /^(?:pearson(?:\s+edexcel)?|edexcel|oxford\s*aqa|aqa|ocr|wjec(?:\s+eduqas)?|eduqas|ccea)\b/i;

/**
 * Returns true for the 2020 COVID-19 rescheduled UK exam sitting where May/June 2020 printed
 * question papers were reused verbatim for the October/November 2020 autumn exam series.
 * Strictly limited to year 2020 and affected UK boards (excludes Cambridge CIE, IB, AP, SQA, etc.).
 */
export function isCovid2020RescheduledSeriesMatch(
  seriesA?: string | null,
  seriesB?: string | null,
  board?: string | null
): boolean {
  if (!seriesA || !seriesB || !board) return false;
  if (!COVID_2020_UK_BOARD_REGEX.test(String(board).trim())) return false;
  const a = extractExamSeriesHint(seriesA);
  const b = extractExamSeriesHint(seriesB);
  if (a.year !== '2020' || b.year !== '2020') return false;
  if (!a.season || !b.season) return false;
  const autumnSeasons = new Set(['october', 'november', 'oct_nov']);
  return (
    (a.season === 'summer' && autumnSeasons.has(b.season)) ||
    (b.season === 'summer' && autumnSeasons.has(a.season))
  );
}

/**
 * Returns true if two exam series strings explicitly conflict on year OR season
 * (e.g. "October 2024" vs "January 2024" -> true; "October 2024" vs "Oct/Nov 2024" -> false).
 * Missing/unspecified year or season on either side never counts as a conflict.
 * Optionally accepts `board` to allow the 2020 COVID May/June ↔ October/November UK sitting reuse.
 */
export function hasSeriesConflict(
  hintSeriesText?: string | null,
  dbSeriesText?: string | null,
  board?: string | null
): boolean {
  if (!hintSeriesText || !dbSeriesText) return false;
  const a = extractExamSeriesHint(hintSeriesText);
  const b = extractExamSeriesHint(dbSeriesText);
  if (a.year && b.year && a.year !== b.year) return true;
  if (a.season && b.season && a.season !== b.season) {
    const pair = new Set([a.season, b.season]);
    // Cambridge "Oct/Nov" is compatible with either "October" or "November",
    // and "October YYYY" / "November YYYY" map to the same autumn sitting.
    if (
      (pair.has('oct_nov') && (pair.has('october') || pair.has('november'))) ||
      (pair.has('october') && pair.has('november'))
    ) {
      return false;
    }
    if (isCovid2020RescheduledSeriesMatch(hintSeriesText, dbSeriesText, board)) {
      return false;
    }
    return true;
  }
  return false;
}

// --- Type Definitions ---
export interface ExamPaperMatch {
  board: string;
  qualification: string;
  paperCode: string;
  examSeries: string;
  tier?: string;
  subject?: string;
  questionNumber?: string;
  subQuestionNumber?: string;
  marks?: number;
  parentQuestionMarks?: number;
  confidence?: number;
  paperTitle?: string;
  examPaper?: any;
  markingScheme?: MarkingSchemeMatch;
  databaseQuestionText?: string;
  subQuestionMaxScores?: { [key: string]: number };
  subQuestionTexts?: { [key: string]: string };
  isRescued?: boolean;
  isGeneric?: boolean;
  /** Raw text similarity (0..1) of the winning candidate, used by consensus guards. */
  textSimilarity?: number;
}

export interface MarkingSchemeMatch {
  id: string;
  examDetails: {
    board: string;
    qualification: string;
    paperCode: string;
    tier: string;
    paper: string;
    date: string;
    exam_series?: string;
    subject?: string;
  };
  questionMarks?: any;
  allQuestions?: any; // NEW: Full paper context for prefix lookup
  totalQuestions: number;
  totalMarks: number;
  confidence?: number;
  generalMarkingGuidance?: any;
  subQuestionMaxScores?: { [key: string]: number };
}

export interface QuestionDetectionResult {
  found: boolean;
  isModifiedQuestion?: boolean;
  match?: ExamPaperMatch;
  message?: string;
  markingScheme?: string;
  questionText?: string;
  hintMetadata?: {
    hintUsed: string;
    matchedPapersCount: number;
    matchedPaperTitle?: string;
    thresholdRelaxed: boolean;
    deepSearchActive?: boolean;
    poolSize?: number;
    isWeakMatch?: boolean;
    auditTrail?: Array<{
      rank: number;
      candidateId: string;
      score: number;
      scoreBreakdown: string;
      reason?: string;
    }>;
  };
}

interface MatchCandidate {
  paper: any;
  questionData: any;
  questionNumber: string;
  subQuestionNumber: string;
  databaseText: string;
  score: number;
  scoreDetails: {
    text: number;
    numeric: number;
    structure: number;
    semanticCheck: boolean;
  };
}

// --- Utilities ---
export function extractExamMetadata(match: ExamPaperMatch | null | undefined) {
  if (!match) return { examBoard: '', examCode: '', paperTitle: '', subject: '', tier: '', examSeries: '', questionNumber: '', subQuestionNumber: '', marks: undefined };
  return {
    examBoard: match.board || '',
    examCode: match.paperCode || '',
    paperTitle: match.qualification || '',
    subject: match.subject || '',
    tier: match.tier || '',
    examSeries: match.examSeries || '',
    questionNumber: match.questionNumber || '',
    subQuestionNumber: match.subQuestionNumber || '',
    marks: match.marks
  };
}

// --- Main Service ---
export class QuestionDetectionService {
  private static instance: QuestionDetectionService;
  private db: any;

  // Singleton Cache for Exam Papers & Marking Schemes
  private static cachedPapers: any[] | null = null;
  private static lastCacheTime: number = 0;
  private static papersFetchPromise: Promise<any[]> | null = null;
  private static cachedSchemes: any[] | null = null;
  private static lastSchemesCacheTime: number = 0;
  private static schemesFetchPromise: Promise<any[]> | null = null;
  private static cachedExaminerReports: any[] | null = null;
  private static lastExaminerReportsCacheTime: number = 0;
  private static stemIndex = new StemInvertedIndex();
  private static examinerReportsFetchPromise: Promise<any[]> | null = null;
  private static readonly CACHE_TTL = 1000 * 60 * 60; // 1 Hour

  private constructor() {
    this.db = getFirestore();
  }

  public static getInstance(): QuestionDetectionService {
    if (!QuestionDetectionService.instance) {
      QuestionDetectionService.instance = new QuestionDetectionService();
    }
    return QuestionDetectionService.instance;
  }

  public static invalidateSchemesCache(): void {
    QuestionDetectionService.cachedSchemes = null;
    QuestionDetectionService.lastSchemesCacheTime = 0;
  }

  public static invalidatePapersCache(): void {
    QuestionDetectionService.cachedPapers = null;
    QuestionDetectionService.lastCacheTime = 0;
    QuestionDetectionService.stemIndex.clear();
  }

  public static invalidateExaminerReportsCache(): void {
    QuestionDetectionService.cachedExaminerReports = null;
    QuestionDetectionService.lastExaminerReportsCacheTime = 0;
    QuestionDetectionService.examinerReportsFetchPromise = null;
  }

  public async getMarkingSchemesList(): Promise<any[]> {
    return this.getAllMarkingSchemes();
  }

  public async getExamPapersList(): Promise<any[]> {
    return this.getAllExamPapers();
  }

  public async getExaminerReportsList(): Promise<any[]> {
    return this.getAllExaminerReports();
  }

  public async detectQuestion(
    extractedQuestionText: string,
    questionNumberHint?: string | null,
    examPaperHint?: string | null,
    detectionOptions?: {
      allowCroppedQ1Exemption?: boolean;
      subjectGateKey?: GateableSubjectKey | null;
      strictProbeBeforeRescue?: boolean;
      excludedPaperIds?: string[] | Set<string>;
      requiredSeriesHint?: string | null;
    }
  ): Promise<QuestionDetectionResult> {
    try {
      console.log('🚨 [HINT CHECK] Received Hint:', examPaperHint);
      // 1. Input Sanitization
      // console.log(`[DEBUG_INPUT_CAPTURE] detectQuestion Input for ${questionNumberHint}:`, extractedQuestionText);
      const cleanText = (extractedQuestionText || '').trim();
      const cleanQHint = this.sanitizeQuestionHint(questionNumberHint);
      const cleanPaperHint = (examPaperHint || '').trim();

      if (/general\s+rubric|no\s+official\s+marking\s+scheme|generic\s+mode/i.test(cleanPaperHint)) {
        return { found: false, message: 'Generic Rubric Mode active — skipping DB paper lookup' };
      }

      if (cleanText.length === 0 && !cleanQHint) {
        return { found: false, message: 'No question text provided' };
      }

      // 2. Paper Retrieval & Filtering (Cached)
      // 🛡️ [SUBJECT GATE]: When upstream page votes confidently identify the subject, exclude DB papers
      // of a different subject (e.g. never match a Maths upload against an English Language paper).
      // Papers whose subject cannot be determined are kept.
      const subjectGateKey = detectionOptions?.subjectGateKey || null;
      const excludedPaperIdSet = detectionOptions?.excludedPaperIds
        ? new Set(
            Array.from(detectionOptions.excludedPaperIds)
              .map(id => String(id || '').trim().toLowerCase())
              .filter(Boolean)
          )
        : null;
      const requiredSeriesHint = (detectionOptions?.requiredSeriesHint || '').trim() || null;
      const unfilteredPapers = await this.getAllExamPapers();
      let allExamPapers = subjectGateKey
        ? unfilteredPapers.filter(p => isPaperAllowedBySubjectGate(p?.metadata, subjectGateKey))
        : unfilteredPapers;
      if (excludedPaperIdSet && excludedPaperIdSet.size > 0) {
        allExamPapers = allExamPapers.filter(p => {
          const pId = String(p?.id || '').trim().toLowerCase();
          const pMeta = p?.metadata || {};
          const compositeKey = `${pMeta.exam_board || ''}|${pMeta.exam_code || pMeta.code || ''}|${pMeta.exam_series || pMeta.series || ''}`.trim().toLowerCase();
          return !excludedPaperIdSet.has(pId) && !excludedPaperIdSet.has(compositeKey);
        });
      }
      if (requiredSeriesHint) {
        allExamPapers = allExamPapers.filter(p => {
          const dbSeries = String(p?.metadata?.exam_series || p?.metadata?.series || p?.exam_series || '');
          const dbBoard = String(p?.metadata?.exam_board || p?.metadata?.board || '');
          return !hasSeriesConflict(requiredSeriesHint, dbSeries, dbBoard);
        });
      }
      const primaryPapers = cleanPaperHint
        ? this.filterPapersByHint(allExamPapers, cleanPaperHint)
        : [];

      const hintSeries = cleanPaperHint ? this.extractSeriesHint(cleanPaperHint) : { year: null, season: null };
      if (cleanPaperHint && hintSeries.year && primaryPapers.length === 0) {
        return {
          found: false,
          message: `No exam paper found for specified series/year (${hintSeries.year})`,
          hintMetadata: {
            hintUsed: cleanPaperHint,
            matchedPapersCount: 0,
            thresholdRelaxed: false,
            deepSearchActive: false,
            poolSize: 0,
            auditTrail: []
          }
        };
      }

      const isNarrowSearch = primaryPapers.length > 0;
      const rawSearchPool = isNarrowSearch ? primaryPapers : allExamPapers;
      const searchPool = (!isNarrowSearch && rawSearchPool.length > 30 && cleanText.length >= 20)
        ? QuestionDetectionService.stemIndex.filterGlobalPool(rawSearchPool, unfilteredPapers, cleanText, 30)
        : rawSearchPool;

      const isRescueMode = isNarrowSearch && primaryPapers.length <= 2 && !detectionOptions?.strictProbeBeforeRescue;
      const allowCroppedQ1Exemption = detectionOptions?.allowCroppedQ1Exemption ?? true;

      // ⚡ [BLANK-QUESTION DIRECT DB LOOKUP]:
      // When rescuing an unattempted blank question stub (e.g. Q22, Q23, Q24 from Map Pass with empty text)
      // against an already-identified dominant DB paper, match directly by exact question number.
      if (isRescueMode && cleanText.length === 0 && cleanQHint && primaryPapers.length >= 1) {
        const targetBase = cleanQHint.match(/^\d+/)?.[0]?.replace(/^0+(?=\d)/, '');
        if (targetBase) {
          for (const paper of primaryPapers) {
            const questions = paper.questions || {};
            const questionIterator = Array.isArray(questions)
              ? questions.map((q: any) => ({ num: String(q.question_number || q.number || ''), data: q }))
              : Object.entries(questions).map(([k, v]) => ({ num: String((v as any)?.question_number || k), data: v }));
            const directHit = questionIterator.find(({ num }) => {
              const dbBase = num.match(/^\d+/)?.[0]?.replace(/^0+(?=\d)/, '');
              return dbBase === targetBase;
            });
            if (directHit) {
              const parentText = (directHit.data.question_text || directHit.data.text || directHit.data.question || '').trim();
              const directCandidate: MatchCandidate = {
                paper,
                questionData: directHit.data,
                questionNumber: directHit.num,
                subQuestionNumber: '',
                databaseText: parentText,
                score: 0.95,
                scoreDetails: { text: 0, numeric: 0, structure: 1.0, semanticCheck: true }
              };
              const matchResult = this.constructMatchResult(directCandidate, true);
              // Direct number lookup (blank stub) has no text evidence; don't expose a misleading 0 text score.
              delete matchResult.textSimilarity;
              const markingScheme = await this.findCorrespondingMarkingScheme(matchResult);
              if (markingScheme) {
                matchResult.markingScheme = markingScheme;
                if (markingScheme.subQuestionMaxScores) {
                  matchResult.subQuestionMaxScores = {
                    ...(matchResult.subQuestionMaxScores || {}),
                    ...markingScheme.subQuestionMaxScores
                  };
                }
                if (!matchResult.subject && markingScheme.examDetails?.subject) {
                  matchResult.subject = markingScheme.examDetails.subject;
                }
              }
              return {
                found: true,
                match: matchResult,
                message: `Direct rescue match for unattempted ${matchResult.paperCode} Q${matchResult.questionNumber}`,
                hintMetadata: {
                  hintUsed: cleanPaperHint,
                  matchedPapersCount: primaryPapers.length,
                  matchedPaperTitle: `${paper.metadata.exam_board} - ${paper.metadata.exam_code}`,
                  thresholdRelaxed: false,
                  deepSearchActive: false,
                  poolSize: questionIterator.length,
                  auditTrail: []
                }
              };
            }
          }
        }
      }

      // 3. Metadata Setup
      const currentPoolSize = searchPool.reduce((sum, paper) => {
        const questions = paper.questions || {};
        return sum + (Array.isArray(questions) ? questions.length : Object.keys(questions).length);
      }, 0);



      const hintMetadata: QuestionDetectionResult['hintMetadata'] = {
        hintUsed: isNarrowSearch ? cleanPaperHint : 'Global Search',
        matchedPapersCount: searchPool.length,
        matchedPaperTitle: (isNarrowSearch && searchPool.length === 1)
          ? `${searchPool[0].metadata.exam_board} - ${searchPool[0].metadata.exam_code}`
          : undefined,
        thresholdRelaxed: false,
        deepSearchActive: !isNarrowSearch,
        poolSize: currentPoolSize,
        auditTrail: []
      };

      if (searchPool.length === 0) {
        return { found: false, message: 'No exam papers found in database', hintMetadata };
      }

      // ⚡ [EMPTY-TEXT FAST-SKIP]: Without text, textScore is always 0 (< minimumTextScore 0.25),
      // so scanning all papers in Global Search can never produce a match.
      // (Blank stubs on a known dominant paper are already handled by the isRescueMode direct lookup above.)
      if (cleanText.length === 0 && !isRescueMode) {
        return {
          found: false,
          message: 'No question text provided (skipped global search)',
          hintMetadata
        };
      }

      const evaluatePool = (pool: any[], narrow: boolean, rescue: boolean) => {
        let poolCandidates: MatchCandidate[] = [];
        for (const paper of pool) {
          poolCandidates = poolCandidates.concat(
            this.findCandidatesInPaper(cleanText, paper, cleanQHint, rescue, allowCroppedQ1Exemption)
          );
        }
        poolCandidates.sort((a, b) => b.score - a.score);

        let acceptedWinner: MatchCandidate | null = null;
        let isRelativeWinner = false;
        let isLikelyModifiedQuestion = false;
        const strictThreshold = 0.80;
        const rescueThreshold = 0.35;
        const minimumTextScore = rescue ? 0.15 : 0.25;

        if (poolCandidates.length > 0) {
          const winner = poolCandidates[0];
          const runnerUp = poolCandidates.length > 1 ? poolCandidates[1] : null;
          isRelativeWinner = winner.score >= 0.65 && (!runnerUp || (winner.score - runnerUp.score > 0.15));

          let shouldAccept = false;
          if (rescue) {
            shouldAccept = winner.score >= rescueThreshold;
          } else if (!narrow && isRelativeWinner && winner.score < strictThreshold) {
            // In Global Search without a paper hint, require strong non-boilerplate text similarity (>= 0.62)
            // so different-series papers sharing generic MCQ/command-word stems cannot false-match as relative winners.
            shouldAccept = winner.scoreDetails.text >= 0.62;
          } else {
            shouldAccept = (winner.score >= strictThreshold) || isRelativeWinner;
          }

          isLikelyModifiedQuestion = rescue && cleanText.length >= 100 && winner.scoreDetails.text < 0.50;
          if (shouldAccept && winner.scoreDetails.text >= minimumTextScore && !isLikelyModifiedQuestion) {
            acceptedWinner = winner;
          }
        }

        return {
          candidates: poolCandidates,
          acceptedWinner,
          isRelativeWinner,
          isLikelyModifiedQuestion,
          usedRescue: rescue
        };
      };

      // 4-6. Candidate Scoring, Ranking, and Selection (with Global Search fallback if narrow hint search misses)
      let evalResult = evaluatePool(searchPool, isNarrowSearch, isRescueMode);

      if (!evalResult.acceptedWinner && isNarrowSearch && allExamPapers.length > searchPool.length) {
        const globalEval = evaluatePool(allExamPapers, false, false);
        if (globalEval.acceptedWinner) {
          console.log(
            `🌐 [DETECTION FALLBACK] Narrow hint "${cleanPaperHint}" missed; global search matched ` +
            `${globalEval.acceptedWinner.paper.metadata.exam_code} Q${globalEval.acceptedWinner.questionNumber} ` +
            `(score=${globalEval.acceptedWinner.score.toFixed(3)})`
          );
          evalResult = globalEval;
          hintMetadata.deepSearchActive = true;
          hintMetadata.matchedPapersCount = allExamPapers.length;
        }
      }

      const candidates = evalResult.candidates;
      hintMetadata.auditTrail = candidates.slice(0, 5).map((c, idx) => ({
        rank: idx + 1,
        candidateId: `${c.paper.metadata.exam_code} Q${c.questionNumber}`,
        score: parseFloat(c.score.toFixed(3)),
        scoreBreakdown: `Txt:${c.scoreDetails.text.toFixed(2)} Num:${c.scoreDetails.numeric.toFixed(2)} Str:${c.scoreDetails.structure.toFixed(2)} Sem:${c.scoreDetails.semanticCheck ? 'PASS' : 'FAIL'}`,
        reason: c.scoreDetails.semanticCheck ? 'Valid' : 'Semantic Fail'
      }));

      if (evalResult.acceptedWinner) {
        const winner = evalResult.acceptedWinner;
        const strictThreshold = 0.80;
        if (winner.score < strictThreshold) hintMetadata.thresholdRelaxed = true;
        hintMetadata.isWeakMatch = winner.score < 0.7;

        // Construct Result
        const matchResult = this.constructMatchResult(winner, evalResult.usedRescue || evalResult.isRelativeWinner);

        // Attach Marking Scheme
        const markingScheme = await this.findCorrespondingMarkingScheme(matchResult);
        if (markingScheme) {
          matchResult.markingScheme = markingScheme;
          // Always merge markingScheme.subQuestionMaxScores (authoritative canonical keys e.g. "2.2": 4)
          // on top of any paper-derived subQuestionMaxScores (relative keys e.g. "2": 4)
          if (markingScheme.subQuestionMaxScores) {
            matchResult.subQuestionMaxScores = {
              ...(matchResult.subQuestionMaxScores || {}),
              ...markingScheme.subQuestionMaxScores
            };
          }
          // Ensure subject is always populated from the official markingScheme if missing on the paper
          if (!matchResult.subject && markingScheme.examDetails?.subject) {
            matchResult.subject = markingScheme.examDetails.subject;
          }
        }

        return {
          found: true,
          match: matchResult,
          message: `Matched ${matchResult.paperCode} Q${matchResult.questionNumber}`,
          hintMetadata
        };
      }

      // 7. Failure State
      hintMetadata.isWeakMatch = true;
      const topCandidate = candidates[0];
      const isModified = Boolean(
        isRescueMode &&
        topCandidate &&
        cleanText.length >= 100 &&
        topCandidate.scoreDetails.text < 0.50
      );
      return {
        found: false,
        ...(isModified ? { isModifiedQuestion: true } : {}),
        message: isModified
          ? 'Question appears modified vs. official paper — falling back to generic rubric'
          : (candidates.length > 0 ? 'Matches found but below confidence threshold' : 'No matching questions found'),
        hintMetadata
      };

    } catch (error) {
      console.error('❌ Error in question detection:', error);
      return { found: false, message: `Detection failed: ${error instanceof Error ? error.message : 'Unknown'}` };
    }
  }

  // --- BLOCK MATCHING LOGIC ---
  private findCandidatesInPaper(
    inputQueryText: string,
    paper: any,
    hintQNum: string | null,
    isRescueMode: boolean,
    allowCroppedQ1Exemption: boolean = true
  ): MatchCandidate[] {
    const candidates: MatchCandidate[] = [];
    const questions = paper.questions || {};

    const questionIterator = Array.isArray(questions)
      ? questions.map(q => ({ num: String(q.question_number || q.number), data: q }))
      : Object.entries(questions).map(([k, v]) => ({ num: String((v as any).question_number || k), data: v }));

    for (const { num: qNum, data: qData } of questionIterator) {
      // [REMOVED THE HARD SKIP CONTINUATION LOOP]
      // We no longer skip candidates based on mismatched numbers. 
      // We rely entirely on the scoring engine to filter them out safely.

      // 2. CONSTRUCT AGGREGATE DB TEXT
      const parentText = (qData.question_text || qData.text || qData.question || '').trim();
      let searchAggregateText = parentText + ' ';

      const subQuestions = qData.sub_questions || qData.subQuestions || [];
      if (Array.isArray(subQuestions)) {
        searchAggregateText += subQuestions.map((sq: any) =>
          (sq.text || sq.question || sq.question_text || sq.sub_question || '')
        ).join(' ');
      }

      // 3. COMPARE BLOCKS
      const scoreDetails = this.calculateHybridScore(inputQueryText, searchAggregateText, hintQNum, qNum, isRescueMode, allowCroppedQ1Exemption);

      // 4. THRESHOLD
      if (scoreDetails.total > 0.15) {
        candidates.push({
          paper,
          questionData: qData,
          questionNumber: qNum,
          subQuestionNumber: '',
          databaseText: parentText, 
          score: scoreDetails.total,
          scoreDetails
        });
      }
    }

    return candidates;
  }

  private calculateHybridScore(
    inputText: string,
    dbText: string,
    hint: string | null,
    dbQNum: string,
    isRescueMode: boolean,
    allowCroppedQ1Exemption: boolean = true
  ): { total: number, text: number, numeric: number, structure: number, semanticCheck: boolean } {

    const details = SimilarityService.calculateQuestionHybridScore(inputText, dbText, isRescueMode);

    // 1. Standard Structural Match
    let structureScore = 0.5; // Neutral default
    
    // 🛡️ THE FIX: Define safeguard for hallucinated "1"s (single-question crops only) and track explicit conflicts
    const hintBase = hint ? hint.match(/^\d+/)?.[0]?.replace(/^0+(?=\d)/, '') : null;
    const isLikelyCroppedDefault = hintBase === "1" && allowCroppedQ1Exemption && !isRescueMode;
    let explicitNumberConflict = false; 

    if (hint) {
      const dbBase = dbQNum.match(/^\d+/)?.[0]?.replace(/^0+(?=\d)/, '');
      
      if (hintBase === dbBase) {
        structureScore = 1.0;
      } else if (isLikelyCroppedDefault) {
        // 🌟 OCR EXEMPTION: Give breathing room if the AI likely hallucinated "1" due to cropping
        structureScore = 0.5;
      } else {
        // The hint is NOT '1' and it does NOT match the DB. This is a definitive conflict.
        structureScore = 0.0;
        explicitNumberConflict = true; 
      }
    }

    const isDefinitiveTextMatch = details.text >= 0.85;
    let finalTotal = (details.total * 0.7) + (structureScore * 0.3);

    // 🛡️ [CONTENT-LOCK]: Stop math coincidence matching
    if (structureScore > 0.8 && details.text < 0.50) {
      finalTotal *= 0.4; 
    }

    // 🛡️ THE FIX: Strict Conflict Handling
    if (explicitNumberConflict) {
      if (!isRescueMode) {
        // HARD REJECT: In Global Search, a hard number mismatch (e.g. Q3 vs Q8) is a guaranteed fail.
        finalTotal = 0; 
      } else {
        // PENALTY: Heavily penalize in Rescue Mode to prevent overwriting other valid questions.
        finalTotal *= 0.1;
      }
    } else {
      // 🏆 CROWN THE WINNER (Only if NO explicit conflict exists)
      if (isDefinitiveTextMatch && structureScore === 0.0) {
        finalTotal = details.total; 
      }
    }

    return {
      total: finalTotal,
      text: details.text,
      numeric: details.numeric,
      structure: structureScore,
      semanticCheck: details.semanticCheck
    };
  }

  private getKeywords(text: string): Set<string> {
    return SimilarityService.getKeywords(text);
  }

  private constructMatchResult(candidate: MatchCandidate, isRescueMode: boolean): ExamPaperMatch {
    const { paper, questionData, questionNumber, databaseText, score } = candidate;
    const meta = paper.metadata || {};
    const rawMarks = questionData.marks ?? questionData.question_marks ?? questionData.max_marks ?? questionData.max_question_marks ?? questionData.total_marks ?? 0;
    const parentMarks = Number(rawMarks) || 0;

    const board = meta.exam_board || meta.board;
    const code = meta.exam_code || meta.code;
    const series = meta.exam_series || meta.series;
    const tier = meta.tier;
    const subject = meta.subject;
    const qualification = meta.qualification || meta.subject;

    // Extract sub-question max scores AND texts from database JSON
    const subQuestionMaxScores: { [key: string]: number } = {};
    const subQuestionTexts: { [key: string]: string } = {};

    const extractSubPartsRecursive = (subs: any[], parentPart: string = '') => {
      if (!Array.isArray(subs)) return;

      subs.forEach((sq: any) => {
        const rawPart = sq.question_part || sq.part || sq.label || sq.sub_question_number || sq.question_number || sq.number || '';
        if (!rawPart) return;

        // Normalization: "(i)" -> "i", "a" -> "a"
        const cleanPart = normalizeSubQuestionPart(String(rawPart));
        const fullPart = parentPart ? `${parentPart}${cleanPart}` : cleanPart;

        const sqMarks = sq.marks ?? sq.question_marks ?? sq.max_marks ?? sq.max_question_marks ?? sq.total_marks;
        if (sqMarks !== undefined) {
          subQuestionMaxScores[fullPart] = Number(sqMarks);
        }
        if (sq.question_text || sq.text || sq.questionText) {
          subQuestionTexts[fullPart] = sq.question_text || sq.text || sq.questionText;
        }

        // Recursive call for nested sub-questions
        const nestedSubs = sq.sub_questions || sq.subQuestions || sq.parts || [];
        if (nestedSubs.length > 0) {
          extractSubPartsRecursive(nestedSubs, fullPart);
        }
      });
    };

    const subQuestions = questionData.sub_questions || questionData.subQuestions || [];
    extractSubPartsRecursive(subQuestions);

    return {
      board: board,
      qualification: qualification,
      paperCode: code,
      examSeries: series,
      tier: tier,
      subject: subject,
      questionNumber: questionNumber,
      subQuestionNumber: undefined,
      marks: parentMarks,
      parentQuestionMarks: parentMarks,
      confidence: score,
      paperTitle: `${board} - ${code} - ${series}${tier ? `, ${tier}` : ''}`,
      examPaper: paper,
      databaseQuestionText: databaseText,
      subQuestionMaxScores: Object.keys(subQuestionMaxScores).length > 0 ? subQuestionMaxScores : undefined,
      subQuestionTexts: Object.keys(subQuestionTexts).length > 0 ? subQuestionTexts : undefined,
      isRescued: isRescueMode && score < 0.8,
      textSimilarity: candidate.scoreDetails?.text
    };
  }

  private sanitizeQuestionHint(hint: string | undefined | null): string | null {
    if (hint === null || hint === undefined) return null;
    
    // Safely cast to string to handle unexpected types, then normalize
    let clean = String(hint).toLowerCase().trim();
    
    // 🛡️ Destroy stringified nulls, undefineds, or empty strings
    if (clean === 'null' || clean === 'undefined' || clean === '') {
      return null;
    }
    
    if (clean === 'l') clean = '1';
    clean = clean.replace(/^0+(?=\d)/, '');
    
    // 🛡️ CROPPED IMAGE SAFEGUARD: 
    // If the upstream mapper replaces null with a placeholder like "General" or "?",
    // destroy it. A valid question hint MUST contain at least one digit.
    if (!/\d/.test(clean)) {
      return null;
    }
    
    return clean;
  }

  // --- Legacy Wrapper ---
  public async matchQuestionWithExamPaper(
    questionText: string,
    examPaper: any,
    questionNumberHint?: string | null,
    examPaperHint?: string | null
  ): Promise<ExamPaperMatch | null> {
    const meta = examPaper.metadata || {};
    const paperString = `${meta.exam_board} ${meta.exam_code} ${meta.exam_series} ${meta.tier}`.toLowerCase();
    const isRescueMode = examPaperHint ? paperString.includes(examPaperHint.toLowerCase().split(' ').slice(0, 2).join(' ')) : false;

    const candidates = this.findCandidatesInPaper(questionText, examPaper, questionNumberHint, isRescueMode);

    if (candidates.length > 0) {
      candidates.sort((a, b) => b.score - a.score);
      const winner = candidates[0];
      const threshold = isRescueMode ? 0.35 : 0.80;
      if (winner.score >= threshold) {
        return this.constructMatchResult(winner, isRescueMode);
      }
      return this.constructMatchResult(winner, isRescueMode);
    }
    return null;
  }

  // --- Helper Methods ---
  private extractSeriesHint(text: string): { year: string | null; season: string | null } {
    return extractExamSeriesHint(text);
  }

  private filterPapersByHint(papers: any[], hint: string): any[] {
    const normalizedHint = hint.toLowerCase().trim();
    if (!normalizedHint) return papers;
    
    const normalizeForSearch = (t: string) => {
      return (t || '').toLowerCase()
        .replace(/\bmathematics\b/g, 'maths')
        .replace(/\b(june|may|summer|jun)\b/g, 'summer')
        .replace(/\bjan\b/g, 'january')
        .replace(/\b(feb|mar|february)\b/g, 'march')
        .replace(/\bapr\b/g, 'april')
        .replace(/\bjul\b/g, 'july')
        .replace(/\baug\b/g, 'august')
        .replace(/\bsept?\b/g, 'september')
        .replace(/\boct\b/g, 'october')
        .replace(/\bnov\b/g, 'november')
        .replace(/\bdec\b/g, 'december')
        .replace(/([a-z]+)(20\d{2})\b/g, '$1 $2') // e.g. "jun2025" -> "jun 2025"
        .replace(/[-,/]/g, ' ')
        .trim();
    };

    // Generic paper code root extraction across all exam boards/levels (4-7 char alphanumeric roots,
    // e.g. "8462" from "8462/1H", "1MA1" from "1MA1/2H", "WEC11" from "WEC11/01", "C700U10" from "C700U10-1", "9709" from "9709/12").
    // Excludes bare 4-digit calendar years (19xx / 20xx) and ordinal date tokens (e.g. "24th").
    const extractPaperCodeRoot = (raw: string): string | null => {
      const slashOrHyphen = raw.match(/\b((?=[a-z0-9]*\d)[a-z0-9]{4,7})(?:\/|-[0-9a-z]{1,4}\b)/i);
      if (slashOrHyphen && !/^(?:19|20)\d{2}$/.test(slashOrHyphen[1])) {
        return slashOrHyphen[1].toLowerCase();
      }
      const mixedRoot = raw.match(/\b((?=[a-z0-9]*[a-z])(?=[a-z0-9]*\d)(?!\d+(?:st|nd|rd|th)$)[a-z0-9]{4,7})\b/i);
      if (mixedRoot && !/^(?:19|20)\d{2}$/.test(mixedRoot[1]) && !/^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\d{2,4}$/i.test(mixedRoot[1])) {
        return mixedRoot[1].toLowerCase();
      }
      const fourDigitCode = raw.match(/\b((?!19\d{2}|20\d{2})\d{4})\b/);
      return fourDigitCode ? fourDigitCode[1].toLowerCase() : null;
    };
    const requiredCodePrefix = extractPaperCodeRoot(normalizedHint);
    const requiredFullCode = normalizeFullPaperCode(normalizedHint);
    const { year: requiredYear, season: requiredSeason } = this.extractSeriesHint(normalizedHint);

    const processedHint = normalizeForSearch(normalizedHint);
    const rawKeywords = processedHint.split(/\s+/).filter(k => k.length > 0 && /[a-z0-9]/i.test(k));
    if (rawKeywords.length === 0) return [];

    // 1. Score each paper based on weighted keyword matches
    const scoredPapers = papers.map(paper => {
      const metadata = paper.metadata;
      if (!metadata) return { paper, score: 0 };

      // Hard-block cross-subject paper code collisions (e.g. hint "8462/1H" must NEVER match DB paper "8461/1H" on "/1H")
      if (requiredCodePrefix) {
        const dbCode = String(metadata.exam_code || metadata.paper_code || '').toLowerCase();
        if (dbCode && !dbCode.includes(requiredCodePrefix)) {
          return { paper, score: 0 };
        }
      }

      // Hard-block cross-tier / cross-component collisions (e.g. "8464/B/1F" must NEVER match "8464/B/1H" or "8464/C/1F";
      // "1MA1/1F" must NEVER match "1MA1/1H"). Legacy bare-code DB docs (no tier/component) are NOT over-rejected.
      if (requiredFullCode) {
        const dbFullCode = normalizeFullPaperCode(String(metadata.exam_code || metadata.paper_code || ''));
        if (dbFullCode && dbFullCode !== requiredFullCode) {
          return { paper, score: 0 };
        }
      }

      // Hard-block mismatched exam year/series when explicitly present in the hint (e.g. October 2024 must NEVER match January 2024)
      if (requiredYear || requiredSeason) {
        const dbSeriesStr = String(metadata.exam_series || paper.exam_series || '');
        if (hasSeriesConflict(normalizedHint, dbSeriesStr)) {
          return { paper, score: 0 };
        }
      }
      
      // Explicitly include qualification to catch things like "GCSE"
      const combined = normalizeForSearch(
        `${metadata.qualification || ''} ${metadata.exam_board || ''} ${metadata.exam_code || ''} ${metadata.exam_series || ''} ${metadata.tier || ''} ${metadata.subject || ''}`
      );
      const pTokens = combined.split(/\s+/);

      let matchScore = 0;
      rawKeywords.forEach(keyword => {
        const isMatch = pTokens.some(pt => {
          if (pt === keyword) return true;
          if (/^\d+$/.test(pt) && /^\d+$/.test(keyword)) return parseInt(pt) === parseInt(keyword);
          // Only allow substring matching for longer words (>= 4 chars) so "1" or "f" doesn't match "2021" or "1ma1"
          return keyword.length >= 4 && pt.includes(keyword);
        });
        if (isMatch) {
          // Weight exact 4-digit year (e.g. 2025) and specific paper/tier codes (e.g. 1f, 2h, 8300, 1ma1) higher
          const isHighValueToken = /^20\d{2}$/.test(keyword) || /^\d+[fh]$/.test(keyword) || /\d/.test(keyword);
          matchScore += isHighValueToken ? 3 : 1;
        }
      });

      return { paper, score: matchScore };
    });

    if (scoredPapers.length === 0) return papers;

    // 2. Find the highest keyword match score across all papers
    const maxScore = Math.max(...scoredPapers.map(sp => sp.score));
    
    // 3. If literally zero papers matched the hint, return empty array so narrow search is false
    if (maxScore === 0) return [];

    // 4. Return only the papers that achieved the highest overlap score.
    // This allows words like "Tier" to simply be ignored without penalizing the correct paper.
    return scoredPapers
      .filter(sp => sp.score === maxScore)
      .map(sp => sp.paper);
  }

  private async getAllExamPapers(): Promise<any[]> {
    if (!this.db) return [];

    const now = Date.now();
    if (QuestionDetectionService.cachedPapers && (now - QuestionDetectionService.lastCacheTime < QuestionDetectionService.CACHE_TTL)) {
      return QuestionDetectionService.cachedPapers;
    }

    if (QuestionDetectionService.papersFetchPromise) {
      return QuestionDetectionService.papersFetchPromise;
    }

    QuestionDetectionService.papersFetchPromise = (async () => {
      try {
        const snapshot = await this.db.collection('fullExamPapers').get();
        const papers: any[] = [];
        snapshot.forEach((doc: any) => papers.push({ id: doc.id, ...doc.data() }));
        QuestionDetectionService.cachedPapers = papers;
        QuestionDetectionService.lastCacheTime = Date.now();
        return papers;
      } catch (e) {
        console.error('Error fetching papers', e);
        return [];
      } finally {
        QuestionDetectionService.papersFetchPromise = null;
      }
    })();

    return QuestionDetectionService.papersFetchPromise;
  }

  private async getAllMarkingSchemes(): Promise<any[]> {
    if (!this.db) return [];

    const now = Date.now();
    if (QuestionDetectionService.cachedSchemes && (now - QuestionDetectionService.lastSchemesCacheTime < QuestionDetectionService.CACHE_TTL)) {
      return QuestionDetectionService.cachedSchemes;
    }

    if (QuestionDetectionService.schemesFetchPromise) {
      return QuestionDetectionService.schemesFetchPromise;
    }

    QuestionDetectionService.schemesFetchPromise = (async () => {
      try {
        const snapshot = await this.db.collection('markingSchemes').get();
        const schemes: any[] = [];
        snapshot.forEach((doc: any) => schemes.push({ id: doc.id, ...doc.data() }));
        QuestionDetectionService.cachedSchemes = schemes;
        QuestionDetectionService.lastSchemesCacheTime = Date.now();
        return schemes;
      } catch (e) {
        console.error('Error fetching marking schemes', e);
        return [];
      } finally {
        QuestionDetectionService.schemesFetchPromise = null;
      }
    })();

    return QuestionDetectionService.schemesFetchPromise;
  }

  private async getAllExaminerReports(): Promise<any[]> {
    if (!this.db) return [];

    const now = Date.now();
    if (QuestionDetectionService.cachedExaminerReports && (now - QuestionDetectionService.lastExaminerReportsCacheTime < QuestionDetectionService.CACHE_TTL)) {
      return QuestionDetectionService.cachedExaminerReports;
    }

    if (QuestionDetectionService.examinerReportsFetchPromise) {
      return QuestionDetectionService.examinerReportsFetchPromise;
    }

    QuestionDetectionService.examinerReportsFetchPromise = (async () => {
      try {
        const snapshot = await this.db.collection('examinerReports').get();
        const reports: any[] = [];
        snapshot.forEach((doc: any) => reports.push({ id: doc.id, ...doc.data() }));
        QuestionDetectionService.cachedExaminerReports = reports;
        QuestionDetectionService.lastExaminerReportsCacheTime = Date.now();
        return reports;
      } catch (e) {
        console.error('Error fetching examiner reports', e);
        return [];
      } finally {
        QuestionDetectionService.examinerReportsFetchPromise = null;
      }
    })();

    return QuestionDetectionService.examinerReportsFetchPromise;
  }

  public calculateSimilarity(str1: string, str2: string): number {
    return SimilarityService.calculateSimilarity(str1, str2);
  }

  private calculateNgramSimilarity(text1: string, text2: string, n: number = 3): number {
    const ngrams1 = this.extractNgrams(text1, n);
    const ngrams2 = this.extractNgrams(text2, n);
    if (!ngrams1.length && !ngrams2.length) return 1.0;
    if (!ngrams1.length || !ngrams2.length) return 0.0;
    const set1 = new Set(ngrams1);
    const set2 = new Set(ngrams2);
    const intersection = [...set1].filter(x => set2.has(x)).length;
    const union = new Set([...set1, ...set2]).size;
    return union === 0 ? 1.0 : intersection / union;
  }

  private extractNgrams(text: string, n: number): string[] {
    const res: string[] = [];
    for (let i = 0; i <= text.length - n; i++) res.push(text.substring(i, i + n));
    return res;
  }

  public async findCorrespondingMarkingScheme(examPaperMatch: ExamPaperMatch): Promise<MarkingSchemeMatch | null> {
    try {
      if (!this.db) return null;
      const [schemes, examinerReports] = await Promise.all([
        this.getAllMarkingSchemes(),
        this.getAllExaminerReports()
      ]);
      
      let bestMatch: MarkingSchemeMatch | null = null;
      let bestScore = 0;
      
      for (const scheme of schemes) {
        const match = this.matchMarkingSchemeWithExamPaper(examPaperMatch, scheme, examinerReports);
        if (match) {
          const isExactPaper = examPaperMatch.paperCode === match.examDetails.paperCode;
          const score = isExactPaper ? match.confidence + 0.1 : match.confidence;
          if (score > bestScore) {
            bestMatch = match;
            bestScore = score;
          }
        }
      }

      if (process.env.LOG_QUESTION_DETECTION === 'true') {
        if (bestMatch) {
          console.log(`🚨 [DEBUG-SCHEME] EXAM PAPER MATCH: ${examPaperMatch.paperCode} Q${examPaperMatch.questionNumber} -> DOC ID: ${bestMatch.id}`);
        } else {
          console.log(`🚨 [DEBUG-SCHEME] No marking scheme match found for ${examPaperMatch.paperCode} Q${examPaperMatch.questionNumber}`);
        }
      }

      return bestMatch;
    } catch (error) {
      console.error('Error finding marking scheme', error);
      return null;
    }
  }

  private matchMarkingSchemeWithExamPaper(examPaperMatch: ExamPaperMatch, markingScheme: any, examinerReports: any[] = []): MarkingSchemeMatch | null {
    try {
      const examDetails = markingScheme.examDetails;
      if (!examDetails) return null;
      if (examPaperMatch.paperCode !== examDetails.paperCode) return null;
      const boardMatch = this.calculateSimilarity(examPaperMatch.board, examDetails.board || '');

      // [FIX] Strict Series Matching: never attach a marking scheme from a conflicting year or exam sitting
      const series1 = (examPaperMatch.examSeries || '').toLowerCase();
      const series2 = (examDetails.exam_series || '').toLowerCase();

      if (hasSeriesConflict(series1, series2)) return null;

      let seriesMatch = this.calculateSimilarity(series1, series2);

      const year1 = series1.match(/\d{4}/)?.[0];
      const year2 = series2.match(/\d{4}/)?.[0];

      if (year1 && year2 && year1 !== year2) {
        return null;
      }

      const c1 = canonicalizeExamSeries(series1);
      const c2 = canonicalizeExamSeries(series2);
      const hasSeason1 = hasExplicitSittingPeriod(c1.canonicalSittingKey);

      if (c1.year) {
        if (!c2.year || c2.year !== c1.year) return null;
        if (hasSeason1 && !areExamSeriesEquivalent(series1, series2)) return null;
      } else if (hasSeason1 && !areExamSeriesEquivalent(series1, series2)) {
        return null;
      }

      if (series1 && series2 && areExamSeriesEquivalent(series1, series2)) {
        seriesMatch = Math.max(seriesMatch, 0.95);
      }

      const overallScore = (boardMatch + 1.0 + seriesMatch) / 3;
      if (overallScore > 0.7) {
        let questionMarks = null;
        if (!examPaperMatch.questionNumber || !markingScheme.questions) return null;
        const rawQNum = String(examPaperMatch.questionNumber || '').trim();
        const baseNum = getBaseQuestionNumber(rawQNum);

        // Use either the original qNum or the baseNum for lookup
        const qNum = rawQNum.replace(/^q\s*/i, '').replace(/^0+/, '');
        const questions = markingScheme.questions;
        const mainQ = questions[qNum] || questions[baseNum];

        // Find matching external Examiner Report document if available (generic across all months/sittings)
        const normPaperCode = (s: string) => String(s || '').trim().toUpperCase().replace(/[-_\s]+/g, '/');
        const targetPaperCodeNorm = normPaperCode(examDetails.paperCode);
        const matchingExternalReport = examinerReports.find((rep: any) => {
          const repDetails = rep.examDetails || rep.metadata || {};
          const repCode = normPaperCode(repDetails.paperCode || repDetails.exam_code || '');
          if (!repCode || repCode !== targetPaperCodeNorm) return false;
          const repSeries = String(repDetails.exam_series || repDetails.date || '').toLowerCase();
          const repYear = repSeries.match(/\d{4}/)?.[0];
          if (year2 && repYear && year2 !== repYear) return false;
          if (series2 && repSeries && hasSeriesConflict(series2, repSeries)) return false;
          return true;
        });
        const externalQReport = matchingExternalReport?.questions?.[qNum] || matchingExternalReport?.questions?.[baseNum];
        const resolvedExaminerReport =
          mainQ?.examinerReport ||
          externalQReport ||
          markingScheme.examinerReport?.[qNum] ||
          markingScheme.examinerReport?.[baseNum] ||
          (markingScheme.examinerReport && typeof markingScheme.examinerReport === 'object' && !Array.isArray(markingScheme.examinerReport)
            ? undefined
            : markingScheme.examinerReport);

        const enrichedMainQ = mainQ && typeof mainQ === 'object' && !Array.isArray(mainQ)
          ? {
              ...mainQ,
              sourceExtracts: mainQ.sourceExtracts || markingScheme.sourceExtracts,
              ...(resolvedExaminerReport ? { examinerReport: resolvedExaminerReport } : {})
            }
          : mainQ;

        if (enrichedMainQ && (enrichedMainQ.sub_questions || enrichedMainQ.subQuestions || enrichedMainQ.parts)) {
          questionMarks = enrichedMainQ;
        } else {
          const subKeys = Object.keys(questions).filter(k => {
            const m = k.match(/^0*(\d+)(?:\.\d+|\(?[a-z]+\)?)?$/i);
            return m && m[1] === baseNum;
          }).sort();

          if (subKeys.length > 0) {
            if (subKeys.length > 1 || (subKeys.length === 1 && subKeys[0] !== qNum)) {
              questionMarks = {
                isComposite: true,
                marks: [],
                subQuestionMarks: Object.fromEntries(
                  subKeys.map(k => [k, questions[k]])
                ),
                ...(resolvedExaminerReport ? { examinerReport: resolvedExaminerReport } : {})
              };
            } else {
              questionMarks = enrichedMainQ || questions[subKeys[0]];
            }
          } else if (enrichedMainQ) {
            questionMarks = enrichedMainQ;
          } else {
            return null;
          }
        }

        return {
          id: markingScheme.id,
          examDetails,
          questionMarks,
          allQuestions: markingScheme.questions, // NEW: Full paper context
          totalQuestions: markingScheme.totalQuestions || 0,
          totalMarks: markingScheme.totalMarks || 0,
          confidence: overallScore,
          generalMarkingGuidance: markingScheme.generalMarkingGuidance,
          subQuestionMaxScores: markingScheme.subQuestionMaxScores
        };
      }
      return null;
    } catch (e) { return null; }
  }
}

// --- Helper functions for session management and titles ---

/**
 * Build a structured exam paper display for the frontend
 */
export function buildExamPaperStructure(detectionResults: any[]) {
  if (!detectionResults || detectionResults.length === 0) {
    return {
      examPapers: [],
      multipleExamPapers: false,
      totalMarks: 0
    };
  }

  // Group detection results by unique exam paper
  const examPaperGroups = new Map<string, any>();

  detectionResults.forEach(dr => {
    const match = dr.detectionResult?.match;
    if (!match) return;

    const board = match.board || '';
    const code = match.paperCode || '';
    const series = match.examSeries || '';
    const rawTier = String(match.tier || '').trim();
    const tier = /^(n\/a|unknown|none)$/i.test(rawTier) ? '' : rawTier;
    const rawPaperNumber = String(match.paperNumber || '').trim();
    const paperNumber = /^(n\/a|unknown|none)$/i.test(rawPaperNumber) ? '' : rawPaperNumber;
    const paperKey = `${board}_${code}_${series}_${tier}_${paperNumber}`;

    if (!examPaperGroups.has(paperKey)) {
      // Get subject from match
      const subject = match.subject || match.qualification || '';

      const boardPart = getShortExamBoard(board);
      const subjectPart = getShortSubjectName(subject || '');

      examPaperGroups.set(paperKey, {
        examBoard: board,
        examCode: code,
        examSeries: series,
        tier: tier,
        ...(paperNumber ? { paperNumber } : {}),
        subject: subject,
        qualification: match.qualification || match.level || '',
        // Pattern: Exam Series + Board Short + Subject Short + Tier
        paperTitle: `${series} ${boardPart} ${subjectPart}${tier ? ` ${tier}` : ''}`.replace(/\s+/g, ' ').trim(),
        questions: [],
        totalMarks: 0,
        _countedParentQuestions: new Set<string>(),
        isGeneric: match.isGeneric === true || match.paperCode === 'Generic Question'
      });
    }

    const paperGroup = examPaperGroups.get(paperKey);
    const questionNumber = dr.question.questionNumber || match.questionNumber;
    const marks = Number(match.marks) || 0;

    // Use database text if available, while preserving extracted OCR/classification text
    const extractedQuestionText = dr.question.text || '';
    const databaseQuestionText = match.databaseQuestionText || undefined;
    const questionText = databaseQuestionText || extractedQuestionText;

    // [V2 CLEAN FIX] Standardize markingScheme as string
    let markingSchemeStr = '';

    if (dr.detectionResult && dr.detectionResult.markingScheme) {
      if (typeof dr.detectionResult.markingScheme === 'string') {
        markingSchemeStr = dr.detectionResult.markingScheme;
      } else if (Array.isArray(dr.detectionResult.markingScheme)) {
        // Fallback: convert extracted array back to string if needed (should be rare in V2)
        markingSchemeStr = dr.detectionResult.markingScheme.map((s: any) => `- ${s.mark || 'Mark'}: ${s.answer}`).join('\n');
      }
    } else if (match.markingScheme?.markingSchemeText) {
      markingSchemeStr = match.markingScheme.markingSchemeText;
    }

    paperGroup.questions.push({
      questionNumber: String(questionNumber),
      questionText: questionText,
      extractedQuestionText,
      ...(databaseQuestionText ? { databaseQuestionText } : {}),
      ...(dr.question.sourceImageIndex !== undefined ? { sourceImageIndex: dr.question.sourceImageIndex } : {}),
      marks: marks,
      markingScheme: markingSchemeStr
    });

    // Add to paper total marks once per parent question (avoid multiplying parent marks across sub-questions)
    const parentQKey = String(match.questionNumber || getBaseQuestionNumber(String(questionNumber || '')) || questionNumber);
    if (!paperGroup._countedParentQuestions.has(parentQKey)) {
      paperGroup._countedParentQuestions.add(parentQKey);
      paperGroup.totalMarks += marks;
    }
  });

  const examPapers = Array.from(examPaperGroups.values()).map(({ _countedParentQuestions, ...rest }) => rest);
  const multipleExamPapers = examPapers.length > 1;

  // Total marks across all uniqueness
  const totalMarks = examPapers.reduce((sum, p) => sum + (Number(p.totalMarks) || 0), 0);

  return {
    examPapers,
    multipleExamPapers,
    totalMarks
  };
}

/**
 * Generate a canonical, space-friendly session title from detection results.
 * Pattern puts high-signal identifiers first (`Primary · Secondary`) so all 3 UI surfaces
 * (Sidebar, Session Header, Task Details) stay consistent even when truncated.
 */
export function generateSessionTitleFromDetectionResults(detectionResults: any[], mode: 'Marking' | 'Question'): string {
  const { examPapers } = buildExamPaperStructure(detectionResults);

  if (examPapers.length === 0) {
    return mode === 'Marking' ? 'Untitled Paper' : 'Untitled Question';
  }

  const formatQRange = (questions: any[]): string => {
    const qNums: number[] = Array.from(new Set(
      questions
        .map((q: any) => {
          const clean = String(q?.questionNumber ?? q ?? '').replace(/^p\d+[·.\-]\s*q?/i, '');
          return parseInt(clean, 10);
        })
        .filter((n: number) => !isNaN(n) && n > 0)
    )).sort((a, b) => a - b);

    if (qNums.length === 1) return `Q${qNums[0]}`;
    if (qNums.length > 1) return `Q${qNums[0]}–Q${qNums[qNums.length - 1]}`;
    return '';
  };

  const isMeaningfulMeta = (val: any): boolean => {
    const s = String(val || '').trim();
    return Boolean(s) && !/^(n\/a|unknown|none|general|generic question)$/i.test(s);
  };

  // Support Rescue Logic: Find all valid (non-generic) past papers in the batch
  const validPapers = examPapers.filter(p =>
    !p.isGeneric &&
    p.examCode !== 'Generic Question' &&
    p.subject !== 'Generic Question' &&
    p.examBoard !== 'Unknown' &&
    p.examBoard !== 'N/A' &&
    p.examCode !== 'Unknown' &&
    p.examCode !== 'N/A'
  );
  const validPaper = validPapers[0];

  const hasModifiedQuestion = detectionResults.some(
    dr => dr?.detectionResult?.isModifiedQuestion === true
  );

  if (validPaper) {
    // Canonical Pattern: {Modified }{Board} {Subject} {CleanCode} · {Series} {Tier} {QRange}
    const p = validPaper;
    const seriesList = Array.from(new Set(validPapers.map(vp => vp.examSeries).filter(isMeaningfulMeta)));
    const seriesPart = seriesList.length === 1 ? seriesList[0] : (isMeaningfulMeta(p.examSeries) ? p.examSeries : '');
    const codePart = Array.from(
      new Set(validPapers.map(vp => sanitizePaperCodeForTitle(vp.examCode)).filter(isMeaningfulMeta))
    ).join(', ');
    const boardList = Array.from(new Set(validPapers.map(vp => getShortExamBoard(vp.examBoard)).filter(isMeaningfulMeta)));
    const boardPart = boardList.join(' / ');
    const subjectPart = Array.from(
      new Set(validPapers.map(vp => getShortSubjectName(vp.subject || '')).filter(isMeaningfulMeta))
    ).join(' & ');
    const tierList = Array.from(
      new Set(validPapers.map(vp => String(vp.tier || '').trim()).filter(isMeaningfulMeta))
    );
    const tierPart = tierList.length === 1 ? tierList[0] : '';

    // Question Range (only for single-paper sessions; multi-paper sessions list the paper codes instead)
    const qRange = validPapers.length === 1 ? formatQRange(p.questions || []) : '';

    const modifiedPrefix = hasModifiedQuestion ? 'Modified ' : '';
    const primary = `${modifiedPrefix}${[boardPart, subjectPart, codePart].filter(Boolean).join(' ')}`.replace(/\s+/g, ' ').trim();
    const secondary = [seriesPart, tierPart, qRange].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();

    if (primary && secondary) return `${primary} · ${secondary}`;
    if (primary) return primary;
  }

  if (hasModifiedQuestion) {
    const qRange = formatQRange(
      detectionResults.map((dr: any) => dr?.question?.questionNumber || dr?.detectionResult?.match?.questionNumber || '')
    );
    const firstSubject = examPapers
      .map(p => getShortSubjectName(p.subject || ''))
      .find(isMeaningfulMeta);
    const primary = firstSubject ? `${firstSubject} (Modified)` : 'Modified Paper';
    return qRange ? `${primary} · ${qRange}` : primary;
  }

  // Tier 2 — Pre-Inspect / Pre-Flight Metadata:
  // When DB detection fails (No Match), assemble the title from any non-empty exam identity fields
  // extracted during pre-inspect / pre-flight (board, paperCode, paperNumber, examSeries, tier).
  // Never trigger when only `subject` is known (that stays in Tier 3 for custom worksheets).
  const metaPapers = examPapers.filter(p =>
    isMeaningfulMeta(p.examCode) ||
    isMeaningfulMeta(p.examBoard) ||
    isMeaningfulMeta(p.examSeries) ||
    isMeaningfulMeta(p.paperNumber)
  );
  if (metaPapers.length > 0) {
    const codePart = Array.from(
      new Set(
        metaPapers
          .filter(hp => isMeaningfulMeta(hp.examCode))
          .map(hp => sanitizePaperCodeForTitle(hp.examCode))
          .filter(isMeaningfulMeta)
      )
    ).join(', ');
    const paperNumList = Array.from(
      new Set(metaPapers.map(hp => String(hp.paperNumber || '').trim()).filter(isMeaningfulMeta))
    );
    const paperNumPart = !codePart && paperNumList.length === 1 ? paperNumList[0] : '';
    const boardPart = Array.from(
      new Set(metaPapers.map(hp => getShortExamBoard(hp.examBoard)).filter(isMeaningfulMeta))
    ).join(' / ');
    const subjectPart = Array.from(
      new Set(metaPapers.map(hp => getShortSubjectName(hp.subject || '')).filter(isMeaningfulMeta))
    ).join(' & ');
    const seriesPart = Array.from(
      new Set(metaPapers.map(hp => hp.examSeries).filter(isMeaningfulMeta))
    )[0] || '';
    const tierList = Array.from(
      new Set(metaPapers.map(hp => String(hp.tier || '').trim()).filter(isMeaningfulMeta))
    );
    const tierPart = tierList.length === 1 ? tierList[0] : '';
    const qRange = metaPapers.length === 1 ? formatQRange(metaPapers[0].questions || []) : '';

    let primary = [boardPart, subjectPart, codePart || paperNumPart].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    if (!primary && (seriesPart || tierPart)) {
      primary = 'Past Paper';
    }
    const secondary = [seriesPart, tierPart, qRange].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    if (primary && secondary) return `${primary} · ${secondary}`;
    if (primary) return primary;
  }

  // All papers are generic or unknown.
  const detectedSubject = examPapers
    .map(p => getShortSubjectName(p.subject || ''))
    .find(isMeaningfulMeta);

  // If this is a multi-question paper/worksheet (>= 3 distinct base questions), use a clean
  // paper-level title (e.g. "Maths Paper · Q1–Q22") rather than truncating Q1a's question text.
  const allBaseQNums = Array.from(new Set(
    detectionResults
      .map((dr: any) => {
        const raw = String(dr?.question?.questionNumber || dr?.detectionResult?.match?.questionNumber || '').replace(/^p\d+[·.\-]\s*q?/i, '');
        return parseInt(raw, 10);
      })
      .filter((n: number) => !isNaN(n) && n > 0)
  )).sort((a, b) => a - b);

  if (allBaseQNums.length >= 3) {
    const qRange = `Q${allBaseQNums[0]}–Q${allBaseQNums[allBaseQNums.length - 1]}`;
    const paperBase = detectedSubject ? `${detectedSubject} Paper` : 'Practice Paper';
    return `${paperBase} · ${qRange}`;
  }

  // Single/pair question fallback: pick the first question/sub-question line with readable prose.
  const candidateTexts: string[] = [];
  for (const dr of detectionResults) {
    const q = dr?.question;
    if (q?.text) candidateTexts.push(String(q.text));
    if (Array.isArray(q?.subQuestions)) {
      for (const sq of q.subQuestions) {
        if (sq?.text) candidateTexts.push(String(sq.text));
      }
    }
  }
  const firstProseText = candidateTexts.find(t => Boolean(stripLatexAndMathForTitle(t))) || candidateTexts[0] || '';
  return generateGenericTitleFromText(firstProseText, mode, 48, { subject: detectedSubject });
}

/**
 * Simple total marks calculator
 */
export function calculateTotalMarks(detectionResults: any[]): number {
  return detectionResults.reduce((sum, dr) => sum + (Number(dr.detectionResult?.match?.marks) || 0), 0);
}

export const questionDetectionService = QuestionDetectionService.getInstance();
