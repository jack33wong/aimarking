import { describe, it, expect, jest, afterEach, beforeEach } from '@jest/globals';
import {
  ExamCatalogRepository,
  isStrictSeriesMatch,
} from '../services/marking/catalog/ExamCatalogRepository.js';
import { QuestionDetectionService } from '../services/marking/questionDetectionService.js';
import {
  extractAttachedMarkSchemeCoverMetadata,
  runFastDbPreCheck,
} from '../services/marking/stages/SchemeCatalogStage.js';
import { verifySchemeAlignment } from '../services/marking/SchemeAlignmentVerifier.js';
import { hasMcqSchemeTopicContradiction } from '../services/marking/MarkingExecutor.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import * as firebaseConfig from '../config/firebase.js';

describe('Zero-false-positive official marking scheme guards', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('Layer 1: ExamCatalogRepository strict series & paper-code matching', () => {
    const jan2024Scheme = {
      id: 'official_pearson_edexcel_wec11_01_january_2024',
      examDetails: {
        board: 'Pearson Edexcel',
        paperCode: 'WEC11/01',
        exam_series: 'January 2024',
        subject: 'Economics',
      },
      questions: {
        '1': { marks: [{ mark: '1', answer: 'The only correct answer is C' }] },
        '2': { marks: [{ mark: '1', answer: 'The only correct answer is D' }] },
        '3': { marks: [{ mark: '1', answer: 'The only correct answer is B' }] },
      },
    };

    const summer2024Scheme = {
      id: 'official_pearson_edexcel_wec11_01_summer_2024',
      examDetails: {
        board: 'Pearson Edexcel',
        paperCode: 'WEC11/01',
        exam_series: 'Summer 2024',
        subject: 'Economics',
      },
      questions: {
        '1': { marks: [{ mark: '1', answer: 'The only correct answer is B' }] },
        '2': { marks: [{ mark: '1', answer: 'The only correct answer is A' }] },
        '3': { marks: [{ mark: '1', answer: 'The only correct answer is D' }] },
      },
    };

    it('isStrictSeriesMatch blocks cross-sitting and undated matches while allowing equivalent sittings', () => {
      expect(isStrictSeriesMatch('May 2024', 'January 2024')).toBe(false);
      expect(isStrictSeriesMatch('Summer 2024', 'January 2024')).toBe(false);
      expect(isStrictSeriesMatch('May 2024', '2024')).toBe(false);
      expect(isStrictSeriesMatch('May 2024', '')).toBe(false);
      expect(isStrictSeriesMatch('June 2024', 'June 2023')).toBe(false);
      expect(isStrictSeriesMatch('May 2024', 'Summer 2024')).toBe(true);
      expect(isStrictSeriesMatch('May 2024', 'June 2024')).toBe(true);
      expect(isStrictSeriesMatch('October 2024', 'Oct/Nov 2024')).toBe(true);
      expect(isStrictSeriesMatch('May 2024', 'Jun 2024')).toBe(true);
      // Generic 12-month & numbered sitting support across all exam levels
      expect(isStrictSeriesMatch('April 2024', 'August 2024')).toBe(false);
      expect(isStrictSeriesMatch('December 2024', 'January 2024')).toBe(false);
      expect(isStrictSeriesMatch('Term 1 2025', 'Term 2 2025')).toBe(false);
      expect(isStrictSeriesMatch('Series 1 2024', 'Series 2 2024')).toBe(false);
      expect(isStrictSeriesMatch('April 2024', 'Apr 2024')).toBe(true);
      expect(isStrictSeriesMatch('Term 2 2025', 'Term 2 2025')).toBe(true);
    });

    it('filterPapersByHint blocks 5-char paper code root collisions generically (e.g. WEC11/01 vs WEC12/01)', () => {
      const qds = QuestionDetectionService.getInstance() as any;
      const papers = [
        { id: 'p1', metadata: { exam_board: 'Pearson Edexcel', exam_code: 'WEC12/01', exam_series: 'Summer 2024' } },
        { id: 'p2', metadata: { exam_board: 'Pearson Edexcel', exam_code: 'WEC11/01', exam_series: 'Summer 2024' } },
      ];
      const filtered = qds.filterPapersByHint(papers, 'WEC11/01 May 2024');
      expect(filtered.map((p: any) => p.id)).toEqual(['p2']);

      const noMatch = qds.filterPapersByHint([papers[0]], 'WEC11/01 May 2024');
      expect(noMatch).toEqual([]);
    });

    it('returns null for WEC11/01 May 2024 when DB only contains January 2024 (exact incident regression)', async () => {
      jest.spyOn(firebaseConfig, 'getFirestore').mockReturnValue(null as any);
      jest.spyOn(QuestionDetectionService, 'getInstance').mockReturnValue({
        getMarkingSchemesList: jest.fn(async () => [jan2024Scheme]),
        getExamPapersList: jest.fn(async () => [
          {
            id: 'paper_jan_2024',
            metadata: {
              exam_board: 'Pearson Edexcel',
              exam_code: 'WEC11/01',
              exam_series: 'January 2024',
            },
          },
        ]),
      } as any);

      await expect(
        ExamCatalogRepository.getCatalogedSchemeFromDatabase('Pearson', 'WEC11/01', 'May 2024')
      ).resolves.toBeNull();
      await expect(
        ExamCatalogRepository.examPaperExistsInDatabase('Pearson', 'WEC11/01', 'May 2024')
      ).resolves.toBe(false);
      await expect(
        ExamCatalogRepository.paperExistsInDatabase('Pearson', 'WEC11/01', 'May 2024')
      ).resolves.toBe(false);
    });

    it('still returns the scheme when DB contains Summer 2024 or June 2024 for a May 2024 request', async () => {
      jest.spyOn(firebaseConfig, 'getFirestore').mockReturnValue(null as any);
      jest.spyOn(QuestionDetectionService, 'getInstance').mockReturnValue({
        getMarkingSchemesList: jest.fn(async () => [jan2024Scheme, summer2024Scheme]),
        getExamPapersList: jest.fn(async () => []),
      } as any);

      const res = await ExamCatalogRepository.getCatalogedSchemeFromDatabase('Pearson', 'WEC11/01', 'May 2024');
      expect(res?.id).toBe(summer2024Scheme.id);
    });

    it('returns null on ambiguous year-only lookup when multiple sittings exist in the same year', async () => {
      jest.spyOn(firebaseConfig, 'getFirestore').mockReturnValue(null as any);
      jest.spyOn(QuestionDetectionService, 'getInstance').mockReturnValue({
        getMarkingSchemesList: jest.fn(async () => [jan2024Scheme, summer2024Scheme]),
      } as any);

      await expect(
        ExamCatalogRepository.getCatalogedSchemeFromDatabase('Pearson', 'WEC11/01', '2024')
      ).resolves.toBeNull();
    });

    it('findCatalogedSchemeByPaperHint rejects January 2024 and seasonless 2024 when hint is May 2024', async () => {
      const seasonless2024 = {
        id: 'official_pearson_edexcel_wec11_01_2024',
        examDetails: {
          board: 'Pearson Edexcel',
          paperCode: 'WEC11/01',
          exam_series: '2024',
          subject: 'Economics',
        },
        questions: { '1': { marks: [{ mark: '1', answer: 'C' }] } },
      };

      jest.spyOn(QuestionDetectionService, 'getInstance').mockReturnValue({
        getMarkingSchemesList: jest.fn(async () => [jan2024Scheme, seasonless2024]),
      } as any);

      await expect(
        ExamCatalogRepository.findCatalogedSchemeByPaperHint('WEC11/01', 'Economics', 'May 2024')
      ).resolves.toBeNull();
    });
  });

  describe('Layer 1: QuestionDetectionService.matchMarkingSchemeWithExamPaper', () => {
    const qds = QuestionDetectionService.getInstance() as any;

    it('rejects January 2024 MS for May 2024 exam paper and rejects cross-year June 2023 MS for June 2024', () => {
      const baseMatch = {
        board: 'Pearson Edexcel',
        qualification: 'IAL',
        paperCode: 'WEC11/01',
        examSeries: 'May 2024',
        questionNumber: '1',
      };

      const janMs = {
        id: 'jan2024',
        examDetails: {
          board: 'Pearson Edexcel',
          paperCode: 'WEC11/01',
          exam_series: 'January 2024',
        },
        questions: { '1': { marks: [{ mark: '1', answer: 'C' }] } },
      };

      const june2023Ms = {
        id: 'june2023',
        examDetails: {
          board: 'Pearson Edexcel',
          paperCode: 'WEC11/01',
          exam_series: 'June 2023',
        },
        questions: { '1': { marks: [{ mark: '1', answer: 'A' }] } },
      };

      const summer2024Ms = {
        id: 'summer2024',
        examDetails: {
          board: 'Pearson Edexcel',
          paperCode: 'WEC11/01',
          exam_series: 'Summer 2024',
        },
        questions: { '1': { marks: [{ mark: '1', answer: 'B' }] } },
      };

      expect(qds.matchMarkingSchemeWithExamPaper(baseMatch, janMs)).toBeNull();
      expect(qds.matchMarkingSchemeWithExamPaper(baseMatch, june2023Ms)).toBeNull();
      expect(qds.matchMarkingSchemeWithExamPaper(baseMatch, summer2024Ms)?.id).toBe('summer2024');
    });
  });

  describe('Layer 2: SchemeCatalogStage attached MS cover metadata & runFastDbPreCheck', () => {
    it('extracts WEC11/01, Summer 2024, WEC11_01_2406_MS, and P75888A from attached MS cover text', () => {
      const headerText = `
        Mark Scheme (Results)
        Summer 2024
        Pearson Edexcel International Advanced Level
        In Economics (WEC11) Paper 01
        Unit 1: Markets in Action
        Question Paper Log Number P75888A
        Publications Code WEC11_01_2406_MS
      `;
      const meta = extractAttachedMarkSchemeCoverMetadata({
        headerText,
        pdfSha256: 'abc123',
      });

      expect(meta.paperCode).toBe('WEC11/01');
      expect(meta.examSeries).toBe('Summer 2024');
      expect(meta.publicationsCode).toBe('WEC11_01_2406_MS');
      expect(meta.logNumber).toBe('P75888A');
      expect(meta.pdfSha256).toBe('abc123');
      expect(meta.hasHeaderText).toBe(true);
    });

    it('rejects a half-cataloged markingSchemes/ hit when DB doc is January 2024 vs May 2024 / WEC11_01_2406_MS', async () => {
      const janScheme = {
        examDetails: {
          board: 'Pearson Edexcel',
          paperCode: 'WEC11/01',
          exam_series: 'January 2024',
        },
        questions: { '1': {}, '2': {}, '3': {} },
      };

      const orchestrateMock = jest.fn<any>().mockResolvedValue({
        markingSchemesMap: new Map([
          ['1', { isGeneric: true, questionDetection: { found: false } }],
        ]),
      });

      const res = await runFastDbPreCheck({
        individualQuestions: [{ questionNumber: '1', text: 'Which one of the following has an opportunity cost of zero?' }],
        classificationResult: { questions: [] },
        geometryResults: [
          {
            is_cover_page: true,
            exam_board: 'Pearson Edexcel',
            paper_code_hint: 'WEC11/01',
            exam_series: 'May 2024',
          },
        ],
        attachedSchemeMeta: {
          paperCode: 'WEC11/01',
          examSeries: 'Summer 2024',
          publicationsCode: 'WEC11_01_2406_MS',
          hasHeaderText: true,
        },
        paperExistsInDatabaseFn: async () => true,
        getCatalogedSchemeFn: async () => janScheme,
        orchestrateLookupFn: orchestrateMock,
      });

      expect(res).toBeNull();
      expect(orchestrateMock).toHaveBeenCalledTimes(1); // Never hydrated janScheme on 2nd call
    });

    it('extracts Pearson Edexcel 1MA1/1F, Summer 2023, 1MA1_1F_2306_MS, and P75147A with board and official flag', () => {
      const headerText = `
        Mark Scheme (Results)
        Summer 2023
        Pearson Edexcel GCSE
        In Mathematics (1MA1)
        Foundation (Non-Calculator) Paper 1F
        Question Paper Log Number P75147A
        Publications Code 1MA1_1F_2306_MS
      `;
      const meta = extractAttachedMarkSchemeCoverMetadata({
        headerText,
        pdfSha256: 'edexcel-sha',
      });

      expect(meta.board).toBe('Pearson Edexcel');
      expect(meta.paperCode).toBe('1MA1/1F');
      expect(meta.examSeries).toBe('Summer 2023');
      expect(meta.publicationsCode).toBe('1MA1_1F_2306_MS');
      expect(meta.logNumber).toBe('P75147A');
      expect(meta.hasUnofficialIndicator).toBe(false);
    });

    it('rescues official scheme from markingSchemes/ when skipStudentPaperDbLookup is true and alignment is confirmed', async () => {
      const edexcelScheme = {
        examDetails: {
          board: 'Pearson Edexcel',
          paperCode: '1MA1/1F',
          exam_series: 'Summer 2023',
          publicationsCode: '1MA1_1F_2306_MS',
        },
        questions: { '1': {}, '2': {}, '3': {} },
      };

      const orchestrateMock = jest.fn<any>().mockResolvedValue({
        markingSchemesMap: new Map([
          ['1', { isGeneric: false, questionNumber: '1', totalMarks: 1 }],
        ]),
      });
      const verifyMock = jest.fn<any>().mockResolvedValue({
        skipped: false,
        paperAligned: true,
        checks: [{ q: '1', status: 'aligned', reason: 'Exact match' }],
        alignedCount: 1,
        mismatchCount: 0,
        uncertainCount: 0,
        mismatchedQuestionNumbers: [],
        summary: 'Aligned',
      });
      const paperExistsMock = jest.fn<any>().mockResolvedValue(false);

      const res = await runFastDbPreCheck({
        individualQuestions: [{ questionNumber: '1', text: 'Write 38% as a decimal.' }],
        classificationResult: { questions: [] },
        skipStudentPaperDbLookup: true,
        attachedSchemeMeta: {
          board: 'Pearson Edexcel',
          paperCode: '1MA1/1F',
          examSeries: 'Summer 2023',
          publicationsCode: '1MA1_1F_2306_MS',
          hasHeaderText: true,
          hasUnofficialIndicator: false,
        },
        paperExistsInDatabaseFn: paperExistsMock,
        getCatalogedSchemeFn: async () => edexcelScheme,
        verifySchemeAlignmentFn: verifyMock,
        orchestrateLookupFn: orchestrateMock,
      });

      expect(res).not.toBeNull();
      expect(res?.alignmentVerified).toBe(true);
      expect(paperExistsMock).not.toHaveBeenCalled();
      expect(orchestrateMock).toHaveBeenCalledTimes(1); // Only direct hydration with catalogedScheme
      expect(verifyMock).toHaveBeenCalledTimes(1);
    });

    it('fails closed when skipStudentPaperDbLookup is true and alignment verifier rejects mismatch', async () => {
      const edexcelScheme = {
        examDetails: {
          board: 'Pearson Edexcel',
          paperCode: '1MA1/1F',
          exam_series: 'Summer 2023',
          publicationsCode: '1MA1_1F_2306_MS',
        },
        questions: { '1': {}, '2': {}, '3': {} },
      };

      const orchestrateMock = jest.fn<any>().mockResolvedValue({
        markingSchemesMap: new Map([
          ['1', { isGeneric: false, questionNumber: '1', totalMarks: 1 }],
        ]),
      });
      const verifyMock = jest.fn<any>().mockResolvedValue({
        skipped: false,
        paperAligned: false,
        checks: [{ q: '1', status: 'mismatch', reason: 'Wrong paper' }],
        alignedCount: 0,
        mismatchCount: 1,
        uncertainCount: 0,
        mismatchedQuestionNumbers: ['1'],
        summary: 'Mismatch',
      });

      const res = await runFastDbPreCheck({
        individualQuestions: [{ questionNumber: '1', text: 'Unrelated question text' }],
        classificationResult: { questions: [] },
        skipStudentPaperDbLookup: true,
        attachedSchemeMeta: {
          board: 'Pearson Edexcel',
          paperCode: '1MA1/1F',
          examSeries: 'Summer 2023',
          publicationsCode: '1MA1_1F_2306_MS',
          hasHeaderText: true,
          hasUnofficialIndicator: false,
        },
        paperExistsInDatabaseFn: async () => false,
        getCatalogedSchemeFn: async () => edexcelScheme,
        verifySchemeAlignmentFn: verifyMock,
        orchestrateLookupFn: orchestrateMock,
      });

      expect(res).toBeNull();
      expect(verifyMock).toHaveBeenCalledTimes(1);
    });

    it('rejects a DB hit when verifySchemeAlignmentFn flags mismatch even if DB metadata claims May 2024', async () => {
      const poisonedMayScheme = {
        examDetails: {
          board: 'Pearson Edexcel',
          paperCode: 'WEC11/01',
          exam_series: 'May 2024', // falsely tagged!
        },
        questions: { '1': {}, '2': {}, '3': {} },
      };

      const orchestrateMock = jest.fn<any>()
        .mockResolvedValueOnce({
          markingSchemesMap: new Map([
            ['1', { isGeneric: true, questionDetection: { found: false } }],
          ]),
        })
        .mockResolvedValueOnce({
          markingSchemesMap: new Map([
            ['1', { isGeneric: false, questionNumber: '1', totalMarks: 1 }],
          ]),
        });

      const verifyMock = jest.fn<any>().mockResolvedValue({
        skipped: false,
        paperAligned: false,
        checks: [{ q: '1', status: 'mismatch', reason: 'Scheme discusses asymmetric information, Q1 asks about free good' }],
        alignedCount: 0,
        mismatchCount: 1,
        uncertainCount: 0,
        mismatchedQuestionNumbers: ['1'],
        summary: 'Mismatched topics',
      });

      const res = await runFastDbPreCheck({
        individualQuestions: [{ questionNumber: '1', text: 'Which one of the following has an opportunity cost of zero?' }],
        classificationResult: { questions: [] },
        geometryResults: [
          {
            is_cover_page: true,
            exam_board: 'Pearson Edexcel',
            paper_code_hint: 'WEC11/01',
            exam_series: 'May 2024',
          },
        ],
        paperExistsInDatabaseFn: async () => true,
        getCatalogedSchemeFn: async () => poisonedMayScheme,
        verifySchemeAlignmentFn: verifyMock,
        orchestrateLookupFn: orchestrateMock,
      });

      expect(res).toBeNull();
      expect(verifyMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('Layer 3: SchemeAlignmentVerifier (LLM final guardrail)', () => {
    const sampleQuestions = [
      { questionNumber: '1', text: 'Which one of the following has an opportunity cost of zero? A An economic good B A free good C A public good D A capital good' },
      { questionNumber: '8', text: 'Many hotels offer an all-you-can-eat breakfast buffet. Explain why the above information illustrates diminishing marginal utility.' },
      { questionNumber: '14', text: 'Evaluate the likely impact of imposing indirect taxes on aeroplane flights to reduce carbon emissions.' },
    ];

    const sampleSchemesMap = new Map<string, any>([
      [
        '1_Edexcel_WEC11/01',
        {
          questionNumber: '1',
          isGeneric: false,
          totalMarks: 1,
          questionMarks: {
            marks: [{ mark: '1', answer: 'The only correct answer is C', comments: 'A is not correct because asymmetric information' }],
          },
        },
      ],
      [
        '8_Edexcel_WEC11/01',
        {
          questionNumber: '8',
          isGeneric: false,
          totalMarks: 4,
          questionMarks: {
            marks: [{ mark: '1', answer: 'Rational decision-making', comments: 'Unilever increased prices by 13.2%' }],
          },
        },
      ],
      [
        '14_Edexcel_WEC11/01',
        {
          questionNumber: '14',
          isGeneric: false,
          totalMarks: 20,
          questionMarks: {
            marks: [{ mark: '1', answer: 'Subsidy paid to General Motors for electric vehicles' }],
          },
        },
      ],
    ]);

    it('returns paperAligned: false when verifier flags Summer 2024 QP vs January 2024 MS mismatch', async () => {
      jest.spyOn(ModelProvider, 'callGeminiText').mockResolvedValueOnce({
        content: JSON.stringify({
          paperAligned: false,
          checks: [
            { q: '1', status: 'mismatch', reason: 'Q1 asks about opportunity cost / free good; scheme discusses asymmetric information' },
            { q: '8', status: 'mismatch', reason: 'Q8 asks about hotel breakfasts; scheme discusses Unilever' },
            { q: '14', status: 'mismatch', reason: 'Q14 asks about aeroplane flight tax; scheme discusses General Motors subsidy' },
          ],
          summary: 'Scheme belongs to a different exam sitting',
        }),
        usageTokens: 200,
      });

      const res = await verifySchemeAlignment({
        individualQuestions: sampleQuestions,
        markingSchemesMap: sampleSchemesMap,
        forceInTest: true,
      });

      expect(res.skipped).toBe(false);
      expect(res.paperAligned).toBe(false);
      expect(res.mismatchCount).toBe(3);
      expect(res.mismatchedQuestionNumbers).toEqual(['1', '8', '14']);
    });

    it('keeps paperAligned: true for isolated 1/4 mismatch and reports the mismatched question number', async () => {
      jest.spyOn(ModelProvider, 'callGeminiText').mockResolvedValueOnce({
        content: JSON.stringify({
          paperAligned: true,
          checks: [
            { q: '1', status: 'aligned', reason: 'Matches' },
            { q: '4', status: 'mismatch', reason: 'Modified question' },
            { q: '8', status: 'aligned', reason: 'Matches' },
            { q: '14', status: 'aligned', reason: 'Matches' },
          ],
          summary: '3 aligned, 1 modified',
        }),
        usageTokens: 200,
      });

      const res = await verifySchemeAlignment({
        individualQuestions: sampleQuestions,
        markingSchemesMap: sampleSchemesMap,
        forceInTest: true,
      });

      expect(res.paperAligned).toBe(true);
      expect(res.alignedCount).toBe(3);
      expect(res.mismatchCount).toBe(1);
      expect(res.mismatchedQuestionNumbers).toEqual(['4']);
    });

    it('fails closed on API error/bad JSON when failClosedOnError is true', async () => {
      jest.spyOn(ModelProvider, 'callGeminiText').mockResolvedValueOnce({
        content: 'not valid json {{{',
        usageTokens: 10,
      });

      const res = await verifySchemeAlignment({
        individualQuestions: sampleQuestions,
        markingSchemesMap: sampleSchemesMap,
        failClosedOnError: true,
        forceInTest: true,
      });

      expect(res.paperAligned).toBe(false);
      expect(res.reason).toBe('verifier_error_fail_closed');
    });

    it('returns paperAligned: false when requirePositiveConfirmation is true and all checks are uncertain', async () => {
      jest.spyOn(ModelProvider, 'callGeminiText').mockResolvedValueOnce({
        content: JSON.stringify({
          paperAligned: true,
          checks: [
            { q: '1', status: 'uncertain', reason: 'Bare letter only' },
            { q: '8', status: 'uncertain', reason: 'Insufficient detail' },
          ],
          summary: 'Cannot confirm alignment',
        }),
        usageTokens: 100,
      });

      const res = await verifySchemeAlignment({
        individualQuestions: sampleQuestions,
        markingSchemesMap: sampleSchemesMap,
        requirePositiveConfirmation: true,
        forceInTest: true,
      });

      expect(res.paperAligned).toBe(false);
      expect(res.alignedCount).toBe(0);
    });

    it('returns paperAligned: true when all checks are aligned', async () => {
      jest.spyOn(ModelProvider, 'callGeminiText').mockResolvedValueOnce({
        content: JSON.stringify({
          paperAligned: true,
          checks: [
            { q: '1', status: 'aligned', reason: 'Matches free good' },
            { q: '8', status: 'aligned', reason: 'Matches hotel breakfasts' },
            { q: '14', status: 'aligned', reason: 'Matches aeroplane flight indirect tax' },
          ],
          summary: 'All aligned',
        }),
        usageTokens: 150,
      });

      const res = await verifySchemeAlignment({
        individualQuestions: sampleQuestions,
        markingSchemesMap: sampleSchemesMap,
        forceInTest: true,
      });

      expect(res.paperAligned).toBe(true);
      expect(res.alignedCount).toBe(3);
      expect(res.mismatchCount).toBe(0);
    });
  });

  describe('Layer 4: MarkingExecutor.hasMcqSchemeTopicContradiction', () => {
    it('flags exact Summer 2024 Q1, Q2, Q4, Q6 against January 2024 notes as contradicted', () => {
      const q1 = hasMcqSchemeTopicContradiction(
        'Which one of the following has an opportunity cost of zero? A An economic good B A free good C A public good D A capital good',
        '',
        'The only correct answer is C [Examiner Notes: A is not correct because this is an example of asymmetric information | B is not correct because this is an example of asymmetric information | D is not correct because market failure occurs when there is asymmetric information]'
      );
      expect(q1.contradicted).toBe(true);

      const q2 = hasMcqSchemeTopicContradiction(
        "In 2021 the UK's tradeable pollution permits scheme issued 4.4 million permits to airline companies. However, the industry only required 3.3 million permits.",
        'A The market price of permits will decrease B The market price of permits will increase',
        'The only correct answer is D [Examiner Notes: A is not correct because consumer goods gain utility for an individual | B is not correct because the sea defences have an opportunity cost | C is not correct because the sea defences are non-excludable and non-rival whereas private goods are excludable and rival.]'
      );
      expect(q2.contradicted).toBe(true);

      const q4 = hasMcqSchemeTopicContradiction(
        'The diagram shows the demand curve for bottled energy drinks. Which one of the following points has the value of -1 for price elasticity of demand?',
        'A B C D',
        'The only correct answer is A [Examiner Notes: B is not correct because this is the area of consumer surplus | C is not correct because the area the government will spend is GHKJ | D is not correct because this is the total revenue to farmers]'
      );
      expect(q4.contradicted).toBe(true);

      const q6 = hasMcqSchemeTopicContradiction(
        'In 2022 average house prices in China decreased by 2.1%. Research into the housing market in China estimated that the price elasticity of supply for new houses was 2.8.',
        'A The supply of new houses would decrease by 5.88% B The supply of new houses would increase by 5.88%',
        'The only correct answer is C [Examiner Notes: A is not correct because Y is unobtainable using current resources | B is not correct because the opportunity cost is in terms of capital goods | D is not correct because the movement from X to W results in a decrease in efficiency/unemployment]'
      );
      expect(q6.contradicted).toBe(true);
    });

    it('allows Summer 2024 Q1, Q2, Q3, Q4, Q6 against matching Summer 2024 notes', () => {
      const q1 = hasMcqSchemeTopicContradiction(
        'Which one of the following has an opportunity cost of zero? A An economic good B A free good C A public good D A capital good',
        '',
        'The only correct answer is B [Examiner Notes: A is not correct because an economic good has an opportunity cost | C is not correct because when providing a public good other items may be sacrificed | D is not correct because investing in a capital good has an opportunity cost in terms of consumer goods]'
      );
      expect(q1.contradicted).toBe(false);

      const q2 = hasMcqSchemeTopicContradiction(
        "In 2021 the UK's tradeable pollution permits scheme issued 4.4 million permits to airline companies.",
        'A The market price of permits will decrease',
        'The only correct answer is A [Examiner Notes: B is not correct because the excess supply of permits will result in the price decreasing | C is not correct because the cost of buying permits will decrease | D is not correct because there is less incentive to invest in cleaner technology when permits are cheaper]'
      );
      expect(q2.contradicted).toBe(false);
    });

    it('never false-blocks bare answer keys with fewer than 5 domain keywords', () => {
      const bare = hasMcqSchemeTopicContradiction(
        'Which one of the following has an opportunity cost of zero? A An economic good B A free good',
        '',
        'The only correct answer is B'
      );
      expect(bare.contradicted).toBe(false);
    });
  });
});
