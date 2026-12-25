import { describe, it, expect, jest, afterEach } from '@jest/globals';
import axios from 'axios';
import { GoogleAuth } from 'google-auth-library';
import { CatalogCompletenessValidator } from '../services/marking/catalog/CatalogCompletenessValidator.js';
import { hasSeriesConflict } from '../services/marking/questionDetectionService.js';
import {
  extractCoverPaperMetadata,
  resolveCoverPriorityPaperTotal,
} from '../services/marking/stages/IntakePreFlightStage.js';
import { ExamCatalogRepository } from '../services/marking/catalog/ExamCatalogRepository.js';
import { QuestionDetectionService } from '../services/marking/questionDetectionService.js';
import { MarkingSchemeParserService } from '../services/marking/MarkingSchemeParserService.js';
import {
  executeAutoCatalogJob,
  dispatchAutoCatalogJob,
} from '../services/marking/catalog/AutoCatalogEngine.js';
import { verifyInternalCatalogSecret } from '../routes/internalCatalogRouter.js';
import { ImageStorageService } from '../services/imageStorageService.js';
import * as firebaseConfig from '../config/firebase.js';

describe('Phase 4: AutoCatalogEngine, Cloud Tasks Worker & Auto-Catalog Bug Fixes', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.CLOUD_TASKS_CATALOG_QUEUE;
    delete process.env.CATALOG_WORKER_URL;
    delete process.env.INTERNAL_CATALOG_SECRET;
    delete process.env.DISABLE_CLOUD_TASKS_CATALOG;
  });

  describe('CatalogCompletenessValidator fixes', () => {
    it('accepts Roman + nested sub-parts (1i, 1iia, 1iib) without demanding letters a..h', () => {
      const report = CatalogCompletenessValidator.assessSchemeCompleteness({
        examDetails: {
          board: 'AQA',
          paperCode: '8461/1H',
          exam_series: 'June 2024',
          subject: 'Biology',
          paperTotalMarks: 10,
        },
        questions: {
          '1i': { marks: [{ mark: 'B1', value: 2, answer: 'a' }] },
          '1iia': { marks: [{ mark: 'B1', value: 4, answer: 'b' }] },
          '1iib': { marks: [{ mark: 'B1', value: 4, answer: 'c' }] },
        },
        subQuestionMaxScores: { '1i': 2, '1iia': 4, '1iib': 4 },
      });

      expect(report.isComplete).toBe(true);
      expect(report.reasons).toEqual([]);
    });

    it('falls back to contentMaxMarks/levels for AO-labeled LoR questions (no false zeroScoreKeys)', () => {
      const scores = CatalogCompletenessValidator.collectSchemeScores({
        questions: {
          '1': {
            marks: [{ mark: 'AO1', answer: 'Knowledge' }],
            contentMaxMarks: 12,
            spagMaxMarks: 4,
          },
          '2': {
            marks: [{ mark: 'AO2', answer: 'Analysis' }],
            levels: [{ level: 3, markRange: '10-12', descriptor: 'Strong' }],
          },
        },
      });
      expect(scores.get('1')).toBe(16);
      expect(scores.get('2')).toBe(12);
    });

    it('tolerates promoted SPaG marks above cover paperTotalMarks', () => {
      const report = CatalogCompletenessValidator.assessSchemeCompleteness(
        {
          examDetails: {
            board: 'AQA',
            paperCode: '8702/1',
            exam_series: 'June 2024',
            subject: 'English Literature',
            paperTotalMarks: 80,
          },
          questions: {
            '1': { spagMaxMarks: 4, contentMaxMarks: 30, marks: [] },
            '2': { contentMaxMarks: 50, marks: [] },
          },
          subQuestionMaxScores: { '1': 34, '2': 50 },
        },
        80
      );

      expect(report.isComplete).toBe(true);
      expect(report.warnings.some((w) => w.includes('promoted SPaG marks'))).toBe(true);
    });
  });

  describe('Series conflict, cover metadata & cover-priority total voting', () => {
    it('treats October YYYY and November YYYY as compatible autumn sittings', () => {
      expect(hasSeriesConflict('October 2024', 'November 2024')).toBe(false);
      expect(hasSeriesConflict('October 2024', 'June 2024')).toBe(true);
    });

    it('extractCoverPaperMetadata parses OxfordAQA and May/Jun 2024', () => {
      const meta = extractCoverPaperMetadata({
        geometryResults: [
          {
            is_marking_scheme: false,
            is_cover_page: true,
            evidence_text_snippet: 'OxfordAQA 9201/1 May/Jun 2024 Biology',
          } as any,
        ],
        classificationReasoning: '',
        uploadedFileNames: [],
      });
      expect(meta.detectedBoard).toBe('OxfordAQA');
      expect(meta.detectedExamSeries).toMatch(/May\/Jun 2024/i);
      expect(meta.hasCoverVerifiedMetadata).toBe(true);
    });

    it('resolveCoverPriorityPaperTotal prioritizes cover total (80) over interior section totals (40, 40)', () => {
      const total = resolveCoverPriorityPaperTotal([
        { is_marking_scheme: false, is_cover_page: true, paper_total_marks_hint: 80 },
        { is_marking_scheme: false, is_cover_page: false, paper_total_marks_hint: 40 },
        { is_marking_scheme: false, is_cover_page: false, paper_total_marks_hint: 40 },
      ]);
      expect(total).toBe(80);
    });
  });

  describe('ExamCatalogRepository canonical docId, schema & incomplete upgrade allowance', () => {
    it('saveStandaloneQuestionPaperToDatabase uses buildCatalogDocId and canonical question_text / question_part', async () => {
      let savedDocId = '';
      let savedPayload: any = null;
      const mockDb: any = {
        collection: jest.fn(() => ({
          doc: jest.fn((id: string) => ({
            get: jest.fn(async () => ({ exists: false })),
            set: jest.fn(async (data: any) => {
              savedDocId = id;
              savedPayload = data;
            }),
          })),
        })),
      };
      jest.spyOn(firebaseConfig, 'getFirestore').mockReturnValue(mockDb);

      const saved = await ExamCatalogRepository.saveStandaloneQuestionPaperToDatabase({
        board: 'Edexcel',
        paperCode: '9MA0/01',
        examSeries: 'June 2024',
        subject: 'Mathematics',
        qualification: 'A-Level',
        extractedQuestions: [
          { questionNumber: '1a', text: 'Find x', parentText: 'Algebra' },
          { questionNumber: '2', text: 'Integrate f(x)' },
          { questionNumber: '3', text: 'Prove identity' },
        ],
        questionMarksMap: new Map([
          ['1a', 3],
          ['2', 5],
          ['3', 4],
        ]),
        totalMarks: 12,
        extractedMarksSum: 12,
      });

      expect(saved).toBe(true);
      expect(savedDocId).toBe('official_paper_pearson_edexcel_9ma0_01_summer_2024');
      expect(savedPayload.questions[0].question_text).toBe('Algebra');
      expect(savedPayload.questions[0].sub_questions[0].question_part).toBe('a');
      expect(savedPayload.questions[0].sub_questions[0].question_text).toBe('Find x');
    });

    it('examPaperExistsInDatabase ignores incomplete auto-persisted docs when ignoreIncompleteAutoPersisted=true', async () => {
      const mockDb: any = {
        collection: jest.fn(() => ({
          doc: jest.fn(() => ({
            get: jest.fn(async () => ({
              exists: true,
              data: () => ({
                persistenceType: 'auto',
                hasMarkingScheme: false,
                metadata: { exam_series: 'June 2024' },
              }),
            })),
          })),
        })),
      };
      jest.spyOn(firebaseConfig, 'getFirestore').mockReturnValue(mockDb);
      jest.spyOn(QuestionDetectionService.prototype, 'getExamPapersList').mockResolvedValue([]);

      expect(
        await ExamCatalogRepository.examPaperExistsInDatabase('AQA', '8461/1H', 'June 2024')
      ).toBe(true);
      expect(
        await ExamCatalogRepository.examPaperExistsInDatabase('AQA', '8461/1H', 'June 2024', {
          ignoreIncompleteAutoPersisted: true,
        })
      ).toBe(false);
    });
  });

  describe('AutoCatalogEngine & Cloud Tasks worker route', () => {
    it('re-parses full digital MS when graded scheme had _isScopedPartialParse=true', async () => {
      const fullScheme = {
        examDetails: { board: 'AQA', paperCode: '8461/1H', exam_series: 'June 2024', subject: 'Biology' },
        questions: { '1': { marks: [] }, '2': { marks: [] }, '3': { marks: [] } },
      };
      const tryDigitalSpy = jest
        .spyOn(MarkingSchemeParserService, 'tryParseDigitalPdfScheme')
        .mockResolvedValue(fullScheme);
      const persistSpy = jest
        .spyOn(MarkingSchemeParserService, 'persistOfficialPastPaperIfComplete')
        .mockResolvedValue({ persisted: true, schemePersisted: true, paperPersisted: true });

      const result = await executeAutoCatalogJob({
        kind: 'official_ms_and_qp',
        parsedScheme: { _isScopedPartialParse: true, questions: { '1': {} } },
        fullDigitalMsPageTexts: ['Page 1 full ms', 'Page 2 full ms'],
        extractedQuestions: [],
        sourceIsDigitalPdf: true,
      });

      expect(tryDigitalSpy).toHaveBeenCalledTimes(1);
      expect(persistSpy).toHaveBeenCalledTimes(1);
      expect(persistSpy.mock.calls[0][0].parsedScheme).toEqual(fullScheme);
      expect(result.outcome).toBe('persisted');
    });

    it('persistOfficialPastPaperIfComplete allows QP backfill when msAlreadyInDb=true even if sourceIsDigitalPdf=false', async () => {
      const saveSchemeSpy = jest.spyOn(MarkingSchemeParserService, 'saveOfficialSchemeToDatabase');
      const savePaperSpy = jest
        .spyOn(MarkingSchemeParserService, 'saveOfficialExamPaperQuestionsToDatabase')
        .mockResolvedValue(undefined);
      jest.spyOn(MarkingSchemeParserService, 'examPaperExistsInDatabase').mockResolvedValue(false);

      const res = await MarkingSchemeParserService.persistOfficialPastPaperIfComplete({
        parsedScheme: {
          examDetails: {
            board: 'AQA',
            paperCode: '8464/B/1F',
            exam_series: 'June 2022',
            subject: 'Combined Science: Trilogy',
            paperTotalMarks: 30,
          },
          questions: {
            '1': { marks: [{ mark: 'B1', value: 10, answer: 'a' }] },
            '2': { marks: [{ mark: 'B1', value: 10, answer: 'b' }] },
            '3': { marks: [{ mark: 'B1', value: 10, answer: 'c' }] },
          },
          subQuestionMaxScores: { '1': 10, '2': 10, '3': 10 },
        },
        extractedQuestions: [
          { questionNumber: '1', text: 'Question one printed stem here' },
          { questionNumber: '2', text: 'Question two printed stem here' },
          { questionNumber: '3', text: 'Question three printed stem here' },
        ],
        paperStatedTotal: 30,
        sourceIsDigitalPdf: false,
        msAlreadyInDb: true,
        qpSourceIsDigitalPdf: true,
      });

      expect(saveSchemeSpy).not.toHaveBeenCalled();
      expect(savePaperSpy).toHaveBeenCalledTimes(1);
      expect(res.paperPersisted).toBe(true);
    });

    it('dispatchAutoCatalogJob enqueues Cloud Task and stages >80KB payloads to Storage', async () => {
      process.env.CLOUD_TASKS_CATALOG_QUEUE = 'projects/p/locations/europe-west2/queues/auto-catalog';
      process.env.CATALOG_WORKER_URL = 'https://aimarking.run.app';
      process.env.INTERNAL_CATALOG_SECRET = 'top-secret-token';

      jest.spyOn(GoogleAuth.prototype, 'getClient').mockResolvedValue({
        getAccessToken: async () => ({ token: 'fake-access-token' }),
      } as any);
      const uploadSpy = jest
        .spyOn(ImageStorageService, 'uploadJson')
        .mockResolvedValue('https://storage.googleapis.com/bucket/job.json');
      const postSpy = jest
        .spyOn(axios, 'post')
        .mockResolvedValue({ data: { name: 'projects/p/tasks/t1' } } as any);

      const bigText = 'x'.repeat(90_000);
      const res = await dispatchAutoCatalogJob({
        kind: 'official_ms_and_qp',
        extractedQuestions: [{ questionNumber: '1', text: bigText }],
      });

      expect(res.mode).toBe('cloud_tasks');
      expect(res.taskName).toBe('projects/p/tasks/t1');
      expect(uploadSpy).toHaveBeenCalledTimes(1);
      expect(postSpy).toHaveBeenCalledTimes(1);
      const bodyB64 = (postSpy.mock.calls[0][1] as any).task.httpRequest.body;
      const decoded = JSON.parse(Buffer.from(bodyB64, 'base64').toString('utf8'));
      expect(decoded.payloadStorageUrl).toBe('https://storage.googleapis.com/bucket/job.json');
    });

    it('verifyInternalCatalogSecret validates timing-safe header equality', () => {
      process.env.INTERNAL_CATALOG_SECRET = 'my-secret-123';
      expect(verifyInternalCatalogSecret({ header: () => 'my-secret-123' } as any)).toBe(true);
      expect(verifyInternalCatalogSecret({ header: () => 'wrong-secret' } as any)).toBe(false);
      expect(verifyInternalCatalogSecret({ header: () => 'short' } as any)).toBe(false);
      expect(verifyInternalCatalogSecret({ header: () => '' } as any)).toBe(false);
    });
  });
});
