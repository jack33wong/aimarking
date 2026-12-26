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
import type UsageTracker from '../utils/UsageTracker.js';
import { ExamReferenceService } from './ExamReferenceService.js';
import { dispatchAutoCatalogJob } from './marking/catalog/AutoCatalogEngine.js';
import { DigitalPaperStructureService } from './marking/DigitalPaperStructureService.js';
import { MarkingSchemeParserService } from './marking/MarkingSchemeParserService.js';
import { hasSeriesConflict } from './marking/questionDetectionService.js';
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

function isPdfFile(file: Express.Multer.File): boolean {
  const mime = String(file?.mimetype || '').toLowerCase();
  return mime === 'application/pdf' || /\.pdf$/i.test(String(file?.originalname || ''));
}

export class UploadedPaperResolverService {
  /**
   * Resolves uploaded plain full exam paper (PDF or photos) for Model Answer or Explain Mark Scheme mode:
   *  1. Validates it isn't a mark-scheme-only upload or a different paper than the selected DB scheme.
   *  2. Extracts full structured questions (born-digital text-only fast path with Lite -> Helium checksum escalation,
   *     or Vision fallback for scanned PDFs / photos).
   *  3. Dispatches background auto-cataloging (`dispatchAutoCatalogJob`) into `fullExamPapers`.
   *  4. Returns the normalized `paperDoc` and `schemeData` ready for immediate generation.
   */
  public static async resolveUploadedPlainPaper(params: {
    files: Express.Multer.File[];
    paperInput?: string;
    mode: 'model-answer' | 'marking-scheme';
    userId?: string;
    sessionId?: string;
    tracker?: UsageTracker;
  }): Promise<ResolvedUploadedPlainPaper> {
    const { files, paperInput = '', userId = 'anonymous', sessionId, tracker } = params;
    if (!Array.isArray(files) || files.length === 0) {
      throw new UserFacingError({
        code: 'SYSTEM_ERROR',
        category: 'user_fixable',
        userMessage: 'Please upload the plain full exam paper (PDF or photos) to continue.',
        shouldAlertAdmin: false,
      });
    }

    // 1. Resolve DB marking scheme if a paper name/code/id was supplied
    let schemeResult: { id: string; data: any } | null = null;
    if (paperInput.trim()) {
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

    // 3. Cover metadata inspection + MS-only & cross-paper mismatch guards
    const coverText = primaryPdfArtifact?.pageTexts?.slice(0, 2).join('\n\n') || '';
    const coverMeta = detectCoverMetadataFromText(coverText, primaryFile?.originalname);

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

      if (schemeSeriesRaw && coverMeta.detectedExamSeries && hasSeriesConflict(coverMeta.detectedExamSeries, schemeSeriesRaw)) {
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

    const normalizedScheme = schemeResult ? normalizeDbSchemeForCatalog(schemeResult.data) : null;
    const schemeDetails = normalizedScheme?.examDetails || {};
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
