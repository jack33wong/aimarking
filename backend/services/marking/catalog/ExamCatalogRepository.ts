import { getFirestore } from '../../../config/firebase.js';
import { isEvalColdCache, isEvalReadOnlyCatalog } from '../../../utils/EvalEnvironment.js';
import { recordPassiveFirestoreCacheHit } from '../../../utils/ProductionCassetteRecorder.js';
import { QuestionDetectionService, hasSeriesConflict, isCovid2020RescheduledSeriesMatch } from '../questionDetectionService.js';
import { getBaseQuestionNumber } from '../../../utils/TextNormalizationUtils.js';
import {
  cleanSubjectAndQualification,
  hasUnofficialPaperIndicators,
  areSubjectsCompatible,
} from '../MarkingHelpers.js';
import {
  normQuestionKey,
  compareCanonicalQuestionKeys,
  sumSchemeMarkWeights,
  isBuiltInOfficialSupportedPaper,
  areExamSeriesEquivalent,
  canonicalizeExamSeries,
  hasExplicitSittingPeriod,
  buildCatalogDocId,
  normalizeExamBoardName,
  normalizeFullPaperCode,
} from '../../../domain/curriculum/index.js';
import {
  CatalogCompletenessValidator,
  resolveSubQuestionTextWithChildRollup,
  type CompletenessReport,
} from './CatalogCompletenessValidator.js';

export interface AutoPersistenceAuditContext {
  userId?: string;
  sessionId?: string;
  sourceFileName?: string;
  sourcePdfSha256?: string;
  completeness?: CompletenessReport;
}

/**
 * Strict exam series matcher for official catalog lookups (zero false positives).
 * - Rejects any explicit year or season/period conflict via `hasSeriesConflict`.
 * - When `requestedSeries` specifies a 4-digit year, `dbSeries` must share that exact year.
 * - When `requestedSeries` specifies any sitting/month/period (e.g. "May 2024", "April 2024", "Term 2 2024"),
 *   `dbSeries` must map to the exact same canonical sitting key via `areExamSeriesEquivalent`
 *   (never falls back to year-only substring matching and never matches a period-less "2024" doc).
 */
export function isStrictSeriesMatch(
  requestedSeries?: string | null,
  dbSeries?: string | null,
  board?: string | null
): boolean {
  const reqRaw = String(requestedSeries || '').trim();
  if (!reqRaw) return true;
  const dbRaw = String(dbSeries || '').trim();
  if (hasSeriesConflict(reqRaw, dbRaw, board)) return false;
  if (isCovid2020RescheduledSeriesMatch(reqRaw, dbRaw, board)) return true;

  const reqCanon = canonicalizeExamSeries(reqRaw);
  const dbCanon = canonicalizeExamSeries(dbRaw);
  const hasExplicitSeason = hasExplicitSittingPeriod(reqCanon.canonicalSittingKey);

  if (reqCanon.year) {
    if (!dbCanon.year || dbCanon.year !== reqCanon.year) return false;
    if (hasExplicitSeason) {
      return areExamSeriesEquivalent(reqRaw, dbRaw);
    }
    return true;
  }

  if (hasExplicitSeason) {
    return areExamSeriesEquivalent(reqRaw, dbRaw);
  }
  return true;
}

function hasAmbiguousSitting(items: any[], getSeries: (item: any) => string): boolean {
  if (items.length <= 1) return false;
  const sittingKeys = new Set(
    items
      .map((item) => canonicalizeExamSeries(getSeries(item)).canonicalSittingKey)
      .filter(Boolean)
  );
  return sittingKeys.size > 1;
}

export const AUTO_PERSIST_SCHEMA_VERSION = 6;

/**
 * Builds a canonical `fullExamPapers`-compatible recovery JSON payload so operators
 * can inspect, patch, and upload directly via `POST /api/admin/json/upload` without
 * hitting `validateExamPaper` schema mismatches.
 */
export function buildCanonicalQuestionPaperRecoveryPayload(params: {
  docId: string;
  board?: string;
  paperCode?: string;
  examSeries?: string;
  subject?: string;
  qualification?: string;
  tier?: string;
  extractedQuestions: Array<{ questionNumber?: string | null; text?: string; parentText?: string; marks?: number | null }>;
  questionMarksMap?: Map<string, number>;
  parsedScheme?: any;
  totalMarks?: number | null;
}): {
  id: string;
  metadata: Record<string, any>;
  questions: Array<Record<string, any>>;
  totalQuestions: number;
  totalSubQuestions: number;
  totalMarks: number;
} {
  const rawBoard = String(params.board || params.parsedScheme?.examDetails?.board || '').trim();
  const board = normalizeExamBoardName(rawBoard) || rawBoard || 'Unknown';
  const rawPaperCode = String(params.paperCode || params.parsedScheme?.examDetails?.paperCode || '').trim();
  const paperCode = normalizeFullPaperCode(rawPaperCode) || rawPaperCode.toUpperCase() || 'Unknown';
  const { subject: cleanSubj, qualification: cleanQual } = cleanSubjectAndQualification(
    params.subject || params.parsedScheme?.examDetails?.subject,
    params.qualification || params.parsedScheme?.examDetails?.qualification,
    { board, paperCode }
  );
  const rawSeries = String(params.examSeries || params.parsedScheme?.examDetails?.exam_series || params.parsedScheme?.examDetails?.date || 'Unknown').trim();
  const canonicalSitting = canonicalizeExamSeries(rawSeries);
  const examSeries = canonicalSitting.displaySeries || rawSeries;
  const tier = String(params.tier || params.parsedScheme?.examDetails?.tier || 'N/A').trim();
  const schemeScores = params.parsedScheme ? CatalogCompletenessValidator.collectSchemeScores(params.parsedScheme) : new Map<string, number>();

  const grouped = new Map<string, {
    question_number: string;
    question_text: string;
    marks: number;
    sub_questions: Array<{ question_part: string; question_text: string; marks: number }>;
  }>();

  for (const item of params.extractedQuestions || []) {
    const rawKey = String(item?.questionNumber || '').trim();
    const nk = normQuestionKey(rawKey);
    if (!nk) continue;
    const base = getBaseQuestionNumber(nk) || nk.replace(/\D/g, '') || nk;
    if (!grouped.has(base)) {
      grouped.set(base, {
        question_number: base,
        question_text: String(item?.parentText || '').trim(),
        marks: 0,
        sub_questions: [],
      });
    }
    const bucket = grouped.get(base)!;
    const itemText = String(item?.text || '').trim();
    const itemMarks =
      Number(item?.marks || 0) ||
      Number(params.questionMarksMap?.get(nk) || 0) ||
      Number(schemeScores.get(nk) || 0) ||
      0;

    if (nk === base) {
      if (itemText && !bucket.question_text) bucket.question_text = itemText;
      if (itemMarks > 0) bucket.marks = Math.max(bucket.marks, itemMarks);
    } else {
      const part = nk.slice(base.length).replace(/^\.+/, '') || nk;
      if (!bucket.sub_questions.some((s) => s.question_part === part)) {
        bucket.sub_questions.push({
          question_part: part,
          question_text: itemText,
          marks: itemMarks,
        });
      }
      if (!bucket.question_text && item?.parentText) {
        bucket.question_text = String(item.parentText).trim();
      }
    }
  }

  const questions = Array.from(grouped.values())
    .sort((a, b) => compareCanonicalQuestionKeys(a.question_number, b.question_number))
    .map((q) => {
      q.sub_questions.sort((a, b) =>
        compareCanonicalQuestionKeys(`${q.question_number}${a.question_part}`, `${q.question_number}${b.question_part}`)
      );
      const subSum = q.sub_questions.reduce((s, sq) => s + (Number(sq.marks) || 0), 0);
      if (subSum > 0) {
        q.marks = subSum;
      } else if (!(q.marks > 0)) {
        q.marks = Number(params.questionMarksMap?.get(q.question_number) || schemeScores.get(q.question_number) || 0);
      }
      return q;
    });

  const totalSubQuestions = questions.reduce((s, q) => s + q.sub_questions.length, 0);
  const sumMarks = questions.reduce((s, q) => s + (Number(q.marks) || 0), 0);
  const totalMarks = Number(params.totalMarks || 0) > 0 ? Number(params.totalMarks) : sumMarks;
  const paperPartMatch = paperCode.match(/\/(\d+)/);
  const paperNumStr = paperPartMatch ? `Paper ${paperPartMatch[1]}` : paperCode;
  const paperTitle = `${board} ${cleanQual || 'GCSE'} ${cleanSubj || 'General'} ${paperNumStr}${tier && tier !== 'N/A' ? ` (${tier})` : ''}`
    .replace(/\s+/g, ' ')
    .trim();

  return {
    id: params.docId,
    metadata: {
      exam_board: board,
      subject: cleanSubj || 'General',
      paper_title: paperTitle,
      tier,
      exam_code: paperCode,
      qualification: cleanQual || 'GCSE',
      exam_series: examSeries,
      ...(canonicalSitting.canonicalSittingKey ? { canonicalSittingKey: canonicalSitting.canonicalSittingKey } : {}),
      total_questions: questions.length,
      total_marks: totalMarks,
    },
    questions,
    totalQuestions: questions.length,
    totalSubQuestions,
    totalMarks,
  };
}

function isAutoPersistedDoc(data: any): boolean {
  if (!data) return false;
  return data.persistenceType === 'auto' || data.isAutoPersisted === true || data.autoCataloged === true;
}

function toPositiveInt(v: any): number | null {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export class ExamCatalogRepository {
  static isMathematicsOrEnglishLanguage(subject?: string, paperCode?: string): boolean {
    if (isBuiltInOfficialSupportedPaper(paperCode, subject)) return true;
    const subj = String(subject || '').trim();
    const code = String(paperCode || '').trim();
    if (/\b(math|maths|mathematics)\b/i.test(subj)) return true;
    if (/\benglish\s+language\b/i.test(subj)) return true;
    if (/^(8300|1ma1|4ma1|4mb1|9ma0|8ma0|7357|7356|j560|h240|h230|c300|0580|0606)/i.test(code)) return true;
    if (/^(8700|1en0|4ea1|4eb1|j351|c700|0500|0522|0990)/i.test(code)) return true;
    return false;
  }

  static async getCatalogedSchemeFromDatabase(
    board?: string,
    paperCode?: string,
    examSeries?: string
  ): Promise<any | null> {
    if (isEvalColdCache()) return null;
    try {
      const rawCode = String(paperCode || '').trim();
      if (!rawCode) return null;

      const db = getFirestore();
      const norm = (s: string) => String(s || '').trim().toUpperCase().replace(/[-_\s]+/g, '/');
      const slug = (s: string) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
      const targetNormCode = norm(rawCode);
      const canonicalSeries = canonicalizeExamSeries(examSeries);
      const targetSeriesYear = canonicalSeries.year || (examSeries || '').match(/\b(20\d{2})\b/)?.[1] || '';

      if (db && board && examSeries) {
        const candidateSeriesSlugs = Array.from(
          new Set([slug(examSeries), slug(canonicalSeries.displaySeries), slug(canonicalSeries.canonicalSittingKey)].filter(Boolean))
        );
        for (const seriesSlug of candidateSeriesSlugs) {
          const msDocId = `official_${slug(board)}_${slug(rawCode)}_${seriesSlug}`;
          const msDoc = await db.collection('markingSchemes').doc(msDocId).get();
          if (msDoc.exists) {
            const data = msDoc.data();
            const docSeries = String(data?.examDetails?.exam_series || data?.examDetails?.date || '').trim();
            const docBoard = String(data?.examDetails?.board || data?.metadata?.exam_board || board || '').trim();
            if (examSeries && !isStrictSeriesMatch(examSeries, docSeries, docBoard)) {
              continue;
            }
            if (data?.questions && Object.keys(data.questions).length > 0) {
              recordPassiveFirestoreCacheHit('markingSchemes', msDocId, data);
              return data;
            }
          }
        }
      }

      const schemes = await QuestionDetectionService.getInstance().getMarkingSchemesList();
      const reqHasSeason = hasExplicitSittingPeriod(canonicalSeries.canonicalSittingKey);
      const candidates = (schemes || []).filter((s: any) => {
        const sCode = norm(s?.examDetails?.paperCode || s?.examDetails?.paper || s?.metadata?.exam_code || '');
        if (!sCode || sCode !== targetNormCode) {
          return false;
        }
        if (examSeries) {
          const sSeries = String(s?.examDetails?.exam_series || s?.examDetails?.date || s?.metadata?.exam_series || '');
          const sBoard = String(s?.examDetails?.board || s?.metadata?.exam_board || board || '');
          if (!isStrictSeriesMatch(examSeries, sSeries, sBoard)) return false;
        }
        return s?.questions && Object.keys(s.questions).length > 0;
      });

      if (candidates.length === 0) return null;
      if (!reqHasSeason && hasAmbiguousSitting(candidates, (s) => String(s?.examDetails?.exam_series || s?.examDetails?.date || s?.metadata?.exam_series || ''))) {
        return null;
      }
      return candidates[0];
    } catch {
      return null;
    }
  }

  static async schemeExistsInDatabase(
    board?: string,
    paperCode?: string,
    examSeries?: string
  ): Promise<boolean> {
    const scheme = await this.getCatalogedSchemeFromDatabase(board, paperCode, examSeries);
    return Boolean(scheme);
  }

  static async examPaperExistsInDatabase(
    board?: string,
    paperCode?: string,
    examSeries?: string,
    opts?: { ignoreIncompleteAutoPersisted?: boolean }
  ): Promise<boolean> {
    try {
      const rawCode = String(paperCode || '').trim();
      if (!rawCode) return false;

      const ignoreIncomplete = Boolean(opts?.ignoreIncompleteAutoPersisted);
      const isBlockingDoc = (data: any): boolean => {
        if (!ignoreIncomplete) return true;
        if (!isAutoPersistedDoc(data)) return true;
        return data?.hasMarkingScheme !== false && data?.isPartialCatalog !== true;
      };

      const db = getFirestore();
      const norm = (s: string) => String(s || '').trim().toUpperCase().replace(/[-_\s]+/g, '/');
      const slug = (s: string) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
      const targetNormCode = norm(rawCode);
      const canonicalBoard = board ? (normalizeExamBoardName(board) || board) : board;
      const canonicalCode = normalizeFullPaperCode(rawCode) || rawCode.toUpperCase();
      const canonicalSeries = canonicalizeExamSeries(examSeries);
      const targetSeriesYear = canonicalSeries.year || (examSeries || '').match(/\b(20\d{2})\b/)?.[1] || '';

      if (db && board && examSeries) {
        const candidateDocIds = new Set<string>();
        if (canonicalBoard) {
          candidateDocIds.add(buildCatalogDocId(canonicalBoard, canonicalCode, examSeries, 'official_paper'));
        }
        const candidateSeriesSlugs = Array.from(
          new Set([slug(examSeries), slug(canonicalSeries.displaySeries), slug(canonicalSeries.canonicalSittingKey)].filter(Boolean))
        );
        for (const seriesSlug of candidateSeriesSlugs) {
          candidateDocIds.add(`official_paper_${slug(board)}_${slug(rawCode)}_${seriesSlug}`);
          candidateDocIds.add(`${slug(board)}_${slug(rawCode)}_${seriesSlug}`);
        }
        for (const candidateId of candidateDocIds) {
          const snap = await db.collection('fullExamPapers').doc(candidateId).get();
          if (snap.exists) {
            const docData = snap.data();
            const docSeries = String(docData?.metadata?.exam_series || docData?.examDetails?.exam_series || docData?.metadata?.date || '').trim();
            const docBoard = String(docData?.metadata?.exam_board || docData?.examDetails?.board || board || '').trim();
            if ((!examSeries || isStrictSeriesMatch(examSeries, docSeries, docBoard)) && isBlockingDoc(docData)) {
              return true;
            }
          }
        }
      }

      const papers = await QuestionDetectionService.getInstance().getExamPapersList();
      const matchingPapers = (papers || []).filter((p: any) => {
        const pCode = norm(p?.metadata?.exam_code || p?.examDetails?.paperCode || p?.metadata?.paperCode || '');
        if (!pCode || pCode !== targetNormCode) {
          return false;
        }
        if (examSeries) {
          const pSeries = String(p?.metadata?.exam_series || p?.examDetails?.exam_series || p?.metadata?.date || '');
          const pBoard = String(p?.metadata?.exam_board || p?.examDetails?.board || board || '');
          if (!isStrictSeriesMatch(examSeries, pSeries, pBoard)) return false;
        }
        return isBlockingDoc(p);
      });
      return matchingPapers.length > 0;
    } catch {
      return false;
    }
  }

  static async paperExistsInDatabase(board?: string, paperCode?: string, examSeries?: string): Promise<boolean> {
    if (isEvalColdCache()) return false;
    const [hasScheme, hasPaper] = await Promise.all([
      this.schemeExistsInDatabase(board, paperCode, examSeries),
      this.examPaperExistsInDatabase(board, paperCode, examSeries),
    ]);
    return hasScheme || hasPaper;
  }

  static async saveOfficialSchemeToDatabase(
    parsedObj: any,
    isOfficialValidator: (scheme: any) => boolean,
    auditContext?: AutoPersistenceAuditContext
  ): Promise<string | null> {
    if (isEvalReadOnlyCatalog()) {
      console.log('🛡️ [EVAL-READONLY] Skipped production catalog write to markingSchemes.');
      return null;
    }
    try {
      if (!isOfficialValidator(parsedObj)) {
        return null;
      }
      const db = getFirestore();
      if (!db) return null;

      const details = parsedObj.examDetails || {};
      const rawBoard = String(details.board || '').trim();
      const board = normalizeExamBoardName(rawBoard) || (/^(?:wjec\s*\/?\s*)?eduqas$/i.test(rawBoard) ? 'WJEC Eduqas' : rawBoard);
      const rawPaperCode = String(details.paperCode || '').trim();
      const paperCode = normalizeFullPaperCode(rawPaperCode) || rawPaperCode.toUpperCase();
      const { subject: cleanSubj, qualification: cleanQual } = cleanSubjectAndQualification(
        details.subject,
        details.qualification,
        { board, paperCode }
      );
      const rawSeries = String(details.exam_series || details.date || 'Unknown').trim();
      const canonicalSitting = canonicalizeExamSeries(rawSeries);
      const examSeries = canonicalSitting.displaySeries || rawSeries;
      const subject = cleanSubj;
      const qualification = (cleanQual || 'GCSE').replace(/\s*\(9-1\)\s*/gi, '').trim() || 'GCSE';
      const tier = String(details.tier || 'N/A').trim();

      const docId = buildCatalogDocId(board, paperCode, examSeries, 'official');

      const existingDoc = await db.collection('markingSchemes').doc(docId).get();
      if (existingDoc.exists) {
        const existingData = existingDoc.data();
        if (!isAutoPersistedDoc(existingData)) {
          return docId;
        }
        if (this.isMathematicsOrEnglishLanguage(subject, paperCode)) {
          return docId;
        }
        const existingQCount = Object.keys(existingData?.questions || {}).length;
        const newQCount = Object.keys(parsedObj.questions || {}).length;
        const existingVersion = Number(existingData?.autoPersistVersion || 0);
        if (
          existingVersion >= AUTO_PERSIST_SCHEMA_VERSION &&
          existingQCount >= newQCount &&
          existingData?.subQuestionMaxScores
        ) {
          return docId;
        }
      }

      const rawSubScores = parsedObj.subQuestionMaxScores || {};
      const subQuestionMaxScores: Record<string, number> = {};
      for (const [k, v] of Object.entries(rawSubScores)) {
        const cleanKey = String(k).trim().replace(/^0+(?=\d)/, '');
        if (cleanKey) {
          subQuestionMaxScores[cleanKey] = Number(v) || 0;
        }
      }

      // Bind top-level sharedLevelGrids onto LoR questions that lack inline levels before persisting
      const sharedGrids: any[] = Array.isArray(parsedObj.sharedLevelGrids) ? parsedObj.sharedLevelGrids : [];

      const questionsToSave: Record<string, any> = {};
      for (const [qKey, qVal] of Object.entries(parsedObj.questions || {})) {
        const cleanKey = String(qKey).trim().replace(/^0+(?=\d)/, '');
        if (!qVal || typeof qVal !== 'object') {
          questionsToSave[cleanKey] = qVal;
          continue;
        }
        const qObj = qVal as any;
        const fromScores = Number(subQuestionMaxScores[cleanKey]) || Number(rawSubScores[qKey]) || 0;
        const qMarks = fromScores || sumSchemeMarkWeights(qObj.marks);
        if (qMarks > 0 && !subQuestionMaxScores[cleanKey]) {
          subQuestionMaxScores[cleanKey] = qMarks;
        }

        const cleanQuestionEntry: Record<string, any> = {
          answer: qObj.answer ?? '',
          marks: Array.isArray(qObj.marks) ? qObj.marks : [],
        };
        if (qObj.paradigm) cleanQuestionEntry.paradigm = qObj.paradigm;
        if (typeof qObj.contentMaxMarks === 'number' && qObj.contentMaxMarks > 0) {
          cleanQuestionEntry.contentMaxMarks = qObj.contentMaxMarks;
        }
        if (typeof qObj.spagMaxMarks === 'number' && qObj.spagMaxMarks > 0) {
          cleanQuestionEntry.spagMaxMarks = qObj.spagMaxMarks;
        }

        let resolvedLevels = Array.isArray(qObj.levels) && qObj.levels.length > 0 ? qObj.levels : null;
        if (!resolvedLevels && qObj.paradigm === 'LEVEL_OF_RESPONSE' && sharedGrids.length > 0) {
          const targetMax = qObj.contentMaxMarks || qMarks;
          const matchingGrid =
            sharedGrids.find((g: any) => Number(g?.maxMarks) === targetMax) ||
            sharedGrids[0];
          if (Array.isArray(matchingGrid?.levels) && matchingGrid.levels.length > 0) {
            resolvedLevels = matchingGrid.levels;
          }
        }
        if (resolvedLevels) cleanQuestionEntry.levels = resolvedLevels;

        if (Array.isArray(qObj.indicativeContent) && qObj.indicativeContent.length > 0) {
          cleanQuestionEntry.indicativeContent = qObj.indicativeContent;
        }
        if (qObj.guidance) cleanQuestionEntry.guidance = qObj.guidance;

        questionsToSave[cleanKey] = cleanQuestionEntry;
      }

      const summedMarks = Object.values(subQuestionMaxScores).reduce((sum: number, v: any) => sum + (Number(v) || 0), 0);
      const statedPaperTotal = toPositiveInt(
        parsedObj?.examDetails?.paperTotalMarks ?? parsedObj?.examDetails?.totalMarks
      );
      const isMultiOption =
        parsedObj?.examDetails?.hasOptionalQuestions === true ||
        CatalogCompletenessValidator.isMultiOptionPaperSubject(subject, paperCode);
      const totalMarks = isMultiOption && statedPaperTotal && summedMarks > statedPaperTotal ? statedPaperTotal : summedMarks;
      const uniqueBaseQuestions = new Set(Object.keys(questionsToSave).map((k) => getBaseQuestionNumber(k) || k));

      const normalizedExamDetails: Record<string, any> = {
        board,
        subject,
        qualification,
        paperCode,
        tier,
        exam_series: examSeries,
        canonicalSittingKey: canonicalSitting.canonicalSittingKey || undefined,
      };
      if (details.publicationsCode) {
        normalizedExamDetails.publicationsCode = String(details.publicationsCode).trim();
      }
      const sourcePdfSha256 = auditContext?.sourcePdfSha256 || parsedObj?.sourcePdfSha256 || null;

      const nowIso = new Date().toISOString();
      const existingCreatedAt = existingDoc.exists ? existingDoc.data()?.createdAt : null;
      const existingUploadedAt = existingDoc.exists ? existingDoc.data()?.uploadedAt : null;

      await db.collection('markingSchemes').doc(docId).set({
        examDetails: normalizedExamDetails,
        questions: questionsToSave,
        subQuestionMaxScores,
        generalMarkingGuidance: parsedObj.generalMarkingGuidance || '',
        totalQuestions: uniqueBaseQuestions.size,
        totalSubQuestions: Object.keys(questionsToSave).length,
        totalMarks: totalMarks || 100,
        autoPersistVersion: AUTO_PERSIST_SCHEMA_VERSION,
        persistenceType: 'auto',
        persistenceAudit: {
          persistenceType: 'auto',
          source: 'marking_pipeline',
          persistedAt: nowIso,
          triggeredByUserId: auditContext?.userId || null,
          triggeredBySessionId: auditContext?.sessionId || null,
          sourceFileName: auditContext?.sourceFileName || null,
          ...(sourcePdfSha256 ? { sourcePdfSha256 } : {}),
          extractionModel: process.env.AI_MODEL_FAST || 'gemini-helium',
          completenessVerified: Boolean(auditContext?.completeness?.isComplete),
          isPartialCatalog: !auditContext?.completeness?.isComplete,
          completeness: auditContext?.completeness
            ? {
                schemeTotalMarks: auditContext.completeness.schemeTotalMarks,
                expectedTotalMarks: auditContext.completeness.expectedTotalMarks,
                expectedTotalSource: auditContext.completeness.expectedTotalSource,
                baseQuestionCount: auditContext.completeness.baseQuestionCount,
                subQuestionCount: auditContext.completeness.subQuestionCount,
                warnings: auditContext.completeness.warnings,
              }
            : null,
        },
        uploadedAt: existingUploadedAt || nowIso,
        createdAt: existingCreatedAt || nowIso,
      });

      QuestionDetectionService.invalidateSchemesCache();
      console.log(
        `📚 [AUTO-CATALOG] Saved official ${board} ${subject} (${paperCode} - ${examSeries}, ${totalMarks} marks) marking scheme to Firestore markingSchemes/${docId}!`
      );
      return docId;
    } catch (err) {
      console.warn('⚠️ [AUTO-CATALOG] Failed to save official marking scheme to database:', err);
      return null;
    }
  }

  static async saveOfficialExamPaperQuestionsToDatabase(
    parsedScheme: any,
    extractedQuestions: Array<{ questionNumber?: string | null; text?: string; parentText?: string }>,
    isOfficialValidator: (scheme: any) => boolean,
    auditContext?: AutoPersistenceAuditContext,
    opts?: { allowPartialMerge?: boolean }
  ): Promise<void> {
    if (isEvalReadOnlyCatalog()) {
      console.log('🛡️ [EVAL-READONLY] Skipped production catalog write to fullExamPapers.');
      return;
    }
    try {
      if (!isOfficialValidator(parsedScheme)) return;
      if (!Array.isArray(extractedQuestions) || extractedQuestions.length < 3) return;

      const db = getFirestore();
      if (!db) return;

      const details = parsedScheme.examDetails || {};
      const rawBoard = String(details.board || '').trim();
      const board = normalizeExamBoardName(rawBoard) || (/^(?:wjec\s*\/?\s*)?eduqas$/i.test(rawBoard) ? 'WJEC Eduqas' : rawBoard);
      const rawPaperCode = String(details.paperCode || '').trim();
      const paperCode = normalizeFullPaperCode(rawPaperCode) || rawPaperCode.toUpperCase();
      const { subject: cleanSubj, qualification: cleanQual } = cleanSubjectAndQualification(
        details.subject,
        details.qualification,
        { board, paperCode }
      );
      const rawSeries = String(details.exam_series || details.date || 'Unknown').trim();
      const canonicalSitting = canonicalizeExamSeries(rawSeries);
      const examSeries = canonicalSitting.displaySeries || rawSeries;
      const subject = cleanSubj;
      const qualification = (cleanQual || 'GCSE').replace(/\s*\(9-1\)\s*/gi, '').trim() || 'GCSE';
      const tier = String(details.tier || 'N/A').trim();

      const docId = buildCatalogDocId(board, paperCode, examSeries, 'official_paper');

      const rawScores: Record<string, any> = parsedScheme.subQuestionMaxScores || {};
      const schemeScores = new Map<string, number>();
      const schemeDisplayKey = new Map<string, string>();
      for (const [k, v] of Object.entries(rawScores)) {
        const nk = normQuestionKey(k);
        if (!nk) continue;
        schemeScores.set(nk, Number(v) || 0);
        schemeDisplayKey.set(nk, String(k).trim().replace(/^0+(?=\d)/, ''));
      }
      for (const [k, v] of Object.entries(parsedScheme.questions || {})) {
        const nk = normQuestionKey(k);
        if (!nk || schemeScores.has(nk)) continue;
        schemeScores.set(nk, sumSchemeMarkWeights((v as any)?.marks) || 0);
        schemeDisplayKey.set(nk, String(k).trim().replace(/^0+(?=\d)/, ''));
      }
      const totalPaperMarks = Array.from(schemeScores.values()).reduce((s, m) => s + m, 0) || 100;

      const parentStems = new Map<string, string[]>();
      const fallbackParentText = new Map<string, string>();
      const subTexts = new Map<string, string>();
      for (const q of extractedQuestions) {
        const nk = normQuestionKey(String(q.questionNumber || ''));
        const qText = String(q.text || '').trim();
        if (!nk) continue;
        const baseNum = getBaseQuestionNumber(nk) || nk;
        if (nk === baseNum) {
          if (!qText) continue;
          const stems = parentStems.get(baseNum) || [];
          if (!stems.some((s) => s === qText || s.includes(qText))) stems.push(qText);
          parentStems.set(baseNum, stems);
        } else {
          if (qText && !subTexts.has(nk)) subTexts.set(nk, qText);
          const pText = String(q.parentText || '').trim();
          if (pText && !fallbackParentText.has(baseNum)) fallbackParentText.set(baseNum, pText);
        }
      }

      const schemeHasKeys = schemeScores.size > 0;
      const allSubKeys = new Set<string>();
      schemeScores.forEach((_, nk) => allSubKeys.add(nk));
      if (!schemeHasKeys) subTexts.forEach((_, nk) => allSubKeys.add(nk));

      const baseNums = new Set<string>();
      allSubKeys.forEach((nk) => baseNums.add(getBaseQuestionNumber(nk) || nk));
      if (!schemeHasKeys) parentStems.forEach((_, b) => baseNums.add(b));

      const subTextValues = new Set(Array.from(subTexts.values()));
      const missingTextKeys: string[] = [];
      const questionsMap: Record<string, any> = {};

      for (const baseNum of baseNums) {
        const subKeys = Array.from(allSubKeys)
          .filter((nk) => nk !== baseNum && (getBaseQuestionNumber(nk) || nk) === baseNum)
          .sort(compareCanonicalQuestionKeys);

        const sub_questions = subKeys.map((nk) => {
          const displayKey = schemeDisplayKey.get(nk) || nk;
          let relativePart = displayKey.startsWith(baseNum) ? displayKey.slice(baseNum.length) : displayKey;
          if (relativePart.startsWith('.')) relativePart = relativePart.substring(1);
          const text = resolveSubQuestionTextWithChildRollup(nk, baseNum, subTexts, allSubKeys);
          if (!text) missingTextKeys.push(displayKey);
          const marks = schemeScores.get(nk);
          return {
            question_part: relativePart,
            question_text: text,
            marks: marks || undefined,
            ...(text ? {} : { text_missing: true }),
          };
        });

        const stems = (parentStems.get(baseNum) || []).filter((s) => !subTextValues.has(s));
        const stemText = stems.join('\n') || fallbackParentText.get(baseNum) || '';
        if (!stemText && sub_questions.length === 0) continue;

        const subSum = sub_questions.reduce((s, sq) => s + (Number(sq.marks) || 0), 0);
        const parentMarks = sub_questions.length > 0 ? subSum : schemeScores.get(baseNum) || 0;

        questionsMap[baseNum] = {
          question_number: baseNum,
          question_text: stemText,
          marks: parentMarks || undefined,
          sub_questions,
        };
      }

      let questionsArray = Object.values(questionsMap).sort((a: any, b: any) =>
        compareCanonicalQuestionKeys(String(a.question_number), String(b.question_number))
      );
      const allowPartialMerge = Boolean(opts?.allowPartialMerge);
      if (allowPartialMerge) {
        questionsArray = questionsArray.filter((q: any) => {
          const hasParentText = Boolean(String(q?.question_text || '').trim());
          const hasSubText = (q?.sub_questions || []).some((sq: any) => Boolean(String(sq?.question_text || '').trim()));
          return hasParentText || hasSubText;
        });
      }
      let totalSubQuestions = questionsArray.reduce((s: number, q: any) => s + (q.sub_questions?.length || 0), 0);
      let reconciledTotal = questionsArray.reduce((s: number, q: any) => s + (Number(q.marks) || 0), 0);

      const countNonEmptyContent = (qs: any[]): number => {
        let count = 0;
        for (const q of qs || []) {
          if (String(q?.question_text || q?.text || '').trim()) count++;
          for (const sq of q?.sub_questions || []) {
            if (String(sq?.question_text || sq?.text || '').trim()) count++;
          }
        }
        return count;
      };

      const existingSnap = await db.collection('fullExamPapers').doc(docId).get();
      if (existingSnap.exists) {
        const existingData = existingSnap.data();
        if (!isAutoPersistedDoc(existingData)) return;
        const isUpgradingQpOnly = existingData?.hasMarkingScheme === false;
        if (!isUpgradingQpOnly && this.isMathematicsOrEnglishLanguage(subject, paperCode)) return;
        const existingQuestions: any[] = Array.isArray(existingData?.questions)
          ? existingData!.questions
          : Object.values(existingData?.questions || {});
        const existingSubCount = existingQuestions.reduce((s: number, q: any) => s + (q?.sub_questions?.length || 0), 0);
        const existingVersion = Number(existingData?.autoPersistVersion || 0);

        if (allowPartialMerge) {
          const prevNonEmpty = countNonEmptyContent(existingQuestions);
          const mergedByBase = new Map<string, any>();
          for (const eq of existingQuestions) {
            const bn = String(eq?.question_number || '').trim();
            if (bn) mergedByBase.set(bn, JSON.parse(JSON.stringify(eq)));
          }
          for (const nq of questionsArray) {
            const bn = String(nq?.question_number || '').trim();
            if (!bn) continue;
            const prev = mergedByBase.get(bn);
            if (!prev) {
              mergedByBase.set(bn, nq);
              continue;
            }
            if (!String(prev.question_text || '').trim() && String(prev.text || '').trim()) {
              prev.question_text = String(prev.text).trim();
            }
            if (!String(prev.question_text || '').trim() && String(nq.question_text || '').trim()) {
              prev.question_text = nq.question_text;
            }
            if (!prev.marks && nq.marks) prev.marks = nq.marks;
            const prevSubs: any[] = (Array.isArray(prev.sub_questions) ? prev.sub_questions : []).map((s: any) => ({
              ...s,
              question_part: String(s?.question_part || s?.part || ''),
              question_text: String(s?.question_text || s?.text || ''),
            }));
            const prevSubByPart = new Map(prevSubs.map((s: any) => [String(s?.question_part || ''), s]));
            for (const nsq of nq.sub_questions || []) {
              const part = String(nsq?.question_part || '');
              const existingSub = prevSubByPart.get(part);
              if (!existingSub) {
                prevSubs.push(nsq);
                prevSubByPart.set(part, nsq);
              } else if ((!String(existingSub.question_text || '').trim() || existingSub.text_missing) && String(nsq.question_text || '').trim()) {
                existingSub.question_text = nsq.question_text;
                delete existingSub.text_missing;
                if (!existingSub.marks && nsq.marks) existingSub.marks = nsq.marks;
              }
            }
            prev.sub_questions = prevSubs.sort((a: any, b: any) =>
              compareCanonicalQuestionKeys(`${bn}${a.question_part}`, `${bn}${b.question_part}`)
            );
          }
          const mergedArr = Array.from(mergedByBase.values()).sort((a: any, b: any) =>
            compareCanonicalQuestionKeys(String(a.question_number), String(b.question_number))
          );
          const nextNonEmpty = countNonEmptyContent(mergedArr);
          if (!isUpgradingQpOnly && nextNonEmpty <= prevNonEmpty) {
            return;
          }
          questionsArray = mergedArr;
          totalSubQuestions = questionsArray.reduce((s: number, q: any) => s + (q.sub_questions?.length || 0), 0);
          reconciledTotal = questionsArray.reduce((s: number, q: any) => s + (Number(q.marks) || 0), 0);
        } else if (
          !isUpgradingQpOnly &&
          existingVersion >= AUTO_PERSIST_SCHEMA_VERSION &&
          existingQuestions.length >= questionsArray.length &&
          existingSubCount >= totalSubQuestions
        ) {
          return;
        }
      }

      if (missingTextKeys.length > 0) {
        console.warn(
          `⚠️ [AUTO-CATALOG] ${missingTextKeys.length} sub-question(s) present in mark scheme but no stem text was extracted: ${missingTextKeys.join(', ')} (saved with text_missing=true)`
        );
      }
      if (totalSubQuestions >= 4 && missingTextKeys.length / totalSubQuestions > 0.5) {
        console.warn(
          `🚫 [AUTO-CATALOG] Skipping QP persistence for ${docId}: ${missingTextKeys.length}/${totalSubQuestions} sub-questions missing stem text (>50%) — refusing to save corrupted QP.`
        );
        return;
      }
      if (schemeHasKeys && reconciledTotal !== totalPaperMarks) {
        console.warn(`⚠️ [AUTO-CATALOG] Reconciled question marks (${reconciledTotal}) != mark scheme total (${totalPaperMarks}) for ${docId}`);
      }
      if (questionsArray.length < 2) return;

      const nowIso = new Date().toISOString();
      const existingCreatedAt = existingSnap.exists ? existingSnap.data()?.createdAt : null;

      const paperPartMatch = paperCode.match(/\/(\d+)/);
      const paperNumStr = paperPartMatch ? `Paper ${paperPartMatch[1]}` : paperCode;
      const paperTitle = `${board} ${qualification} ${subject} ${paperNumStr}${tier && tier !== 'N/A' ? ` (${tier})` : ''}`
        .replace(/\s+/g, ' ')
        .trim();

      const persistedTotalMarks = reconciledTotal > 0 ? reconciledTotal : totalPaperMarks;

      const metadataBlock = {
        exam_board: board,
        subject,
        paper_title: paperTitle,
        tier,
        exam_code: paperCode,
        qualification,
        exam_series: examSeries,
        canonicalSittingKey: canonicalSitting.canonicalSittingKey || undefined,
        total_questions: questionsArray.length,
        total_marks: persistedTotalMarks,
      };

      await db.collection('fullExamPapers').doc(docId).set({
        metadata: metadataBlock,
        questions: questionsArray,
        totalQuestions: questionsArray.length,
        totalSubQuestions,
        totalMarks: persistedTotalMarks,
        hasMarkingScheme: true,
        autoPersistVersion: AUTO_PERSIST_SCHEMA_VERSION,
        persistenceType: 'auto',
        persistenceAudit: {
          persistenceType: 'auto',
          source: 'marking_pipeline',
          persistedAt: nowIso,
          triggeredByUserId: auditContext?.userId || null,
          triggeredBySessionId: auditContext?.sessionId || null,
          sourceFileName: auditContext?.sourceFileName || null,
          extractionModel: process.env.AI_MODEL_FAST || 'gemini-helium',
          completenessVerified: Boolean(auditContext?.completeness?.isComplete),
          isPartialCatalog: !auditContext?.completeness?.isComplete,
          completeness: auditContext?.completeness
            ? {
                schemeTotalMarks: auditContext.completeness.schemeTotalMarks,
                expectedTotalMarks: auditContext.completeness.expectedTotalMarks,
                expectedTotalSource: auditContext.completeness.expectedTotalSource,
                baseQuestionCount: auditContext.completeness.baseQuestionCount,
                subQuestionCount: auditContext.completeness.subQuestionCount,
                warnings: auditContext.completeness.warnings,
              }
            : null,
        },
        createdAt: existingCreatedAt || nowIso,
      });

      QuestionDetectionService.invalidatePapersCache();
      console.log(
        `📄 [AUTO-CATALOG] Saved ${questionsArray.length} questions / ${totalSubQuestions} sub-questions (${reconciledTotal} marks) to Firestore fullExamPapers/${docId}!`
      );
    } catch (err) {
      console.warn('⚠️ [AUTO-CATALOG] Failed to save official exam paper questions to database:', err);
    }
  }

  /**
   * Persists a verified complete official Question Paper to `fullExamPapers` even when NO
   * marking scheme exists in the DB or upload yet. Tagged with `hasMarkingScheme: false`
   * so downstream consumers never assume a DB scheme exists, and upgraded automatically
   * whenever a verified mark scheme is later cataloged.
   */
  static async saveStandaloneQuestionPaperToDatabase(params: {
    board: string;
    paperCode: string;
    examSeries: string;
    subject?: string;
    qualification?: string;
    tier?: string;
    extractedQuestions: Array<{ questionNumber?: string | null; text?: string; parentText?: string; marks?: number | null }>;
    questionMarksMap: Map<string, number>;
    totalMarks: number;
    extractedMarksSum: number;
    auditContext?: AutoPersistenceAuditContext;
  }): Promise<boolean> {
    if (isEvalReadOnlyCatalog()) {
      console.log('🛡️ [EVAL-READONLY] Skipped production standalone QP write to fullExamPapers.');
      return false;
    }
    try {
      const db = getFirestore();
      if (!db) return false;

      const {
        board: rawBoard,
        paperCode: rawPaperCode,
        examSeries,
        subject = 'General',
        qualification = 'GCSE',
        tier = 'N/A',
        extractedQuestions,
        questionMarksMap,
        totalMarks,
        extractedMarksSum,
        auditContext,
      } = params;

      if (!rawBoard || !rawPaperCode || !examSeries) return false;

      const board = normalizeExamBoardName(rawBoard) || rawBoard;
      const paperCode = normalizeFullPaperCode(rawPaperCode) || rawPaperCode.toUpperCase();
      const canonicalSitting = canonicalizeExamSeries(examSeries);
      const displaySeries = canonicalSitting.displaySeries || examSeries;
      const docId = buildCatalogDocId(board, paperCode, examSeries, 'official_paper');

      const existingSnap = await db.collection('fullExamPapers').doc(docId).get();
      if (existingSnap.exists) {
        return false; // Never overwrite any existing paper (curated or already cataloged)
      }

      const questionsMap: Record<string, any> = {};

      for (const q of extractedQuestions || []) {
        const nk = normQuestionKey(String(q.questionNumber || ''));
        if (!nk) continue;
        const base = getBaseQuestionNumber(nk) || nk;
        if (!/^\d+$/.test(base)) continue;

        if (!questionsMap[base]) {
          questionsMap[base] = {
            question_number: base,
            question_text: '',
            marks: questionMarksMap.get(base) || undefined,
            sub_questions: [] as any[],
          };
        }

        const text = String(q.text || '').trim();
        if (nk === base) {
          if (text && !questionsMap[base].question_text) questionsMap[base].question_text = text;
        } else {
          if (q.parentText && !questionsMap[base].question_text) {
            questionsMap[base].question_text = String(q.parentText).trim();
          }
          const partSuffix = nk.slice(base.length).replace(/^\./, '');
          if (partSuffix && !questionsMap[base].sub_questions.some((s: any) => s.question_part === partSuffix)) {
            questionsMap[base].sub_questions.push({
              question_part: partSuffix,
              question_text: text || `Question ${nk}`,
              marks: questionMarksMap.get(nk) || undefined,
            });
          }
        }
      }

      const questionsArray = Object.values(questionsMap)
        .map((q: any) => ({
          ...q,
          sub_questions: (q.sub_questions || []).sort((a: any, b: any) =>
            compareCanonicalQuestionKeys(`${q.question_number}${a.question_part}`, `${q.question_number}${b.question_part}`)
          ),
        }))
        .sort((a: any, b: any) => compareCanonicalQuestionKeys(String(a.question_number), String(b.question_number)));

      if (questionsArray.length < 3) return false;
      const totalSubQuestions = questionsArray.reduce((s: number, q: any) => s + (q.sub_questions?.length || 0), 0);

      const nowIso = new Date().toISOString();
      const paperPartMatch = paperCode.match(/\/(\d+)/);
      const paperNumStr = paperPartMatch ? `Paper ${paperPartMatch[1]}` : paperCode;
      const paperTitle = `${board} ${qualification} ${subject} ${paperNumStr}${tier && tier !== 'N/A' ? ` (${tier})` : ''}`
        .replace(/\s+/g, ' ')
        .trim();

      const metadataBlock = {
        exam_board: board,
        subject,
        paper_title: paperTitle,
        tier,
        exam_code: paperCode,
        qualification,
        exam_series: examSeries,
        canonicalSittingKey: canonicalSitting.canonicalSittingKey || undefined,
        total_questions: questionsArray.length,
        total_marks: totalMarks,
      };

      await db.collection('fullExamPapers').doc(docId).set({
        metadata: metadataBlock,
        questions: questionsArray,
        totalQuestions: questionsArray.length,
        totalSubQuestions,
        totalMarks,
        extractedMarksSum,
        hasMarkingScheme: false,
        autoPersistVersion: AUTO_PERSIST_SCHEMA_VERSION,
        persistenceType: 'auto',
        persistenceAudit: {
          persistenceType: 'auto',
          source: 'auto_catalog_qp_only',
          persistedAt: nowIso,
          triggeredByUserId: auditContext?.userId || null,
          triggeredBySessionId: auditContext?.sessionId || null,
          sourceFileName: auditContext?.sourceFileName || null,
          extractionModel: process.env.AI_MODEL_LITE || 'gemini-3.5-flash-lite',
          completenessVerified: true,
        },
        createdAt: nowIso,
      });

      QuestionDetectionService.invalidatePapersCache();
      console.log(
        `📄 [AUTO-CATALOG QP-ONLY] Saved ${questionsArray.length} questions / ${totalSubQuestions} sub-questions (${totalMarks} paper marks, ${extractedMarksSum} extracted) to Firestore fullExamPapers/${docId} (hasMarkingScheme=false)!`
      );
      return true;
    } catch (err) {
      console.warn('⚠️ [AUTO-CATALOG QP-ONLY] Failed to save standalone official question paper:', err);
      return false;
    }
  }

  static async findCatalogedSchemeByPaperHint(
    paperCodeHint?: string,
    subjectHint?: string,
    examSeriesHint?: string,
    options?: { requireExplicitSeriesIfAmbiguous?: boolean }
  ): Promise<any | null> {
    if (isEvalColdCache()) return null;
    try {
      const rawHint = String(paperCodeHint || '').trim();
      if (!rawHint) return null;

      const normCode = (c: string) => String(c || '').trim().toUpperCase().replace(/[-_\s]+/g, '/');
      const delimCodeRegex = /(?<![0-9A-Z])([A-Z0-9]\d{3}[A-Z]\d{2}[\/\-_]\d|[0-9A-Z]{4,6}(?:[\/\-_][0-9A-Z]{1,3}){1,2})(?![0-9A-Z])/gi;
      const spaceCodeRegex = /(?<![0-9A-Z])([0-9A-Z]{4,6}(?:\s+(?:[0-9]{1,3}[A-Z]?|[A-Z][0-9]{1,2}|[A-Z])){1,2})(?![0-9A-Z])/gi;
      const rawMatches = [
        ...Array.from(rawHint.matchAll(delimCodeRegex), (m) => normCode(m[1])),
        ...Array.from(rawHint.matchAll(spaceCodeRegex), (m) => normCode(m[1])),
      ];
      const candidates = Array.from(
        new Set((rawMatches.length > 0 ? rawMatches : [normCode(rawHint)]).filter((c) => c.length >= 4 && /[0-9]/.test(c)))
      ).sort((a, b) => {
        const segDiff = b.split('/').length - a.split('/').length;
        return segDiff !== 0 ? segDiff : b.length - a.length;
      });
      if (candidates.length === 0) return null;

      const schemes = await QuestionDetectionService.getInstance().getMarkingSchemesList();
      if (!schemes || schemes.length === 0) return null;

      let matchingCodeSchemes: any[] = [];
      for (const candidate of candidates) {
        const exact = schemes.filter((s: any) => {
          const sCode = normCode(s?.examDetails?.paperCode || s?.examDetails?.paper || '');
          return sCode === candidate;
        });
        if (exact.length > 0) {
          matchingCodeSchemes = exact;
          break;
        }
      }
      if (matchingCodeSchemes.length === 0) return null;

      matchingCodeSchemes = matchingCodeSchemes.filter((s: any) => {
        const d = s?.examDetails || {};
        if (d.isOfficial === false || d.isUnofficialOrPractice === true || d.isPractice === true || d.isMock === true) {
          return false;
        }
        const meta = [
          d.title,
          d.paperTitle,
          d.name,
          d.source,
          d.publisher,
          d.author,
          d.exam_series,
          d.date,
          d.notes,
          d.disclaimer,
          d.sourceDisclaimer,
          s?.title,
          s?.source,
          s?.generalMarkingGuidance,
          s?.documentCompleteness?.reason,
        ]
          .filter(Boolean)
          .join(' ');
        return !hasUnofficialPaperIndicators(meta);
      });
      if (matchingCodeSchemes.length === 0) return null;

      let filtered = matchingCodeSchemes;
      if (examSeriesHint && String(examSeriesHint).trim()) {
        const hintStr = String(examSeriesHint).trim();
        filtered = filtered.filter((s: any) => {
          const sSeries = String(s?.examDetails?.exam_series || s?.examDetails?.date || '').trim();
          const sBoard = String(s?.examDetails?.board || s?.metadata?.exam_board || '').trim();
          return isStrictSeriesMatch(hintStr, sSeries, sBoard);
        });
        if (filtered.length === 0) return null;
      }

      if (subjectHint && String(subjectHint).trim()) {
        const compatible = filtered.filter((s: any) => areSubjectsCompatible(subjectHint, s?.examDetails?.subject));
        if (compatible.length === 0) return null;
        const normSubj = (x?: string) => cleanSubjectAndQualification(x).subject.toLowerCase().trim();
        const targetSubj = normSubj(subjectHint);
        const exactSubj = compatible.filter((s: any) => normSubj(s?.examDetails?.subject) === targetSubj);
        filtered = exactSubj.length > 0 ? exactSubj : compatible;
      }

      const validCandidates = filtered.filter((s: any) => s?.questions && Object.keys(s.questions).length > 0);
      if (validCandidates.length === 0) return null;

      const requireExplicitSeries = options?.requireExplicitSeriesIfAmbiguous !== false;
      const hasExplicitYear = Boolean(examSeriesHint && /\b20\d{2}\b/.test(String(examSeriesHint)));
      if (requireExplicitSeries && !hasExplicitYear && validCandidates.length > 1) {
        const distinctSeries = new Set(
          validCandidates
            .map((s: any) => canonicalizeExamSeries(s?.examDetails?.exam_series || s?.examDetails?.date || '').canonicalSittingKey)
            .filter(Boolean)
        );
        if (distinctSeries.size > 1) {
          return null;
        }
      }

      const chosen = validCandidates[0];
      return {
        id: chosen.id,
        examDetails: chosen.examDetails,
        questions: chosen.questions,
        subQuestionMaxScores: chosen.subQuestionMaxScores || {},
        generalMarkingGuidance: chosen.generalMarkingGuidance || '',
      };
    } catch (err) {
      console.warn('⚠️ [AUTO-CATALOG] Cataloged scheme lookup failed:', err);
      return null;
    }
  }
}
