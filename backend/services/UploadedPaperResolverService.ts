import crypto from 'crypto';
import type { Express } from 'express-serve-static-core';
import {
  compareCanonicalQuestionKeys,
  hasUnofficialPaperIndicators,
  inferExamBoardFromCode,
  inferQualificationFromCode,
  inferSubjectFromCode,
  isArchiveHostWatermarkOnly,
  normQuestionKey,
  normalizeExamBoardName,
  normalizeFullPaperCode,
  resolvePaperIdentity,
} from '../domain/curriculum/index.js';
import {
  buildStructureMapsFromQuestions,
  type DigitalPaperQuestion,
} from '../domain/marking/QuestionBudgetResolver.js';
import { getBaseQuestionNumber } from '../utils/TextNormalizationUtils.js';
import { UserFacingError } from '../utils/UserFacingError.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import type UsageTracker from '../utils/UsageTracker.js';
import { ExamReferenceService } from './ExamReferenceService.js';
import { dispatchAutoCatalogJob } from './marking/catalog/AutoCatalogEngine.js';
import { DigitalPaperStructureService } from './marking/DigitalPaperStructureService.js';
import { MarkingSchemeParserService } from './marking/MarkingSchemeParserService.js';
import { PreInspectService } from './marking/PreInspectService.js';
import { hasVerifiedUnofficialGeometryFlag } from './marking/MarkingHelpers.js';
import { hasSeriesConflict, isCovid2020RescheduledSeriesMatch } from './marking/questionDetectionService.js';
import { verifySchemeAlignment } from './marking/SchemeAlignmentVerifier.js';
import {
  buildIntakePdfArtifact,
  isDigitalPdfForAutoCatalog,
  type IntakePdfArtifact,
} from './marking/stages/PipelineTypes.js';
import PdfProcessingService from './pdf/PdfProcessingService.js';

export interface CoverMetadataFromText {
  paperStatedTotal: number | null;
  detectedPaperCode: string | null;
  detectedExamSeries: string | null;
  detectedBoard: string | null;
  isMarkSchemeOnly: boolean;
  isUnofficial: boolean;
}

export interface ResolvedUploadedPlainPaper {
  paperDoc: {
    id: string;
    metadata: {
      exam_board: string;
      exam_code: string;
      exam_series: string;
      subject: string;
      qualification: string;
      tier: string;
      total_marks?: number;
      [key: string]: any;
    };
    questions: Array<{
      question_number: string;
      question_text: string;
      marks: number;
      sub_questions: Array<{
        question_part: string;
        question_text: string;
        marks: number;
      }>;
    }>;
    sourceExtracts: any;
    examinerReport: any;
  };
  schemeData: any | null;
  schemeResult: { id: string; data: any } | null;
  meta: {
    exam_board: string;
    exam_code: string;
    exam_series: string;
    subject: string;
    qualification: string;
    tier: string;
    total_marks?: number;
    [key: string]: any;
  };
  catalogDispatched: boolean;
}

const MONTH_NAME_REGEX =
  'January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec|Summer|Winter|Autumn|Spring';

const FULL_MONTH_MAP: Record<string, string> = {
  jan: 'January',
  january: 'January',
  feb: 'February',
  february: 'February',
  mar: 'March',
  march: 'March',
  apr: 'April',
  april: 'April',
  may: 'May',
  jun: 'June',
  june: 'June',
  jul: 'July',
  july: 'July',
  aug: 'August',
  august: 'August',
  sep: 'September',
  sept: 'September',
  september: 'September',
  oct: 'October',
  october: 'October',
  nov: 'November',
  november: 'November',
  dec: 'December',
  december: 'December',
  summer: 'Summer',
  winter: 'Winter',
  autumn: 'Autumn',
  spring: 'Spring',
};

function sumMarkEntries(marks: any): number {
  if (typeof marks === 'number' && Number.isFinite(marks) && marks > 0) return marks;
  if (!Array.isArray(marks)) return 0;
  let sum = 0;
  for (const m of marks) {
    if (m && typeof m === 'object') {
      const val = Number(m.marks ?? m.mark ?? m.weight ?? m.value ?? 0);
      if (Number.isFinite(val) && val > 0) sum += val;
      else if (m.code || m.mark_code || m.type) sum += 1;
    }
  }
  return sum;
}

/**
 * Normalizes a Firestore `markingSchemes` document (including legacy curated docs where
 * `questions` may be an Array or metadata lives under `metadata` instead of `examDetails`)
 * into the canonical shape expected by `CatalogCompletenessValidator` and `ExamCatalogRepository`.
 */
export function normalizeDbSchemeForCatalog(schemeData: any): any {
  if (!schemeData || typeof schemeData !== 'object') return schemeData;

  const rawDetails = schemeData.examDetails || schemeData.metadata || {};
  const rawBoard = String(rawDetails.board || rawDetails.exam_board || '').trim();
  const rawPaperCode = String(rawDetails.paperCode || rawDetails.exam_code || rawDetails.code || '').trim();
  const paperCode = normalizeFullPaperCode(rawPaperCode) || rawPaperCode;
  const rawSubject = String(rawDetails.subject || '').trim();
  const subject = rawSubject || inferSubjectFromCode(paperCode) || 'General';
  const rawSeries = String(rawDetails.exam_series || rawDetails.series || rawDetails.date || '').trim();
  const rawQual = String(rawDetails.qualification || '').trim();
  const qualification = rawQual || inferQualificationFromCode(paperCode) || 'GCSE';
  const tier = String(rawDetails.tier || 'N/A').trim();
  const board = normalizeExamBoardName(rawBoard) || rawBoard;

  const examDetails = {
    ...rawDetails,
    board,
    paperCode,
    subject,
    qualification,
    exam_series: rawSeries,
    tier,
  };

  let questionsRecord: Record<string, any> = {};
  if (Array.isArray(schemeData.questions)) {
    for (const q of schemeData.questions) {
      if (!q || typeof q !== 'object') continue;
      const key = String(q.question_number ?? q.questionNumber ?? q.number ?? '').trim();
      if (!key) continue;
      questionsRecord[key] = q;
    }
  } else if (schemeData.questions && typeof schemeData.questions === 'object') {
    questionsRecord = { ...schemeData.questions };
  }

  const subQuestionMaxScores: Record<string, number> =
    schemeData.subQuestionMaxScores && typeof schemeData.subQuestionMaxScores === 'object'
      ? { ...schemeData.subQuestionMaxScores }
      : {};

  if (Object.keys(subQuestionMaxScores).length === 0) {
    for (const [qKey, qVal] of Object.entries(questionsRecord)) {
      if (!qVal || typeof qVal !== 'object') continue;
      const explicitMax = Number(
        (qVal as any).max_marks ?? (qVal as any).maxMarks ?? (qVal as any).total_marks ?? (qVal as any).totalMarks
      );
      if (Number.isFinite(explicitMax) && explicitMax > 0) {
        subQuestionMaxScores[qKey] = explicitMax;
        continue;
      }
      const fromMarks = sumMarkEntries((qVal as any).marks ?? (qVal as any).question_marks);
      if (fromMarks > 0) {
        subQuestionMaxScores[qKey] = fromMarks;
      }
    }
  }

  return {
    ...schemeData,
    examDetails,
    questions: questionsRecord,
    subQuestionMaxScores,
  };
}

/**
 * Extracts lightweight cover metadata, mark-scheme-only guard signals, and unofficial indicators
 * from the first pages of an uploaded PDF (and optional filename fallback).
 */
export function detectCoverMetadataFromText(coverText: string, fileName?: string): CoverMetadataFromText {
  const cleanCover = String(coverText || '').replace(/\s+/g, ' ').trim();
  const cleanFile = String(fileName || '').replace(/[_\-.]+/g, ' ').trim();
  const combined = [cleanCover, cleanFile].filter(Boolean).join(' ');

  // 1. Total marks stated on cover (bounded to realistic 15..300 range)
  let paperStatedTotal: number | null = null;
  const totalPatterns = [
    /\btotal\s+mark(?:s)?\s+for\s+this\s+paper\s+(?:is|:|=)\s*(\d{2,3})\b/i,
    /\btotal\s+marks?\s*(?::|=|is)\s*(\d{2,3})\b/i,
    /\[\s*total\s*:?\s*(\d{2,3})\s*(?:marks?)?\s*\]/i,
    /\bmaximum\s+mark(?:s)?\s*(?::|=|is)\s*(\d{2,3})\b/i,
  ];
  for (const re of totalPatterns) {
    const m = cleanCover.match(re);
    if (m) {
      const val = parseInt(m[1], 10);
      if (Number.isFinite(val) && val >= 15 && val <= 300) {
        paperStatedTotal = val;
        break;
      }
    }
  }

  // 2. Paper code extraction (common UK & international codes)
  let detectedPaperCode: string | null = null;
  const codePatterns = [
    // e.g. WBI11/01, WCH12/01, WEC11/01, WMA11/01, 4MA1/1HR, 1MA1/2H, 9MA0/02, 8300/1H, 8700/1, 9701/22, 0580/42, J560/04, H240/01
    /\b([A-Z]\d{3}\s*[/\-]\s*\d{1,2}[A-Z]{0,2})\b/,
    /\b([A-Z]{3}\d{2}\s*[/\-]\s*\d{1,2}[A-Z]{0,2})\b/,
    /\b(\d[A-Z]{2}\d\s*[/\-]\s*\d{1,2}[A-Z]{0,2})\b/,
    /\b(\d{4}\s*[/\-]\s*\d{1,2}[A-Z]{0,2})\b/,
  ];
  for (const source of [cleanCover, cleanFile]) {
    if (detectedPaperCode) break;
    const upperSource = source.toUpperCase();
    for (const re of codePatterns) {
      const m = upperSource.match(re);
      if (m) {
        const candidate = m[1].replace(/\s+/g, '').replace(/-/g, '/');
        // Filter out accidental year-like matches such as 2020/01
        if (/^(19|20)\d{2}\//.test(candidate)) continue;
        detectedPaperCode = normalizeFullPaperCode(candidate) || candidate;
        break;
      }
    }
  }

  // 3. Exam series extraction (e.g. January 2020, May/June 2023, June 2024)
  let detectedExamSeries: string | null = null;
  const seriesRegex = new RegExp(
    `\\b(${MONTH_NAME_REGEX})(?:\\s*/\\s*(${MONTH_NAME_REGEX}))?\\s+(20\\d{2})\\b`,
    'i'
  );
  for (const source of [cleanCover, cleanFile]) {
    const m = source.match(seriesRegex);
    if (m) {
      const first = FULL_MONTH_MAP[m[1].toLowerCase()] || m[1];
      const second = m[2] ? FULL_MONTH_MAP[m[2].toLowerCase()] || m[2] : '';
      detectedExamSeries = second ? `${first}/${second} ${m[3]}` : `${first} ${m[3]}`;
      break;
    }
  }

  // 4. Exam board hint
  let detectedBoard: string | null = null;
  if (/\bpearson\s+edexcel\b/i.test(combined)) detectedBoard = 'Pearson Edexcel';
  else if (/\bedexcel\b/i.test(combined)) detectedBoard = 'Edexcel';
  else if (/\boxford\s*aqa\b/i.test(combined)) detectedBoard = 'OxfordAQA';
  else if (/\baqa\b/i.test(combined)) detectedBoard = 'AQA';
  else if (/\bwjec\s+eduqas\b/i.test(combined) || /\beduqas\b/i.test(combined)) detectedBoard = 'WJEC Eduqas';
  else if (/\bwjec\b/i.test(combined)) detectedBoard = 'WJEC';
  else if (/\bocr\b/i.test(combined)) detectedBoard = 'OCR';
  else if (/\bcambridge\b|\bcaie\b|\bcie\b/i.test(combined)) detectedBoard = 'CIE';
  else if (/\bsqa\b/i.test(combined)) detectedBoard = 'SQA';
  else if (/\bccea\b/i.test(combined)) detectedBoard = 'CCEA';
  else if (detectedPaperCode) {
    detectedBoard = inferExamBoardFromCode(detectedPaperCode) || null;
  }

  // 5. Mark-scheme-only detection (must strongly match MS headers and NOT look like a student question paper)
  const hasMsTitle = /\b(mark\s+scheme|marking\s+instructions|marking\s+guidelines|scoring\s+guidelines)\b/i.test(cleanCover);
  const hasMsTableOrGuidance =
    /\b(general\s+marking\s+guidance|general\s+marking\s+principles|examiner\s+guidance|indicative\s+content|allow\s+alternative|ecf\s+applies)\b/i.test(cleanCover) ||
    /\bquestion\s+(?:number|no\.?)\s+answer\s+(?:additional\s+guidance\s+)?mark(?:s)?\b/i.test(cleanCover);
  const hasStrongQpSignals =
    /\b(answer\s+all\s+questions|write\s+your\s+answers?\s+in\s+the\s+spaces?\s+provided|candidate\s+surname|do\s+not\s+write\s+in\s+this\s+area|time\s+allowed\s*:|instructions\s+to\s+candidates|fill\s+in\s+the\s+boxes)\b/i.test(cleanCover);
  const isMarkSchemeOnly = Boolean(hasMsTitle && hasMsTableOrGuidance && !hasStrongQpSignals);

  // 6. Unofficial / practice paper detection (ignoring benign past-paper archive host watermarks)
  const isUnofficial = Boolean(
    cleanCover &&
    hasUnofficialPaperIndicators(cleanCover) &&
    !isArchiveHostWatermarkOnly(cleanCover)
  );

  return {
    paperStatedTotal,
    detectedPaperCode,
    detectedExamSeries,
    detectedBoard,
    isMarkSchemeOnly,
    isUnofficial,
  };
}

/**
 * Groups flat `DigitalPaperQuestion[]` entries into the nested `fullExamPapers` document shape
 * consumed by `ModelAnswerController` and `MarkingSchemeController`.
 */
export function buildPaperDocFromExtractedQuestions(
  extractedQuestions: Array<{ questionNumber?: string | null; text?: string; parentText?: string; marks?: number | null }>,
  meta: ResolvedUploadedPlainPaper['meta'],
  sourceExtracts: any = null,
  examinerReport: any = null
): ResolvedUploadedPlainPaper['paperDoc'] {
  const parentStems = new Map<string, string[]>();
  const fallbackParentText = new Map<string, string>();
  const parentMarksMap = new Map<string, number>();
  const subEntriesByBase = new Map<string, Array<{ nk: string; displayPart: string; text: string; marks: number }>>();
  const baseSet = new Set<string>();

  for (const q of extractedQuestions || []) {
    const rawNum = String(q?.questionNumber || '').trim();
    const nk = normQuestionKey(rawNum);
    if (!nk) continue;
    const baseNum = getBaseQuestionNumber(nk) || nk;
    baseSet.add(baseNum);

    const text = String(q?.text || '').trim();
    const marksVal = Number(q?.marks);
    const positiveMarks = Number.isFinite(marksVal) && marksVal > 0 ? marksVal : 0;

    if (nk === baseNum) {
      if (text) {
        const list = parentStems.get(baseNum) || [];
        if (!list.some((s) => s === text || s.includes(text))) list.push(text);
        parentStems.set(baseNum, list);
      }
      if (positiveMarks > 0) {
        parentMarksMap.set(baseNum, Math.max(parentMarksMap.get(baseNum) || 0, positiveMarks));
      }
    } else {
      const displayRaw = rawNum.replace(/^Q/i, '').replace(/^0+(?=\d)/, '');
      let part = displayRaw.startsWith(baseNum) ? displayRaw.slice(baseNum.length) : nk.slice(baseNum.length);
      part = part.replace(/^\./, '').trim() || nk.slice(baseNum.length);
      const list = subEntriesByBase.get(baseNum) || [];
      if (!list.some((entry) => entry.nk === nk)) {
        list.push({ nk, displayPart: part, text, marks: positiveMarks });
        subEntriesByBase.set(baseNum, list);
      }
      const pText = String(q?.parentText || '').trim();
      if (pText && !fallbackParentText.has(baseNum)) {
        fallbackParentText.set(baseNum, pText);
      }
    }
  }

  const sortedBases = Array.from(baseSet).sort(compareCanonicalQuestionKeys);
  const questions = sortedBases.map((baseNum) => {
    const subList = (subEntriesByBase.get(baseNum) || []).sort((a, b) =>
      compareCanonicalQuestionKeys(a.nk, b.nk)
    );
    const subTextsSet = new Set(subList.map((s) => s.text).filter(Boolean));
    const stems = (parentStems.get(baseNum) || []).filter((s) => !subTextsSet.has(s));
    const stemText = stems.join('\n').trim() || fallbackParentText.get(baseNum) || '';
    const subSum = subList.reduce((sum, s) => sum + (s.marks || 0), 0);
    const marks = subSum > 0 ? subSum : (parentMarksMap.get(baseNum) || 0);

    return {
      question_number: baseNum,
      question_text: stemText,
      marks,
      sub_questions: subList.map((s) => ({
        question_part: s.displayPart,
        question_text: s.text,
        marks: s.marks,
      })),
    };
  });

  return {
    id: 'uploaded_plain_paper',
    metadata: meta,
    questions,
    sourceExtracts,
    examinerReport,
  };
}

function getSchemeTotalMarks(schemeData: any): number {
  if (!schemeData || typeof schemeData !== 'object') return 0;
  const directTotal = Number(schemeData.totalMarks ?? schemeData.examDetails?.total_marks ?? schemeData.metadata?.total_marks);
  if (Number.isFinite(directTotal) && directTotal > 0) return directTotal;
  const subScores = schemeData.subQuestionMaxScores;
  if (subScores && typeof subScores === 'object') {
    const sum = (Object.values(subScores) as any[]).reduce<number>((acc, v) => acc + (Number(v) || 0), 0);
    if (sum > 0) return sum;
  }
  return 0;
}

/**
 * Groups a normalized DB `markingSchemes` object by base question number into the shape
 * consumed by `verifySchemeAlignment` / `buildSchemeExcerptFromEntry`.
 */
export function buildAlignmentSchemesMapFromNormalizedScheme(normalizedScheme: any): Map<string, any> {
  const map = new Map<string, any>();
  const rawQuestions = normalizedScheme?.questions;
  if (!rawQuestions || typeof rawQuestions !== 'object') return map;

  for (const [rawKey, rawVal] of Object.entries(rawQuestions)) {
    if (!rawVal || typeof rawVal !== 'object') continue;
    const baseNum =
      getBaseQuestionNumber(rawKey) || rawKey.replace(/^q\s*/i, '').replace(/^0+(?=\d)/, '').trim();
    if (!baseNum) continue;

    const val = rawVal as any;
    const existing =
      map.get(baseNum) || {
        questionNumber: baseNum,
        totalMarks: 0,
        questionMarks: {
          subQuestionAnswersMap: {} as Record<string, string>,
          subQuestionMarks: {} as Record<string, any>,
        },
        subQuestionMetadata: {} as Record<string, any>,
        indicativeContent: [] as string[],
        levels: [] as any[],
      };

    const answerStr = String(val.answer ?? val.question_answer ?? '').trim();
    if (answerStr) {
      existing.questionMarks.subQuestionAnswersMap[rawKey] = answerStr;
    }

    const marksArr = Array.isArray(val.marks)
      ? val.marks
      : Array.isArray(val.question_marks)
        ? val.question_marks
        : [];
    const guidanceArr = Array.isArray(val.guidance)
      ? val.guidance
      : Array.isArray(val.additional_guidance)
        ? val.additional_guidance
        : [];
    const icArr = Array.isArray(val.indicativeContent) ? val.indicativeContent : [];

    if (marksArr.length > 0 || icArr.length > 0 || guidanceArr.length > 0) {
      existing.questionMarks.subQuestionMarks[rawKey] = {
        marks: marksArr,
        ...(icArr.length > 0 ? { indicativeContent: icArr } : {}),
        ...(guidanceArr.length > 0 ? { guidance: guidanceArr } : {}),
      };
    }

    if (answerStr || icArr.length > 0 || guidanceArr.length > 0) {
      existing.subQuestionMetadata[rawKey] = {
        ...(answerStr ? { answer: answerStr } : {}),
        ...(icArr.length > 0 ? { indicativeContent: icArr } : {}),
        ...(guidanceArr.length > 0 ? { guidance: guidanceArr } : {}),
      };
    }

    if (icArr.length > 0) {
      existing.indicativeContent.push(...icArr);
    }
    if (Array.isArray(val.levels) && val.levels.length > 0) {
      existing.levels.push(...val.levels);
    }

    const subScore = Number(normalizedScheme?.subQuestionMaxScores?.[rawKey]);
    if (Number.isFinite(subScore) && subScore > 0) {
      existing.totalMarks += subScore;
    } else {
      const mSum = sumMarkEntries(marksArr);
      if (mSum > 0) existing.totalMarks += mSum;
    }

    map.set(baseNum, existing);
  }

  return map;
}

function isPdfFile(file: Express.Multer.File): boolean {
  const mime = String(file?.mimetype || '').toLowerCase();
  return mime === 'application/pdf' || /\.pdf$/i.test(String(file?.originalname || ''));
}

function parseJsonSafe(raw: string): any | null {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!cleaned) return null;
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

export interface LlmPaperInspectionResult {
  isQuestionPaper: boolean;
  isMarkSchemeOnly: boolean;
  isUnofficial: boolean;
  board: string | null;
  paperCode: string | null;
  examSeries: string | null;
  subject: string | null;
  totalMarks: number | null;
}

const COVER_INSPECT_SYSTEM_PROMPT = `You inspect the first pages of an uploaded exam paper.
Return strict JSON only:
{
  "isQuestionPaper": boolean,
  "isMarkSchemeOnly": boolean,
  "isUnofficial": boolean,
  "board": string | null,
  "paperCode": string | null,
  "examSeries": string | null,
  "subject": string | null,
  "totalMarks": number | null
}
Rules:
- "isMarkSchemeOnly": true ONLY if this is an official mark scheme / scoring guideline document rather than a student question paper.
- "isUnofficial": true for teacher-made worksheets, mock/practice/shadow papers, or AI-generated papers (do NOT mark true just because of archive watermarks like PMT / SaveMyExams hosting an official past paper).
- "examSeries": extract ONLY an explicitly printed exam sitting month/season and year (e.g. "May 2020", "January 2023", "May/June 2022"). NEVER use copyright notices such as "©2021 Pearson Education Ltd." alone as examSeries — return null if no exam sitting date is printed.
- "paperCode": exact exam code such as "WBI11/01", "1MA1/2H", "9701/22", or null if absent.
- "totalMarks": integer total marks for the entire paper stated on the cover (15–300), or null if absent.`;

/**
 * Lightweight LLM-first cover inspection (`gemini-3.5-flash-lite`, `phase: 'preInspect'`)
 * used when `preInspectToken` cached geometry is unavailable.
 * Falls back gracefully to `detectCoverMetadataFromText` on error or unmocked test runs.
 */
export async function inspectUploadedPaperWithLlm(params: {
  primaryPdfArtifact: IntakePdfArtifact | null;
  pdfFiles: Express.Multer.File[];
  imageFiles: Express.Multer.File[];
  fileName?: string;
  tracker?: UsageTracker;
}): Promise<LlmPaperInspectionResult | null> {
  const { primaryPdfArtifact, pdfFiles, imageFiles, fileName, tracker } = params;
  const isMockedText =
    Boolean((ModelProvider.callGeminiText as any)?._isMockFunction) ||
    Boolean((ModelProvider.callGeminiText as any)?.mock);
  const isMockedChat =
    Boolean((ModelProvider.callGeminiChat as any)?._isMockFunction) ||
    Boolean((ModelProvider.callGeminiChat as any)?.mock);
  if (process.env.NODE_ENV === 'test' && !isMockedText && !isMockedChat) {
    return null;
  }

  try {
    let rawResponse = '';
    if (primaryPdfArtifact?.isDigitalTextRich && primaryPdfArtifact.pageTexts.length > 0) {
      const sampleText = primaryPdfArtifact.pageTexts.slice(0, 2).join('\n\n--- PAGE BREAK ---\n\n').slice(0, 6000);
      const userPrompt = `Filename: ${fileName || 'exam-paper.pdf'}\n\n${sampleText}`;
      const resp = await ModelProvider.callGeminiText(
        COVER_INSPECT_SYSTEM_PROMPT,
        userPrompt,
        'lite',
        true,
        tracker,
        'preInspect'
      );
      rawResponse = resp?.content || '';
    } else {
      const images: string[] = [];
      if (pdfFiles.length > 0 && pdfFiles[0]?.buffer) {
        const rendered = await PdfProcessingService.convertPdfToImages(pdfFiles[0].buffer, {
          density: 96,
          maxPages: 2,
        }).catch(() => []);
        for (const p of rendered.slice(0, 2)) {
          if (p?.imageData) images.push(p.imageData);
        }
      }
      if (images.length < 2) {
        for (const img of imageFiles.slice(0, 2 - images.length)) {
          if (img?.buffer) {
            images.push(`data:${img.mimetype || 'image/jpeg'};base64,${img.buffer.toString('base64')}`);
          }
        }
      }
      if (images.length === 0) return null;
      const resp = await ModelProvider.callGeminiChat(
        COVER_INSPECT_SYSTEM_PROMPT,
        `Filename: ${fileName || 'exam-paper'}\nInspect these first page(s) of the uploaded exam paper.`,
        images,
        'lite',
        true,
        tracker,
        'preInspect'
      );
      rawResponse = resp?.content || '';
    }

    const parsed = parseJsonSafe(rawResponse);
    if (!parsed || typeof parsed !== 'object') return null;

    const rawTotal = Number(parsed.totalMarks);
    const totalMarks = Number.isFinite(rawTotal) && rawTotal >= 15 && rawTotal <= 300 ? Math.round(rawTotal) : null;
    const rawCode = typeof parsed.paperCode === 'string' && parsed.paperCode.trim() ? parsed.paperCode.trim() : null;
    const normalizedCode = rawCode ? (normalizeFullPaperCode(rawCode) || rawCode) : null;
    const rawBoard = typeof parsed.board === 'string' && parsed.board.trim() ? parsed.board.trim() : null;
    const rawSeries = typeof parsed.examSeries === 'string' && parsed.examSeries.trim() ? parsed.examSeries.trim() : null;
    const rawSubject = typeof parsed.subject === 'string' && parsed.subject.trim() ? parsed.subject.trim() : null;

    return {
      isQuestionPaper: parsed.isQuestionPaper !== false,
      isMarkSchemeOnly: parsed.isMarkSchemeOnly === true,
      isUnofficial: parsed.isUnofficial === true,
      board: rawBoard ? (normalizeExamBoardName(rawBoard) || rawBoard) : null,
      paperCode: normalizedCode,
      examSeries: rawSeries,
      subject: rawSubject,
      totalMarks,
    };
  } catch (err) {
    console.warn(
      '⚠️ [UPLOADED-QP] LLM cover inspection failed, falling back to text heuristics:',
      err instanceof Error ? err.message : String(err)
    );
    return null;
  }
}

export interface SittingIdentificationResult {
  matchedSchemeId: string | null;
  matchedSeries: string | null;
  confidence: 'high' | 'medium' | 'low';
  reason: string;
}

const SITTING_PICKER_SYSTEM_PROMPT = `You match an uploaded exam paper against candidate official marking schemes of the SAME paper code across different exam sittings.
Pick the ONE sitting whose mark scheme genuinely matches the uploaded questions (topic, numbers, wording, entities).
If NONE match clearly, return "matchedSchemeId": null.
Respond with strict JSON only:
{
  "matchedSchemeId": string | null,
  "matchedSeries": string | null,
  "confidence": "high" | "medium" | "low",
  "reason": string
}`;

function summarizeQuestionsForSittingPicker(
  extractedQuestions: Array<{ questionNumber?: string | null; text?: string; parentText?: string }>
): string {
  const byBase = new Map<string, string[]>();
  for (const q of extractedQuestions || []) {
    const raw = String(q?.questionNumber || '').trim();
    const base = getBaseQuestionNumber(raw) || raw;
    if (!base) continue;
    const piece = [q?.parentText || '', q?.text || ''].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    if (!piece) continue;
    const arr = byBase.get(base) || [];
    if (!arr.includes(piece)) arr.push(piece);
    byBase.set(base, arr);
  }
  const ordered = Array.from(byBase.entries()).sort((a, b) => compareCanonicalQuestionKeys(a[0], b[0])).slice(0, 3);
  return ordered
    .map(([base, texts]) => `Q${base}: ${texts.join(' | ').slice(0, 280)}`)
    .join('\n');
}

function summarizeSchemeForSittingPicker(schemeData: any): string {
  const normalized = normalizeDbSchemeForCatalog(schemeData);
  const map = buildAlignmentSchemesMapFromNormalizedScheme(normalized);
  const ordered = Array.from(map.entries()).sort((a, b) => compareCanonicalQuestionKeys(a[0], b[0])).slice(0, 3);
  return ordered
    .map(([base, entry]) => {
      const answers = entry?.questionMarks?.subQuestionAnswersMap || {};
      const firstAnswers = Object.entries(answers)
        .slice(0, 4)
        .map(([k, v]) => `(${k}) ${String(v)}`)
        .join(' | ');
      const ic = Array.isArray(entry?.indicativeContent) ? entry.indicativeContent.slice(0, 4).join('; ') : '';
      const rawLine = [firstAnswers, ic].filter(Boolean).join(' | ').replace(/\s+/g, ' ').trim();
      return `Q${base}: ${rawLine.slice(0, 260) || '(no preview)'}`;
    })
    .join('\n');
}

/**
 * Uses `gemini-3.5-flash-lite` (`phase: 'preFlight'`) to pick which sitting among up to 8
 * same-code DB marking schemes matches the uploaded paper's Q1-Q3 content.
 */
export async function identifyMatchingSchemeSittingWithLlm(params: {
  extractedQuestions: Array<{ questionNumber?: string | null; text?: string; parentText?: string }>;
  candidateSchemes: Array<{ id: string; data: any }>;
  tracker?: UsageTracker;
}): Promise<SittingIdentificationResult | null> {
  const { extractedQuestions, candidateSchemes, tracker } = params;
  if (!Array.isArray(candidateSchemes) || candidateSchemes.length === 0 || !Array.isArray(extractedQuestions) || extractedQuestions.length === 0) {
    return null;
  }

  const isMocked =
    Boolean((ModelProvider.callGeminiText as any)?._isMockFunction) ||
    Boolean((ModelProvider.callGeminiText as any)?.mock);
  if (process.env.NODE_ENV === 'test' && !isMocked) {
    return null;
  }

  const limitedCandidates = candidateSchemes.slice(0, 8);
  const qpSummary = summarizeQuestionsForSittingPicker(extractedQuestions);
  if (!qpSummary) return null;

  const candidateBlocks = limitedCandidates
    .map((c) => {
      const details = c.data?.examDetails || c.data?.metadata || {};
      const series = String(details.exam_series || details.series || details.date || 'Unknown sitting').trim();
      const code = String(details.paperCode || details.exam_code || details.code || '').trim();
      return `ID: ${c.id} | Sitting: ${series} | Code: ${code}\n${summarizeSchemeForSittingPicker(c.data)}`;
    })
    .join('\n\n');

  const userPrompt = `[UPLOADED PAPER Q1-Q3]\n${qpSummary}\n\n[CANDIDATE MARK SCHEMES]\n${candidateBlocks}`;

  try {
    const resp = await ModelProvider.callGeminiText(
      SITTING_PICKER_SYSTEM_PROMPT,
      userPrompt,
      'lite',
      true,
      tracker,
      'preFlight'
    );
    const parsed = parseJsonSafe(resp?.content || '');
    if (!parsed || typeof parsed !== 'object') return null;

    const matchedId = typeof parsed.matchedSchemeId === 'string' && parsed.matchedSchemeId.trim() ? parsed.matchedSchemeId.trim() : null;
    const validMatch = matchedId ? limitedCandidates.find((c) => c.id === matchedId) : undefined;
    const confidenceRaw = String(parsed.confidence || 'low').toLowerCase();
    const confidence: 'high' | 'medium' | 'low' =
      confidenceRaw === 'high' ? 'high' : confidenceRaw === 'medium' ? 'medium' : 'low';

    if (!validMatch) {
      return {
        matchedSchemeId: null,
        matchedSeries: null,
        confidence,
        reason: String(parsed.reason || '').trim(),
      };
    }

    const details = validMatch.data?.examDetails || validMatch.data?.metadata || {};
    const matchedSeries =
      String(parsed.matchedSeries || details.exam_series || details.series || details.date || '').trim() || null;

    return {
      matchedSchemeId: validMatch.id,
      matchedSeries,
      confidence,
      reason: String(parsed.reason || '').trim(),
    };
  } catch (err) {
    console.warn(
      '⚠️ [UPLOADED-QP] LLM sitting identification failed:',
      err instanceof Error ? err.message : String(err)
    );
    return null;
  }
}

export class UploadedPaperResolverService {
  /**
   * Resolves uploaded plain full exam paper (PDF or photos) for Model Answer or Explain Mark Scheme mode:
   *  1. Validates it isn't a mark-scheme-only upload or a different paper than the selected DB scheme.
   *  2. Reuses `PreInspectService.consumeCachedGeometry` when `preInspectToken` is present, or runs
   *     lightweight LLM cover inspection (`gemini-3.5-flash-lite`) with regex fallback.
   *  3. Extracts full structured questions (born-digital text-only fast path with Lite -> Helium checksum escalation,
   *     or Vision fallback for scanned PDFs / photos).
   *  4. Dispatches background auto-cataloging (`dispatchAutoCatalogJob`) into `fullExamPapers`.
   *  5. Returns the normalized `paperDoc` and `schemeData` ready for immediate generation.
   */
  public static async resolveUploadedPlainPaper(params: {
    files: Express.Multer.File[];
    paperInput?: string;
    schemeDocId?: string;
    preInspectToken?: string;
    mode: 'model-answer' | 'marking-scheme';
    userId?: string;
    sessionId?: string;
    tracker?: UsageTracker;
  }): Promise<ResolvedUploadedPlainPaper> {
    const {
      files,
      paperInput = '',
      schemeDocId = '',
      preInspectToken = '',
      userId = 'anonymous',
      sessionId,
      tracker,
    } = params;
    if (!Array.isArray(files) || files.length === 0) {
      throw new UserFacingError({
        code: 'SYSTEM_ERROR',
        category: 'user_fixable',
        userMessage: 'Please upload the plain full exam paper (PDF or photos) to continue.',
        shouldAlertAdmin: false,
      });
    }

    // 1. Resolve DB marking scheme: prefer exact Firestore doc ID over fuzzy search
    let schemeResult: { id: string; data: any } | null = null;
    if (schemeDocId.trim()) {
      schemeResult = await ExamReferenceService.getMarkingSchemeById(schemeDocId.trim());
    }
    if (!schemeResult && paperInput.trim()) {
      schemeResult = await ExamReferenceService.findMarkingSchemeByPaper(paperInput.trim());
    }

    // 2. Separate PDFs vs image files and inspect PDF text layer once
    const pdfFiles = files.filter(isPdfFile);
    const imageFiles = files.filter((f) => !isPdfFile(f));
    const primaryFile = pdfFiles[0] || files[0];

    let primaryPdfArtifact: IntakePdfArtifact | null = null;
    if (pdfFiles.length > 0 && pdfFiles[0].buffer && pdfFiles[0].buffer.length >= 8) {
      const sha256 = crypto.createHash('sha256').update(pdfFiles[0].buffer).digest('hex');
      const extracted = await PdfProcessingService.extractPdfPagesText(pdfFiles[0].buffer).catch(() => null);
      primaryPdfArtifact = buildIntakePdfArtifact({
        fileIndex: 0,
        originalName: pdfFiles[0].originalname || 'exam-paper.pdf',
        sha256,
        extracted,
      });
      console.log(
        `📄 [UPLOADED-QP] "${primaryPdfArtifact.originalName}": ${primaryPdfArtifact.pageCount}p | digital=${primaryPdfArtifact.isDigitalTextRich} (chars=${primaryPdfArtifact.totalChars.toLocaleString()})`
      );
    }

    // 3. Cover metadata inspection: reuse Pre-Inspect cache -> LLM cover inspection -> text heuristic fallback
    const coverText = primaryPdfArtifact?.pageTexts?.slice(0, 2).join('\n\n') || '';
    const fallbackCoverMeta = detectCoverMetadataFromText(coverText, primaryFile?.originalname);
    let coverMeta: CoverMetadataFromText = { ...fallbackCoverMeta };

    let consumedPreInspect = false;
    if (preInspectToken.trim()) {
      const cached = PreInspectService.consumeCachedGeometry({
        preInspectToken: preInspectToken.trim(),
        userId,
        files,
        usageTracker: tracker,
        targetSessionId: sessionId,
      });
      if (cached && cached.reusedPageCount > 0) {
        consumedPreInspect = true;
        const cachedGeos = Array.from(cached.reusedByFileAndPage.values());
        const cachedTotalMarks = cachedGeos
          .map((g) => Number((g as any).paper_total_marks))
          .find((v) => Number.isFinite(v) && v >= 15 && v <= 300) || null;
        const cachedIsMsOnly =
          cachedGeos.length > 0 &&
          cachedGeos.every((g) => g.is_marking_scheme === true || g.document_role === 'mark_scheme');
        const cachedIsUnofficial = hasVerifiedUnofficialGeometryFlag(cachedGeos);

        coverMeta = {
          paperStatedTotal: cachedTotalMarks ?? fallbackCoverMeta.paperStatedTotal,
          detectedPaperCode:
            normalizeFullPaperCode(cached.extractedMeta?.paperCode || cached.matchedPaper?.paperCode) ||
            fallbackCoverMeta.detectedPaperCode,
          detectedExamSeries:
            cached.extractedMeta?.examSeries ||
            cached.matchedPaper?.examSeries ||
            fallbackCoverMeta.detectedExamSeries,
          detectedBoard:
            cached.extractedMeta?.examBoard ||
            cached.matchedPaper?.board ||
            fallbackCoverMeta.detectedBoard,
          isMarkSchemeOnly: cachedIsMsOnly,
          isUnofficial: cachedIsUnofficial || fallbackCoverMeta.isUnofficial,
        };

        if (!schemeResult && cached.catalogedScheme) {
          schemeResult = {
            id: cached.catalogedScheme.id || cached.matchedPaper?.schemeDocId || 'cataloged_scheme',
            data: cached.catalogedScheme,
          };
        }
      }
    }

    if (!consumedPreInspect) {
      const llmCover = await inspectUploadedPaperWithLlm({
        primaryPdfArtifact,
        pdfFiles,
        imageFiles,
        fileName: primaryFile?.originalname,
        tracker,
      });
      if (llmCover) {
        coverMeta = {
          paperStatedTotal: llmCover.totalMarks ?? fallbackCoverMeta.paperStatedTotal,
          detectedPaperCode: llmCover.paperCode || fallbackCoverMeta.detectedPaperCode,
          detectedExamSeries: llmCover.examSeries || null,
          detectedBoard: llmCover.board || fallbackCoverMeta.detectedBoard,
          isMarkSchemeOnly: llmCover.isMarkSchemeOnly,
          isUnofficial: llmCover.isUnofficial,
        };
      }
    }

    if (coverMeta.isMarkSchemeOnly) {
      throw new UserFacingError({
        code: 'SYSTEM_ERROR',
        category: 'user_fixable',
        userMessage:
          'This looks like a mark scheme rather than a question paper. Please upload the plain full exam question paper (PDF or photos).',
        shouldAlertAdmin: false,
      });
    }

    if (schemeResult) {
      const schemeDetails = schemeResult.data?.examDetails || schemeResult.data?.metadata || {};
      const schemeCodeRaw = String(schemeDetails.paperCode || schemeDetails.exam_code || schemeDetails.code || '').trim();
      const schemeSeriesRaw = String(schemeDetails.exam_series || schemeDetails.series || schemeDetails.date || '').trim();
      const normSchemeCode = normalizeFullPaperCode(schemeCodeRaw);
      const normCoverCode = normalizeFullPaperCode(coverMeta.detectedPaperCode);

      if (normSchemeCode && normCoverCode && normSchemeCode !== normCoverCode) {
        throw new UserFacingError({
          code: 'SYSTEM_ERROR',
          category: 'user_fixable',
          userMessage: `The uploaded paper looks like ${coverMeta.detectedPaperCode}, which doesn't match the selected paper (${schemeCodeRaw}${schemeSeriesRaw ? ` · ${schemeSeriesRaw}` : ''}). Please upload the matching plain exam paper or select the right paper first.`,
          shouldAlertAdmin: false,
        });
      }

      const schemeBoardForConflict = schemeDetails.board || schemeDetails.exam_board || coverMeta.detectedBoard;
      if (
        schemeSeriesRaw &&
        coverMeta.detectedExamSeries &&
        hasSeriesConflict(coverMeta.detectedExamSeries, schemeSeriesRaw, schemeBoardForConflict)
      ) {
        throw new UserFacingError({
          code: 'SYSTEM_ERROR',
          category: 'user_fixable',
          userMessage: `The uploaded paper looks like ${coverMeta.detectedExamSeries}, which doesn't match the selected sitting (${schemeSeriesRaw}). Please upload the matching plain exam paper or select the right sitting first.`,
          shouldAlertAdmin: false,
        });
      }
    } else if (coverMeta.detectedPaperCode) {
      // No paperInput supplied (e.g. user clicked "Generate model answers" from Pre-Inspect on a blank PDF)
      const byHint = await MarkingSchemeParserService.findCatalogedSchemeByPaperHint(
        coverMeta.detectedPaperCode,
        undefined,
        coverMeta.detectedExamSeries || undefined,
        { requireExplicitSeriesIfAmbiguous: true }
      );
      if (byHint) {
        schemeResult = { id: byHint.id || 'cataloged_scheme', data: byHint };
      } else if (coverMeta.detectedExamSeries) {
        const searchStr = [coverMeta.detectedBoard, coverMeta.detectedPaperCode, coverMeta.detectedExamSeries]
          .filter(Boolean)
          .join(' ');
        schemeResult = await ExamReferenceService.findMarkingSchemeByPaper(searchStr);
      }
    }

    let normalizedScheme = schemeResult ? normalizeDbSchemeForCatalog(schemeResult.data) : null;
    let schemeDetails = normalizedScheme?.examDetails || {};
    const label =
      [
        schemeDetails.board || coverMeta.detectedBoard,
        schemeDetails.paperCode || coverMeta.detectedPaperCode,
        schemeDetails.exam_series || coverMeta.detectedExamSeries,
      ]
        .filter(Boolean)
        .join(' ')
        .trim() ||
      primaryFile?.originalname ||
      paperInput ||
      'Uploaded Exam Paper';

    // 4. Extract structured questions (digital text-only fast path vs Vision fallback)
    let extractedQuestions: DigitalPaperQuestion[] = [];
    const expectedTotalMarks = getSchemeTotalMarks(normalizedScheme) || coverMeta.paperStatedTotal || 0;

    if (primaryPdfArtifact?.isDigitalTextRich && primaryPdfArtifact.pageTexts.length > 0) {
      const indexedPages = primaryPdfArtifact.pageTexts.map((text, pageIndex) => ({ pageIndex, text }));
      const liteQuestions = await DigitalPaperStructureService.extractStructuredDigitalPaper({
        pageTexts: indexedPages,
        label,
        model: 'lite',
        tracker,
      });
      extractedQuestions = liteQuestions;

      if (expectedTotalMarks > 0 && liteQuestions.length > 0) {
        const liteMaps = buildStructureMapsFromQuestions(liteQuestions);
        if (liteMaps.extractedTotalMarks !== expectedTotalMarks) {
          console.warn(
            `⚠️ [UPLOADED-QP] Lite checksum mismatch (${liteMaps.extractedTotalMarks}/${expectedTotalMarks}) for ${label} — escalating once to gemini-helium.`
          );
          try {
            const heliumQuestions = await DigitalPaperStructureService.extractStructuredDigitalPaper({
              pageTexts: indexedPages,
              label,
              model: 'fast',
              tracker,
            });
            if (heliumQuestions.length > 0) {
              const heliumMaps = buildStructureMapsFromQuestions(heliumQuestions);
              const liteDiff = Math.abs(liteMaps.extractedTotalMarks - expectedTotalMarks);
              const heliumDiff = Math.abs(heliumMaps.extractedTotalMarks - expectedTotalMarks);
              if (heliumMaps.extractedTotalMarks === expectedTotalMarks || heliumDiff < liteDiff) {
                extractedQuestions = heliumQuestions;
              }
            }
          } catch (escErr) {
            console.warn(
              `⚠️ [UPLOADED-QP] Helium escalation failed for ${label}; keeping Lite extraction:`,
              escErr instanceof Error ? escErr.message : String(escErr)
            );
          }
        }
      }
    } else {
      const pagesForExtraction: Array<{ pageIndex: number; questionNumbers: string[]; imageData: string }> = [];
      let nextIdx = 0;

      for (const pdfFile of pdfFiles) {
        const rendered = await PdfProcessingService.convertPdfToImages(pdfFile.buffer, {
          density: 130,
          maxPages: 60,
        });
        for (const page of rendered) {
          if (page?.imageData) {
            pagesForExtraction.push({
              pageIndex: nextIdx++,
              questionNumbers: [],
              imageData: page.imageData,
            });
          }
        }
      }

      for (const imgFile of imageFiles) {
        if (!imgFile?.buffer) continue;
        const mime = imgFile.mimetype || 'image/jpeg';
        pagesForExtraction.push({
          pageIndex: nextIdx++,
          questionNumbers: [],
          imageData: `data:${mime};base64,${imgFile.buffer.toString('base64')}`,
        });
      }

      if (pagesForExtraction.length > 0) {
        const visionExtracted = await MarkingSchemeParserService.extractQuestionsFromBlankPages(
          pagesForExtraction,
          tracker
        );
        extractedQuestions = visionExtracted;
      }
    }

    if (!extractedQuestions || extractedQuestions.length === 0) {
      throw new UserFacingError({
        code: 'SYSTEM_ERROR',
        category: 'user_fixable',
        userMessage:
          'Could not detect exam questions in the uploaded file. Please upload the plain full exam question paper (PDF or clear photos).',
        shouldAlertAdmin: false,
      });
    }

    // 4a. If no scheme was pre-selected and cover lacked an explicit sitting (e.g. undated 2021 Edexcel PDF),
    // try LLM sitting disambiguation across same-code DB marking schemes before verifying/cataloging.
    if (!schemeResult && coverMeta.detectedPaperCode) {
      const sameCodeSchemes = await ExamReferenceService.findMarkingSchemesByCode(coverMeta.detectedPaperCode, 8).catch(() => []);
      if (sameCodeSchemes.length > 0) {
        const picked = await identifyMatchingSchemeSittingWithLlm({
          extractedQuestions,
          candidateSchemes: sameCodeSchemes,
          tracker,
        });
        if (picked?.matchedSchemeId && (picked.confidence === 'high' || picked.confidence === 'medium')) {
          const matchedDoc = sameCodeSchemes.find((s) => s.id === picked.matchedSchemeId);
          if (matchedDoc) {
            schemeResult = matchedDoc;
            normalizedScheme = normalizeDbSchemeForCatalog(matchedDoc.data);
            schemeDetails = normalizedScheme?.examDetails || {};
            console.log(
              `🎯 [UPLOADED-QP] LLM identified sitting ${picked.matchedSeries || schemeDetails.exam_series} (${picked.confidence}) for ${coverMeta.detectedPaperCode}`
            );
          }
        }
      }
    }

    // 4b. Verify uploaded questions match the selected DB mark scheme (minimal overlap + LLM alignment audit)
    if (normalizedScheme) {
      const schemeBases = new Set(
        Object.keys(normalizedScheme.questions || {})
          .map((k) => getBaseQuestionNumber(k) || k.replace(/^q\s*/i, '').replace(/^0+(?=\d)/, '').trim())
          .filter(Boolean)
      );
      const qpBases = new Set(
        extractedQuestions
          .map((q) => {
            const raw = String(q?.questionNumber || '').trim();
            return getBaseQuestionNumber(raw) || raw.replace(/^q\s*/i, '').replace(/^0+(?=\d)/, '').trim();
          })
          .filter(Boolean)
      );
      let overlapCount = 0;
      for (const b of qpBases) {
        if (schemeBases.has(b)) overlapCount++;
      }
      if (schemeBases.size >= 3 && overlapCount < 2) {
        throw new UserFacingError({
          code: 'SYSTEM_ERROR',
          category: 'user_fixable',
          userMessage: `The uploaded paper's question numbers do not match the selected mark scheme (${label}). Please upload the matching plain exam paper or select the right paper.`,
          shouldAlertAdmin: false,
        });
      }

      const markingSchemesMap = buildAlignmentSchemesMapFromNormalizedScheme(normalizedScheme);
      const requirePositiveConfirmation = Boolean(
        !coverMeta.detectedExamSeries ||
        isCovid2020RescheduledSeriesMatch(
          coverMeta.detectedExamSeries,
          schemeDetails.exam_series,
          schemeDetails.board || coverMeta.detectedBoard
        )
      );
      const alignRes = await verifySchemeAlignment({
        individualQuestions: extractedQuestions.map((q) => ({
          questionNumber: q.questionNumber,
          text: q.text,
          parentText: q.parentText,
        })),
        markingSchemesMap,
        tracker,
        failClosedOnError: false,
        requirePositiveConfirmation,
      });
      if (!alignRes.skipped && !alignRes.paperAligned) {
        console.warn(
          `🛡️ [UPLOADED-QP] Scheme alignment guard rejected "${label}": ${alignRes.summary}`
        );
        let detectedSittingHint = '';
        const candidateCode = schemeDetails.paperCode || coverMeta.detectedPaperCode;
        if (candidateCode) {
          const sameCodeSchemes = await ExamReferenceService.findMarkingSchemesByCode(candidateCode, 8).catch(() => []);
          const otherCandidates = sameCodeSchemes.filter((s) => s.id !== schemeResult?.id);
          if (otherCandidates.length > 0) {
            const picked = await identifyMatchingSchemeSittingWithLlm({
              extractedQuestions,
              candidateSchemes: otherCandidates,
              tracker,
            });
            if (picked?.matchedSeries && picked.confidence !== 'low') {
              detectedSittingHint = ` It looks like the ${picked.matchedSeries} sitting instead.`;
            }
          }
        }
        throw new UserFacingError({
          code: 'SYSTEM_ERROR',
          category: 'user_fixable',
          userMessage: `The questions in your uploaded paper don't appear to match the selected mark scheme (${label}).${detectedSittingHint} Please upload the matching exam paper or select the correct sitting.`,
          shouldAlertAdmin: false,
        });
      }
    }

    // 5. Build canonical metadata matching ExamReferenceService & controllers
    const resolvedIdentity = resolvePaperIdentity({
      board: schemeDetails.board || coverMeta.detectedBoard || undefined,
      paperCodeHints: [schemeDetails.paperCode || coverMeta.detectedPaperCode || undefined],
      examSeries: schemeDetails.exam_series || coverMeta.detectedExamSeries || undefined,
      subject: schemeDetails.subject || undefined,
      qualification: schemeDetails.qualification || undefined,
      tier: schemeDetails.tier || undefined,
    });

    const meta: ResolvedUploadedPlainPaper['meta'] = {
      exam_board: resolvedIdentity.board || schemeDetails.board || coverMeta.detectedBoard || 'Unknown',
      exam_code: resolvedIdentity.fullPaperCode || schemeDetails.paperCode || coverMeta.detectedPaperCode || '',
      exam_series: schemeDetails.exam_series || coverMeta.detectedExamSeries || '',
      subject: resolvedIdentity.subject || schemeDetails.subject || inferSubjectFromCode(coverMeta.detectedPaperCode || '') || 'General',
      qualification: resolvedIdentity.qualification || schemeDetails.qualification || inferQualificationFromCode(coverMeta.detectedPaperCode || '') || 'GCSE',
      tier: resolvedIdentity.tier || schemeDetails.tier || 'N/A',
      ...(expectedTotalMarks > 0 ? { total_marks: expectedTotalMarks } : {}),
    };

    // 6. Dispatch background auto-cataloging (non-blocking)
    let catalogDispatched = false;
    const qpSourceIsDigitalPdf = isDigitalPdfForAutoCatalog(primaryPdfArtifact);
    const hasPaperCode = Boolean(coverMeta.detectedPaperCode || meta.exam_code);
    const hasExamSeries = Boolean(coverMeta.detectedExamSeries || meta.exam_series);

    if (normalizedScheme && !coverMeta.isUnofficial && qpSourceIsDigitalPdf) {
      void dispatchAutoCatalogJob(
        {
          kind: 'official_ms_and_qp',
          parsedScheme: normalizedScheme,
          extractedQuestions,
          paperStatedTotal: coverMeta.paperStatedTotal,
          isUnofficialOrPracticePaper: false,
          documentEvidenceText: coverText,
          blankMappedPages: [],
          attemptedQuestionPages: [],
          hasSeparateOfficialSchemeUpload: false,
          sourceIsDigitalPdf: true,
          msAlreadyInDb: true,
          qpSourceIsDigitalPdf,
          digitalQpPageTexts: primaryPdfArtifact?.isDigitalTextRich ? primaryPdfArtifact.pageTexts : undefined,
          preExtractedDigitalQuestions: extractedQuestions,
          auditContext: {
            userId,
            sessionId,
            sourceFileName: primaryFile?.originalname,
            ...(primaryPdfArtifact?.sha256 ? { sourcePdfSha256: primaryPdfArtifact.sha256 } : {}),
          },
        },
        tracker
      );
      catalogDispatched = true;
    } else if (
      !normalizedScheme &&
      !coverMeta.isUnofficial &&
      qpSourceIsDigitalPdf &&
      hasPaperCode &&
      hasExamSeries &&
      extractedQuestions.length >= 3
    ) {
      void dispatchAutoCatalogJob(
        {
          kind: 'standalone_qp',
          params: {
            board: meta.exam_board,
            paperCode: meta.exam_code,
            examSeries: meta.exam_series,
            subject: meta.subject,
            qualification: meta.qualification,
            tier: meta.tier,
            hasCoverVerifiedMetadata: true,
            extractedQuestions,
            paperStatedTotal: coverMeta.paperStatedTotal,
            isUnofficialOrPracticePaper: false,
            documentEvidenceText: coverText,
            blankMappedPages: [],
            attemptedQuestionPages: [],
            qpSourceIsDigitalPdf,
            digitalQpPageTexts: primaryPdfArtifact?.isDigitalTextRich ? primaryPdfArtifact.pageTexts : undefined,
            preExtractedDigitalQuestions: extractedQuestions,
            auditContext: {
              userId,
              sessionId,
              sourceFileName: primaryFile?.originalname,
              ...(primaryPdfArtifact?.sha256 ? { sourcePdfSha256: primaryPdfArtifact.sha256 } : {}),
            },
          },
        },
        tracker
      );
      catalogDispatched = true;
    }

    const paperDoc = buildPaperDocFromExtractedQuestions(
      extractedQuestions,
      meta,
      normalizedScheme?.sourceExtracts || null,
      normalizedScheme?.examinerReport || null
    );

    return {
      paperDoc,
      schemeData: schemeResult?.data || null,
      schemeResult,
      meta,
      catalogDispatched,
    };
  }
}
