import crypto from 'crypto';
import axios from 'axios';
import { GoogleAuth } from 'google-auth-library';
import type UsageTracker from '../../../utils/UsageTracker.js';
import { ImageStorageService } from '../../imageStorageService.js';
import { AdminAlertService } from '../../AdminAlertService.js';
import type { AutoPersistenceAuditContext } from './ExamCatalogRepository.js';

export interface OfficialMsAndQpCatalogJob {
  kind: 'official_ms_and_qp';
  jobId?: string;
  parsedScheme?: any;
  fullDigitalMsPageTexts?: string[];
  rawMsPdfCacheKey?: string;
  extractedQuestions: Array<{ questionNumber?: string | null; text?: string; parentText?: string }>;
  paperStatedTotal?: number | null;
  isUnofficialOrPracticePaper?: boolean;
  documentEvidenceText?: string;
  blankMappedPages?: any[];
  attemptedQuestionPages?: any[];
  hasSeparateOfficialSchemeUpload?: boolean;
  sourceIsDigitalPdf?: boolean;
  msAlreadyInDb?: boolean;
  qpAlreadyInDb?: boolean;
  qpSourceIsDigitalPdf?: boolean;
  digitalQpPageTexts?: string[];
  preExtractedDigitalQuestions?: Array<{ questionNumber?: string | null; text?: string; parentText?: string; marks?: number | null }>;
  auditContext?: AutoPersistenceAuditContext;
}

export interface StandaloneQpCatalogJob {
  kind: 'standalone_qp';
  jobId?: string;
  params: {
    board?: string;
    paperCode?: string;
    examSeries?: string;
    subject?: string;
    qualification?: string;
    tier?: string;
    hasCoverVerifiedMetadata: boolean;
    extractedQuestions: Array<{ questionNumber?: string | null; text?: string; parentText?: string; marks?: number | null }>;
    paperStatedTotal?: number | null;
    paperStatedQuestionCount?: number | null;
    isUnofficialOrPracticePaper?: boolean;
    documentEvidenceText?: string;
    blankMappedPages?: any[];
    attemptedQuestionPages?: any[];
    qpSourceIsDigitalPdf?: boolean;
    digitalQpPageTexts?: string[];
    preExtractedDigitalQuestions?: Array<{ questionNumber?: string | null; text?: string; parentText?: string; marks?: number | null }>;
    optionalGroups?: Array<{ questions: string[]; choose: number }>;
    auditContext?: AutoPersistenceAuditContext;
  };
}

export interface ExaminerReportCatalogJob {
  kind: 'examiner_report';
  jobId?: string;
  report: any;
  auditContext?: { userId?: string; sessionId?: string; sourceFileName?: string };
}

export type AutoCatalogJobPayload =
  | OfficialMsAndQpCatalogJob
  | StandaloneQpCatalogJob
  | ExaminerReportCatalogJob;

export interface AutoCatalogExecutionResult {
  kind: AutoCatalogJobPayload['kind'];
  jobId: string;
  outcome: 'persisted' | 'skipped';
  durationMs: number;
  detail?: any;
}

const MAX_INLINE_TASK_BYTES = 80_000;

/**
 * Executes a single Auto-Catalog job safely and idempotently.
 * Shared by both the Cloud Tasks internal worker route and local in-process fallback.
 */
export async function executeAutoCatalogJob(
  job: AutoCatalogJobPayload,
  tracker?: UsageTracker
): Promise<AutoCatalogExecutionResult> {
  const startedAt = Date.now();
  const jobId = job.jobId || `cat_${crypto.randomUUID().slice(0, 12)}`;

  try {
    if (job.kind === 'official_ms_and_qp') {
      const { MarkingSchemeParserService } = await import('../MarkingSchemeParserService.js');
      let effectiveScheme = job.parsedScheme;

      // Decouple student question-scoped MS slicing from full MS auto-cataloging:
      // if grading used a scoped slice, re-parse the FULL immutable digital MS cleanly here.
      if (
        !job.msAlreadyInDb &&
        (!effectiveScheme || effectiveScheme._isScopedPartialParse) &&
        Array.isArray(job.fullDigitalMsPageTexts) &&
        job.fullDigitalMsPageTexts.length > 0
      ) {
        const totalChars = job.fullDigitalMsPageTexts.reduce((s, p) => s + String(p || '').length, 0);
        const fullParsed = await MarkingSchemeParserService.tryParseDigitalPdfScheme({
          pdfBuffer: Buffer.alloc(0),
          rawPdfCacheKey: job.rawMsPdfCacheKey,
          preExtractedPageTexts: {
            pages: job.fullDigitalMsPageTexts,
            totalChars,
            hasCorruptedGlyphs: false,
          },
          tracker,
          auditContext: job.auditContext,
        });
        if (fullParsed && Object.keys(fullParsed.questions || {}).length > 0) {
          effectiveScheme = fullParsed;
        }
      }

      if (!effectiveScheme) {
        const durationMs = Date.now() - startedAt;
        console.log(`📊 [AUTO-CATALOG-ENGINE] kind=official_ms_and_qp jobId=${jobId} outcome=skipped(no_full_scheme) durationMs=${durationMs}`);
        return { kind: job.kind, jobId, outcome: 'skipped', durationMs, detail: { reason: 'no_full_scheme' } };
      }

      const res = await MarkingSchemeParserService.persistOfficialPastPaperIfComplete({
        parsedScheme: effectiveScheme,
        extractedQuestions: job.extractedQuestions,
        paperStatedTotal: job.paperStatedTotal,
        isUnofficialOrPracticePaper: job.isUnofficialOrPracticePaper,
        documentEvidenceText: job.documentEvidenceText,
        blankMappedPages: job.blankMappedPages,
        attemptedQuestionPages: job.attemptedQuestionPages,
        hasSeparateOfficialSchemeUpload: job.hasSeparateOfficialSchemeUpload,
        sourceIsDigitalPdf: job.sourceIsDigitalPdf,
        msAlreadyInDb: job.msAlreadyInDb,
        qpAlreadyInDb: job.qpAlreadyInDb,
        qpSourceIsDigitalPdf: job.qpSourceIsDigitalPdf,
        digitalQpPageTexts: job.digitalQpPageTexts,
        preExtractedDigitalQuestions: job.preExtractedDigitalQuestions,
        tracker,
        auditContext: job.auditContext,
      });
      const outcome = res?.persisted ? 'persisted' : 'skipped';
      const durationMs = Date.now() - startedAt;
      console.log(`📊 [AUTO-CATALOG-ENGINE] kind=official_ms_and_qp jobId=${jobId} outcome=${outcome} scheme=${Boolean(res?.schemePersisted)} paper=${Boolean(res?.paperPersisted)} durationMs=${durationMs}`);
      return { kind: job.kind, jobId, outcome, durationMs, detail: res };
    }

    if (job.kind === 'standalone_qp') {
      const { MarkingSchemeParserService } = await import('../MarkingSchemeParserService.js');
      const res = await MarkingSchemeParserService.persistStandaloneQuestionPaperIfComplete({
        ...job.params,
        tracker,
      });
      const outcome = res?.persisted ? 'persisted' : 'skipped';
      const durationMs = Date.now() - startedAt;
      console.log(`📊 [AUTO-CATALOG-ENGINE] kind=standalone_qp jobId=${jobId} outcome=${outcome} durationMs=${durationMs}`);
      return { kind: job.kind, jobId, outcome, durationMs, detail: res };
    }

    if (job.kind === 'examiner_report') {
      const { ExaminerReportParserService } = await import('../ExaminerReportParserService.js');
      const docId = await ExaminerReportParserService.persistOfficialExaminerReportIfEligible(
        job.report,
        job.auditContext
      );
      const outcome = docId ? 'persisted' : 'skipped';
      const durationMs = Date.now() - startedAt;
      console.log(`📊 [AUTO-CATALOG-ENGINE] kind=examiner_report jobId=${jobId} outcome=${outcome} docId=${docId || 'none'} durationMs=${durationMs}`);
      return { kind: job.kind, jobId, outcome, durationMs, detail: { docId } };
    }

    const durationMs = Date.now() - startedAt;
    return { kind: (job as any)?.kind, jobId, outcome: 'skipped', durationMs, detail: { reason: 'unknown_kind' } };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const artifactType: 'question_paper' | 'marking_scheme' =
      job.kind === 'standalone_qp' ? 'question_paper' : 'marking_scheme';
    const sessionId =
      job.kind === 'standalone_qp' ? job.params?.auditContext?.sessionId : job.auditContext?.sessionId;
    const sourceFileName =
      job.kind === 'standalone_qp' ? job.params?.auditContext?.sourceFileName : job.auditContext?.sourceFileName;
    const payload =
      job.kind === 'official_ms_and_qp'
        ? (job.parsedScheme || { extractedQuestions: job.extractedQuestions })
        : job.kind === 'standalone_qp'
          ? job.params
          : job.report;
    AdminAlertService.recordAutoCatalogRecovery({
      sessionId,
      artifactType,
      label: `auto-catalog ${job.kind} (${jobId})`,
      docId: jobId,
      reasons: [`Worker exception: ${errMsg}`],
      payload,
      sourceFileName,
    });
    throw err;
  }
}

/**
 * Dispatches an Auto-Catalog job via Google Cloud Tasks (when configured on Cloud Run)
 * to eliminate CPU-throttling kills after SSE completion, with automatic large-payload
 * staging to Cloud Storage and local in-process fallback when unconfigured.
 */
export async function dispatchAutoCatalogJob(
  job: AutoCatalogJobPayload,
  tracker?: UsageTracker
): Promise<{ mode: 'cloud_tasks' | 'in_process'; jobId: string; taskName?: string }> {
  const jobId = job.jobId || `cat_${crypto.randomUUID().slice(0, 12)}`;
  const stampedJob: AutoCatalogJobPayload = { ...job, jobId };

  const queuePath = (process.env.CLOUD_TASKS_CATALOG_QUEUE || '').trim();
  const workerBase = (process.env.CATALOG_WORKER_URL || process.env.CLOUD_RUN_SERVICE_URL || '')
    .trim()
    .replace(/\/+$/, '');
  const cloudTasksEnabled =
    Boolean(queuePath && workerBase) && process.env.DISABLE_CLOUD_TASKS_CATALOG !== 'true';

  if (cloudTasksEnabled) {
    try {
      let bodyObj: any = stampedJob;
      const serialized = JSON.stringify(stampedJob);
      if (Buffer.byteLength(serialized, 'utf8') > MAX_INLINE_TASK_BYTES) {
        const payloadStorageUrl = await ImageStorageService.uploadJson(
          stampedJob,
          'system',
          'auto-catalog',
          `${jobId}.json`
        );
        bodyObj = { jobId, payloadStorageUrl };
      }

      const targetUrl = `${workerBase}/api/internal/auto-catalog/execute`;
      const secret = (process.env.INTERNAL_CATALOG_SECRET || '').trim();
      const serviceAccountEmail = (process.env.CLOUD_TASKS_OIDC_SA || '').trim();

      const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
      const client = await auth.getClient();
      const tokenRes = await client.getAccessToken();
      const accessToken = typeof tokenRes === 'string' ? tokenRes : tokenRes?.token;

      const taskResp = await axios.post(
        `https://cloudtasks.googleapis.com/v2/${queuePath}/tasks`,
        {
          task: {
            httpRequest: {
              httpMethod: 'POST',
              url: targetUrl,
              headers: {
                'Content-Type': 'application/json',
                ...(secret ? { 'X-Internal-Catalog-Secret': secret } : {}),
              },
              body: Buffer.from(JSON.stringify(bodyObj), 'utf8').toString('base64'),
              ...(serviceAccountEmail ? { oidcToken: { serviceAccountEmail, audience: workerBase } } : {}),
            },
          },
        },
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          timeout: 8000,
        }
      );
      const taskName = taskResp?.data?.name;
      console.log(`☁️ [AUTO-CATALOG-ENGINE] Enqueued Cloud Task kind=${job.kind} jobId=${jobId} task=${taskName || 'created'}`);
      return { mode: 'cloud_tasks', jobId, taskName };
    } catch (enqueueErr) {
      console.warn(
        `⚠️ [AUTO-CATALOG-ENGINE] Cloud Tasks enqueue failed for ${jobId}; falling back to in-process:`,
        enqueueErr instanceof Error ? enqueueErr.message : String(enqueueErr)
      );
    }
  }

  void executeAutoCatalogJob(stampedJob, tracker).catch((err) => {
    console.warn(
      `⚠️ [AUTO-CATALOG-ENGINE] In-process job ${jobId} failed:`,
      err instanceof Error ? err.message : String(err)
    );
  });
  return { mode: 'in_process', jobId };
}
