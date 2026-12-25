import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { MarkingInstructionService } from '../services/marking/MarkingInstructionService.js';
import { detectPromptAnchoringAnomaly, executeMarkingForQuestion } from '../services/marking/MarkingExecutor.js';
import { ClassificationService } from '../services/marking/ClassificationService.js';
import { buildIntakePdfArtifact, isDigitalPdfForAutoCatalog } from '../services/marking/stages/PipelineTypes.js';
import { runSchemeAndReindexStage } from '../services/marking/stages/SchemeAndReindexRunner.js';
import { MarkingSchemeOrchestrationService } from '../services/marking/MarkingSchemeOrchestrationService.js';
import { SessionManagementService } from '../services/sessionManagementService.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import { MarkingPersistenceService } from '../services/marking/MarkingPersistenceService.js';
import * as firebaseConfig from '../config/firebase.js';
import UsageTracker from '../utils/UsageTracker.js';

describe('Phase 0: High-ROI Surgical Pipeline Bug Fixes', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('Step 1: Dropped return fields & locked user scheme protection', () => {
    it('detectPromptAnchoringAnomaly catches "not solved" in overallPerformanceSummary', () => {
      const anomaly = detectPromptAnchoringAnomaly(
        {
          studentScore: { awardedMarks: 0, totalMarks: 4, scoreText: '0/4' },
          overallPerformanceSummary: 'Question was not solved by the student.',
          annotations: []
        },
        {
          questionNumber: '2',
          classificationStudentWork: 'x = 3y + 2 and therefore y = (x - 2) / 3 which simplifies to 4.'
        },
        []
      );
      expect(anomaly).toContain('not solved');
    });

    it('MarkingInstructionService.executeMarking propagates handwritingRisks, meta, _rawAiStatedAwardedMarks, hasDensityError, and schemeMismatchOverride', async () => {
      jest.spyOn(MarkingInstructionService, 'generateFromOCR').mockResolvedValue({
        annotations: [
          {
            id: 'a1',
            action: 'tick',
            text: 'M1',
            linked_ocr_id: 'p0_ocr_1',
            line_id: 'p0_l1',
            pageIndex: 0,
            reasoning: 'Correct substitution',
            visual_position: { x: 10, y: 20, width: 10, height: 10 }
          }
        ],
        usage: { llmTokens: 100, llmInputTokens: 80, llmOutputTokens: 20 },
        cleanedOcrText: 'x = 2',
        studentScore: { awardedMarks: 1, totalMarks: 2, scoreText: '1/2' },
        markingScheme: null,
        schemeTextForPrompt: '',
        overallPerformanceSummary: 'Good attempt',
        handwritingRisks: [{ pageIndex: 0, ocrText: '2', likelyIntended: 'z', confidence: 0.7 }],
        meta: { question_total_marks: 2, isTotalEstimated: false },
        _rawAiStatedAwardedMarks: 1,
        hasDensityError: true,
        schemeMismatchOverride: true
      } as any);

      const result: any = await MarkingInstructionService.executeMarking(
        {
          imageData: 'data:image/png;base64,iVBORw0KGgo=',
          processedImage: {
            ocrText: 'x = 2',
            cleanDataForMarking: { steps: [{ line_id: 'p0_l1', text: 'x = 2', pageIndex: 0 }] },
            rawOcrBlocks: [{ id: 'p0_ocr_1', text: 'x = 2', coordinates: { x: 10, y: 20, width: 40, height: 20 } }]
          },
          images: [{ imageData: 'data:image/png;base64,iVBORw0KGgo=', originalPageIndex: 0 }],
          questionText: 'Solve x',
          questionNumber: '1',
          model: 'fast'
        } as any
      );

      expect(result.handwritingRisks).toEqual([{ pageIndex: 0, ocrText: '2', likelyIntended: 'z', confidence: 0.7 }]);
      expect(result.meta).toEqual({ question_total_marks: 2, isTotalEstimated: false });
      expect(result._rawAiStatedAwardedMarks).toBe(1);
      expect(result.hasDensityError).toBe(true);
      expect(result.schemeMismatchOverride).toBe(true);
    });

    it('MarkingExecutor suppresses schemeMismatchOverride when scheme is user-uploaded locked', async () => {
      jest.spyOn(MarkingInstructionService, 'executeMarking').mockResolvedValue({
        annotations: [
          {
            id: 'a1',
            action: 'tick',
            text: 'B1',
            linked_ocr_id: 'p0_ocr_1',
            line_id: 'p0_l1',
            pageIndex: 0,
            reasoning: 'Point matched',
            visual_position: { x: 10, y: 20, width: 10, height: 10 }
          }
        ],
        usage: { llmTokens: 10, llmInputTokens: 5, llmOutputTokens: 5 },
        cleanedOcrText: 'ans',
        studentScore: { awardedMarks: 1, totalMarks: 10, scoreText: '1/10' },
        schemeMismatchOverride: true,
        taggedOcrBlocks: [
          { id: 'p0_ocr_1', text: 'ans', isHandwritten: true, isPrinted: false, coordinates: { x: 10, y: 20, width: 30, height: 15 } }
        ]
      } as any);

      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const tracker = new UsageTracker();
      const task: any = {
        questionNumber: '1',
        questionText: 'Explain osmosis.',
        sourcePages: [0],
        mathBlocks: [{ id: 'p0_ocr_1', globalBlockId: 'p0_ocr_1', text: 'ans', isHandwritten: true, isPrinted: false, coordinates: { x: 10, y: 20, width: 30, height: 15 } }],
        originalImageData: 'data:image/png;base64,iVBORw0KGgo=',
        classificationBlocks: [],
        classificationStudentWork: 'Water moves across a membrane.',
        markingScheme: {
          isGeneric: false,
          isUserUploadedLocked: true,
          paperTitle: 'Custom Uploaded Marking Scheme',
          totalMarks: 2,
          subQuestionMaxScores: { '1': 2 },
          questionMarks: { marks: [{ mark: 'B1', value: 1, answer: 'water' }, { mark: 'B1', value: 1, answer: 'membrane' }] }
        }
      };

      const res = await executeMarkingForQuestion(
        task,
        { write: () => {}, flush: () => {} },
        'test-smo-lock',
        'fast' as any,
        [{
          pageIndex: 0,
          ocrData: {
            text: 'ans',
            dimensions: { width: 100, height: 100 },
            mathBlocks: [{ id: 'p0_ocr_1', globalBlockId: 'p0_ocr_1', text: 'ans', isHandwritten: true, isPrinted: false, coordinates: { x: 10, y: 20, width: 30, height: 15 } }]
          }
        }] as any,
        tracker
      );

      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('SCHEME-MISMATCH-OVERRIDE'))).toBe(false);
      // Total stays locked to the uploaded scheme's 2 marks, not overridden to AI's 10 marks
      expect(res.score?.totalMarks).toBe(2);
    });
  });

  describe('Step 2: isSeparateAnswerSheetTask preserves printed OCR flags when classificationBlocks is empty', () => {
    it('does not flip printed OCR blocks to handwritten on printed exam booklets with empty classificationBlocks', async () => {
      const printedBlock: any = {
        id: 'p0_ocr_1',
        globalBlockId: 'p0_ocr_1',
        text: 'Calculate the force. [PRINTED_INSTRUCTION]',
        isPrinted: true,
        isHandwritten: false,
        coordinates: { x: 10, y: 10, width: 80, height: 20 }
      };
      const handwrittenBlock: any = {
        id: 'p0_ocr_2',
        globalBlockId: 'p0_ocr_2',
        text: 'F = ma = 10 N',
        isPrinted: false,
        isHandwritten: true,
        coordinates: { x: 10, y: 50, width: 60, height: 20 }
      };

      jest.spyOn(MarkingInstructionService, 'executeMarking').mockResolvedValue({
        annotations: [
          {
            id: 'a1',
            action: 'tick',
            text: 'A1',
            linked_ocr_id: 'p0_ocr_2',
            line_id: 'p0_l1',
            pageIndex: 0,
            reasoning: 'Correct',
            visual_position: { x: 10, y: 50, width: 10, height: 10 }
          }
        ],
        usage: { llmTokens: 10, llmInputTokens: 5, llmOutputTokens: 5 },
        cleanedOcrText: 'F = ma = 10 N',
        studentScore: { awardedMarks: 1, totalMarks: 1, scoreText: '1/1' },
        taggedOcrBlocks: [printedBlock, handwrittenBlock]
      } as any);

      const task: any = {
        questionNumber: '1',
        questionText: 'Calculate the force.',
        sourcePages: [0],
        mathBlocks: [{ ...printedBlock }, { ...handwrittenBlock }],
        originalImageData: 'data:image/png;base64,iVBORw0KGgo=',
        classificationBlocks: [],
        classificationStudentWork: 'F = ma = 10 N',
        markingScheme: {
          isGeneric: false,
          totalMarks: 1,
          subQuestionMaxScores: { '1': 1 },
          questionMarks: { marks: [{ mark: 'A1', value: 1, answer: '10 N' }] }
        }
      };

      await executeMarkingForQuestion(
        task,
        { write: () => {}, flush: () => {} },
        'test-printed-veto',
        'fast' as any,
        [{
          pageIndex: 0,
          ocrData: {
            text: 'Calculate the force. F = ma = 10 N',
            dimensions: { width: 100, height: 100 },
            mathBlocks: [{ ...printedBlock }, { ...handwrittenBlock }]
          }
        }] as any,
        new UsageTracker()
      );

      expect(printedBlock.isPrinted).toBe(true);
      expect(printedBlock.isHandwritten).toBe(false);
      expect(printedBlock.text).toContain('[PRINTED_INSTRUCTION]');
    });
  });

  describe('Step 3: USER-MS-CHECK triggers even when 0 questions matched (hasNonGenericResolvedScheme === false)', () => {
    it('pauses with canConfirmUploadedScheme when uploaded scheme has keys but 0 overlap with student questions', async () => {
      jest.spyOn(MarkingSchemeOrchestrationService, 'orchestrateMarkingSchemeLookup').mockResolvedValue({
        markingSchemesMap: new Map([
          ['1', { isGeneric: true, questionNumber: '1', totalMarks: 4 }]
        ]),
        detectionResults: [],
        updatedClassificationResult: {
          category: 'questionAnswer',
          questions: [{ questionNumber: '1', text: 'Find x', sourceImageIndex: 0 }]
        }
      } as any);

      jest.spyOn(SessionManagementService, 'uploadOriginalFiles').mockResolvedValue({
        originalImageLinks: ['https://example.com/p1.png']
      } as any);
      jest.spyOn(SessionManagementService, 'createStructuredData').mockReturnValue({
        structuredImageDataArray: [],
        structuredPdfContexts: []
      } as any);
      jest.spyOn(SessionManagementService, 'createUserMessageForDatabase').mockReturnValue({
        id: 'u1',
        role: 'user',
        content: 'Uploaded'
      } as any);
      jest.spyOn(SessionManagementService, 'persistMarkingSession').mockResolvedValue({
        sessionId: 'sess-zero-match',
        sessionTitle: 'Confirm MS',
        unifiedSession: { sessionId: 'sess-zero-match' }
      } as any);

      const emitted: any[] = [];
      const ctx: any = {
        req: { body: { aiMessageId: 'ai-1' } },
        files: [{ originalname: 'student.pdf', mimetype: 'application/pdf', buffer: Buffer.from('%PDF-') }],
        submissionId: 'sub-zero-match',
        options: { sessionId: 'sess-zero-match', forceUseUploadedScheme: false },
        progressCallback: (d: any) => emitted.push(d),
        usageTracker: new UsageTracker(),
        startTime: Date.now(),
        stepTimings: {},
        totalLLMTokens: 0,
        actualModel: 'fast',
        logStep: () => () => {},
        userId: 'user-1',
        inputMarkingScheme: {
          examDetails: { paperCode: '9MA0/01', board: 'Edexcel' },
          questions: {
            '10': { marks: [{ mark: 'M1', value: 1, answer: 'step' }] },
            '11': { marks: [{ mark: 'A1', value: 1, answer: 'ans' }] }
          }
        },
        inputMarkingSchemeCameFromDb: false,
        preInspectDbCandidate: null,
        preResolvedOrchestrationResult: null,
        schemeParserPromise: Promise.resolve(null),
        isPdf: true,
        isMultiplePdfs: false,
        isMixedUpload: false,
        pdfContext: null,
        standardizedPages: [{ pageIndex: 0, imageData: '', width: 100, height: 100 }],
        geometryResults: [],
        interceptedSchemeImages: [],
        interceptedSchemeMeta: [],
        deferredSchemePdfFiles: [{ originalname: 'wrong-ms.pdf', mimetype: 'application/pdf', buffer: Buffer.from('%PDF-') }],
        deferredExaminerReportPdfFiles: [],
        allPagesOcrData: [],
        allClassificationResults: [],
        classificationResult: { category: 'questionAnswer', questions: [{ questionNumber: '1', text: 'Find x', sourceImageIndex: 0 }] },
        individualQuestions: [{ questionNumber: '1', text: 'Find x', sourceImageIndex: 0 }],
        subjectProfile: { key: 'MATHS', displayName: 'Mathematics', ocrStrategy: 'MATHPIX' },
        subjectGate: { status: 'ALLOWED' },
        geoSubjectVote: undefined,
        geoPaperCodeHint: '',
        uploadedFileNames: ['student.pdf', 'wrong-ms.pdf'],
        coverMeta: undefined,
        effectiveExamPaperHint: '',
        hasGeometryUnofficialFlag: false,
        hasUploadedMarkingScheme: true
      };

      const outcome = await runSchemeAndReindexStage(ctx);
      expect(outcome.earlyReturn).toBeDefined();
      expect(outcome.earlyReturn.canConfirmUploadedScheme).toBe(true);
      expect(outcome.earlyReturn.canReplaceMarkScheme).toBe(true);
      expect(emitted.some((e) => e.type === 'complete')).toBe(true);
    });
  });

  describe('Step 5: isDigitalPdfForAutoCatalog tolerates PUA corrupted glyphs on born-digital QP PDFs', () => {
    it('classifies born-digital PDF with hasCorruptedGlyphs=true as digital for auto-catalog while keeping isDigitalTextRich=false', () => {
      const artifact = buildIntakePdfArtifact({
        fileIndex: 0,
        originalName: '9MA0_01_QP.pdf',
        sha256: 'abc123',
        extracted: {
          pages: [
            'Question 1. Find the exact value of x where x is a real number and justify your answer clearly.',
            'Question 2. Differentiate the given function with respect to x and show all working clearly.'
          ],
          totalChars: 185,
          hasCorruptedGlyphs: true
        }
      });

      expect(artifact.hasDigitalTextLayer).toBe(true);
      expect(artifact.isDigitalTextRich).toBe(false);
      expect(isDigitalPdfForAutoCatalog(artifact)).toBe(true);
    });
  });

  describe('Step 6: Classification preserves Helium questionAnswer category and rotation', () => {
    it('keeps Helium questionAnswer category and rotation even when Lite Mapper returned questionOnly', async () => {
      jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
        content: JSON.stringify({
          pages: [
            {
              c: 'qa',
              rot: 90,
              qs: [
                {
                  qn: '1',
                  t: 'Solve 2x = 6',
                  w: [['x = 3', 10, 40, 20, 5]]
                }
              ]
            }
          ]
        }),
        usageTokens: 200,
        inputTokens: 150,
        outputTokens: 50
      } as any);

      const results = await ClassificationService.classifyMultipleImages(
        [{ pageIndex: 0, imageData: 'data:image/webp;base64,AAAA', originalFileName: 'p1.jpg', width: 800, height: 1000 }] as any,
        'fast' as any,
        false,
        new UsageTracker(),
        [{ pageIndex: 0, category: 'questionOnly', questions: ['1'] }] as any
      );

      expect(results).toHaveLength(1);
      expect(results[0].result.category).toBe('questionAnswer');
      expect(results[0].result.rotation).toBe(90);
    });
  });

  describe('Step 7: MarkingPersistenceService persists parsedCustomScheme in pipelineCache', () => {
    it('includes parsedCustomScheme inside pipelineCache/latest payload', async () => {
      let savedCachePayload: any = null;
      const mockSet = jest.fn(async (payload: any) => {
        savedCachePayload = payload;
      });
      const mockDb: any = {
        collection: jest.fn(() => ({
          doc: jest.fn(() => ({
            collection: jest.fn(() => ({
              doc: jest.fn(() => ({ set: mockSet }))
            }))
          }))
        }))
      };
      jest.spyOn(firebaseConfig, 'getFirestore').mockReturnValue(mockDb);
      jest.spyOn(SessionManagementService, 'uploadOriginalFiles').mockResolvedValue({ originalImageLinks: [] } as any);
      jest.spyOn(SessionManagementService, 'createStructuredData').mockReturnValue({
        structuredImageDataArray: [],
        structuredPdfContexts: []
      } as any);
      jest.spyOn(SessionManagementService, 'createUserMessageForDatabase').mockReturnValue({
        id: 'u1',
        role: 'user',
        content: 'msg'
      } as any);
      jest.spyOn(SessionManagementService, 'persistMarkingSession').mockResolvedValue({
        sessionId: 'sess-cache-ms',
        sessionTitle: 'Paper',
        unifiedSession: { sessionId: 'sess-cache-ms', messages: [] }
      } as any);

      const customScheme = {
        examDetails: { paperCode: 'CUSTOM-1', board: 'Custom' },
        questions: { '1': { marks: [{ mark: 'M1', value: 1, answer: 'x=3' }] } }
      };

      await MarkingPersistenceService.persistSession(
        [{ originalname: 'p1.jpg', mimetype: 'image/jpeg', buffer: Buffer.from('jpg') } as any],
        { userId: 'u1', sessionId: 'sess-cache-ms', model: 'fast' },
        'sub-cache-ms',
        Date.now(),
        [{ pageIndex: 0, originalPageIndex: 0, originalFileName: 'p1.jpg', width: 100, height: 100, imageData: '' }] as any,
        [],
        { category: 'questionAnswer', questions: [] },
        [],
        new Map(),
        [],
        'Q1',
        [],
        1,
        1,
        '1/1',
        false,
        false,
        null,
        false,
        {},
        0,
        undefined,
        new UsageTracker(),
        0,
        [{ pageIndex: 0, ocrData: { text: 'x=3', mathBlocks: [] } }],
        undefined,
        undefined,
        undefined,
        { type: 'user_uploaded', label: 'my-ms.pdf' },
        null,
        customScheme
      );

      expect(mockSet).toHaveBeenCalled();
      expect(savedCachePayload).toBeTruthy();
      expect(savedCachePayload.parsedCustomScheme).toEqual(customScheme);
    });
  });
});
