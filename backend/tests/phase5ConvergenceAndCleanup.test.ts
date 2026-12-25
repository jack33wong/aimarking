import { describe, it, expect, jest, afterEach } from '@jest/globals';
import axios from 'axios';
import { executeMarkingTasksBatch } from '../services/marking/stages/TaskAndMarkingRunner.js';
import * as MarkingExecutor from '../services/marking/MarkingExecutor.js';
import { attachExaminerReportInsights } from '../services/marking/stages/SchemeResolver.js';
import { ExaminerReportParserService } from '../services/marking/ExaminerReportParserService.js';
import { updatePipelineCacheAfterRemark } from '../services/marking/MarkingPersistenceService.js';
import { ImageStorageService } from '../services/imageStorageService.js';
import { RemarkPipelineService } from '../services/marking/RemarkPipelineService.js';
import { MarkingSchemeOrchestrationService } from '../services/marking/MarkingSchemeOrchestrationService.js';
import { MarkingOutputService } from '../services/marking/MarkingOutputService.js';
import { GradeBoundaryService } from '../services/marking/GradeBoundaryService.js';
import { SessionManagementService } from '../services/sessionManagementService.js';
import { ChatContextBuilder } from '../services/marking/ChatContextBuilder.js';
import * as firebaseConfig from '../config/firebase.js';
import { PreInspectService, isPdfUploadedFile } from '../services/marking/PreInspectService.js';
import { ImageGeometryService } from '../services/marking/ImageGeometryService.js';
import { isPdfMagicBuffer, repairMimeFromMagicBytes } from '../services/marking/stages/DocumentIngestor.js';
import { QuestionDetectionService } from '../services/marking/questionDetectionService.js';
import { resolveSubjectProfile } from '../config/subjectProfiles.js';
import { UsageTracker } from '../utils/UsageTracker.js';
import { PDFDocument } from 'pdf-lib';
import { PdfProcessingService } from '../services/pdf/PdfProcessingService.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import { resolveUploadInstructionIntent } from '../services/marking/MarkingScopeUtils.js';
import { logAnnotationSummary } from '../services/marking/MarkingHelpers.js';

describe('Phase 5: RemarkPipelineService & PreInspectService Convergence + Dead-File Cleanup', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('executeMarkingTasksBatch (shared Stage 7 executor)', () => {
    it('preserves _scoreReconciledByAuditor scores without re-guillotining and sorts Q2 before Q10', async () => {
      jest.spyOn(MarkingExecutor, 'precomputeObjectiveMcqBatches').mockResolvedValue(new Map());
      jest.spyOn(MarkingExecutor, 'precomputePointBasedBatches').mockResolvedValue(new Map());
      jest.spyOn(MarkingExecutor, 'executeMarkingForQuestion').mockImplementation(async (task: any) => {
        if (task.questionNumber === '10') {
          return {
            questionNumber: '10',
            pageIndex: 0,
            annotations: [
              { action: 'tick', text: 'M1', subQuestion: '10' },
              { action: 'tick', text: 'A1', subQuestion: '10' },
              { action: 'tick', text: 'A1', subQuestion: '10' },
            ],
            // Auditor/SecondPass reconciled score = 1/2 (must NOT be re-summed to 3 or stripped)
            score: { awardedMarks: 1, totalMarks: 2, scoreText: '1/2' },
            _scoreReconciledByAuditor: true,
          } as any;
        }
        return {
          questionNumber: '2',
          pageIndex: 0,
          annotations: [
            { action: 'tick', text: 'M1', subQuestion: '2' },
            { action: 'tick', text: 'A1', subQuestion: '2' },
            { action: 'tick', text: 'A1', subQuestion: '2' },
          ],
          // NOT reconciled by auditor -> guillotine must cap awardedMarks to totalBudget (2)
          score: { awardedMarks: 3, totalMarks: 2, scoreText: '3/2' },
          feedback: 'Good try.',
        } as any;
      });

      const results = await executeMarkingTasksBatch({
        tasks: [
          {
            questionNumber: '10',
            sourcePages: [0],
            markingScheme: { totalMarks: 2, subQuestionMaxScores: { '10': 2 } },
          } as any,
          {
            questionNumber: '2',
            sourcePages: [0],
            markingScheme: { totalMarks: 2, subQuestionMaxScores: { '2': 2 } },
          } as any,
        ],
        submissionId: 'sub-phase5-batch',
        actualModel: 'fast' as any,
        allPagesOcrData: [],
        usageTracker: new UsageTracker(),
        progressCallback: () => {},
        subjectProfile: resolveSubjectProfile({ subject: 'Mathematics' }),
      });

      expect(results.map((r) => r.questionNumber)).toEqual(['2', '10']);
      expect(results[0].score?.awardedMarks).toBe(2);
      expect(results[0].annotations?.length).toBe(2);
      expect(results[1].score?.awardedMarks).toBe(1);
      expect(results[1].annotations?.length).toBe(3);
    });
  });

  describe('attachExaminerReportInsights (shared Stage 5 helper)', () => {
    it('backfills missing examDetails on an uploaded report and attaches insights to scheme + questionMarks', async () => {
      const schemeEntry: any = {
        questionNumber: '1a',
        questionMarks: { totalMarks: 4 },
      };
      const map = new Map<string, any>([['1a_0', schemeEntry]]);
      const uploadedReport: any = {
        examDetails: {
          board: 'unknown',
          paperCode: 'N/A',
          exam_series: '',
          subject: 'unknown',
        },
        questions: {
          '1a': {
            questionNumber: '1a',
            commonPitfalls: ['Avoid forgetting units'],
          },
        },
        totalQuestions: 1,
      };

      const res = await attachExaminerReportInsights({
        markingSchemesMap: map,
        activeExaminerReport: uploadedReport,
        fallbackBoard: 'AQA',
        fallbackCode: '8461/1h',
        fallbackSeries: 'June 2024',
        fallbackSubject: 'Biology',
      });

      expect(res.attachedCount).toBe(1);
      expect(uploadedReport.examDetails.board).toBe('AQA');
      expect(uploadedReport.examDetails.paperCode).toBe('8461/1H');
      expect(uploadedReport.examDetails.exam_series).toBe('June 2024');
      expect(uploadedReport.examDetails.subject).toBe('Biology');
      expect(schemeEntry.examinerReport.commonPitfalls).toEqual(['Avoid forgetting units']);
      expect(schemeEntry.questionMarks.examinerReport.commonPitfalls).toEqual(['Avoid forgetting units']);
    });

    it('hydrates DB-cached examiner report insights when no uploaded report is provided', async () => {
      const cachedReport: any = {
        examDetails: { board: 'AQA', paperCode: '8461/1H', exam_series: 'June 2024', subject: 'Biology' },
        questions: { '2': { questionNumber: '2', whatWorkedWell: ['Clear labelled diagram'] } },
        totalQuestions: 1,
        _fromDbCache: true,
      };
      jest.spyOn(ExaminerReportParserService, 'findCatalogedExaminerReport').mockResolvedValue(cachedReport);
      const schemeEntry: any = { questionNumber: '2', questionMarks: {} };
      const map = new Map<string, any>([['2_0', schemeEntry]]);

      const res = await attachExaminerReportInsights({
        markingSchemesMap: map,
        fallbackBoard: 'AQA',
        fallbackCode: '8461/1H',
        fallbackSeries: 'June 2024',
      });

      expect(res.attachedCount).toBe(1);
      expect(schemeEntry.examinerReport.whatWorkedWell).toEqual(['Clear labelled diagram']);
    });
  });

  describe('updatePipelineCacheAfterRemark (shared Stage 8 helper)', () => {
    it('updates inline Firestore doc directly when payload fits under 800KB', async () => {
      const setMock = jest.fn(async () => {});
      const mockDb: any = {
        collection: jest.fn(() => ({
          doc: jest.fn(() => ({
            collection: jest.fn(() => ({
              doc: jest.fn(() => ({
                get: jest.fn(async () => ({ exists: true, data: () => ({ pagesMeta: [] }) })),
                set: setMock,
              })),
            })),
          })),
        })),
      };

      await updatePipelineCacheAfterRemark({
        db: mockDb,
        sessionId: 'sess-inline',
        userId: 'u1',
        customText: 'only Q2',
        markingSource: { type: 'user_uploaded', label: 'MS.pdf' },
        parsedCustomScheme: { questions: { '2': { marks: [] } } },
      });

      expect(setMock).toHaveBeenCalledTimes(1);
      const [patch, opts] = (setMock.mock.calls[0] as unknown) as [any, any];
      expect(patch.customText).toBe('only Q2');
      expect(patch.parsedCustomScheme).toEqual({ questions: { '2': { marks: [] } } });
      expect(opts).toEqual({ merge: true });
    });

    it('merges into existing Storage JSON when cache uses cacheStorageUrl (preserving large parsedCustomScheme)', async () => {
      const setMock = jest.fn(async () => {});
      const mockDb: any = {
        collection: jest.fn(() => ({
          doc: jest.fn(() => ({
            collection: jest.fn(() => ({
              doc: jest.fn(() => ({
                get: jest.fn(async () => ({
                  exists: true,
                  data: () => ({ cacheStorageUrl: 'https://storage.example/old.json' }),
                })),
                set: setMock,
              })),
            })),
          })),
        })),
      };
      jest.spyOn(axios, 'get').mockResolvedValue({
        data: { pagesMeta: [{ pageIndex: 0 }], subjectProfileKey: 'BIOLOGY' },
      } as any);
      const uploadSpy = jest
        .spyOn(ImageStorageService, 'uploadJson')
        .mockResolvedValue('https://storage.example/new.json');

      const largeScheme = { questions: { '1': { note: 'x'.repeat(450_000) } } };
      await updatePipelineCacheAfterRemark({
        db: mockDb,
        sessionId: 'sess-big',
        userId: 'u1',
        parsedCustomScheme: largeScheme,
      });

      expect(uploadSpy).toHaveBeenCalledTimes(1);
      const uploadedPayload = uploadSpy.mock.calls[0][0] as any;
      expect(uploadedPayload.subjectProfileKey).toBe('BIOLOGY');
      expect(uploadedPayload.parsedCustomScheme).toEqual(largeScheme);
      expect(setMock).toHaveBeenCalledWith(
        expect.objectContaining({ cacheStorageUrl: 'https://storage.example/new.json' }),
        { merge: true }
      );
    });
  });

  describe('RemarkPipelineService convergence', () => {
    it('applies customText scope, locks user-uploaded scheme, attaches examiner report insights, and runs shared executor', async () => {
      const cacheData = {
        subjectProfileKey: 'MATHS',
        parsedCustomScheme: {
          examDetails: { board: 'AQA', paperCode: '8300/1H', exam_series: 'June 2024', subject: 'Mathematics' },
          questions: { '1': { marks: [] }, '2': { marks: [] } },
        },
        pagesMeta: [{ pageIndex: 0, originalPageIndex: 0, originalFileName: 'p1.jpg', imageUrl: 'data:image/jpeg;base64,AA==' }],
        classificationResult: {
          questions: [
            { questionNumber: '1', text: 'Work out 1+1', sourceImageIndex: 0 },
            { questionNumber: '2', text: 'Work out 2+2', sourceImageIndex: 0 },
          ],
        },
        allClassificationResults: [
          {
            pageIndex: 0,
            result: {
              questions: [
                { questionNumber: '1', text: 'Work out 1+1', sourceImageIndex: 0 },
                { questionNumber: '2', text: 'Work out 2+2', sourceImageIndex: 0 },
              ],
            },
          },
        ],
        allPagesOcrData: [{ pageIndex: 0, ocrData: { text: '', mathBlocks: [] } }],
      };

      const sessionDoc = { messages: [{ role: 'assistant', id: 'ai-1' }] };
      const cacheSetMock = jest.fn(async () => {});
      const sessionSetMock = jest.fn(async () => {});

      const mockDb: any = {
        collection: jest.fn((name: string) => ({
          doc: jest.fn(() => {
            if (name === 'unifiedSessions') {
              return {
                get: jest.fn(async () => ({ exists: true, data: () => sessionDoc })),
                set: sessionSetMock,
                collection: jest.fn(() => ({
                  doc: jest.fn(() => ({
                    get: jest.fn(async () => ({ exists: true, data: () => cacheData })),
                    set: cacheSetMock,
                  })),
                })),
              };
            }
            return {
              where: jest.fn(() => ({ limit: jest.fn(() => ({ get: jest.fn(async () => ({ empty: true, docs: [] })) })) })),
            };
          }),
          where: jest.fn(() => ({
            limit: jest.fn(() => ({ get: jest.fn(async () => ({ empty: true, docs: [] })) })),
            get: jest.fn(async () => ({ empty: true, docs: [] })),
          })),
        })),
      };
      jest.spyOn(firebaseConfig, 'getFirestore').mockReturnValue(mockDb);

      const scheme1: any = { questionNumber: '1', isGeneric: false, questionMarks: { totalMarks: 2 } };
      const scheme2: any = { questionNumber: '2', isGeneric: false, questionMarks: { totalMarks: 3 } };
      jest.spyOn(MarkingSchemeOrchestrationService, 'orchestrateMarkingSchemeLookup').mockResolvedValue({
        markingSchemesMap: new Map([
          ['1', scheme1],
          ['2', scheme2],
        ]),
        detectionResults: [],
        detectionStats: {} as any,
        updatedClassificationResult: cacheData.classificationResult,
      } as any);

      jest.spyOn(ExaminerReportParserService, 'findCatalogedExaminerReport').mockResolvedValue({
        examDetails: {
          board: 'AQA',
          qualification: 'GCSE',
          paperCode: '8300/1H',
          tier: 'Higher',
          paper: 'Paper 1',
          exam_series: 'June 2024',
          subject: 'Mathematics',
        },
        questions: { '2': { questionNumber: '2', commonPitfalls: ['Show intermediate step'] } },
        totalQuestions: 1,
        _fromDbCache: true,
      });

      const taskFactorySpy = jest.spyOn(MarkingExecutor, 'createMarkingTasksFromClassification').mockReturnValue([
        { questionNumber: '1', sourcePages: [0], markingScheme: scheme1 },
        { questionNumber: '2', sourcePages: [0], markingScheme: scheme2 },
      ] as any);
      jest.spyOn(MarkingExecutor, 'precomputeObjectiveMcqBatches').mockResolvedValue(new Map());
      jest.spyOn(MarkingExecutor, 'precomputePointBasedBatches').mockResolvedValue(new Map());
      const execSpy = jest.spyOn(MarkingExecutor, 'executeMarkingForQuestion').mockImplementation(async (task: any) => ({
        questionNumber: task.questionNumber,
        pageIndex: 0,
        annotations: [],
        score: { awardedMarks: 3, totalMarks: 3, scoreText: '3/3' },
        feedback: 'Correct',
      }) as any);

      const gradeSpy = jest.spyOn(GradeBoundaryService, 'calculateGradeWithOrchestration').mockResolvedValue({
        grade: 'Partial Paper',
      } as any);
      jest.spyOn(MarkingOutputService, 'generateOutput').mockResolvedValue({
        finalAnnotatedOutput: [],
        overallScore: 3,
        totalPossibleScore: 3,
        overallScoreText: '3/3',
        updatedQuestionResults: [{ questionNumber: '2', score: { awardedMarks: 3, totalMarks: 3 }, annotations: [] }],
        sortedStandardizedPages: [],
      } as any);
      jest.spyOn(ChatContextBuilder, 'buildMarkingContext').mockResolvedValue({} as any);
      jest.spyOn(SessionManagementService, 'createAIMessageForDatabase').mockResolvedValue({
        id: 'ai-1',
        role: 'assistant',
        content: 'Done',
        studentScore: { awardedMarks: 3, totalMarks: 3, scoreText: '3/3' },
      } as any);

      const res = await RemarkPipelineService.executeRemarkPipeline(
        {} as any,
        { sessionId: 'sess-remark-5', customText: 'only mark Q2', userId: 'u1' },
        () => {},
        new UsageTracker()
      );

      expect(taskFactorySpy).toHaveBeenCalledTimes(1);
      expect(scheme2.isUserUploadedLocked).toBe(true);
      expect(scheme2.questionMarks.isUserUploadedLocked).toBe(true);
      expect(scheme2.examinerReport.commonPitfalls).toEqual(['Show intermediate step']);
      // Scoped strictly to Q2
      expect(execSpy).toHaveBeenCalledTimes(1);
      const calledTask = execSpy.mock.calls[0][0] as any;
      expect(calledTask.questionNumber).toBe('2');
      expect(calledTask.isScopedMarking).toBe(true);
      expect(gradeSpy.mock.calls[0][4]).toEqual({ isScopedPartial: true });
      expect(res.success).toBe(true);
    });
  });

  describe('PreInspectService convergence', () => {
    it('recognizes %PDF- with leading offset bytes and rejects mislabeled JPEG-with-.pdf-extension', () => {
      const offsetPdf = Buffer.concat([Buffer.from('junk-prefix-'), Buffer.from('%PDF-1.7\n')]);
      expect(isPdfMagicBuffer(offsetPdf)).toBe(true);
      expect(isPdfUploadedFile({ originalname: 'scan.bin', mimetype: 'application/octet-stream', buffer: offsetPdf })).toBe(true);

      const fakePdfJpeg = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10]);
      expect(isPdfUploadedFile({ originalname: 'misnamed.pdf', mimetype: 'application/pdf', buffer: fakePdfJpeg })).toBe(false);

      const fileObj: any = { originalname: 'misnamed.pdf', mimetype: 'application/pdf', buffer: fakePdfJpeg };
      repairMimeFromMagicBytes(fileObj);
      expect(fileObj.mimetype).toBe('image/jpeg');
    });

    it('uses lite geometry tier in PreInspectService.inspectFiles with preInspect phase', async () => {
      jest.spyOn(QuestionDetectionService, 'getInstance').mockReturnValue({
        getMarkingSchemesList: jest.fn(async () => []),
        getExamPapersList: jest.fn(async () => []),
        detectQuestion: jest.fn(async () => ({ found: false })),
      } as any);

      const jpegBuf = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46]);
      const mockFile = {
        fieldname: 'files',
        originalname: 'page1.pdf', // mislabeled JPEG!
        encoding: '7bit',
        mimetype: 'application/pdf',
        buffer: jpegBuf,
        size: jpegBuf.length,
      } as Express.Multer.File;

      const analyzeSpy = jest.spyOn(ImageGeometryService, 'analyze').mockResolvedValue({
        is_acceptable_quality: true,
        needs_rotation: 0,
        is_two_page_spread: false,
        is_marking_scheme: false,
        is_supported_doc: true,
        detected_subject: 'MATHS',
        has_handwriting: true,
        has_printed_questions: true,
      });

      const res = await PreInspectService.inspectFiles({
        files: [mockFile],
        userId: 'u-preinspect-5',
        digestSessionId: 'pi-digest-5',
        usageTracker: new UsageTracker(),
      });

      expect(mockFile.mimetype).toBe('image/jpeg');
      expect(analyzeSpy).toHaveBeenCalledTimes(1);
      expect(analyzeSpy.mock.calls[0][3]).toBe('lite');
      expect(analyzeSpy.mock.calls[0][5]).toBe('preInspect');
      expect(res.overallStatus).toBe('ready');
    });
  });

  describe('Production log audit follow-up fixes', () => {
    it('suppresses redundant responseLanguage="English" and includes Rule 5 in resolveUploadInstructionIntent', async () => {
      const textSpy = jest.spyOn(ModelProvider, 'callGeminiText').mockResolvedValue({
        content: JSON.stringify({
          action: 'MARK_NOW',
          containsTypedAnswer: false,
          scopeMode: 'FULL_PAPER',
          includePages: [],
          includeQuestions: [],
          excludeQuestions: [],
          strictness: null,
          detailLevel: null,
          responseLanguage: 'English',
          ignoreTeacherMarkings: false,
          focusAreas: [],
          hasPastedRubric: false,
        }),
        usageTokens: 100,
        inputTokens: 80,
        outputTokens: 20,
      } as any);

      const res = await resolveUploadInstructionIntent({
        customText: 'Please correct this and give me the final mark',
        geometrySummary: {
          fileNames: ['Zeyad Mock 5.pdf'],
          totalPages: 25,
          acceptableQualityPageCount: 25,
          handwrittenPageCount: 24,
          handwrittenOneBasedPages: [2, 3],
          detectedSubjectName: 'Biology',
          hasUploadedMarkingScheme: true,
          requiresExternalMarkingScheme: false,
        },
      });

      expect(textSpy).toHaveBeenCalledTimes(1);
      const sentSystemPrompt = textSpy.mock.calls[0][0] as string;
      expect(sentSystemPrompt).toContain('Do NOT infer "detailed" from generic marking requests');
      expect(sentSystemPrompt).toContain('Set "responseLanguage" to null when the student simply writes in English');
      expect(res.profile?.responseLanguage).toBeUndefined();
      expect(res.profile?.detailLevel).toBeUndefined();
    });

    it('reuses page0Geometry from classifyPdfDocumentRole and skips re-rasterizing page 0 on scanned PDFs', async () => {
      jest.spyOn(QuestionDetectionService, 'getInstance').mockReturnValue({
        getMarkingSchemesList: jest.fn(async () => []),
        getExamPapersList: jest.fn(async () => []),
        detectQuestion: jest.fn(async () => ({ found: false })),
      } as any);

      const pdfDoc = await PDFDocument.create();
      for (let i = 0; i < 25; i++) pdfDoc.addPage([595, 842]);
      const pdfBytes = Buffer.from(await pdfDoc.save());
      const mockPdfFile = {
        fieldname: 'files',
        originalname: 'scanned-mock.pdf',
        encoding: '7bit',
        mimetype: 'application/pdf',
        buffer: pdfBytes,
        size: pdfBytes.length,
      } as Express.Multer.File;

      jest.spyOn(ImageGeometryService, 'classifyPdfDocumentRole').mockResolvedValue({
        document_role: 'student_paper',
        hasTextLayer: false,
        headerText: '',
        isDigitalMarkScheme: false,
        isStudentPaper: true,
        isExaminerReport: false,
        source: 'llm_vision',
        page0Geometry: {
          is_acceptable_quality: true,
          needs_rotation: 0,
          is_two_page_spread: false,
          is_marking_scheme: false,
          is_supported_doc: true,
          is_cover_page: true,
          has_handwriting: true,
          detected_subject: 'UNSUPPORTED_SUBJECT',
          unsupported_subject_name: 'Biology',
        },
        page0LightImage: 'data:image/jpeg;base64,AA==',
        page0Dimensions: { width: 595, height: 842 },
      });

      const convertSpy = jest.spyOn(PdfProcessingService, 'convertPdfToImages').mockImplementation(
        async (_buf, opts) =>
          (opts?.selectedPageIndices || []).map((idx) => ({
            pageIndex: idx,
            originalPageIndex: idx,
            imageData: 'data:image/jpeg;base64,AA==',
            width: 595,
            height: 842,
          })) as any
      );
      const batchSpy = jest.spyOn(ImageGeometryService, 'analyzeBatch').mockResolvedValue([
        {
          is_acceptable_quality: true,
          needs_rotation: 0,
          is_two_page_spread: false,
          is_marking_scheme: false,
          is_supported_doc: true,
          has_handwriting: true,
          has_printed_questions: true,
          detected_subject: 'UNSUPPORTED_SUBJECT',
          unsupported_subject_name: 'Biology',
        },
        {
          is_acceptable_quality: true,
          needs_rotation: 0,
          is_two_page_spread: false,
          is_marking_scheme: false,
          is_supported_doc: true,
          has_handwriting: true,
          has_printed_questions: true,
          detected_subject: 'UNSUPPORTED_SUBJECT',
          unsupported_subject_name: 'Biology',
        },
      ]);

      await PreInspectService.inspectFiles({
        files: [mockPdfFile],
        userId: 'u-p0-reuse',
        digestSessionId: 'pi-p0-reuse',
        usageTracker: new UsageTracker(),
      });

      expect(convertSpy).toHaveBeenCalledTimes(1);
      expect(convertSpy.mock.calls[0][1]?.selectedPageIndices).toEqual([2, 12]);
      expect(batchSpy).toHaveBeenCalledTimes(1);
      expect(batchSpy.mock.calls[0][0]).toHaveLength(2);
    });

    it('prints composite LoR subQuestionRubrics scores (4/6, 6/6) instead of 0 in logAnnotationSummary', () => {
      const logLines: string[] = [];
      jest.spyOn(console, 'log').mockImplementation((...args: any[]) => {
        logLines.push(args.join(' '));
      });

      logAnnotationSummary(
        [
          {
            questionNumber: '5',
            score: { awardedMarks: 8, totalMarks: 11, scoreText: '8/11' },
            annotations: [
              { action: 'tick', text: '+1', subQuestion: '5ai' },
              { action: 'tick', text: '+1', subQuestion: '5ai' },
              { action: 'partial', text: 'L2 (4/6)', subQuestion: '5b' },
            ],
            subQuestionRubrics: {
              '5b': { awardedLevel: 2, levelLabel: 'Level 2', awardedMarks: 4, maxMarks: 6 },
            },
          } as any,
          {
            questionNumber: '8',
            score: { awardedMarks: 12, totalMarks: 14, scoreText: '12/14' },
            annotations: [
              { action: 'tick', text: 'L3 [6/6]', subQuestion: '8aii' },
            ],
            subQuestionRubrics: {
              '8aii': { awardedLevel: 3, levelLabel: 'Level 3', awardedMarks: 6, maxMarks: 6 },
            },
          } as any,
        ],
        []
      );

      const output = logLines.join('\n');
      expect(output).toContain('4/6');
      expect(output).toContain('6/6');
    });
  });
});
