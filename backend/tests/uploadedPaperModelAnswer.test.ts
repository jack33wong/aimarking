import {
  buildPaperDocFromExtractedQuestions,
  detectCoverMetadataFromText,
  normalizeDbSchemeForCatalog,
  UploadedPaperResolverService,
} from '../services/UploadedPaperResolverService.js';
import { ExamReferenceService } from '../services/ExamReferenceService.js';
import PdfProcessingService from '../services/pdf/PdfProcessingService.js';
import { DigitalPaperStructureService } from '../services/marking/DigitalPaperStructureService.js';
import * as AutoCatalogEngine from '../services/marking/catalog/AutoCatalogEngine.js';
import { MarkingSchemeParserService } from '../services/marking/MarkingSchemeParserService.js';
import { CatalogCompletenessValidator } from '../services/marking/catalog/CatalogCompletenessValidator.js';
import { ExamCatalogRepository, isStrictSeriesMatch } from '../services/marking/catalog/ExamCatalogRepository.js';
import { hasSeriesConflict, isCovid2020RescheduledSeriesMatch } from '../services/marking/questionDetectionService.js';
import * as SchemeAlignmentVerifier from '../services/marking/SchemeAlignmentVerifier.js';
import { PreInspectService } from '../services/marking/PreInspectService.js';
import { ImageGeometryService } from '../services/marking/ImageGeometryService.js';
import * as PreFlightRules from '../services/marking/PreFlightRules.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import { UserFacingError } from '../utils/UserFacingError.js';
import UsageTracker from '../utils/UsageTracker.js';
import {
  aggregateSubQuestionMarkingSchemes,
  extractCanonicalBaseKey,
  findMatchingSchemeEntriesForQuestion,
  convertMarkingSchemeToPlainText,
} from '../services/marking/MarkingHelpers.js';
import { SuggestedFollowUpService } from '../services/marking/suggestedFollowUpService.js';
import modelAnswerHtmlSystemPrompt from '../config/prompts/model_answer_html_system_prompt.js';
import markingSchemeExplanationSystemPrompt from '../config/prompts/marking_scheme_explanation_system_prompt.js';

describe('UploadedPaperResolverService & MS-only DB backfill', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('normalizeDbSchemeForCatalog', () => {
    it('converts array-based legacy questions and metadata fallback into canonical catalog shape', () => {
      const legacy = {
        metadata: {
          exam_board: 'Pearson Edexcel',
          exam_code: 'WBI11/01',
          exam_series: 'January 2020',
          tier: 'N/A',
        },
        questions: [
          { question_number: '1', marks: [{ code: 'B1', marks: 2 }] },
          { question_number: '2a', marks: [{ code: 'M1', marks: 1 }, { code: 'A1', marks: 2 }] },
          { question_number: '3', totalMarks: 4 },
        ],
      };

      const normalized = normalizeDbSchemeForCatalog(legacy);
      expect(normalized.examDetails.board).toBe('Pearson Edexcel');
      expect(normalized.examDetails.paperCode).toBe('WBI11/01');
      expect(normalized.examDetails.subject).toBe('Biology');
      expect(normalized.examDetails.exam_series).toBe('January 2020');
      expect(Array.isArray(normalized.questions)).toBe(false);
      expect(Object.keys(normalized.questions).sort()).toEqual(['1', '2a', '3']);
      expect(normalized.subQuestionMaxScores).toEqual({
        '1': 2,
        '2a': 3,
        '3': 4,
      });
    });

    it('preserves existing keyed questions and subQuestionMaxScores', () => {
      const keyed = {
        examDetails: {
          board: 'AQA',
          paperCode: '8300/1H',
          subject: 'Mathematics',
          qualification: 'GCSE',
          exam_series: 'June 2023',
        },
        questions: {
          '1': { answer: '42', marks: [{ code: 'A1', marks: 1 }] },
          '2': { answer: 'x=3', marks: [{ code: 'M1', marks: 1 }, { code: 'A1', marks: 1 }] },
        },
        subQuestionMaxScores: { '1': 1, '2': 2 },
      };

      const normalized = normalizeDbSchemeForCatalog(keyed);
      expect(normalized.questions['1'].answer).toBe('42');
      expect(normalized.subQuestionMaxScores).toEqual({ '1': 1, '2': 2 });
    });
  });

  describe('detectCoverMetadataFromText', () => {
    it('extracts total marks, paper code, series, and board from exam cover text', () => {
      const text = `
        Pearson Edexcel International Advanced Level
        Biology Paper 1: Molecules, Diet, Transport and Health
        January 2020
        WBI11/01
        Answer ALL questions. Write your answers in the spaces provided.
        The total mark for this paper is 80.
      `;
      const meta = detectCoverMetadataFromText(text, 'wbi11_jan_2020.pdf');
      expect(meta.paperStatedTotal).toBe(80);
      expect(meta.detectedPaperCode).toBe('WBI11/01');
      expect(meta.detectedExamSeries).toBe('January 2020');
      expect(meta.detectedBoard).toBe('Pearson Edexcel');
      expect(meta.isMarkSchemeOnly).toBe(false);
      expect(meta.isUnofficial).toBe(false);
    });

    it('flags a mark scheme PDF cover as isMarkSchemeOnly', () => {
      const text = `
        Mark Scheme (Results)
        January 2020
        Pearson Edexcel International Advanced Level In Biology (WBI11/01)
        General Marking Guidance
        All candidates must receive the same treatment.
        Question Number Answer Additional Guidance Mark
      `;
      const meta = detectCoverMetadataFromText(text);
      expect(meta.isMarkSchemeOnly).toBe(true);
    });

    it('detects unofficial practice papers', () => {
      const text = 'Unofficial Practice Paper modelled on AQA GCSE Maths 8300/1H June 2024. Total marks: 80';
      const meta = detectCoverMetadataFromText(text);
      expect(meta.isUnofficial).toBe(true);
    });
  });

  describe('buildPaperDocFromExtractedQuestions', () => {
    it('groups flat questions into nested question/sub_questions sorted canonically', () => {
      const doc = buildPaperDocFromExtractedQuestions(
        [
          { questionNumber: '2', text: 'Solve 2x = 6', marks: 2 },
          { questionNumber: '1a', text: 'Define osmosis', marks: 2, parentText: 'Read about cells.' },
          { questionNumber: '1b', text: 'Calculate rate', marks: 3 },
        ],
        {
          exam_board: 'Edexcel',
          exam_code: 'WBI11/01',
          exam_series: 'January 2020',
          subject: 'Biology',
          qualification: 'IAL',
          tier: 'N/A',
        }
      );

      expect(doc.id).toBe('uploaded_plain_paper');
      expect(doc.questions.map((q) => q.question_number)).toEqual(['1', '2']);
      expect(doc.questions[0].question_text).toBe('Read about cells.');
      expect(doc.questions[0].marks).toBe(5);
      expect(doc.questions[0].sub_questions).toEqual([
        { question_part: 'a', question_text: 'Define osmosis', marks: 2 },
        { question_part: 'b', question_text: 'Calculate rate', marks: 3 },
      ]);
      expect(doc.questions[1].marks).toBe(2);
      expect(doc.questions[1].sub_questions).toEqual([]);
    });
  });

  describe('resolveUploadedPlainPaper', () => {
    const mockPdfFile = {
      fieldname: 'files',
      originalname: 'WBI11_01_que_20200109.pdf',
      encoding: '7bit',
      mimetype: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4 fake digital exam paper content'),
      size: 64,
    } as any;

    const mockDbScheme = {
      id: 'edexcel_wbi11_01_jan2020_official',
      data: {
        examDetails: {
          board: 'Pearson Edexcel',
          paperCode: 'WBI11/01',
          subject: 'Biology',
          qualification: 'IAL',
          exam_series: 'January 2020',
          tier: 'N/A',
        },
        totalMarks: 80,
        questions: {
          '1': { answer: 'Water moves down water potential gradient', marks: [{ code: 'B1', marks: 2 }] },
          '2': { answer: 'Starch is insoluble', marks: [{ code: 'B1', marks: 2 }] },
          '3': { answer: 'Lipids have ester bonds', marks: [{ code: 'B1', marks: 2 }] },
        },
        subQuestionMaxScores: { '1': 2, '2': 2, '3': 2 },
      },
    };

    it('extracts born-digital PDF via DigitalPaperStructureService and dispatches auto-catalog with msAlreadyInDb: true', async () => {
      jest.spyOn(ExamReferenceService, 'findMarkingSchemeByPaper').mockResolvedValue(mockDbScheme);
      jest.spyOn(PdfProcessingService, 'extractPdfPagesText').mockResolvedValue({
        pages: [
          'Pearson Edexcel International Advanced Level WBI11/01 January 2020. Answer ALL questions. The total mark for this paper is 80. Write your answers in the spaces provided.',
          '1. Explain osmosis in plant cells. (2 marks)\n2. Describe the structure of starch. (2 marks)\n3. State the bond formed in triglycerides. (2 marks)',
        ],
        totalChars: 310,
        hasCorruptedGlyphs: false,
      });
      const extractSpy = jest
        .spyOn(DigitalPaperStructureService, 'extractStructuredDigitalPaper')
        .mockResolvedValue([
          { questionNumber: '1', text: 'Explain osmosis in plant cells.', marks: 2 },
          { questionNumber: '2', text: 'Describe the structure of starch.', marks: 2 },
          { questionNumber: '3', text: 'State the bond formed in triglycerides.', marks: 2 },
        ]);
      const dispatchSpy = jest
        .spyOn(AutoCatalogEngine, 'dispatchAutoCatalogJob')
        .mockResolvedValue({ mode: 'in_process', jobId: 'job-1' });

      const result = await UploadedPaperResolverService.resolveUploadedPlainPaper({
        files: [mockPdfFile],
        paperInput: 'IAL Pearson Edexcel - WBI11/01 - January 2020',
        mode: 'model-answer',
        userId: 'user-123',
        sessionId: 'sess-123',
      });

      expect(extractSpy).toHaveBeenCalled();
      expect(result.paperDoc.questions).toHaveLength(3);
      expect(result.schemeData).toBe(mockDbScheme.data);
      expect(result.catalogDispatched).toBe(true);
      expect(dispatchSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'official_ms_and_qp',
          msAlreadyInDb: true,
          qpSourceIsDigitalPdf: true,
        }),
        undefined
      );
    });

    it('rejects cross-paper mismatch with UserFacingError and skips auto-cataloging', async () => {
      jest.spyOn(ExamReferenceService, 'findMarkingSchemeByPaper').mockResolvedValue(mockDbScheme);
      jest.spyOn(PdfProcessingService, 'extractPdfPagesText').mockResolvedValue({
        pages: [
          'Pearson Edexcel International Advanced Level WBI12/01 January 2020. Answer ALL questions. The total mark for this paper is 80.',
          '1. Describe mitosis.',
        ],
        totalChars: 180,
        hasCorruptedGlyphs: false,
      });
      const dispatchSpy = jest.spyOn(AutoCatalogEngine, 'dispatchAutoCatalogJob');
      jest.spyOn(ExamReferenceService, 'findMarkingSchemesByCode').mockResolvedValue([]);

      await expect(
        UploadedPaperResolverService.resolveUploadedPlainPaper({
          files: [mockPdfFile],
          paperInput: 'IAL Pearson Edexcel - WBI11/01 - January 2020',
          mode: 'model-answer',
        })
      ).rejects.toThrow(UserFacingError);
      expect(dispatchSpy).not.toHaveBeenCalled();
    });

    it('rejects a mark-scheme-only PDF upload with UserFacingError', async () => {
      jest.spyOn(ExamReferenceService, 'findMarkingSchemeByPaper').mockResolvedValue(mockDbScheme);
      jest.spyOn(PdfProcessingService, 'extractPdfPagesText').mockResolvedValue({
        pages: [
          'Mark Scheme (Results) January 2020 WBI11/01 General Marking Guidance Question Number Answer Additional Guidance Mark',
          '1 B1 water potential gradient',
        ],
        totalChars: 200,
        hasCorruptedGlyphs: false,
      });

      await expect(
        UploadedPaperResolverService.resolveUploadedPlainPaper({
          files: [mockPdfFile],
          paperInput: 'IAL Pearson Edexcel - WBI11/01 - January 2020',
          mode: 'marking-scheme',
        })
      ).rejects.toThrow(UserFacingError);
    });
  });

  describe('MarkingSchemeParserService.persistOfficialPastPaperIfComplete with msAlreadyInDb: true', () => {
    it('proceeds to persist fullExamPapers even when existing DB mark scheme fails completeness check', async () => {
      const incompleteDbScheme = {
        examDetails: {
          board: 'Pearson Edexcel',
          paperCode: 'WBI11/01',
          subject: 'Biology',
          qualification: 'IAL',
          exam_series: 'January 2020',
          tier: 'N/A',
        },
        questions: {
          '1': { answer: 'a', marks: [{ code: 'B1', marks: 2 }] },
          '2': { answer: 'b', marks: [{ code: 'B1', marks: 2 }] },
          '3': { answer: 'c', marks: [{ code: 'B1', marks: 2 }] },
        },
        subQuestionMaxScores: { '1': 2, '2': 2, '3': 2 },
      };

      jest.spyOn(CatalogCompletenessValidator, 'assessSchemeCompleteness').mockReturnValue({
        isComplete: false,
        reasons: ['Legacy scheme missing explicit max total'],
        warnings: [],
        schemeTotalMarks: 6,
        expectedTotalMarks: 80,
        expectedTotalSource: 'paper_cover',
        baseQuestionCount: 3,
        subQuestionCount: 0,
      } as any);
      jest.spyOn(CatalogCompletenessValidator, 'assessQuestionPaperCompleteness').mockReturnValue({
        isComplete: true,
        reasons: [],
        warnings: [],
        schemeTotalMarks: 6,
        expectedTotalMarks: 6,
        expectedTotalSource: 'scheme',
        baseQuestionCount: 3,
        subQuestionCount: 0,
      } as any);
      jest.spyOn(MarkingSchemeParserService, 'examPaperExistsInDatabase').mockResolvedValue(false);
      const saveSchemeSpy = jest
        .spyOn(MarkingSchemeParserService, 'saveOfficialSchemeToDatabase')
        .mockResolvedValue('doc-id');
      const savePaperSpy = jest
        .spyOn(MarkingSchemeParserService, 'saveOfficialExamPaperQuestionsToDatabase')
        .mockResolvedValue(undefined);
      jest.spyOn(ExamCatalogRepository, 'saveOfficialExamPaperQuestionsToDatabase').mockResolvedValue(undefined);

      const res = await MarkingSchemeParserService.persistOfficialPastPaperIfComplete({
        parsedScheme: incompleteDbScheme,
        extractedQuestions: [
          { questionNumber: '1', text: 'Explain osmosis in plant cells.' },
          { questionNumber: '2', text: 'Describe the structure of starch.' },
          { questionNumber: '3', text: 'State the bond formed in triglycerides.' },
        ],
        msAlreadyInDb: true,
        qpSourceIsDigitalPdf: true,
        sourceIsDigitalPdf: true,
        preExtractedDigitalQuestions: [
          { questionNumber: '1', text: 'Explain osmosis in plant cells.', marks: 2 },
          { questionNumber: '2', text: 'Describe the structure of starch.', marks: 2 },
          { questionNumber: '3', text: 'State the bond formed in triglycerides.', marks: 2 },
        ],
      });

      expect(saveSchemeSpy).not.toHaveBeenCalled();
      expect(savePaperSpy).toHaveBeenCalledTimes(1);
      expect(res.paperPersisted).toBe(true);
      expect(res.persisted).toBe(true);
    });
  });

  describe('2020 COVID rescheduled-sitting compatibility', () => {
    it('allows May/June 2020 <-> October/November 2020 for UK boards only', () => {
      expect(isCovid2020RescheduledSeriesMatch('May 2020', 'October 2020', 'Pearson Edexcel')).toBe(true);
      expect(isCovid2020RescheduledSeriesMatch('June 2020', 'November 2020', 'AQA')).toBe(true);
      expect(isCovid2020RescheduledSeriesMatch('Summer 2020', 'Oct/Nov 2020', 'OCR')).toBe(true);
      expect(hasSeriesConflict('May 2020', 'October 2020', 'Pearson Edexcel')).toBe(false);
      expect(hasSeriesConflict('June 2020', 'October 2020', 'AQA')).toBe(false);
      expect(isStrictSeriesMatch('May 2020', 'October 2020', 'Pearson Edexcel')).toBe(true);

      // Excluded: Cambridge CIE, missing board, other years, January 2020
      expect(isCovid2020RescheduledSeriesMatch('May 2020', 'October 2020', 'CIE')).toBe(false);
      expect(hasSeriesConflict('May 2020', 'October 2020', 'CIE')).toBe(true);
      expect(isStrictSeriesMatch('May 2020', 'October 2020', 'CIE')).toBe(false);
      expect(hasSeriesConflict('May 2020', 'October 2020')).toBe(true);
      expect(isStrictSeriesMatch('May 2020', 'October 2020')).toBe(false);
      expect(hasSeriesConflict('May 2024', 'October 2024', 'Pearson Edexcel')).toBe(true);
      expect(isStrictSeriesMatch('May 2024', 'October 2024', 'Pearson Edexcel')).toBe(false);
      expect(hasSeriesConflict('January 2020', 'October 2020', 'Pearson Edexcel')).toBe(true);
      expect(isStrictSeriesMatch('January 2020', 'October 2020', 'Pearson Edexcel')).toBe(false);
    });
  });

  describe('resolveUploadedPlainPaper with 2020 COVID reuse, undated 2021 covers & alignment guard', () => {
    const mockPdfFile = {
      fieldname: 'files',
      originalname: 'WBI11_01_que.pdf',
      encoding: '7bit',
      mimetype: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4 fake exam paper'),
      size: 64,
    } as any;

    const oct2020Scheme = {
      id: 'official_pearson_edexcel_wbi11_01_october_2020',
      data: {
        examDetails: {
          board: 'Pearson Edexcel',
          paperCode: 'WBI11/01',
          subject: 'Biology',
          qualification: 'IAL',
          exam_series: 'October 2020',
          tier: 'N/A',
        },
        totalMarks: 80,
        questions: {
          '1': { answer: 'peptide bonds', marks: [{ code: 'B1', marks: 5 }] },
          '2': { answer: 'combination of alleles', marks: [{ code: 'B1', marks: 1 }] },
          '3': { answer: 'atrioventricular valves close', marks: [{ code: 'B1', marks: 2 }] },
        },
        subQuestionMaxScores: { '1': 5, '2': 1, '3': 2 },
      },
    };

    const oct2021Scheme = {
      id: 'official_pearson_edexcel_wbi11_01_october_2021',
      data: {
        examDetails: {
          board: 'Pearson Edexcel',
          paperCode: 'WBI11/01',
          subject: 'Biology',
          qualification: 'IAL',
          exam_series: 'October 2021',
          tier: 'N/A',
        },
        totalMarks: 80,
        questions: {
          '1': { answer: 'osmosis', marks: [{ code: 'B1', marks: 2 }] },
          '2': { answer: 'starch', marks: [{ code: 'B1', marks: 2 }] },
          '3': { answer: 'triglycerides', marks: [{ code: 'B1', marks: 2 }] },
        },
        subQuestionMaxScores: { '1': 2, '2': 2, '3': 2 },
      },
    };

    it('accepts May 2020 QP paired with October 2020 Pearson Edexcel DB scheme and dispatches auto-catalog', async () => {
      jest.spyOn(ExamReferenceService, 'findMarkingSchemeByPaper').mockResolvedValue(oct2020Scheme);
      jest.spyOn(PdfProcessingService, 'extractPdfPagesText').mockResolvedValue({
        pages: [
          'Pearson Edexcel International Advanced Level Thursday 7 May 2020 WBI11/01 Answer all questions. The total mark for this paper is 80.',
          '1. Primary structure of protein.\n2. Genotype of Bengal tigers.\n3. Cardiac cycle delay.',
        ],
        totalChars: 240,
        hasCorruptedGlyphs: false,
      });
      jest.spyOn(DigitalPaperStructureService, 'extractStructuredDigitalPaper').mockResolvedValue([
        { questionNumber: '1', text: 'Primary structure of protein.', marks: 5 },
        { questionNumber: '2', text: 'Genotype of Bengal tigers.', marks: 1 },
        { questionNumber: '3', text: 'Cardiac cycle delay.', marks: 2 },
      ]);
      jest.spyOn(SchemeAlignmentVerifier, 'verifySchemeAlignment').mockResolvedValue({
        skipped: false,
        paperAligned: true,
        checks: [],
        alignedCount: 3,
        mismatchCount: 0,
        uncertainCount: 0,
        mismatchedQuestionNumbers: [],
        summary: 'All matched',
      });
      const dispatchSpy = jest
        .spyOn(AutoCatalogEngine, 'dispatchAutoCatalogJob')
        .mockResolvedValue({ mode: 'in_process', jobId: 'job-2020' });

      const res = await UploadedPaperResolverService.resolveUploadedPlainPaper({
        files: [mockPdfFile],
        paperInput: 'IAL Pearson Edexcel - WBI11/01 - October 2020',
        mode: 'model-answer',
      });

      expect(res.catalogDispatched).toBe(true);
      expect(dispatchSpy).toHaveBeenCalledTimes(1);
    });

    it('accepts undated 2021 QP (P67102A) when verifySchemeAlignment confirms alignment', async () => {
      jest.spyOn(ExamReferenceService, 'findMarkingSchemeByPaper').mockResolvedValue(oct2021Scheme);
      jest.spyOn(PdfProcessingService, 'extractPdfPagesText').mockResolvedValue({
        pages: [
          'Pearson Edexcel International Advanced Level WBI11/01 Biology P67102A ©2021 Pearson Education Ltd. The total mark for this paper is 80.',
          '1. Define osmosis.\n2. Describe starch.\n3. Explain triglycerides.',
        ],
        totalChars: 220,
        hasCorruptedGlyphs: false,
      });
      jest.spyOn(DigitalPaperStructureService, 'extractStructuredDigitalPaper').mockResolvedValue([
        { questionNumber: '1', text: 'Define osmosis.', marks: 2 },
        { questionNumber: '2', text: 'Describe starch.', marks: 2 },
        { questionNumber: '3', text: 'Explain triglycerides.', marks: 2 },
      ]);
      const alignSpy = jest.spyOn(SchemeAlignmentVerifier, 'verifySchemeAlignment').mockResolvedValue({
        skipped: false,
        paperAligned: true,
        checks: [],
        alignedCount: 3,
        mismatchCount: 0,
        uncertainCount: 0,
        mismatchedQuestionNumbers: [],
        summary: 'Aligned',
      });
      const dispatchSpy = jest
        .spyOn(AutoCatalogEngine, 'dispatchAutoCatalogJob')
        .mockResolvedValue({ mode: 'in_process', jobId: 'job-2021' });

      const res = await UploadedPaperResolverService.resolveUploadedPlainPaper({
        files: [mockPdfFile],
        paperInput: 'IAL Pearson Edexcel - WBI11/01 - October 2021',
        mode: 'model-answer',
      });

      expect(alignSpy).toHaveBeenCalledWith(
        expect.objectContaining({ requirePositiveConfirmation: true })
      );
      expect(res.catalogDispatched).toBe(true);
      expect(dispatchSpy).toHaveBeenCalledTimes(1);
    });

    it('rejects undated 2021 QP and skips auto-catalog when verifySchemeAlignment flags mismatch', async () => {
      jest.spyOn(ExamReferenceService, 'findMarkingSchemeByPaper').mockResolvedValue(oct2021Scheme);
      jest.spyOn(PdfProcessingService, 'extractPdfPagesText').mockResolvedValue({
        pages: [
          'Pearson Edexcel International Advanced Level WBI11/01 Biology P67102A ©2021 Pearson Education Ltd. The total mark for this paper is 80.',
          '1. Different topic A.\n2. Different topic B.\n3. Different topic C.',
        ],
        totalChars: 220,
        hasCorruptedGlyphs: false,
      });
      jest.spyOn(DigitalPaperStructureService, 'extractStructuredDigitalPaper').mockResolvedValue([
        { questionNumber: '1', text: 'Different topic A.', marks: 2 },
        { questionNumber: '2', text: 'Different topic B.', marks: 2 },
        { questionNumber: '3', text: 'Different topic C.', marks: 2 },
      ]);
      jest.spyOn(SchemeAlignmentVerifier, 'verifySchemeAlignment').mockResolvedValue({
        skipped: false,
        paperAligned: false,
        checks: [],
        alignedCount: 0,
        mismatchCount: 3,
        uncertainCount: 0,
        mismatchedQuestionNumbers: ['1', '2', '3'],
        summary: 'Mismatch across all sampled questions',
      });
      const dispatchSpy = jest.spyOn(AutoCatalogEngine, 'dispatchAutoCatalogJob');
      jest.spyOn(ExamReferenceService, 'findMarkingSchemesByCode').mockResolvedValue([]);

      await expect(
        UploadedPaperResolverService.resolveUploadedPlainPaper({
          files: [mockPdfFile],
          paperInput: 'IAL Pearson Edexcel - WBI11/01 - October 2021',
          mode: 'model-answer',
        })
      ).rejects.toThrow(UserFacingError);
      expect(dispatchSpy).not.toHaveBeenCalled();
    });

    it('rejects uploaded paper when fewer than 2 base question numbers overlap with DB scheme', async () => {
      jest.spyOn(ExamReferenceService, 'findMarkingSchemeByPaper').mockResolvedValue(oct2021Scheme);
      jest.spyOn(PdfProcessingService, 'extractPdfPagesText').mockResolvedValue({
        pages: [
          'Pearson Edexcel International Advanced Level WBI11/01 Biology P67102A ©2021 Pearson Education Ltd. The total mark for this paper is 80.',
          '9. Question nine.\n10. Question ten.\n11. Question eleven.',
        ],
        totalChars: 220,
        hasCorruptedGlyphs: false,
      });
      jest.spyOn(DigitalPaperStructureService, 'extractStructuredDigitalPaper').mockResolvedValue([
        { questionNumber: '9', text: 'Question nine.', marks: 2 },
        { questionNumber: '10', text: 'Question ten.', marks: 2 },
        { questionNumber: '11', text: 'Question eleven.', marks: 2 },
      ]);
      const dispatchSpy = jest.spyOn(AutoCatalogEngine, 'dispatchAutoCatalogJob');
      jest.spyOn(ExamReferenceService, 'findMarkingSchemesByCode').mockResolvedValue([]);

      await expect(
        UploadedPaperResolverService.resolveUploadedPlainPaper({
          files: [mockPdfFile],
          paperInput: 'IAL Pearson Edexcel - WBI11/01 - October 2021',
          mode: 'model-answer',
        })
      ).rejects.toThrow(UserFacingError);
      expect(dispatchSpy).not.toHaveBeenCalled();
    });

    it('uses getMarkingSchemeById when schemeDocId is provided and reuses preInspectToken cached geometry', async () => {
      const getByIdSpy = jest.spyOn(ExamReferenceService, 'getMarkingSchemeById').mockResolvedValue(oct2020Scheme);
      const fuzzySpy = jest.spyOn(ExamReferenceService, 'findMarkingSchemeByPaper');
      const cachedGeo = new Map<string, any>([
        [
          '0:0',
          {
            is_acceptable_quality: true,
            is_marking_scheme: false,
            is_cover_page: true,
            paper_code_hint: 'WBI11/01',
            exam_board: 'Pearson Edexcel',
            exam_series: 'May 2020',
            paper_total_marks: 80,
          },
        ],
      ]);
      const consumeSpy = jest.spyOn(PreInspectService, 'consumeCachedGeometry').mockReturnValue({
        reusedByFileAndPage: cachedGeo,
        reusedPageCount: 1,
        extractedMeta: {
          examBoard: 'Pearson Edexcel',
          paperCode: 'WBI11/01',
          examSeries: 'May 2020',
        },
      });
      jest.spyOn(PdfProcessingService, 'extractPdfPagesText').mockResolvedValue({
        pages: [
          'Pearson Edexcel WBI11/01 Biology May 2020 Answer all questions. The total mark for this paper is 80.',
          '1. Primary structure of protein.\n2. Genotype of Bengal tigers.\n3. Cardiac cycle delay.',
        ],
        totalChars: 240,
        hasCorruptedGlyphs: false,
      });
      jest.spyOn(DigitalPaperStructureService, 'extractStructuredDigitalPaper').mockResolvedValue([
        { questionNumber: '1', text: 'Primary structure of protein.', marks: 5 },
        { questionNumber: '2', text: 'Genotype of Bengal tigers.', marks: 1 },
        { questionNumber: '3', text: 'Cardiac cycle delay.', marks: 2 },
      ]);
      jest.spyOn(SchemeAlignmentVerifier, 'verifySchemeAlignment').mockResolvedValue({
        skipped: false,
        paperAligned: true,
        checks: [],
        alignedCount: 3,
        mismatchCount: 0,
        uncertainCount: 0,
        mismatchedQuestionNumbers: [],
        summary: 'All matched',
      });
      jest.spyOn(AutoCatalogEngine, 'dispatchAutoCatalogJob').mockResolvedValue({ mode: 'in_process', jobId: 'job-id' });

      const res = await UploadedPaperResolverService.resolveUploadedPlainPaper({
        files: [mockPdfFile],
        paperInput: 'IAL Pearson Edexcel - WBI11/01 - October 2020',
        schemeDocId: 'official_pearson_edexcel_wbi11_01_october_2020',
        preInspectToken: 'tok-abc',
        mode: 'model-answer',
      });

      expect(getByIdSpy).toHaveBeenCalledWith('official_pearson_edexcel_wbi11_01_october_2020');
      expect(fuzzySpy).not.toHaveBeenCalled();
      expect(consumeSpy).toHaveBeenCalledWith(expect.objectContaining({ preInspectToken: 'tok-abc' }));
      expect(res.catalogDispatched).toBe(true);
    });

    it('hints at the actual detected sitting when alignment check rejects a mismatched sitting', async () => {
      const jan2020Scheme = {
        id: 'official_wbi11_01_jan_2020',
        data: {
          examDetails: {
            board: 'Pearson Edexcel',
            paperCode: 'WBI11/01',
            subject: 'Biology',
            qualification: 'IAL',
            exam_series: 'January 2020',
            tier: 'N/A',
          },
          totalMarks: 80,
          questions: {
            '1': { answer: 'starch', marks: [{ code: 'B1', marks: 2 }] },
            '2': { answer: 'osmosis', marks: [{ code: 'B1', marks: 2 }] },
            '3': { answer: 'lipids', marks: [{ code: 'B1', marks: 2 }] },
          },
          subQuestionMaxScores: { '1': 2, '2': 2, '3': 2 },
        },
      };
      jest.spyOn(ExamReferenceService, 'getMarkingSchemeById').mockResolvedValue(jan2020Scheme);
      jest.spyOn(ExamReferenceService, 'findMarkingSchemesByCode').mockResolvedValue([jan2020Scheme, oct2020Scheme]);
      jest.spyOn(PdfProcessingService, 'extractPdfPagesText').mockResolvedValue({
        pages: [
          'Pearson Edexcel International Advanced Level WBI11/01 Biology P67102A ©2021 Pearson Education Ltd. The total mark for this paper is 80.',
          '1. Peptide bonds.\n2. Alleles.\n3. Valves.',
        ],
        totalChars: 220,
        hasCorruptedGlyphs: false,
      });
      jest.spyOn(DigitalPaperStructureService, 'extractStructuredDigitalPaper').mockResolvedValue([
        { questionNumber: '1', text: 'Peptide bonds in proteins.', marks: 5 },
        { questionNumber: '2', text: 'Combination of alleles.', marks: 1 },
        { questionNumber: '3', text: 'Atrioventricular valves close.', marks: 2 },
      ]);
      jest.spyOn(SchemeAlignmentVerifier, 'verifySchemeAlignment').mockResolvedValue({
        skipped: false,
        paperAligned: false,
        checks: [],
        alignedCount: 0,
        mismatchCount: 3,
        uncertainCount: 0,
        mismatchedQuestionNumbers: ['1', '2', '3'],
        summary: 'All mismatched',
      });
      jest.spyOn(ModelProvider, 'callGeminiText').mockResolvedValue({
        content: JSON.stringify({
          matchedSchemeId: oct2020Scheme.id,
          matchedSeries: 'October 2020',
          confidence: 'high',
          reason: 'Questions match peptide bonds, alleles, and valves.',
        }),
        usageTokens: 100,
      });

      await expect(
        UploadedPaperResolverService.resolveUploadedPlainPaper({
          files: [mockPdfFile],
          schemeDocId: jan2020Scheme.id,
          mode: 'model-answer',
        })
      ).rejects.toThrow(/October 2020/);
    });
  });

  describe('ExamReferenceService hardening', () => {
    it('does not mangle WBI11 into 2011 in generateFallbacks', () => {
      const variations = ExamReferenceService.generateFallbacks('IAL Pearson Edexcel - WBI11/01 - January 2020');
      expect(variations.some((v) => v.includes('2011'))).toBe(false);
    });

    it('scores 0 for conflicting paper code (9MA0/01) or conflicting sitting (October 2020 vs January 2020)', () => {
      const rawInput = 'IAL Pearson Edexcel - WBI11/01 - January 2020';
      const variations = ExamReferenceService.generateFallbacks(rawInput.toLowerCase());
      const scoreFn = (ExamReferenceService as any).scoreMetadataMatch.bind(ExamReferenceService);

      expect(
        scoreFn(
          { exam_board: 'Pearson Edexcel', exam_code: '9MA0/01', exam_series: 'November 2020', subject: 'Mathematics' },
          variations,
          rawInput
        )
      ).toBe(0);

      expect(
        scoreFn(
          { exam_board: 'Pearson Edexcel', exam_code: 'WBI11/01', exam_series: 'October 2020', subject: 'Biology' },
          variations,
          rawInput
        )
      ).toBe(0);

      expect(
        scoreFn(
          { exam_board: 'Pearson Edexcel', exam_code: 'WBI11/01', exam_series: 'January 2020', subject: 'Biology' },
          variations,
          rawInput
        )
      ).toBeGreaterThan(10);
    });
  });

  describe('SchemeAlignmentVerifier hardenings', () => {
    it('keeps short maths prompts (8-19 chars) and reads top-level answer/guidance fallbacks', () => {
      const map = new Map<string, any>([
        [
          '1',
          {
            questionNumber: '1',
            answer: 'x = 3',
            guidance: ['Accept 3 without working'],
          },
        ],
      ]);
      const samples = SchemeAlignmentVerifier.selectAlignmentSampleQuestions({
        individualQuestions: [{ questionNumber: '1', text: 'Solve 2x + 3 = 9' }],
        markingSchemesMap: map,
      });
      expect(samples).toHaveLength(1);
      expect(samples[0].schemeExcerpt).toContain('x = 3');
      expect(samples[0].schemeExcerpt).toContain('Accept 3 without working');
    });

    it('falls back to index-order pairing when base-number pairing yields zero matches', () => {
      const map = new Map<string, any>([
        [
          'PartA',
          {
            questionNumber: 'PartA',
            answer: 'Mitosis produces two identical cells',
          },
        ],
      ]);
      const samples = SchemeAlignmentVerifier.selectAlignmentSampleQuestions({
        individualQuestions: [{ questionNumber: 'Section1', text: 'Explain the role of mitosis in growth.' }],
        markingSchemesMap: map,
      });
      expect(samples).toHaveLength(1);
      expect(samples[0].questionNumber).toBe('QP QSection1 vs MS QPartA');
    });
  });

  describe('PreInspectService blank question paper with official DB mark scheme', () => {
    it('returns docType question_paper with generate_model_answer and explain_marking_scheme suggestions', async () => {
      const blankQpImg = {
        fieldname: 'files',
        originalname: 'WBI11_01_page3.jpg',
        encoding: '7bit',
        mimetype: 'image/jpeg',
        buffer: Buffer.from('fake-blank-qp-image'),
        size: 128,
      } as Express.Multer.File;

      jest.spyOn(ImageGeometryService, 'analyze').mockResolvedValue({
        is_acceptable_quality: true,
        needs_rotation: 0,
        is_two_page_spread: false,
        is_marking_scheme: false,
        is_supported_doc: false,
        detected_subject: 'UNSUPPORTED_SUBJECT',
        unsupported_subject_name: 'Biology',
        exam_board: 'Pearson Edexcel',
        paper_code_hint: 'WBI11/01',
        exam_series: 'May 2020',
        is_cover_page: false,
        has_handwriting: false,
        has_printed_questions: true,
      });
      jest.spyOn(PreFlightRules, 'lookupCatalogedOfficialSchemeIfEligible').mockResolvedValue({
        catalogedScheme: {
          id: 'official_wbi11_01_oct_2020',
          examDetails: {
            board: 'Pearson Edexcel',
            paperCode: 'WBI11/01',
            exam_series: 'October 2020',
            subject: 'Biology',
          },
        },
        skippedUnofficial: false,
      } as any);

      const res = await PreInspectService.inspectFiles({
        files: [blankQpImg],
        userId: 'user-bio',
        digestSessionId: 'pre-inspect-blank-qp',
        usageTracker: new UsageTracker(),
      });

      expect(res.overallStatus).toBe('ready');
      expect(res.docType).toBe('question_paper');
      expect(res.hasMarkScheme).toBe(true);
      expect(res.suggestions.map((s) => s.action)).toEqual(
        expect.arrayContaining(['generate_model_answer', 'explain_marking_scheme', 'attach_file'])
      );
    });
  });

  describe('Canonical question/scheme matching across worldwide exam numbering formats', () => {
    it('extracts canonical base keys for standalone, nested Roman, decimal, Q-prefixed, leading-zero, and section-prefixed IDs', () => {
      expect(extractCanonicalBaseKey('3')).toBe('3');
      expect(extractCanonicalBaseKey('3aiii')).toBe('3');
      expect(extractCanonicalBaseKey('12(b)(ii)')).toBe('12');
      expect(extractCanonicalBaseKey('Q1c')).toBe('1');
      expect(extractCanonicalBaseKey('01d')).toBe('1');
      expect(extractCanonicalBaseKey('04.1')).toBe('4');
      expect(extractCanonicalBaseKey('4.5.1')).toBe('4');
      expect(extractCanonicalBaseKey('A1a')).toBe('a1');
      expect(extractCanonicalBaseKey('Section A Q1')).toBe('a1');
    });

    it('matches nested Edexcel/IAL parts (3ai..3b) in canonical order without dropping deep Roman parts', () => {
      const allQuestions = {
        '3b': { answer: 'heart rate increases' },
        '3aiv': { answer: '5/8' },
        '3ai': { answer: 'B' },
        '3aiii': { answer: '3.2 x 10^2 ms' },
        '3aii': { answer: 'AVN delay allows ventricles to fill' },
        '30': { answer: 'unrelated Q30' },
      };

      const matched = findMatchingSchemeEntriesForQuestion(allQuestions, '3');
      expect(matched.map((e) => e.key)).toEqual(['3ai', '3aii', '3aiii', '3aiv', '3b']);

      const plain = convertMarkingSchemeToPlainText({ allQuestions }, '3');
      expect(plain).toContain('Part 3ai:');
      expect(plain).toContain('Part 3aii:');
      expect(plain).toContain('Part 3aiii:');
      expect(plain).toContain('Part 3aiv:');
      expect(plain).toContain('Part 3b:');
      expect(plain).not.toContain('unrelated Q30');
    });

    it('matches AQA/IB decimals, boundary-safe Q1 variants, section-prefixed IDs, and camelCase/snake_case fields', () => {
      const allQuestions = {
        '4.1': { question_answer: 'Osmosis' },
        '4.2': { indicativeContent: ['water moves down potential gradient'] },
        '4.5.1': { question_marks: [{ mark: 'B1', answer: 'Active transport' }], additional_guidance: 'Ignore diffusion' },
        '4.10': { answer: 'Last decimal part' },
        '40': { answer: 'unrelated Q40' },
        '1a': { answer: 'part a' },
        '1(b)(ii)': { answer: 'part bii' },
        '1.1': { answer: 'dec 1.1' },
        'Q1c': { answer: 'part c' },
        '01d': { answer: 'part d' },
        '10': { answer: 'Q10' },
        '11': { answer: 'Q11' },
        '12': { answer: 'Q12' },
        'A1a': { answer: 'sec A1a' },
        'A1b': { answer: 'sec A1b' },
        'A10': { answer: 'sec A10' },
        'B1': { answer: 'sec B1' },
      };

      expect(findMatchingSchemeEntriesForQuestion(allQuestions, '4').map((e) => e.key)).toEqual([
        '4.1',
        '4.2',
        '4.5.1',
        '4.10',
      ]);
      const q4Plain = convertMarkingSchemeToPlainText({ allQuestions }, '4');
      expect(q4Plain).toContain('Osmosis');
      expect(q4Plain).toContain('water moves down potential gradient');
      expect(q4Plain).toContain('Active transport');
      expect(q4Plain).toContain('Ignore diffusion');
      expect(q4Plain).not.toContain('unrelated Q40');

      expect(findMatchingSchemeEntriesForQuestion(allQuestions, '1').map((e) => e.key)).toEqual([
        '1.1',
        '1a',
        '1(b)(ii)',
        'Q1c',
        '01d',
      ]);
      expect(findMatchingSchemeEntriesForQuestion(allQuestions, 'A1').map((e) => e.key)).toEqual(['A1a', 'A1b']);
    });
  });

  describe('Per-part Level-of-Response (LoR) preservation & prompt badge formatting', () => {
    it('preserves per-part levels, indicativeContent, and non-empty guidance while omitting empty guidance arrays', () => {
      const allQuestions = {
        '5ai': {
          marks: [{ mark: '1 mark', answer: 'pond water has a higher water potential' }],
          guidance: [],
        },
        '5aii': {
          marks: [{ mark: '1 mark', answer: 'paramecium does not have a cell wall' }],
          guidance: ['  ', ''],
        },
        '5b': {
          marks: [
            {
              mark: 'Level of Response',
              answer: 'Level of Response summary',
              comments: 'Level of Response (Max 6 marks): L3 (5-6m), L2 (3-4m), L1 (1-2m)',
            },
          ],
          levels: [
            { level: 0, minMarks: 0, maxMarks: 0, descriptors: ['No rewardable content'] },
            { level: 1, minMarks: 1, maxMarks: 2, descriptors: ['Basic description of results'] },
            { level: 3, minMarks: 5, maxMarks: 6, descriptors: ['Clear explanation linking water potential and osmosis'] },
          ],
          indicativeContent: [
            'In pond water, pumping rate stays constant at ~10 per 30 s',
            'In solution A, pumping rate falls because water potential is lower',
            'In solution B, pumping rate rises because water potential is higher',
          ],
          guidance: ['Accept references to hypertonic / hypotonic solutions'],
        },
      };

      const matched = findMatchingSchemeEntriesForQuestion(allQuestions, '5');
      const aggregated = aggregateSubQuestionMarkingSchemes(matched);

      expect(aggregated.guidance).toBeUndefined();
      expect(aggregated.subQuestionMetadata.ai).toBeUndefined();
      expect(aggregated.subQuestionMetadata.aii).toBeUndefined();
      expect(aggregated.subQuestionMetadata.b).toEqual({
        levels: allQuestions['5b'].levels,
        indicativeContent: allQuestions['5b'].indicativeContent,
        guidance: ['Accept references to hypertonic / hypotonic solutions'],
      });

      const rendered = SuggestedFollowUpService.stringifyMarkingScheme(aggregated);
      expect(rendered).toContain('[Part ai]');
      expect(rendered).toContain('[Part aii]');
      expect(rendered).toContain('[Part b]');
      expect(rendered).toContain('[LEVEL DESCRIPTORS]');
      expect(rendered).toContain('- Level 0 (0 marks): No rewardable content');
      expect(rendered).toContain('- Level 3 (5–6 marks): Clear explanation linking water potential and osmosis');
      expect(rendered).toContain('[INDICATIVE CONTENT]');
      expect(rendered).toContain('In solution A, pumping rate falls');
      expect(rendered).toContain('[GUIDANCE]');
      expect(rendered).toContain('Accept references to hypertonic / hypotonic solutions');
      expect(rendered).not.toContain('Level of Response summary');
      expect(rendered).not.toContain('### MARKING GUIDANCE:');
    });

    it('retains pure-LoR sub-parts with empty marks arrays and preserves Roman numeral order', () => {
      const entries = [
        { key: '1aix', suffix: 'aix', val: { marks: [], indicativeContent: ['ninth point'] } },
        { key: '1ai', suffix: 'ai', val: { marks: [{ mark: '1 mark', answer: 'first' }] } },
        { key: '1aiv', suffix: 'aiv', val: { marks: [], levels: [{ level: 2, minMarks: 3, maxMarks: 4, descriptors: ['Good'] }] } },
        { key: '1aii', suffix: 'aii', val: { marks: [{ mark: '1 mark', answer: 'second' }] } },
      ];

      const aggregated = aggregateSubQuestionMarkingSchemes(entries);
      const rendered = SuggestedFollowUpService.stringifyMarkingScheme(aggregated);

      const idxAi = rendered.indexOf('[Part ai]');
      const idxAii = rendered.indexOf('[Part aii]');
      const idxAiv = rendered.indexOf('[Part aiv]');
      const idxAix = rendered.indexOf('[Part aix]');

      expect(idxAi).toBeGreaterThanOrEqual(0);
      expect(idxAii).toBeGreaterThan(idxAi);
      expect(idxAiv).toBeGreaterThan(idxAii);
      expect(idxAix).toBeGreaterThan(idxAiv);
      expect(rendered).toContain('ninth point');
      expect(rendered).toContain('- Level 2 (3–4 marks): Good');
    });

    it('renders standalone top-level LoR schemes and suppresses placeholder summary marks', () => {
      const scheme = {
        marks: [
          {
            mark: 'Level of Response',
            answer: 'Level of Response summary',
            comments: 'Holistic rubric band assessment',
          },
        ],
        levels: [
          { level: 0, minMarks: 0, maxMarks: 0, descriptors: ['No credit'] },
          { level: 3, minMarks: 5, maxMarks: 6, descriptors: ['Coherent, logically structured explanation'] },
        ],
        indicativeContent: ['CFTR mutation prevents chloride ion transport'],
        guidance: [],
      };

      const rendered = SuggestedFollowUpService.stringifyMarkingScheme(scheme);
      expect(rendered).toContain('### MARK SCHEME LEVELS & DESCRIPTORS:');
      expect(rendered).toContain('- Level 0 (0 marks): No credit');
      expect(rendered).toContain('- Level 3 (5–6 marks): Coherent, logically structured explanation');
      expect(rendered).toContain('### INDICATIVE CONTENT:');
      expect(rendered).toContain('CFTR mutation prevents chloride ion transport');
      expect(rendered).not.toContain('Level of Response summary');
      expect(rendered).not.toContain('### MARKING GUIDANCE:');
    });

    it('instructs native [1] and LoR badges for non-Maths schemes in model-answer and marking-scheme prompts', () => {
      expect(modelAnswerHtmlSystemPrompt).toContain('NEVER invent Maths codes ([B1], [M1], [A1])');
      expect(modelAnswerHtmlSystemPrompt).toContain('[Level 3: 6 marks]');
      expect(markingSchemeExplanationSystemPrompt).toContain('Master Exam Tutor');
      expect(markingSchemeExplanationSystemPrompt).toContain('NEVER invent Maths codes ([M1], [A1], [B1])');
      expect(markingSchemeExplanationSystemPrompt).toContain('[5–6 marks]');
    });
  });
});
