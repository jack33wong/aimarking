import crypto from 'crypto';
import { getFirestore } from '../../config/firebase.js';
import { ModelProvider } from '../../utils/ModelProvider.js';
import type UsageTracker from '../../utils/UsageTracker.js';
import { isEvalColdCache, isEvalReadOnlyCatalog } from '../../utils/EvalEnvironment.js';
import { getBaseQuestionNumber } from '../../utils/TextNormalizationUtils.js';
import { normQuestionKey, canonicalizeExamSeries, normalizeExamBoardName, normalizeFullPaperCode } from '../../domain/curriculum/index.js';
import { isWhitelistedOfficialExamBoard, hasUnofficialPaperIndicators, cleanSubjectAndQualification } from './MarkingHelpers.js';
import { QuestionDetectionService } from './questionDetectionService.js';
import { isStrictSeriesMatch } from './catalog/ExamCatalogRepository.js';

export interface ExaminerReportQuestionInsight {
  questionNumber: string;
  whatWorkedWell?: string[];
  commonPitfalls?: string[];
  levelSeparators?: string[];
}

export interface ParsedExaminerReport {
  id?: string;
  examDetails: {
    board: string;
    qualification: string;
    subject: string;
    paperCode: string;
    tier: string;
    paper: string;
    exam_series: string;
  };
  questions: Record<string, ExaminerReportQuestionInsight>;
  totalQuestions: number;
  _fromDbCache?: boolean;
}

const normPaperCode = (s?: string | null): string =>
  String(s || '').trim().toUpperCase().replace(/[-_\s]+/g, '/');

const slug = (s: string): string =>
  String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

const stripJsonFences = (raw: string): string => {
  let content = String(raw || '').trim();
  if (content.startsWith('```json')) {
    content = content.replace(/```json/g, '').replace(/```/g, '').trim();
  } else if (content.startsWith('```')) {
    content = content.replace(/```/g, '').trim();
  }
  return content.match(/\{[\s\S]*\}/)?.[0] || content;
};

const toConciseList = (val: any, maxItems: number): string[] | undefined => {
  if (!Array.isArray(val)) {
    if (typeof val === 'string' && val.trim()) {
      return [val.trim().slice(0, 160)];
    }
    return undefined;
  }
  const items = val
    .map(v => String(v || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, maxItems)
    .map(s => (s.length > 160 ? `${s.slice(0, 157).trimEnd()}...` : s));
  return items.length > 0 ? items : undefined;
};

const SYSTEM_PROMPT = `You extract concise, examiner-actionable per-question insights from an official Exam Board Examiners' Report / Principal Examiner Feedback PDF.
Return ONLY valid JSON matching this exact schema:
{
  "examDetails": {
    "board": "Pearson Edexcel | AQA | OCR | CIE | WJEC | Eduqas | ...",
    "qualification": "GCSE | IGCSE | A-Level | IAL | ...",
    "subject": "clean subject name",
    "paperCode": "e.g. WPS03/01 or 8700/2",
    "tier": "Foundation | Higher | N/A",
    "paper": "paper title",
    "exam_series": "e.g. January 2017 or June 2024"
  },
  "questions": {
    "1": {
      "questionNumber": "1",
      "whatWorkedWell": ["short bullet <= 15 words"],
      "commonPitfalls": ["short bullet <= 15 words"],
      "levelSeparators": ["short bullet <= 15 words"]
    }
  }
}

STRICT CONCISENESS RULES:
- OMIT verbatim candidate sample essays, grade-boundary tables, general admin intros, and statistics.
- For each question (use base or sub-question keys like "1", "2a", "4", "12"), keep max 3 bullets for whatWorkedWell, max 3 bullets for commonPitfalls, and max 2 bullets for levelSeparators.
- Every bullet must be <= 15 words focusing on concrete marking standards, common mistakes, and what separates higher vs lower marks/levels.
- Only include questions that actually appear in the provided text.`;

export class ExaminerReportParserService {
  private static memoryCache = new Map<string, { report: ParsedExaminerReport; expiresAt: number }>();
  private static readonly CACHE_TTL_MS = 15 * 60 * 1000;
  private static readonly MAX_CACHE_ENTRIES = 100;

  static clearCacheForTesting(): void {
    this.memoryCache.clear();
  }

  private static setMemoryCache(sha256: string, report: ParsedExaminerReport): void {
    const now = Date.now();
    if (this.memoryCache.size >= this.MAX_CACHE_ENTRIES) {
      for (const [k, v] of this.memoryCache.entries()) {
        if (v.expiresAt <= now) this.memoryCache.delete(k);
      }
      if (this.memoryCache.size >= this.MAX_CACHE_ENTRIES) {
        const oldest = this.memoryCache.keys().next().value;
        if (oldest) this.memoryCache.delete(oldest);
      }
    }
    this.memoryCache.set(sha256, { report, expiresAt: now + this.CACHE_TTL_MS });
  }

  /**
   * Look up a previously cataloged official Examiner Report from Firestore `examinerReports/`
   * (in-memory cached via QuestionDetectionService — $0.00 extra).
   */
  static async findCatalogedExaminerReport(
    board?: string,
    paperCode?: string,
    examSeries?: string
  ): Promise<ParsedExaminerReport | null> {
    if (isEvalColdCache()) return null;
    const targetCode = normPaperCode(paperCode);
    if (!targetCode) return null;

    try {
      const reports = await QuestionDetectionService.getInstance().getExaminerReportsList();
      if (!Array.isArray(reports) || reports.length === 0) return null;

      const match = reports.find((rep: any) => {
        const details = rep?.examDetails || rep?.metadata || {};
        const repCode = normPaperCode(details.paperCode || details.exam_code || '');
        if (!repCode || repCode !== targetCode) return false;
        if (examSeries) {
          const repSeries = String(details.exam_series || details.date || '').trim();
          if (!isStrictSeriesMatch(examSeries, repSeries)) return false;
        }
        return rep?.questions && typeof rep.questions === 'object' && Object.keys(rep.questions).length > 0;
      });

      if (!match) return null;
      return {
        ...match,
        totalQuestions: match.totalQuestions || Object.keys(match.questions || {}).length,
        _fromDbCache: true,
      } as ParsedExaminerReport;
    } catch {
      return null;
    }
  }

  /**
   * Lightweight digital-text Examiner Report parser using `gemini-3.5-flash-lite` (`thinking=NONE`).
   * - Zero PDF-to-image rasterization.
   * - Checks SHA-256 memory cache and Firestore `examinerReports/` first ($0.00 on repeat uploads).
   * - Safely returns `null` for scanned/corrupted PDFs so costs never spike on 40+ image pages.
   */
  static async parseDigitalPdfExaminerReport(params: {
    pdfBuffer: Buffer;
    fallbackExamDetails?: Partial<ParsedExaminerReport['examDetails']>;
    usageTracker?: UsageTracker;
    originalFileName?: string;
  }): Promise<ParsedExaminerReport | null> {
    const { pdfBuffer, fallbackExamDetails, usageTracker, originalFileName } = params;
    if (!pdfBuffer || pdfBuffer.length < 32) return null;

    const sha256 = crypto.createHash('sha256').update(pdfBuffer).digest('hex');
    const memHit = this.memoryCache.get(sha256);
    if (memHit && memHit.expiresAt > Date.now()) {
      return memHit.report;
    }

    // Fast DB check before spending any LLM tokens
    if (fallbackExamDetails?.paperCode) {
      const dbHit = await this.findCatalogedExaminerReport(
        fallbackExamDetails.board,
        fallbackExamDetails.paperCode,
        fallbackExamDetails.exam_series
      );
      if (dbHit) {
        console.log(`⚡ [EXAMINER-REPORT] DB cache HIT for ${fallbackExamDetails.paperCode} (${fallbackExamDetails.exam_series || 'any'}) — $0.00 extra!`);
        this.setMemoryCache(sha256, dbHit);
        return dbHit;
      }
    }

    try {
      const { PdfProcessingService } = await import('../pdf/PdfProcessingService.js');
      const extracted = await PdfProcessingService.extractPdfPagesText(pdfBuffer);
      if (!extracted || extracted.hasCorruptedGlyphs || extracted.totalChars < 200) {
        console.log(`⏭️  [EXAMINER-REPORT] Skipping "${originalFileName || 'report.pdf'}" — no clean digital text layer (zero Vision cost).`);
        return null;
      }

      const fullText = extracted.pages
        .map((p, idx) => (p.trim() ? `=== PAGE ${idx + 1} ===\n${p}` : ''))
        .filter(Boolean)
        .join('\n\n');

      if (!fullText || fullText.length < 200) return null;

      const parseChunk = async (chunkText: string, chunkLabel: string): Promise<any | null> => {
        const resp = await ModelProvider.callGeminiText(
          SYSTEM_PROMPT,
          `Extract concise per-question insights from this official Examiners' Report (${chunkLabel}):\n\n${chunkText}`,
          'lite',
          true,
          usageTracker,
          'markingScheme',
          'NONE',
          { forceThinkingLevel: true }
        );
        return JSON.parse(stripJsonFences(resp.content));
      };

      const parsedChunks: any[] = [];
      if (fullText.length <= 65000) {
        const single = await parseChunk(fullText, `${extracted.pages.length} pages`);
        if (single) parsedChunks.push(single);
      } else {
        const CHUNK_CHARS = 55000;
        const slices: string[] = [];
        for (let offset = 0; offset < fullText.length && slices.length < 3; offset += CHUNK_CHARS) {
          slices.push(fullText.slice(offset, offset + CHUNK_CHARS));
        }
        const results = await Promise.all(
          slices.map((slice, idx) => parseChunk(slice, `part ${idx + 1}/${slices.length}`).catch(() => null))
        );
        results.forEach(r => { if (r) parsedChunks.push(r); });
      }

      if (parsedChunks.length === 0) return null;

      const isPlaceholder = (v?: string) => !v || /^(unknown|n\/a|none|custom|uploaded)$/i.test(String(v).trim());
      const pickDetail = (key: keyof ParsedExaminerReport['examDetails'], fallbackVal: string): string => {
        for (const chunk of parsedChunks) {
          const val = String(chunk?.examDetails?.[key] || '').trim();
          if (val && !isPlaceholder(val)) return val;
        }
        const fb = String(fallbackExamDetails?.[key] || '').trim();
        if (fb && !isPlaceholder(fb)) return fb;
        return fallbackVal;
      };

      const rawBoard = pickDetail('board', 'Unknown');
      const rawPaperCode = pickDetail('paperCode', 'Unknown').toUpperCase();
      const rawSubject = pickDetail('subject', 'General');
      const rawQual = pickDetail('qualification', 'GCSE');
      const { subject, qualification } = cleanSubjectAndQualification(rawSubject, rawQual, {
        board: rawBoard,
        paperCode: rawPaperCode,
      });

      const mergedQuestions: Record<string, ExaminerReportQuestionInsight> = {};
      for (const chunk of parsedChunks) {
        const rawQs = chunk?.questions;
        if (!rawQs || typeof rawQs !== 'object') continue;
        for (const [rawKey, val] of Object.entries(rawQs)) {
          if (!val || typeof val !== 'object') continue;
          const qKey = normQuestionKey(String((val as any).questionNumber || rawKey));
          if (!qKey || !/\d/.test(qKey)) continue;
          const v = val as any;
          const well = toConciseList(v.whatWorkedWell, 3);
          const pitfalls = toConciseList(v.commonPitfalls, 3);
          const seps = toConciseList(v.levelSeparators || v.level3To4Separators || v.whatSeparatesLevels, 2);
          if (!well && !pitfalls && !seps) continue;

          const existing = mergedQuestions[qKey];
          if (!existing) {
            mergedQuestions[qKey] = {
              questionNumber: qKey,
              ...(well ? { whatWorkedWell: well } : {}),
              ...(pitfalls ? { commonPitfalls: pitfalls } : {}),
              ...(seps ? { levelSeparators: seps } : {}),
            };
          } else {
            const mergeArr = (a?: string[], b?: string[], cap = 3) => {
              const combined = Array.from(new Set([...(a || []), ...(b || [])])).slice(0, cap);
              return combined.length > 0 ? combined : undefined;
            };
            existing.whatWorkedWell = mergeArr(existing.whatWorkedWell, well, 3);
            existing.commonPitfalls = mergeArr(existing.commonPitfalls, pitfalls, 3);
            existing.levelSeparators = mergeArr(existing.levelSeparators, seps, 2);
          }
        }
      }

      const totalQuestions = Object.keys(mergedQuestions).length;
      if (totalQuestions === 0) return null;

      const report: ParsedExaminerReport = {
        examDetails: {
          board: rawBoard,
          qualification: qualification || rawQual,
          subject: subject || rawSubject,
          paperCode: rawPaperCode,
          tier: pickDetail('tier', 'N/A'),
          paper: pickDetail('paper', rawPaperCode),
          exam_series: pickDetail('exam_series', 'Unknown'),
        },
        questions: mergedQuestions,
        totalQuestions,
      };

      console.log(
        `✅ [EXAMINER-REPORT] Parsed ${totalQuestions} question insight(s) from "${originalFileName || 'report.pdf'}" (${report.examDetails.board} ${report.examDetails.paperCode} ${report.examDetails.exam_series}).`
      );
      this.setMemoryCache(sha256, report);
      return report;
    } catch (err) {
      console.warn(
        `⚠️ [EXAMINER-REPORT] Non-fatal parse failure for "${originalFileName || 'report.pdf'}":`,
        err instanceof Error ? err.message : String(err)
      );
      return null;
    }
  }

  /**
   * Auto-catalogs an official Examiner Report into Firestore `examinerReports/` using the exact
   * schema expected by `POST /api/admin/json/collections/examinerReports` and `QuestionDetectionService`.
   * Never overwrites curated/admin-uploaded documents.
   */
  static async persistOfficialExaminerReportIfEligible(
    report: ParsedExaminerReport | null | undefined,
    auditContext?: { userId?: string; sessionId?: string; sourceFileName?: string }
  ): Promise<string | null> {
    if (isEvalReadOnlyCatalog()) {
      console.log('🛡️ [EVAL-READONLY] Skipped production catalog write to examinerReports.');
      return null;
    }
    if (!report || !report.questions || typeof report.questions !== 'object') return null;

    const details = report.examDetails || ({} as ParsedExaminerReport['examDetails']);
    const board = String(details.board || '').trim();
    const paperCode = String(details.paperCode || '').trim().toUpperCase();
    const examSeries = String(details.exam_series || '').trim();
    const qCount = Object.keys(report.questions).length;

    if (!isWhitelistedOfficialExamBoard(board)) return null;
    if (!paperCode || paperCode.length < 3 || !/[0-9]/.test(paperCode) || /^(unknown|n\/a|none|uploaded|custom)$/i.test(paperCode)) {
      return null;
    }
    if (!/\b20\d{2}\b/.test(examSeries)) return null;
    if (qCount < 2) return null;
    if (hasUnofficialPaperIndicators(`${board} ${paperCode} ${details.subject || ''} ${details.paper || ''}`)) {
      return null;
    }

    try {
      const db = getFirestore();
      if (!db) return null;

      const normBoard = normalizeExamBoardName(board) || board;
      const normCode = normalizeFullPaperCode(paperCode) || paperCode;
      const canonicalSitting = canonicalizeExamSeries(examSeries);
      const displaySeries = canonicalSitting.displaySeries || examSeries;
      const seriesSlug = slug(canonicalSitting.canonicalSittingKey || displaySeries);
      const docId = `official_examiner_report_${slug(normBoard)}_${slug(normCode)}_${seriesSlug}`;

      const existingSnap = await db.collection('examinerReports').doc(docId).get();
      if (existingSnap.exists) {
        const existingData = existingSnap.data() || {};
        const isAuto = existingData.persistenceType === 'auto' || existingData.isAutoPersisted === true;
        if (!isAuto) {
          console.log(`🛡️ [AUTO-CATALOG EXAMINER-REPORT] Preserved curated/admin document examinerReports/${docId}.`);
          return docId;
        }
        const existingCount = Object.keys(existingData.questions || {}).length;
        if (existingCount >= qCount) {
          return docId;
        }
      }

      const nowIso = new Date().toISOString();
      const entry = {
        id: docId,
        examDetails: {
          board,
          qualification: details.qualification || 'GCSE',
          subject: details.subject || 'General',
          paperCode,
          tier: details.tier || 'N/A',
          paper: details.paper || paperCode,
          exam_series: displaySeries,
        },
        questions: report.questions,
        totalQuestions: qCount,
        persistenceType: 'auto',
        isAutoPersisted: true,
        persistenceAudit: {
          persistenceType: 'auto',
          source: 'marking_pipeline',
          persistedAt: nowIso,
          triggeredByUserId: auditContext?.userId || null,
          triggeredBySessionId: auditContext?.sessionId || null,
          sourceFileName: auditContext?.sourceFileName || null,
          extractionModel: 'gemini-3.5-flash-lite',
        },
        uploadedAt: nowIso,
        createdAt: nowIso,
      };

      await db.collection('examinerReports').doc(docId).set(entry);
      QuestionDetectionService.invalidateExaminerReportsCache();
      console.log(`✅ [AUTO-CATALOG EXAMINER-REPORT] Saved ${qCount} question insights to Firestore examinerReports/${docId}!`);
      return docId;
    } catch (err) {
      console.warn('⚠️ [AUTO-CATALOG EXAMINER-REPORT] Failed to save examiner report:', err);
      return null;
    }
  }

  /**
   * Look up per-question insight by exact normalized key first, falling back to base question number.
   */
  static lookupQuestionInsight(
    report: ParsedExaminerReport | null | undefined,
    questionNumber?: string | null
  ): ExaminerReportQuestionInsight | null {
    if (!report?.questions || !questionNumber) return null;
    const rawKey = normQuestionKey(String(questionNumber));
    if (rawKey && report.questions[rawKey]) return report.questions[rawKey];
    const baseKey = getBaseQuestionNumber(rawKey || String(questionNumber));
    if (baseKey && report.questions[baseKey]) return report.questions[baseKey];
    return null;
  }
}
