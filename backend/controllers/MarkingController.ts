import { Request, Response, NextFunction } from 'express';
import { MarkingPipelineService } from '../services/marking/MarkingPipelineService.js';
import { PreInspectService } from '../services/marking/PreInspectService.js';
import { sendSseUpdate } from '../utils/sseUtils.js';
import { PERMISSIONS, hasPermission } from '../config/permissions.js';
import UsageTracker from '../utils/UsageTracker.js';
import { checkCredits, deductCredits } from '../services/creditService.js';
import { GuestUsageService } from '../services/guestUsageService.js';
import axios from 'axios';
import https from 'https';
import { AdminAlertService } from '../services/AdminAlertService.js';
import { CompletionNotificationService } from '../services/CompletionNotificationService.js';
import { runWithLogCapture } from '../utils/RequestLogCapture.js';
import { runWithCassetteRecording } from '../utils/ProductionCassetteRecorder.js';
import type { GoldenCassetteFile } from '../utils/CassetteCodec.js';
import { UserFacingError } from '../utils/UserFacingError.js';
import { FirestoreService } from '../services/firestoreService.js';
import { SessionManagementService } from '../services/sessionManagementService.js';
import { sanitizeIncomingFileRoles } from '../services/marking/stages/PolicyCompiler.js';

// Global HTTPS Agent with Keep-Alive enabled
const keepAliveAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 50,
  keepAliveMsecs: 30000
});

const MARKING_PIPELINE_STEPS = [
    'Input Validation',
    'Standardization',
    'Preprocessing',
    'OCR & Classification',
    'Question Detection',
    'Segmentation',
    'Marking',
    'Output Generation'
];

const REMARK_PIPELINE_STEPS = [
    'Loading Cached Work',
    'Fetching Mark Scheme',
    'Re-marking',
    'Updating Results'
];

function extractProgressData(data: any): any | undefined {
    if (!data) return undefined;
    if (data.progressData) return data.progressData;
    if (Array.isArray(data.allSteps)) {
        return {
            currentStepDescription: data.currentStepDescription,
            allSteps: data.allSteps,
            currentStepIndex: data.currentStepIndex,
            isComplete: Boolean(data.isComplete)
        };
    }
    return undefined;
}

export class MarkingController {
    /**
     * Handles re-marking an existing session using an official past paper mark scheme
     * with zero re-upload. Sets up SSE stream and delegates to MarkingPipelineService.executeRemarkPipeline.
     * Deducts 0 credits (Free Quota)!
     */
    public static async remarkSession(req: Request, res: Response, next: NextFunction): Promise<void> {
        const usageTracker = new UsageTracker();

        const { sessionId, paperTitle, questionNumber, model, aiMessageId, uploadedSchemeFiles, customText, explicitMarkSchemeUpload } = req.body || {};
        const hasSchemeFiles = Array.isArray(uploadedSchemeFiles) && uploadedSchemeFiles.length > 0;
        const hasInstructionOnly = typeof customText === 'string' && customText.trim().length > 0;
        if (!sessionId || (!paperTitle && !hasSchemeFiles && !hasInstructionOnly)) {
            res.status(400).json({ error: 'Missing required parameters: sessionId and one of paperTitle, uploadedSchemeFiles, or customText are required.' });
            return;
        }

        // Setup SSE Headers
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders();

        sendSseUpdate(res, { type: 'connected', message: 'Connection established', sessionId });

        let remarkHeartbeatTick = 0;
        const heartbeat = setInterval(() => {
            res.write(':\n\n');
            remarkHeartbeatTick += 1;
            // Refresh Firestore heartbeat every 30s so polling clients detect dead/OOM containers quickly
            if (remarkHeartbeatTick % 2 === 0 && !isRemarkJobFinished) {
                void queueRemarkJobUpsert(sessionId, { lastHeartbeatAt: Date.now() });
            }
        }, 15000);

        let capturedRemarkLogs: { logsText: string; lineCount: number; durationMs: number; truncated: boolean } | null = null;
        let capturedRemarkCassette: GoldenCassetteFile | null = null;
        let remarkModel = model;
        const remarkStartedAt = Date.now();

        const resolvedRemarkAiMessageId = aiMessageId || `ai-${Date.now()}`;
        const remarkJobUserId = (req as any).user?.uid || null;
        const resolvedRemarkUid = remarkJobUserId || `guest:${req.ip || '0.0.0.0'}`;
        const schemeMulterFiles: Express.Multer.File[] = Array.isArray(uploadedSchemeFiles)
            ? uploadedSchemeFiles
                  .map((f: any, idx: number) => {
                      if (!f || typeof f.base64Data !== 'string') return null;
                      const rawB64 = f.base64Data.includes(',') ? f.base64Data.split(',')[1] : f.base64Data;
                      const buffer = Buffer.from(rawB64 || '', 'base64');
                      return {
                          originalname: f.originalName || `marking-scheme-${idx + 1}`,
                          mimetype: f.mimeType || 'application/octet-stream',
                          buffer,
                          size: buffer.length,
                      } as Express.Multer.File;
                  })
                  .filter((f): f is Express.Multer.File => Boolean(f && f.buffer.length > 0))
            : [];
        const schemeFileNames = schemeMulterFiles.map((f) => f.originalname).join(', ');
        let isRemarkJobFinished = false;
        let lastRemarkJobUpsertPromise: Promise<void> = Promise.resolve();
        const queueRemarkJobUpsert = (jobId: string, data: Record<string, any>): Promise<void> => {
            lastRemarkJobUpsertPromise = lastRemarkJobUpsertPromise
                .catch(() => {})
                .then(() => FirestoreService.upsertMarkingJob(jobId, data))
                .catch((err) => {
                    console.warn(`⚠️ [MARKING-JOB] Failed to upsert remark job ${jobId}:`, err?.message || err);
                });
            return lastRemarkJobUpsertPromise;
        };

        try {
            void queueRemarkJobUpsert(sessionId, {
                sessionId,
                submissionId: `remark-${sessionId}`,
                userId: remarkJobUserId,
                status: 'processing',
                isRemark: true,
                aiMessageId: resolvedRemarkAiMessageId,
                startedAt: Date.now(),
                lastHeartbeatAt: Date.now(),
                progressData: {
                    currentStepDescription: 'Loading cached student work...',
                    allSteps: REMARK_PIPELINE_STEPS,
                    currentStepIndex: 0,
                    isComplete: false
                }
            });

            let requestedModel = model;
            if (!requestedModel || requestedModel.toUpperCase() === 'AUTO') {
                requestedModel = 'FAST';
            }
            remarkModel = requestedModel;

            const options = {
                sessionId,
                paperTitle,
                questionNumber: questionNumber || null,
                uploadedSchemeFiles: Array.isArray(uploadedSchemeFiles) ? uploadedSchemeFiles : undefined,
                model: requestedModel,
                userId: (req as any).user?.uid,
                aiMessageId: resolvedRemarkAiMessageId,
                ...(typeof customText === 'string' && customText.trim() ? { customText: customText.trim() } : {}),
                ...(explicitMarkSchemeUpload === true || explicitMarkSchemeUpload === 'true'
                    ? { explicitMarkSchemeUpload: true }
                    : {})
            };

            let completeEventSent = false;
            const progressCallback = (data: any) => {
                if (data?.type === 'complete') {
                    completeEventSent = true;
                } else if (!isRemarkJobFinished && data?.type !== 'error') {
                    const progressData = extractProgressData(data);
                    if (progressData) {
                        void queueRemarkJobUpsert(sessionId, {
                            status: 'processing',
                            isRemark: true,
                            progressData
                        });
                    }
                }
                sendSseUpdate(res, data);
            };

            let remarkResult: any;
            let remarkError: any;

            const result = await runWithCassetteRecording(
                `remark-${sessionId}`,
                () => runWithLogCapture(
                    `remark-${sessionId}`,
                    () => MarkingPipelineService.executeRemarkPipeline(
                        req,
                        options,
                        progressCallback,
                        usageTracker
                    ),
                    (captured) => {
                        capturedRemarkLogs = captured;
                    }
                ),
                (cassette) => {
                    capturedRemarkCassette = cassette;
                },
                { costResolver: () => usageTracker.calculateCost(requestedModel).total }
            ).catch((err) => {
                remarkError = err;
                throw err;
            });
            remarkResult = result;
            isRemarkJobFinished = true;
            await queueRemarkJobUpsert(sessionId, {
                status: 'completed',
                sessionId,
                isRemark: true,
                completedAt: Date.now()
            });

            // 📧 Schedule delayed completion email (~75s) BEFORE emitting SSE 'complete'
            // so a fast client /viewed acknowledgement always finds and cancels the pending timer.
            CompletionNotificationService.scheduleCompletionEmail({
                sessionId,
                userEmail: (req as any).user?.email,
                userName: (req as any).user?.name || (req as any).user?.displayName,
                sessionTitle: (result as any)?.sessionTitle || (result as any)?.unifiedSession?.title || paperTitle,
                durationMs: Date.now() - remarkStartedAt,
                awardedMarks: (result as any)?.metadata?.totalScore ?? (result as any)?.processingStats?.awardedMarks ?? null,
                totalMarks: (result as any)?.metadata?.maxScore ?? (result as any)?.processingStats?.totalMarks ?? null,
                questionCount: (result as any)?.metadata?.totalQuestions ?? (result as any)?.processingStats?.questionCount ?? null,
                grade: (result as any)?.grade || (result as any)?.aiMessage?.grade || null,
                isRemark: true
            });

            if (result && !completeEventSent) {
                sendSseUpdate(res, { type: 'complete', result });
                completeEventSent = true;
            }

            if (capturedRemarkLogs) {
                const rawRemarkAiContent =
                    (remarkResult as any)?.aiMessage?.content ||
                    (remarkResult as any)?.message?.content ||
                    undefined;

                let remarkUploadedFiles = AdminAlertService.extractUploadedFileLinksFromResult(remarkResult);
                const [schemeLogLinks, remarkCassetteFile] = await Promise.all([
                    schemeMulterFiles.length > 0
                        ? Promise.race([
                            AdminAlertService.uploadFilesForLog(schemeMulterFiles, resolvedRemarkUid),
                            new Promise<any[]>((resolve) => setTimeout(() => resolve([]), 4000)),
                        ])
                        : Promise.resolve([]),
                    capturedRemarkCassette
                        ? Promise.race([
                            AdminAlertService.uploadCassetteForLog(capturedRemarkCassette, resolvedRemarkUid, sessionId, 'REMARK'),
                            new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
                        ])
                        : Promise.resolve(null),
                ]);
                remarkUploadedFiles = [...remarkUploadedFiles, ...schemeLogLinks];

                const remarkGuestIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip || 'unknown';
                await AdminAlertService.notifyMarkingLog({
                    submissionId: `remark-${sessionId}`,
                    sessionId,
                    userId: resolvedRemarkUid,
                    guestUserId: `guest:${remarkGuestIp}`,
                    userEmail: (req as any).user?.email,
                    userAgent: req.get('user-agent') || undefined,
                    model: requestedModel,
                    isRemark: true,
                    turnType: 'REMARK',
                    result: remarkResult,
                    error: remarkError,
                    userInput: schemeFileNames ? `Uploaded marking scheme: ${schemeFileNames}` : (paperTitle ? `Official paper: ${paperTitle}` : undefined),
                    aiResponse: typeof rawRemarkAiContent === 'string' ? rawRemarkAiContent : undefined,
                    uploadedFiles: remarkUploadedFiles,
                    cassetteFile: remarkCassetteFile,
                    flushImmediately: true,
                    ...capturedRemarkLogs,
                });
            }

            res.end();
        } catch (error: any) {
            console.error('❌ [CONTROLLER] Remark request failed:', error);
            isRemarkJobFinished = true;
            const cleanErrorMessage =
                error.message?.replace(/^(?:INVALID_MARKING_SCHEME|UNSUPPORTED_SCHEME_FORMAT):\s*/i, '') ||
                'Failed to re-mark session.';
            const isCreditExhausted = error.message?.includes('exhausted your credits');
            const isInvalidScheme = error.message?.includes('INVALID_MARKING_SCHEME');
            const isUnsupportedFormat = error.message?.includes('UNSUPPORTED_SCHEME_FORMAT');

            await queueRemarkJobUpsert(sessionId, {
                status: 'failed',
                sessionId,
                isRemark: true,
                error: cleanErrorMessage,
                completedAt: Date.now()
            });

            // Option 1: Persist the failed marking-scheme upload attempt + system response in chat history
            // while keeping the student's existing graded message untouched.
            let persistedSchemeLinks: string[] = [];
            if (remarkJobUserId && remarkJobUserId !== 'anonymous' && sessionId && schemeMulterFiles.length > 0) {
                try {
                    const uploadResult = await SessionManagementService.uploadOriginalFiles(
                        schemeMulterFiles,
                        remarkJobUserId,
                        sessionId,
                        true
                    );
                    persistedSchemeLinks = uploadResult.originalImageLinks || [];

                    const pdfFiles = schemeMulterFiles
                        .map((file, idx) => ({ file, idx }))
                        .filter((entry) => entry.file.mimetype === 'application/pdf' || entry.file.originalname.toLowerCase().endsWith('.pdf'));
                    const isSinglePdf = schemeMulterFiles.length === 1 && pdfFiles.length === 1;
                    const isMultiplePdfs = pdfFiles.length > 1 || (pdfFiles.length >= 1 && schemeMulterFiles.length > 1);

                    let pdfContext: any = undefined;
                    if (isSinglePdf) {
                        pdfContext = {
                            isMultiplePdfs: false,
                            originalPdfLink: persistedSchemeLinks[0] || null,
                            originalFileName: schemeMulterFiles[0].originalname || 'marking-scheme.pdf',
                            fileSize: schemeMulterFiles[0].size || 0
                        };
                    } else if (isMultiplePdfs) {
                        pdfContext = {
                            isMultiplePdfs: true,
                            pdfContexts: pdfFiles.map(({ file, idx }) => ({
                                originalPdfLink: persistedSchemeLinks[idx] || null,
                                originalFileName: file.originalname || `marking-scheme-${idx + 1}.pdf`,
                                fileSize: file.size || 0
                            }))
                        };
                    }

                    const { structuredImageDataArray, structuredPdfContexts } = SessionManagementService.createStructuredData(
                        schemeMulterFiles,
                        isSinglePdf,
                        isMultiplePdfs,
                        pdfContext
                    );

                    const userTimestamp = new Date().toISOString();
                    const aiTimestamp = new Date(Date.now() + 50).toISOString();
                    const userUploadMessage = SessionManagementService.createUserMessageForDatabase(
                        {
                            content: `Uploaded marking scheme: ${schemeFileNames}`,
                            files: schemeMulterFiles,
                            isPdf: isSinglePdf,
                            isMultiplePdfs,
                            customText: `Uploaded marking scheme: ${schemeFileNames}`,
                            sessionId,
                            model: remarkModel || 'FAST',
                            pdfContext
                        },
                        structuredImageDataArray,
                        structuredPdfContexts,
                        persistedSchemeLinks
                    );
                    userUploadMessage.timestamp = userTimestamp;

                    const aiErrorMessage: any = {
                        id: `ai-remark-err-${Date.now()}`,
                        role: 'assistant',
                        content: cleanErrorMessage,
                        timestamp: aiTimestamp,
                        type: 'text',
                        isProcessing: false,
                        errorCode: isUnsupportedFormat
                            ? 'UNSUPPORTED_SCHEME_FORMAT'
                            : isInvalidScheme
                              ? 'INVALID_MARKING_SCHEME'
                              : 'REMARK_ERROR',
                        processingStats: {
                            apiUsed: 'System Validation',
                            modelUsed: 'Mark Scheme Check'
                        }
                    };

                    const existingSession = await FirestoreService.getUnifiedSession(sessionId);
                    if (existingSession) {
                        await FirestoreService.addMessageToUnifiedSession(sessionId, userUploadMessage, 'Marking');
                        await FirestoreService.addMessageToUnifiedSession(sessionId, aiErrorMessage, 'Marking');
                    }
                } catch (persistErr) {
                    console.error('⚠️ [CONTROLLER] Failed to persist remark error state to Firestore:', persistErr);
                }
            }

            if (capturedRemarkLogs) {
                let remarkUploadedFiles: any[] = persistedSchemeLinks
                    .map((url, idx) => ({
                        filename: schemeMulterFiles[idx]?.originalname || `marking-scheme-${idx + 1}`,
                        url,
                        sizeBytes: schemeMulterFiles[idx]?.size
                    }))
                    .filter((item) => Boolean(item.url));

                if (remarkUploadedFiles.length === 0 && schemeMulterFiles.length > 0) {
                    remarkUploadedFiles = await Promise.race([
                        AdminAlertService.uploadFilesForLog(schemeMulterFiles, resolvedRemarkUid),
                        new Promise<any[]>((resolve) => setTimeout(() => resolve([]), 6000)),
                    ]);
                }

                const remarkErrCassetteFile = capturedRemarkCassette
                    ? await Promise.race([
                        AdminAlertService.uploadCassetteForLog(capturedRemarkCassette, resolvedRemarkUid, sessionId, 'REMARK'),
                        new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500)),
                    ])
                    : null;

                const remarkErrGuestIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip || 'unknown';
                await AdminAlertService.notifyMarkingLog({
                    submissionId: `remark-${sessionId}`,
                    sessionId,
                    userId: resolvedRemarkUid,
                    guestUserId: `guest:${remarkErrGuestIp}`,
                    userEmail: (req as any).user?.email,
                    userAgent: req.get('user-agent') || undefined,
                    model: remarkModel || 'FAST',
                    isRemark: true,
                    turnType: 'REMARK',
                    error,
                    userInput: schemeFileNames ? `Uploaded marking scheme: ${schemeFileNames}` : (paperTitle ? `Official paper: ${paperTitle}` : undefined),
                    aiResponse: cleanErrorMessage,
                    uploadedFiles: remarkUploadedFiles,
                    cassetteFile: remarkErrCassetteFile,
                    flushImmediately: true,
                    ...(capturedRemarkLogs as { logsText: string; lineCount: number; durationMs: number; truncated: boolean }),
                });
            }
            if (!isCreditExhausted && !isInvalidScheme && !isUnsupportedFormat) {
                void AdminAlertService.notifyCrash('MARKING', req, error);
            }
            sendSseUpdate(res, {
                type: 'error',
                error: cleanErrorMessage
            });
            res.end();
        } finally {
            clearInterval(heartbeat);
        }
    }

    /**
     * Proxies image download to bypass CORS and force attachment
     */
    public static async downloadImage(req: Request, res: Response): Promise<void> {
        const imageUrl = req.query.url as string;
        let filename = req.query.filename as string || 'download-image.jpg';

        // Never proxy an image with a .pdf extension
        if (filename.toLowerCase().endsWith('.pdf')) {
            filename = filename.replace(/\.pdf$/i, '.jpg');
        }

        if (!imageUrl) {
            res.status(400).send('Missing image URL');
            return;
        }

        try {
            console.log(`📡 [MARKING] Proxying download for: ${filename}`);
            const response = await axios({
                method: 'get',
                url: imageUrl,
                responseType: 'stream',
                httpsAgent: keepAliveAgent
            });

            const sanitizedUnicodeFilename = filename
                .replace(/[\r\n"\\]/g, '')
                .trim() || 'download-image.jpg';
            const asciiFallbackFilename = sanitizedUnicodeFilename
                .replace(/[\u00A0\u1680\u2000-\u200B\u202F\u205F\u3000]/g, ' ')
                .replace(/[^\x20-\x7E]/g, '_')
                .trim() || 'download-image.jpg';
            const encodedUtf8Filename = encodeURIComponent(sanitizedUnicodeFilename);

            // Forward relevant headers (RFC 5987 safe for macOS U+202F / non-ASCII filenames)
            res.setHeader('Content-Type', response.headers['content-type'] || 'image/jpeg');
            res.setHeader(
                'Content-Disposition',
                `attachment; filename="${asciiFallbackFilename}"; filename*=UTF-8''${encodedUtf8Filename}`
            );

            // Pipe the stream
            response.data.pipe(res);
        } catch (error: any) {
            console.error('❌ [MARKING] Download proxy failed:', error.message);
            if (!res.headersSent) {
                res.status(500).type('text/plain').send('Failed to proxy image download');
            }
        }
    }
    /**
     * Handles the marking request.
     * Sets up SSE, extracts parameters, and delegates to MarkingPipelineService.
     */
    public static async processMarkingRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
        const startTime = Date.now();
        const usageTracker = new UsageTracker();

        // Track critical IDs and completion state for credit deduction
        let finalUserId: string | null = null;
        let finalSessionId: string | null = null;
        let finalModel: string = 'fast';
        let shouldDeductCredits = false;
        let creditsDeducted = false;

        // 1. Validate Request
        console.log(`🚀 [MARKING] Controller started - Files: ${Array.isArray(req.files) ? req.files.length : 0}, Body Keys: ${Object.keys(req.body || {}).join(', ')}`);

        if (!req.files || (Array.isArray(req.files) && req.files.length === 0)) {
            console.warn('⚠️ [MARKING] 400 Bad Request: No files found in request.');
            console.log('[MARKING-DEBUG] Full Body:', JSON.stringify(req.body));
            res.status(400).json({
                error: 'No files uploaded.',
                debug: {
                    hasFiles: !!req.files,
                    filesCount: Array.isArray(req.files) ? req.files.length : 0,
                    bodyKeys: Object.keys(req.body || {}),
                    contentType: req.headers['content-type'],
                    hasRawBody: !!(req as any).rawBody,
                    rawBodySize: (req as any).rawBody?.length || 0
                }
            });
            return;
        }

        const files = req.files as Express.Multer.File[];

        let sessionId = req.body.sessionId;
        // Sanitization: Reject temp- IDs from frontend
        if (sessionId && sessionId.startsWith('temp-')) {
            console.log(`⚠️ [MARKING] Rejecting temp session ID: ${sessionId}`);
            sessionId = undefined;
        }

        const submissionId = req.body.submissionId || sessionId || `sub-${Date.now()}`;
        if (!sessionId) {
            sessionId = submissionId;
        }

        // 2. Setup SSE Headers
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders();

        // Send initial connection confirmation with the guaranteed submissionId
        sendSseUpdate(res, { type: 'connected', message: 'Connection established', sessionId: submissionId });

        // 👇 KEEP-ALIVE HEARTBEAT 👇
        let heartbeatTick = 0;
        const heartbeat = setInterval(() => {
            // Sending a colon and newlines is an SSE comment. 
            // The frontend fetch reader will completely ignore it, but GCP stays awake.
            res.write(':\n\n');
            heartbeatTick += 1;
            // Refresh Firestore heartbeat every 30s so polling clients detect dead/OOM containers quickly
            if (heartbeatTick % 2 === 0 && !isJobFinished) {
                void queueJobUpsert(submissionId, { lastHeartbeatAt: Date.now() });
            }
        }, 15000); // Ping every 15 seconds

        let capturedMarkingLogs: { logsText: string; lineCount: number; durationMs: number; truncated: boolean } | null = null;
        let capturedMarkingCassette: GoldenCassetteFile | null = null;
        const markingStartedAt = Date.now();
        const aiMessageId = req.body?.aiMessageId || `ai-${Date.now()}`;
        const jobUserId = (req as any).user?.uid || null;
        let isJobFinished = false;
        let lastJobUpsertPromise: Promise<void> = Promise.resolve();
        const queueJobUpsert = (jobId: string, data: Record<string, any>): Promise<void> => {
            lastJobUpsertPromise = lastJobUpsertPromise
                .catch(() => {})
                .then(() => FirestoreService.upsertMarkingJob(jobId, data))
                .catch((err) => {
                    console.warn(`⚠️ [MARKING-JOB] Failed to upsert job ${jobId}:`, err?.message || err);
                });
            return lastJobUpsertPromise;
        };

        try {
            void queueJobUpsert(submissionId, {
                sessionId: submissionId,
                submissionId,
                userId: jobUserId,
                status: 'processing',
                isRemark: false,
                aiMessageId,
                startedAt: Date.now(),
                lastHeartbeatAt: Date.now(),
                progressData: {
                    currentStepDescription: 'Processing started...',
                    allSteps: MARKING_PIPELINE_STEPS,
                    currentStepIndex: 0,
                    isComplete: false
                }
            });
            // 3. Prepare Options
            let requestedModel = req.body.model;
            if (!requestedModel || requestedModel.toUpperCase() === 'AUTO') {
                requestedModel = 'FAST';
            }

            // Enforce Plan Limits: Only allowed plans can select custom models
            const userPlan = (req as any).userPlan || 'free';
            const isDefaultFast = (requestedModel || '').toUpperCase() === 'FAST';
            if (!hasPermission(userPlan, PERMISSIONS.MODEL_SELECTION_PLANS) && !isDefaultFast) {
                const uid = (req as any).user?.uid;
                const userIdentifier = (uid && uid !== 'anonymous') ? `User ${uid}` : 'Guest User';
                console.log(`🔒 [PLAN LIMIT] ${userIdentifier} (${userPlan}) tried to use model '${requestedModel}'. Forcing 'FAST'.`);
                requestedModel = 'FAST';
            }

            // Write back so downstream services see the final string
            req.body.model = requestedModel;

            let selectedRawPageIndices: number[] | undefined = undefined;
            if (req.body.selectedRawPageIndices !== undefined && req.body.selectedRawPageIndices !== null && req.body.selectedRawPageIndices !== '') {
                try {
                    const parsed = typeof req.body.selectedRawPageIndices === 'string'
                        ? JSON.parse(req.body.selectedRawPageIndices)
                        : req.body.selectedRawPageIndices;
                    if (Array.isArray(parsed)) {
                        const nums = parsed.map(Number).filter(n => Number.isFinite(n));
                        if (nums.length > 0) {
                            selectedRawPageIndices = nums;
                        }
                    }
                } catch {
                    console.warn('⚠️ [MARKING] Ignoring invalid selectedRawPageIndices payload');
                }
            }

            let userConfirmedPaper: any = undefined;
            if (req.body.userConfirmedPaper) {
                try {
                    const parsed = typeof req.body.userConfirmedPaper === 'string'
                        ? JSON.parse(req.body.userConfirmedPaper)
                        : req.body.userConfirmedPaper;
                    if (parsed && typeof parsed === 'object' && (parsed.paperCode || parsed.displayLabel)) {
                        userConfirmedPaper = parsed;
                    }
                } catch {
                    console.warn('⚠️ [MARKING] Ignoring invalid userConfirmedPaper payload');
                }
            }
            const preInspectRejected =
                req.body.preInspectRejected === true || req.body.preInspectRejected === 'true';

            let fileRoles: Record<string, 'student_work' | 'mark_scheme' | 'question_paper'> | undefined = undefined;
            const fileRolesManual =
                req.body.fileRolesManual === true || req.body.fileRolesManual === 'true';
            if (req.body.fileRoles) {
                try {
                    const sanitized = sanitizeIncomingFileRoles({
                        rawFileRoles: req.body.fileRoles,
                        fileRolesManual,
                        fileCount: files.length
                    });
                    fileRoles = sanitized.fileRoles;
                    if (sanitized.strippedLegacyStudentDefaults > 0) {
                        console.log(
                            `🛡️ [STALE-CLIENT-GUARD] Stripped ${sanitized.strippedLegacyStudentDefaults} legacy non-manual student_work fileRoles default(s) across ${files.length} file(s) so Pre-Flight / Helium mark-scheme detection is not suppressed.`
                        );
                    }
                } catch {
                    console.warn('⚠️ [MARKING] Ignoring invalid fileRoles payload');
                }
            }

            const options = {
                userId: (req as any).user?.uid,
                sessionId: sessionId,
                customText: req.body.customText,
                model: requestedModel,
                allowGenericSubjectMarking: req.body.allowGenericSubjectMarking === true || req.body.allowGenericSubjectMarking === 'true',
                bypassDuplicateQuestionGuard: req.body.bypassDuplicateQuestionGuard === true || req.body.bypassDuplicateQuestionGuard === 'true',
                bypassPreCheckPause: req.body.bypassPreCheckPause === true || req.body.bypassPreCheckPause === 'true',
                forceUseUploadedScheme: req.body.forceUseUploadedScheme === true || req.body.forceUseUploadedScheme === 'true',
                ...(typeof req.body.preInspectToken === 'string' && req.body.preInspectToken.trim()
                    ? { preInspectToken: req.body.preInspectToken.trim() }
                    : {}),
                ...(userConfirmedPaper ? { userConfirmedPaper } : {}),
                ...(preInspectRejected ? { preInspectRejected } : {}),
                ...(selectedRawPageIndices ? { selectedRawPageIndices } : {}),
                ...(fileRoles ? { fileRoles } : {})
            };

            const userId = options.userId;
            if (userId) {
                AdminAlertService.markUserActive(userId);
            }
            
            // Populate tracking variables for finally block
            finalUserId = userId || null;
            finalSessionId = sessionId || null;
            finalModel = requestedModel;

            const isAuthenticated = !!userId && userId !== 'anonymous';
            const userIP = req.ip || '0.0.0.0';

            // --- NEW: Guest Usage Limit Check ---
            if (!isAuthenticated) {
                const limitInfo = await GuestUsageService.checkLimit(userIP);
                if (!limitInfo.allowed) {
                    isJobFinished = true;
                    await queueJobUpsert(submissionId, {
                        status: 'failed',
                        sessionId: submissionId,
                        isRemark: false,
                        error: 'Guest limit reached. Please sign up to continue.',
                        completedAt: Date.now()
                    });
                    sendSseUpdate(res, {
                        type: 'error',
                        error: 'Guest limit reached. Please sign up to continue.',
                        details: 'guest_limit_reached',
                        usageCount: limitInfo.count,
                        usageLimit: limitInfo.limit,
                        resetAt: limitInfo.resetAt
                    });
                    res.end();
                    return;
                }
            }

            console.log(`🔍 [CREDIT DEBUG] userId: ${userId}, isAuthenticated: ${isAuthenticated}`);

            // Note: Credit check is now securely handled inside MarkingPipelineService.ts 
            // AFTER files have been standardized into explicit images for 100% accurate page counts.

            // 4. Execute Pipeline
            let completeEventSent = false;
            let pendingCompleteEvent: any = null;
            const progressCallback = (data: any) => {
                if (data?.type === 'complete') {
                    // Defer sending 'complete' until credits are deducted & job status is persisted
                    // so the frontend's immediate /api/credits refresh always reads post-deduction balance.
                    pendingCompleteEvent = data;
                    return;
                } else if (!isJobFinished && data?.type !== 'error') {
                    const progressData = extractProgressData(data);
                    if (progressData) {
                        void queueJobUpsert(submissionId, {
                            status: 'processing',
                            isRemark: false,
                            progressData
                        });
                    }
                }
                if (process.env.CHAOS_MODE === 'true') {
                    // Randomly drop non-essential packets (progress updates, not 'complete' or 'error' or first packet)
                    if (data.type !== 'complete' && data.type !== 'error' && data.progress !== 0) {
                        if (Math.random() < 0.3) {
                            console.log(`🌪️ [CHAOS MODE] Dropped packet: ${data.message || data.type}`);
                            return; // Simulate packet loss
                        }
                    }
                }
                sendSseUpdate(res, data);
            };

            const result = await runWithCassetteRecording(
                submissionId,
                () => runWithLogCapture(
                    submissionId,
                    () => MarkingPipelineService.executePipeline(
                        req,
                        files,
                        submissionId,
                        options,
                        progressCallback,
                        usageTracker
                    ),
                    (captured) => {
                        capturedMarkingLogs = captured;
                    }
                ),
                (cassette) => {
                    capturedMarkingCassette = cassette;
                },
                { costResolver: () => usageTracker.calculateCost(finalModel || options.model || 'auto').total }
            );
            
            if (result?.sessionId) {
                finalSessionId = result.sessionId;
            }

            const warningCode = (result as any)?.warning || (result as any)?.submissionResult?.warning;
            const isRejectedOrEmpty = warningCode === 'CONTENT_REJECTED' ||
                warningCode === 'NOT_MATHS_CONTENT' ||
                warningCode === 'COVER_PAGE_ONLY' ||
                warningCode === 'NO_STUDENT_WORK';

            if (result && result.sessionId && !isRejectedOrEmpty) {
                shouldDeductCredits = true;
            }

            // 💳 Commit credit deduction BEFORE emitting 'complete' / marking job completed,
            // so the frontend's immediate /api/credits fetch always sees the updated balance (including negative).
            if (shouldDeductCredits && !creditsDeducted && finalUserId && finalUserId !== 'anonymous') {
                try {
                    const finalCost = usageTracker.calculateCost(finalModel).total;
                    if (finalCost > 0) {
                        console.log(`💳 [CREDIT DEDUCT] Calculating final cost: $${finalCost} for user ${finalUserId}`);
                        await deductCredits(finalUserId, finalCost, finalSessionId || 'unknown');
                        creditsDeducted = true;
                        console.log(`💳 ✅ Successfully deducted $${finalCost} from user ${finalUserId}`);
                    }
                } catch (deductionError) {
                    console.error('❌ CRITICAL: Failed to deduct credits before completion:', deductionError);
                }
            }

            console.log(`✅ [CONTROLLER] Pipeline completed, result exists: ${!!result}, sessionId: ${result?.sessionId}`);

            isJobFinished = true;
            const resolvedCompletedSessionId = result?.sessionId || finalSessionId || submissionId;
            const persistedToUnifiedSessions = Boolean(finalUserId && finalUserId !== 'anonymous' && resolvedCompletedSessionId);
            const completedJobPayload: Record<string, any> = {
                status: 'completed',
                sessionId: resolvedCompletedSessionId,
                isRemark: false,
                completedAt: Date.now(),
                ...(persistedToUnifiedSessions ? {} : { fallbackResult: result })
            };
            await queueJobUpsert(submissionId, completedJobPayload);
            if (resolvedCompletedSessionId && resolvedCompletedSessionId !== submissionId) {
                await queueJobUpsert(resolvedCompletedSessionId, completedJobPayload);
            }

            // 📧 Schedule delayed completion email (~75s) BEFORE emitting SSE 'complete'
            // so a fast client /viewed acknowledgement always finds and cancels the pending timer.
            if (!isRejectedOrEmpty && resolvedCompletedSessionId) {
                const assistantMsg = Array.isArray((result as any)?.unifiedSession?.messages)
                    ? [...(result as any).unifiedSession.messages].reverse().find((m: any) => m?.role === 'assistant')
                    : null;
                CompletionNotificationService.scheduleCompletionEmail({
                    sessionId: resolvedCompletedSessionId,
                    userEmail: (req as any).user?.email,
                    userName: (req as any).user?.name || (req as any).user?.displayName,
                    sessionTitle: (result as any)?.unifiedSession?.title || (result as any)?.sessionTitle || null,
                    durationMs: Date.now() - markingStartedAt,
                    awardedMarks: (result as any)?.metadata?.totalScore ?? (result as any)?.processingStats?.awardedMarks ?? null,
                    totalMarks: (result as any)?.metadata?.maxScore ?? (result as any)?.processingStats?.totalMarks ?? null,
                    questionCount: (result as any)?.metadata?.totalQuestions ?? (result as any)?.processingStats?.questionCount ?? null,
                    grade: assistantMsg?.grade || (result as any)?.grade || null,
                    isRemark: false
                });
            }

            // 6. Handle Completion (guarantee 'complete' event was sent AFTER credits are deducted and timer is armed)
            if (!completeEventSent && (pendingCompleteEvent || result)) {
                sendSseUpdate(res, pendingCompleteEvent || { type: 'complete', result });
                completeEventSent = true;
            }

            // --- NEW: Increment Guest Usage ---
            if (!isAuthenticated && shouldDeductCredits) {
                await GuestUsageService.incrementUsage(userIP);
            }

            if (capturedMarkingLogs) {
                const resolvedUid = userId || (isAuthenticated ? 'auth-user' : `guest:${userIP}`);
                const resolvedTurnType = (result as any)?.mode === 'Question' ? 'QUESTION_MODE' : 'MARKING';
                const resolvedLogSessionId = result?.sessionId || finalSessionId || submissionId;
                let uploadedFiles = AdminAlertService.extractUploadedFileLinksFromResult(result);
                const [fallbackUploadedFiles, markingCassetteFile] = await Promise.all([
                    uploadedFiles.length === 0 && files?.length > 0
                        ? Promise.race([
                            AdminAlertService.uploadFilesForLog(files, resolvedUid),
                            new Promise<any[]>((resolve) => setTimeout(() => resolve([]), 2500)),
                        ])
                        : Promise.resolve(uploadedFiles),
                    capturedMarkingCassette
                        ? Promise.race([
                            AdminAlertService.uploadCassetteForLog(capturedMarkingCassette, resolvedUid, resolvedLogSessionId, resolvedTurnType),
                            new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
                        ])
                        : Promise.resolve(null),
                ]);
                uploadedFiles = fallbackUploadedFiles;

                const rawAiContent =
                    (result as any)?.message?.content ||
                    (result as any)?.aiMessage?.content ||
                    (result as any)?.submissionResult?.aiMessage?.content ||
                    undefined;

                const markingGuestIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip || 'unknown';
                await AdminAlertService.notifyMarkingLog({
                    submissionId,
                    sessionId: result?.sessionId || finalSessionId,
                    userId: resolvedUid,
                    guestUserId: `guest:${markingGuestIp}`,
                    userEmail: (req as any).user?.email,
                    userAgent: req.get('user-agent') || undefined,
                    model: options.model || 'auto',
                    isRemark: false,
                    turnType: resolvedTurnType,
                    result,
                    userInput: options.customText || undefined,
                    aiResponse: typeof rawAiContent === 'string' ? rawAiContent : undefined,
                    uploadedFiles,
                    cassetteFile: markingCassetteFile,
                    flushImmediately: true,
                    ...capturedMarkingLogs,
                });
            }

            res.end();

        } catch (error: any) {
            console.error(`❌ [CONTROLLER] Marking request failed: ${error.message}`);
            isJobFinished = true;

            const isCreditExhausted = error.message?.includes('exhausted your credits');
            const isOverdraftLimit =
                (error instanceof UserFacingError && error.code === 'OVERDRAFT_LIMIT_EXCEEDED') ||
                error.message?.includes('safety limit for overdrafts');
            const isLegacyUserFixable =
                isOverdraftLimit ||
                error.message?.includes('PDF_UNREADABLE') ||
                error.message?.includes('Postscript delegate failed') ||
                error.message?.includes('exceeds the maximum limit') ||
                error.message?.includes('limited to grading');

            const shouldAlertAdmin = !isCreditExhausted && (
                error instanceof UserFacingError
                    ? error.shouldAlertAdmin
                    : !isLegacyUserFixable
            );

            if (shouldAlertAdmin) {
                void AdminAlertService.notifyCrash('MARKING', req, error);
            }

            if (isCreditExhausted) {
                const creditFailPayload: Record<string, any> = {
                    status: 'failed',
                    sessionId: finalSessionId || submissionId,
                    isRemark: false,
                    error: error.message,
                    credits_exhausted: true,
                    completedAt: Date.now()
                };
                await queueJobUpsert(submissionId, creditFailPayload);
                if (finalSessionId && finalSessionId !== submissionId) {
                    await queueJobUpsert(finalSessionId, creditFailPayload);
                }
                if (capturedMarkingLogs) {
                    const resolvedUid = finalUserId || (req as any).user?.uid || `guest:${req.ip || '0.0.0.0'}`;
                    const creditErrCassetteFile = capturedMarkingCassette
                        ? await Promise.race([
                            AdminAlertService.uploadCassetteForLog(capturedMarkingCassette, resolvedUid, finalSessionId || sessionId || submissionId, 'MARKING'),
                            new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500)),
                        ])
                        : null;
                    const creditErrGuestIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip || 'unknown';
                    await AdminAlertService.notifyMarkingLog({
                        submissionId,
                        sessionId: finalSessionId || sessionId,
                        userId: resolvedUid,
                        guestUserId: `guest:${creditErrGuestIp}`,
                        userEmail: (req as any).user?.email,
                        userAgent: req.get('user-agent') || undefined,
                        model: finalModel || 'auto',
                        isRemark: false,
                        turnType: 'MARKING',
                        error,
                        userInput: req.body?.customText || undefined,
                        uploadedFiles: [],
                        cassetteFile: creditErrCassetteFile,
                        flushImmediately: true,
                        ...(capturedMarkingLogs as { logsText: string; lineCount: number; durationMs: number; truncated: boolean }),
                    });
                }
                if (!res.headersSent) {
                    res.setHeader('Content-Type', 'text/event-stream');
                    res.setHeader('Cache-Control', 'no-cache');
                    res.setHeader('Connection', 'keep-alive');
                    res.status(200);
                }
                const errorPayload = JSON.stringify({
                    type: 'error',
                    error: error.message,
                    credits_exhausted: true
                });
                res.write(`data: ${errorPayload}\n\n`);
                res.end();
                return;
            }
            
            // Safely extract IDs to tie the response back to the user's UI
            const resolvedSessionId = finalSessionId || sessionId;

            // 2-Bucket non-technical error message for the UI
            let displayMessage = `We hit a temporary error while processing your work — **no credits were deducted**. Please click **Retry** below to try again.`;

            const isDuplicateQuestionError =
                error instanceof UserFacingError &&
                (error.code === 'COMBINED_MULTI_PAPER_PDF_NOT_SUPPORTED' ||
                    error.code === 'MULTI_PAPER_LOOSE_IMAGES_NOT_SUPPORTED');

            const isUnexpectedSystemError =
                !(error instanceof UserFacingError && error.category === 'user_fixable') &&
                !error.message?.includes('PDF_UNREADABLE') &&
                !error.message?.includes('Postscript delegate failed') &&
                !isLegacyUserFixable;

            if (error instanceof UserFacingError) {
                displayMessage = error.userMessage;
            } else if (error.message?.includes('PDF_UNREADABLE') || error.message?.includes('Postscript delegate failed')) {
                displayMessage = `We couldn't read this PDF because it appears corrupted, password-protected, or in an unsupported format.\n\n**How to fix:** Open the file, choose **Print → Save as PDF**, and upload the new file.`;
            } else if (isLegacyUserFixable) {
                displayMessage = error.message.replace(/^PDF_PAGE_LIMIT_EXCEEDED:\s*/i, '');
            }

            const requiresUpgrade =
                (error instanceof UserFacingError && error.requiresUpgrade) ||
                error.message?.includes('Upgrade to Pro') ||
                isOverdraftLimit;

            const detectedPaperGroups =
                error instanceof UserFacingError && Array.isArray(error.detectedPaperGroups) && error.detectedPaperGroups.length > 0
                    ? error.detectedPaperGroups
                    : undefined;

            const cachedPreInspectSummary =
                typeof req.body?.preInspectToken === 'string' && req.body.preInspectToken.trim()
                    ? PreInspectService.peekCachedInspectionSummary(req.body.preInspectToken.trim(), finalUserId)
                    : undefined;

            const userTimestamp = new Date().toISOString();
            const aiTimestamp = new Date(Date.now() + 50).toISOString();
            const aiErrorMessage: any = {
                id: aiMessageId,
                role: 'assistant',
                content: displayMessage,
                timestamp: aiTimestamp,
                type: 'text',
                isProcessing: false,
                ...(error instanceof UserFacingError ? { errorCode: error.code } : { errorCode: 'SYSTEM_ERROR' }),
                ...(isDuplicateQuestionError ? { canMarkAnyway: true } : {}),
                ...(isUnexpectedSystemError ? { canRetryUpload: true } : {}),
                ...(requiresUpgrade ? { requiresUpgrade: true } : {}),
                ...(detectedPaperGroups ? { detectedPaperGroups } : {}),
                ...(cachedPreInspectSummary ? { uploadedFileInspection: cachedPreInspectSummary } : {}),
                ...(cachedPreInspectSummary?.subject ? { detectedSubjectName: cachedPreInspectSummary.subject } : {}),
                ...(cachedPreInspectSummary?.paperCode ? { paperCodeHint: cachedPreInspectSummary.paperCode } : {}),
                processingStats: {
                    apiUsed: 'System Validation',
                    modelUsed: 'Pre-flight Check'
                }
            };

            let persistedOriginalLinks: string[] = [];

            // Persist the failed upload attempt (with PDF/image attachment metadata) + friendly error to Firestore
            if (finalUserId && finalUserId !== 'anonymous' && resolvedSessionId) {
                try {
                    const uploadResult = await SessionManagementService.uploadOriginalFiles(
                        files,
                        finalUserId,
                        resolvedSessionId,
                        true
                    );
                    persistedOriginalLinks = uploadResult.originalImageLinks || [];
                    if (detectedPaperGroups && persistedOriginalLinks.length > 0) {
                        aiErrorMessage.detectedPaperGroups = detectedPaperGroups.map(group => ({
                            ...group,
                            storageUrls: (group.fileIndices || [])
                                .map(idx => persistedOriginalLinks[idx])
                                .filter((u): u is string => Boolean(u))
                        }));
                    }

                    const pdfFiles = files
                        .map((file, idx) => ({ file, idx }))
                        .filter(entry => entry.file.mimetype === 'application/pdf');
                    const isSinglePdf = files.length === 1 && pdfFiles.length === 1;
                    const isMultiplePdfs = pdfFiles.length > 1 || (pdfFiles.length >= 1 && files.length > 1);

                    let pdfContext: any = undefined;
                    if (isSinglePdf) {
                        pdfContext = {
                            isMultiplePdfs: false,
                            originalPdfLink: uploadResult.originalImageLinks[0] || null,
                            originalFileName: files[0].originalname || 'document.pdf',
                            fileSize: files[0].size || 0
                        };
                    } else if (isMultiplePdfs) {
                        pdfContext = {
                            isMultiplePdfs: true,
                            pdfContexts: pdfFiles.map(({ file, idx }) => ({
                                originalPdfLink: uploadResult.originalImageLinks[idx] || null,
                                originalFileName: file.originalname || `document-${idx + 1}.pdf`,
                                fileSize: file.size || 0
                            }))
                        };
                    }

                    const { structuredImageDataArray, structuredPdfContexts } = SessionManagementService.createStructuredData(
                        files,
                        isSinglePdf,
                        isMultiplePdfs,
                        pdfContext
                    );

                    const userUploadMessage = SessionManagementService.createUserMessageForDatabase(
                        {
                            content: req.body?.customText || '',
                            files,
                            isPdf: isSinglePdf,
                            isMultiplePdfs,
                            customText: req.body?.customText,
                            sessionId: resolvedSessionId,
                            model: finalModel,
                            pdfContext
                        },
                        structuredImageDataArray,
                        structuredPdfContexts,
                        uploadResult.originalImageLinks
                    );
                    userUploadMessage.timestamp = userTimestamp;

                    const existingSession = await FirestoreService.getUnifiedSession(resolvedSessionId);
                    if (existingSession) {
                        await FirestoreService.addMessageToUnifiedSession(resolvedSessionId, userUploadMessage, 'Marking');
                        await FirestoreService.addMessageToUnifiedSession(resolvedSessionId, aiErrorMessage, 'Marking');
                    } else {
                        await FirestoreService.createUnifiedSessionWithMessages({
                            sessionId: resolvedSessionId,
                            title: 'Upload Issue',
                            userId: finalUserId,
                            messageType: 'Marking',
                            messages: [userUploadMessage, aiErrorMessage],
                            usageMode: 'Marking'
                        });
                    }
                } catch (persistErr) {
                    console.error('⚠️ [CONTROLLER] Failed to persist error state to Firestore:', persistErr);
                }
            }

            if (capturedMarkingLogs) {
                const resolvedUid = finalUserId || (req as any).user?.uid || `guest:${req.ip || '0.0.0.0'}`;
                let uploadedFiles: any[] = persistedOriginalLinks
                    .map((url, idx) => ({
                        filename: files?.[idx]?.originalname || `file-${idx + 1}`,
                        url,
                        sizeBytes: files?.[idx]?.size
                    }))
                    .filter(item => Boolean(item.url));

                if (uploadedFiles.length === 0 && files?.length > 0) {
                    uploadedFiles = await Promise.race([
                        AdminAlertService.uploadFilesForLog(files, resolvedUid),
                        new Promise<any[]>((resolve) => setTimeout(() => resolve([]), 10000)),
                    ]);
                }
                const errCassetteFile = capturedMarkingCassette
                    ? await Promise.race([
                        AdminAlertService.uploadCassetteForLog(capturedMarkingCassette, resolvedUid, resolvedSessionId || submissionId, 'MARKING'),
                        new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500)),
                    ])
                    : null;
                const errGuestIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip || 'unknown';
                await AdminAlertService.notifyMarkingLog({
                    submissionId,
                    sessionId: resolvedSessionId,
                    userId: resolvedUid,
                    guestUserId: `guest:${errGuestIp}`,
                    userEmail: (req as any).user?.email,
                    userAgent: req.get('user-agent') || undefined,
                    model: finalModel || 'auto',
                    isRemark: false,
                    turnType: 'MARKING',
                    error,
                    userInput: req.body?.customText || undefined,
                    uploadedFiles,
                    cassetteFile: errCassetteFile,
                    flushImmediately: true,
                    ...(capturedMarkingLogs as { logsText: string; lineCount: number; durationMs: number; truncated: boolean }),
                });
            }

            // 🛑 THE FIX: Wrap the error as a successful AI chat message so it renders gracefully in the UI
            const gracefulPayload = JSON.stringify({
                type: 'complete',
                result: {
                    success: true, // Force true so the frontend renders it instead of throwing a JS exception
                    sessionId: resolvedSessionId,
                    sessionTitle: "Upload Issue",
                    aiMessage: aiErrorMessage
                }
            });

            const persistedErrorToUnifiedSessions = Boolean(finalUserId && finalUserId !== 'anonymous' && resolvedSessionId);
            const failJobPayload: Record<string, any> = {
                status: 'failed',
                sessionId: resolvedSessionId,
                isRemark: false,
                error: displayMessage,
                completedAt: Date.now(),
                ...(persistedErrorToUnifiedSessions ? {} : {
                    fallbackResult: {
                        success: true,
                        sessionId: resolvedSessionId,
                        sessionTitle: "Upload Issue",
                        aiMessage: aiErrorMessage
                    }
                })
            };
            await queueJobUpsert(submissionId, failJobPayload);
            if (resolvedSessionId && resolvedSessionId !== submissionId) {
                await queueJobUpsert(resolvedSessionId, failJobPayload);
            }

            // Ensure headers are set if the stream hasn't started yet
            if (!res.headersSent) {
                res.setHeader('Content-Type', 'text/event-stream');
                res.setHeader('Cache-Control', 'no-cache');
                res.setHeader('Connection', 'keep-alive');
                res.status(200);
            }
            
            res.write(`data: ${gracefulPayload}\n\n`);
            res.end(); // Gracefully close the connection
        } finally {
            // 👇 CLEAR HEARTBEAT 👇
            clearInterval(heartbeat);
            
            // 🛑 TRANSACTION-SAFE CREDIT DEDUCTION: Only deduct credits when the pipeline succeeded without crashing or rejecting content
            try {
                const finalCost = usageTracker.calculateCost(finalModel).total;
                
                if (shouldDeductCredits && !creditsDeducted && finalCost > 0 && finalUserId && finalUserId !== 'anonymous') {
                    console.log(`💳 [CREDIT DEDUCT] Calculating final cost: $${finalCost} for user ${finalUserId}`);
                    await deductCredits(finalUserId, finalCost, finalSessionId || 'unknown');
                    creditsDeducted = true;
                    console.log(`💳 ✅ Successfully deducted $${finalCost} from user ${finalUserId}`);
                } else if (!creditsDeducted && finalCost > 0) {
                    console.log(`⏭️  [CREDIT DEDUCT] Skipped deduction for user ${finalUserId || 'anonymous'} (shouldDeductCredits=${shouldDeductCredits}, Cost: $${finalCost})`);
                }
            } catch (deductionError) {
                console.error('❌ CRITICAL: Failed to deduct credits during cleanup:', deductionError);
            }
        }
    }

    /**
     * POST /api/marking/pre-inspect
     * Fast on-attach pre-inspection (1-3 strategic pages). Tracks usage in UsageTracker,
     * logs usage & decision to terminal, and records a PRE_INSPECT turn in AdminAlertService digest.
     */
    static async preInspectFiles(req: Request, res: Response): Promise<void> {
        const files = (req.files as Express.Multer.File[]) || [];
        if (!files || files.length === 0) {
            res.status(400).json({ error: 'No files provided for pre-inspection.' });
            return;
        }

        const isAuthenticated = Boolean((req as any).user?.uid);
        const userIP = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip || 'unknown';
        const userId = (req as any).user?.uid || `guest:${userIP}`;
        const userPlan = (req as any).userPlan || 'free';
        const userEmail = (req as any).user?.email;
        const userAgent = req.get('user-agent') || undefined;

        if (isAuthenticated && userId !== 'anonymous') {
            try {
                const creditCheck = await checkCredits(
                    userId,
                    0.005,
                    userPlan as 'free' | 'pro' | 'ultra' | 'admin_test'
                );
                if (!creditCheck.canProceed) {
                    console.log(
                        `🔒 [PRE-INSPECT CREDIT GATE] Blocked user ${userId} (${userPlan}, remaining=${creditCheck.remaining.toFixed(2)}) — skipping rasterization & LLM calls`
                    );
                    res.status(403).json({
                        error: creditCheck.warning || 'You have exhausted your credits. Please top up to continue.',
                        credits_exhausted: true,
                        remaining: creditCheck.remaining,
                    });
                    return;
                }
            } catch (creditErr: any) {
                console.warn('⚠️ [PRE-INSPECT] Credit check failed, proceeding fail-open:', creditErr?.message || creditErr);
            }
        }

        let rawSessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : '';
        if (rawSessionId.startsWith('temp-')) rawSessionId = '';
        const digestSessionId = rawSessionId || `pre-inspect-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

        let originalHashes: string[] = [];
        if (req.body?.originalHashes) {
            try {
                const parsed = typeof req.body.originalHashes === 'string'
                    ? JSON.parse(req.body.originalHashes)
                    : req.body.originalHashes;
                if (Array.isArray(parsed)) {
                    originalHashes = parsed.map((h: any) => String(h || ''));
                }
            } catch {
                // Ignore malformed optional hashes
            }
        }

        let sampledPdfMeta: Array<{ originalPageCount: number; sampledPageIndices: number[] } | null> = [];
        if (req.body?.sampledPdfMeta) {
            try {
                const parsed = typeof req.body.sampledPdfMeta === 'string'
                    ? JSON.parse(req.body.sampledPdfMeta)
                    : req.body.sampledPdfMeta;
                if (Array.isArray(parsed)) {
                    sampledPdfMeta = parsed.map((m: any) =>
                        m && Number.isInteger(Number(m.originalPageCount)) && Array.isArray(m.sampledPageIndices)
                            ? {
                                originalPageCount: Math.max(1, Number(m.originalPageCount)),
                                sampledPageIndices: m.sampledPageIndices.map((n: any) => Number(n)).filter((n: number) => Number.isInteger(n) && n >= 0),
                            }
                            : null
                    );
                }
            } catch {
                // Ignore malformed optional sampledPdfMeta
            }
        }

        const usageTracker = new UsageTracker();
        let capturedLogs: { logsText: string; lineCount: number; durationMs: number; truncated: boolean } | null = null;

        try {
            const result = await runWithLogCapture(
                digestSessionId,
                async () => {
                    const inspectRes = await PreInspectService.inspectFiles({
                        files,
                        userId,
                        userPlan,
                        digestSessionId,
                        originalHashes,
                        sampledPdfMeta,
                        usageTracker,
                    });
                    if (usageTracker.getTotalRequests() > 0) {
                        console.log(`\n📊 [PRE-INSPECT USAGE]\n${usageTracker.getSummary('fast')}`);
                    }
                    return inspectRes;
                },
                (captured) => {
                    capturedLogs = captured;
                }
            );

            const shouldRecordDigest =
                result.usage.requestCount > 0 ||
                result.docType === 'pdf_structural_error' ||
                result.docType === 'unsupported_layout' ||
                result.docType === 'page_limit_exceeded';

            if (capturedLogs && shouldRecordDigest) {
                const logs = capturedLogs as { logsText: string; lineCount: number; durationMs: number; truncated: boolean };
                AdminAlertService.recordSessionTurn({
                    sessionId: digestSessionId,
                    submissionId: result.preInspectToken,
                    turnType: 'PRE_INSPECT',
                    userId: isAuthenticated ? userId : `guest:${userIP}`,
                    userEmail,
                    userAgent,
                    sessionTitle: result.bannerTitle || 'Pre-Inspect',
                    model: 'lite',
                    userInput: files
                        .map((f) => {
                            const bytes = f.buffer ? f.buffer.length : (f.size || 0);
                            if (bytes === 1) return `${f.originalname} (skipped)`;
                            const kb = bytes > 0 ? Math.max(1, Math.round(bytes / 1024)) : 0;
                            return kb > 0 ? `${f.originalname} (${kb}KB)` : f.originalname;
                        })
                        .join(', '),
                    aiResponse: `[${result.overallStatus.toUpperCase()} | ${result.docType}] ${result.bannerMessage ? `${result.bannerTitle} — ${result.bannerMessage}` : result.bannerTitle}`,
                    ...logs,
                });
            }

            res.status(200).json({ ...result, preInspectSessionId: digestSessionId });
        } catch (error: any) {
            console.error('❌ [PRE-INSPECT] Failed:', error?.message || error);
            if (capturedLogs) {
                const logs = capturedLogs as { logsText: string; lineCount: number; durationMs: number; truncated: boolean };
                AdminAlertService.recordSessionTurn({
                    sessionId: digestSessionId,
                    turnType: 'PRE_INSPECT',
                    userId: isAuthenticated ? userId : `guest:${userIP}`,
                    userEmail,
                    userAgent,
                    sessionTitle: 'Pre-Inspect Error',
                    model: 'lite',
                    error,
                    userInput: files
                        .map((f) => {
                            const bytes = f.buffer ? f.buffer.length : (f.size || 0);
                            if (bytes === 1) return `${f.originalname} (skipped)`;
                            const kb = bytes > 0 ? Math.max(1, Math.round(bytes / 1024)) : 0;
                            return kb > 0 ? `${f.originalname} (${kb}KB)` : f.originalname;
                        })
                        .join(', '),
                    ...logs,
                });
            }
            res.status(500).json({ error: 'Pre-inspection failed' });
        }
    }

    /**
     * POST /api/marking/upgrade-rewrite
     * On-demand Grade 9 Analytical Upgrade Rewrite routed strictly to `gemini-3.5-flash-lite`
     * (~$0.0005 per click, $0 when unclicked). Best-effort caches the result in Firestore.
     */
    public static async generateUpgradeRewrite(req: Request, res: Response): Promise<void> {
        try {
            const {
                questionText = '',
                studentWork = '',
                nextLevelGap = '',
                rationale = '',
                subject = '',
                maxMarks,
                awardedMarks,
                sessionId,
                messageId,
                questionNumber
            } = req.body || {};

            const safeWork = String(studentWork || '').trim().slice(0, 2500);
            const safeGap = String(nextLevelGap || '').trim().slice(0, 600);
            const safeRationale = String(rationale || '').trim().slice(0, 400);
            const safeQuestion = String(questionText || '').trim().slice(0, 1200);
            const safeSubject = String(subject || 'Exam Essay').trim().slice(0, 80);

            if (!safeWork && !safeGap) {
                res.status(400).json({ error: 'Missing studentWork or nextLevelGap to generate upgrade rewrite.' });
                return;
            }

            const systemPrompt =
                `You are a supportive UK GCSE/A-Level examiner. Produce ONE concise Grade 9 / Top-Band analytical rewrite based ONLY on the student's actual work and feedback.\n` +
                `Return STRICT minified JSON only (no markdown fences):\n` +
                `{"originalQuote":"<1-2 verbatim sentences from student work, max 28 words>","upgradedVersion":"<improved 1-2 natural sentences wrapping the key upgraded phrase in **bold**, max 34 words>","explanation":"<1 punchy sentence explaining why this scores higher, max 18 words>"}\n` +
                `RULES:\n` +
                `- Speak clearly like a classroom teacher (no obscure jargon like "peroration" or "bathos").\n` +
                `- Keep the student's core idea and topic; never invent unrelated facts.`;

            const userPrompt = [
                `SUBJECT: ${safeSubject}${awardedMarks !== undefined && maxMarks !== undefined ? ` | Score: ${awardedMarks}/${maxMarks}` : ''}`,
                safeQuestion ? `QUESTION: ${safeQuestion}` : '',
                safeRationale ? `WHAT WORKED: ${safeRationale}` : '',
                safeGap ? `GAP TO FIX: ${safeGap}` : '',
                safeWork ? `STUDENT WORK:\n${safeWork}` : ''
            ].filter(Boolean).join('\n\n');

            const { ModelProvider } = await import('../utils/ModelProvider.js');
            const aiResp = await ModelProvider.callGeminiText(
                systemPrompt,
                userPrompt,
                'lite',
                true,
                undefined,
                'performanceSummary'
            );

            const raw = String(aiResp?.content || '').trim();
            const jsonMatch = raw.match(/\{[\s\S]*\}/);
            if (!jsonMatch) {
                res.status(502).json({ error: 'Failed to parse upgrade rewrite response.' });
                return;
            }
            const parsed = JSON.parse(jsonMatch[0]);
            const upgradeRewrite = {
                originalQuote: String(parsed?.originalQuote || '').trim(),
                upgradedVersion: String(parsed?.upgradedVersion || '').trim(),
                explanation: String(parsed?.explanation || '').trim()
            };

            if (!upgradeRewrite.originalQuote || !upgradeRewrite.upgradedVersion) {
                res.status(502).json({ error: 'Incomplete upgrade rewrite returned.' });
                return;
            }

            // Best-effort Firestore cache so reopening the session shows this rewrite at $0
            const userId = (req as any).user?.uid;
            if (userId && sessionId && messageId && questionNumber !== undefined && process.env.NODE_ENV !== 'test') {
                try {
                    const { getFirestore } = await import('../config/firebase.js');
                    const db = getFirestore();
                    if (db) {
                        const docRef = db.collection('unifiedSessions').doc(String(sessionId));
                        const snap = await docRef.get();
                        if (snap.exists) {
                            const data = snap.data() || {};
                            if (data.userId === userId && Array.isArray(data.messages)) {
                                const targetQ = String(questionNumber).replace(/^Q/i, '').trim();
                                let updated = false;
                                const updatedMessages = data.messages.map((m: any) => {
                                    if (String(m?.id || '') !== String(messageId)) return m;
                                    if (typeof m?.performanceSummary !== 'string' || !m.performanceSummary.trim().startsWith('{')) return m;
                                    try {
                                        const summaryObj = JSON.parse(m.performanceSummary);
                                        if (Array.isArray(summaryObj?.questionCoaching)) {
                                            summaryObj.questionCoaching = summaryObj.questionCoaching.map((qc: any) => {
                                                if (String(qc?.q || '').replace(/^Q/i, '').trim() !== targetQ) return qc;
                                                updated = true;
                                                return {
                                                    ...qc,
                                                    coaching: {
                                                        ...(qc.coaching || {}),
                                                        upgradeRewrite
                                                    }
                                                };
                                            });
                                            if (updated) {
                                                return { ...m, performanceSummary: JSON.stringify(summaryObj) };
                                            }
                                        }
                                    } catch {}
                                    return m;
                                });
                                if (updated) {
                                    void docRef.update({ messages: updatedMessages }).catch(() => {});
                                }
                            }
                        }
                    }
                } catch {}
            }

            res.status(200).json({ success: true, upgradeRewrite });
        } catch (error: any) {
            console.error('❌ [UPGRADE-REWRITE] Failed:', error?.message || error);
            res.status(500).json({ error: 'Failed to generate Grade 9 upgrade rewrite.' });
        }
    }
}
