import { SessionManagementService, type FileUploadResult } from '../../sessionManagementService.js';
import { createAIMessage } from '../../../utils/messageUtils.js';
import type { MarkingSessionContext } from '../../../types/sessionManagement.js';
import type { PipelineExecutionContext, StageRunnerOutcome } from './PipelineTypes.js';

export interface EmitEarlyExitParams {
  ctx: PipelineExecutionContext;
  mode: 'Question' | 'Marking';
  aiContent: string;
  userContent?: string;
  globalQuestionText?: string;
  sessionTitleOverride?: string;
  aiMessageFields?: Record<string, any>;
  extraOutputFields?: Record<string, any>;
  detectionResults?: any[];
  warning?: string;
  mathpixCallCount?: number;
  uploadResult?: FileUploadResult;
  includePdfContextFlat?: boolean;
}

/**
 * Unified Early-Exit / Pause / Rejection Handler.
 * Replaces duplicated upload -> createUserMessage -> createAIMessage -> persistSession -> SSE complete blocks.
 */
export async function emitEarlyExit(params: EmitEarlyExitParams): Promise<StageRunnerOutcome> {
  const {
    ctx,
    mode,
    aiContent,
    userContent,
    globalQuestionText,
    sessionTitleOverride,
    aiMessageFields,
    extraOutputFields,
    detectionResults = [],
    warning,
    mathpixCallCount,
    includePdfContextFlat = false,
  } = params;

  const {
    req,
    files,
    submissionId,
    options,
    progressCallback,
    usageTracker,
    startTime,
    userId,
    actualModel,
    isPdf,
    isMultiplePdfs,
    isMixedUpload,
    pdfContext,
  } = ctx;

  const uploadResult =
    params.uploadResult ||
    (await SessionManagementService.uploadOriginalFiles(
      files,
      userId || 'anonymous',
      submissionId,
      !!userId,
      pdfContext
    ));

  const { structuredImageDataArray, structuredPdfContexts } = SessionManagementService.createStructuredData(
    files,
    isPdf,
    isMultiplePdfs || isMixedUpload,
    pdfContext
  );

  const userMessage = SessionManagementService.createUserMessageForDatabase(
    {
      content: userContent ?? options.customText ?? 'Uploaded document for analysis',
      files,
      isPdf,
      isMultiplePdfs: isMultiplePdfs || isMixedUpload,
      sessionId: options.sessionId || submissionId,
      model: actualModel,
      pdfContext,
    },
    structuredImageDataArray,
    structuredPdfContexts,
    uploadResult.originalImageLinks
  );

  const aiMessage: any = createAIMessage({
    content: aiContent,
    messageId: req.body?.aiMessageId,
  });
  if (aiMessageFields) {
    Object.assign(aiMessage, aiMessageFields);
  }

  const effectiveMathpixCalls = mathpixCallCount ?? usageTracker.getMathpixPages();
  const markingContext: MarkingSessionContext = {
    req,
    submissionId,
    startTime,
    userMessage,
    aiMessage,
    questionDetection: undefined,
    globalQuestionText: globalQuestionText ?? options.customText ?? '',
    ...(sessionTitleOverride ? { sessionTitleOverride } : {}),
    mode,
    allQuestionResults: [],
    files,
    usageTokens: usageTracker.getTotalTokens(),
    apiRequests: usageTracker.getTotalRequests(),
    model: actualModel,
    mathpixCallCount: effectiveMathpixCalls,
    totalCost: usageTracker.calculateCost(actualModel).total,
    detectionResults,
  };

  const sessionResult = await SessionManagementService.persistMarkingSession(markingContext);

  const finalOutput: any = {
    success: true,
    submissionId,
    mode,
    sessionId: sessionResult.sessionId,
    sessionTitle: sessionResult.sessionTitle,
    unifiedSession: sessionResult.unifiedSession,
    aiMessage,
    annotatedOutput: [],
    results: [],
    ...(warning ? { warning } : {}),
    ...(extraOutputFields || {}),
    processingStats: {
      totalLLMTokens: usageTracker.getTotalTokens(),
      mathpixCalls: effectiveMathpixCalls,
    },
    ...(includePdfContextFlat && pdfContext
      ? {
          originalFileType: pdfContext.originalFileType,
          originalPdfLink: pdfContext.originalPdfLink,
          originalPdfDataUrl: pdfContext.originalPdfDataUrl,
          originalFileName: pdfContext.originalFileName,
          ...(pdfContext.pdfContexts ? { pdfContexts: pdfContext.pdfContexts } : {}),
        }
      : {}),
  };

  progressCallback({ type: 'complete', result: finalOutput });
  return { earlyReturn: finalOutput };
}
