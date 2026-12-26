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
import { ExamCatalogRepository } from '../services/marking/catalog/ExamCatalogRepository.js';
import { UserFacingError } from '../utils/UserFacingError.js';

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
});
