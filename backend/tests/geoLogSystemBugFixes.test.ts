import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { getQuestionSortValue } from '../services/marking/MarkingHelpers.js';
import { ChatContextBuilder } from '../services/marking/ChatContextBuilder.js';
import { ScoreAuditor } from '../services/marking/core/ScoreAuditor.js';
import { flattenBlankPageQuestionsResponse } from '../services/marking/MarkingSchemeParserService.js';
import { DigitalPaperStructureService } from '../services/marking/DigitalPaperStructureService.js';
import { QuestionDetectionService } from '../services/marking/questionDetectionService.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import { reconcileAndValidatePaperBudgets } from '../domain/marking/QuestionBudgetResolver.js';
import { ClassificationService } from '../services/marking/ClassificationService.js';

describe('AQA 8035/1 Geo Log System Bug Fixes', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('1. Decimal sub-question numeric sorting (1.10 after 1.2 & 1.9)', () => {
    it('getQuestionSortValue orders dotted sub-questions numerically while keeping alpha/roman order intact', () => {
      const geoOrder = ['1.10', '1.2', '1.9', '1.1', '1.11', '2', '1.3'].sort(
        (a, b) => getQuestionSortValue(a) - getQuestionSortValue(b)
      );
      expect(geoOrder).toEqual(['1.1', '1.2', '1.3', '1.9', '1.10', '1.11', '2']);

      const alphaRomanOrder = ['3b', '3aii', '3', '3a', '3ai'].sort(
        (a, b) => getQuestionSortValue(a) - getQuestionSortValue(b)
      );
      expect(alphaRomanOrder).toEqual(['3', '3a', '3ai', '3aii', '3b']);

      expect(getQuestionSortValue('1.2a')).toBeLessThan(getQuestionSortValue('1.2b'));
      expect(getQuestionSortValue('1.2b')).toBeLessThan(getQuestionSortValue('1.3'));
    });

    it('ChatContextBuilder sorts numeric/dotted parts cleanly (1.1, 1.2, ..., 1.9, 1.10)', async () => {
      const ctx = await ChatContextBuilder.buildMarkingContext({
        allQuestionResults: [
          {
            questionNumber: '1',
            questionText: 'Natural hazards',
            score: { awardedMarks: 19, totalMarks: 31, scoreText: '19/31' },
            annotations: [
              { subQuestion: '1.10', text: '7/12', action: 'partial', reasoning: 'L2 + SPaG' },
              { subQuestion: '1.2', text: '0', action: 'cross', reasoning: 'Incorrect' },
              { subQuestion: '1.9', text: '+4', action: 'tick', reasoning: 'Clear link' },
              { subQuestion: '1.1', text: '+1', action: 'tick', reasoning: 'Valid definition' },
            ],
          },
        ],
        questionDetection: {},
        markingSchemesMap: new Map(),
        detectionResults: [],
        overallScore: { awardedMarks: 19, totalMarks: 31, percentage: 61, scoreText: '19/31' },
      });

      expect(ctx.questionResults[0].parts.map((p) => p.part)).toEqual(['1.1', '1.2', '1.9', '1.10']);
    });
  });

  describe('2. ChatContextBuilder truncation, excludedSubQuestions & multi-line work separation', () => {
    it('preserves long multi-figure questionText up to 4000 chars and truncates >4000 cleanly', async () => {
      const figure1To4 =
        'Study Figure 1. '.repeat(40) +
        'Study Figure 2: Beast from the East costs £1 billion per day. '.repeat(15) +
        'Study Figure 4: 1970 Bhola cyclone (350,000 deaths, 205 km/h) to 2013 Typhoon Haiyan (7,300 deaths, 310 km/h).';
      expect(figure1To4.length).toBeGreaterThan(1000);
      expect(figure1To4.length).toBeLessThan(4000);

      const ctx = await ChatContextBuilder.buildMarkingContext({
        allQuestionResults: [
          {
            questionNumber: '1',
            questionText: figure1To4,
            score: { awardedMarks: 19, totalMarks: 31, scoreText: '19/31' },
            annotations: [],
          },
        ],
        questionDetection: {},
        markingSchemesMap: new Map(),
        detectionResults: [],
        overallScore: { awardedMarks: 19, totalMarks: 31, percentage: 61, scoreText: '19/31' },
      });

      expect(ctx.questionResults[0].text).toContain('Typhoon Haiyan');
      expect(ctx.questionResults[0].text).toBe(figure1To4);

      const hugeText = ('Sentence describing a detailed figure entry. ').repeat(120);
      const ctxHuge = await ChatContextBuilder.buildMarkingContext({
        allQuestionResults: [
          {
            questionNumber: '1',
            questionText: hugeText,
            score: { awardedMarks: 1, totalMarks: 1, scoreText: '1/1' },
            annotations: [],
          },
        ],
        questionDetection: {},
        markingSchemesMap: new Map(),
        detectionResults: [],
        overallScore: { awardedMarks: 1, totalMarks: 1, percentage: 100, scoreText: '1/1' },
      });

      expect(ctxHuge.questionResults[0].text.length).toBeLessThanOrEqual(4020);
      expect(ctxHuge.questionResults[0].text.endsWith('... [truncated]')).toBe(true);
    });

    it('keeps separate short lines in Q1.6 distinct instead of concatenating them', async () => {
      const ctx = await ChatContextBuilder.buildMarkingContext({
        allQuestionResults: [
          {
            questionNumber: '1',
            questionText: 'Natural hazards',
            score: { awardedMarks: 1, totalMarks: 2, scoreText: '1/2' },
            studentWork:
              '[SUB-QUESTION 1.6]\n[ID: p5_q1_line_26] Warm temperature of seas\n[ID: p5_q1_line_27] Strong winds',
            annotations: [
              {
                subQuestion: '1.6',
                text: '+1',
                action: 'tick',
                line_id: 'p5_q1_line_26',
                reasoning: 'Correct: warm sea temperatures',
              },
              {
                subQuestion: '1.6',
                text: '0',
                action: 'cross',
                line_id: 'p5_q1_line_27',
                reasoning: 'Too vague',
              },
            ],
          },
        ],
        questionDetection: {},
        markingSchemesMap: new Map(),
        detectionResults: [],
        overallScore: { awardedMarks: 1, totalMarks: 2, percentage: 50, scoreText: '1/2' },
      });

      const marks16 = ctx.questionResults[0].parts.find((p) => p.part === '1.6')?.marks || [];
      expect(marks16).toHaveLength(2);
      expect(marks16[0].work).toBe('Warm temperature of seas');
      expect(marks16[1].work).toBe('Strong winds');
    });

    it('renders excludedSubQuestions explicitly in buildContextPrompt as excluded from denominator', async () => {
      const ctx = await ChatContextBuilder.buildMarkingContext({
        allQuestionResults: [
          {
            questionNumber: '1',
            questionText: 'Natural hazards',
            score: { awardedMarks: 19, totalMarks: 31, scoreText: '19/31' },
            annotations: [{ subQuestion: '1.1', text: '+1', action: 'tick', reasoning: 'Valid' }],
            excludedSubQuestions: [
              { subQuestion: '1.3', reason: 'Not attempted (map missing)', maxMarks: 1 },
            ],
          },
        ],
        questionDetection: {},
        markingSchemesMap: new Map(),
        detectionResults: [],
        overallScore: { awardedMarks: 19, totalMarks: 31, percentage: 61, scoreText: '19/31' },
      });

      const prompt = ChatContextBuilder.formatContextAsPrompt(ctx, '1');
      expect(prompt).toContain('Excluded from score denominator');
      expect(prompt).toContain('1.3');
      expect(prompt).toContain('Not attempted (map missing)');
    });
  });

  describe('3. ScoreAuditor SPaG guillotine & flattenBlankPageQuestionsResponse SPaG extraction', () => {
    it('does not guillotine composite LoR SPaG marks when subQuestionMaxScores stores content-only budget', () => {
      const result = ScoreAuditor.enforceStrictBudget(
        [
          { subQuestion: '1.10', action: 'partial', text: '11/12 · L3 (8/9) + SPaG 3/3' },
        ],
        {
          questionNumber: '1',
          isGeneric: true,
          subQuestionMaxScores: { '1.10': 9 },
        },
        {
          '1.10': {
            awardedLevel: 3,
            levelLabel: 'Level 3',
            awardedMarks: 8,
            maxMarks: 9,
            spag: { awardedMarks: 3, maxMarks: 3, feedback: 'Excellent SPaG.' },
          },
        }
      );

      expect(result.awardedMarks).toBe(11);
      expect(result.inferredTotalMarks).toBe(12);
    });

    it('extracts separate SPaG marks without double-counting when combined total is already provided', () => {
      const flat = flattenBlankPageQuestionsResponse([
        {
          questionNumber: '1',
          text: 'Hazards',
          subQuestions: [
            {
              part: '10',
              text: 'Evaluate responses. [9 marks] [+3 SPaG marks]',
              marks: 9,
            },
            {
              part: '11',
              text: 'Evaluate impacts. [9 marks] [+3 SPaG marks]',
              marks: 12,
            },
            {
              part: '12',
              text: 'Evaluate risk.',
              marks: 9,
              spagMarks: 3,
            },
          ],
        },
      ]);

      expect(flat.find((q) => q.questionNumber === '1.10')?.marks).toBe(12);
      expect(flat.find((q) => q.questionNumber === '1.11')?.marks).toBe(12);
      expect(flat.find((q) => q.questionNumber === '1.12')?.marks).toBe(12);
    });
  });

  describe('4. DigitalPaperStructureService multi-option checksum guard', () => {
    it('skips Helium escalation on verified multi-option paper (e.g. AQA 8035/1 100/88)', async () => {
      jest.spyOn(QuestionDetectionService.getInstance(), 'getExamPapersList').mockResolvedValue([]);
      const chatSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
        content: JSON.stringify({
          questions: [
            { questionNumber: '1', text: 'Natural hazards', marks: 30, pageIndices: [1] },
            { questionNumber: '2', text: 'Living world', marks: 25, pageIndices: [2] },
            { questionNumber: '3', text: 'Coastal landscapes', marks: 15, pageIndices: [3] },
            { questionNumber: '4', text: 'River landscapes', marks: 15, pageIndices: [4] },
            { questionNumber: '5', text: 'Glacial landscapes', marks: 15, pageIndices: [5] },
          ],
        }),
        usageTokens: 500,
      } as any);

      const pageTexts = [
        { pageIndex: 0, text: 'AQA GCSE Geography 8035/1. Answer all questions in Section A and Section B. Answer two questions in Section C. Total marks 88.' },
        { pageIndex: 1, text: 'Question 1 The challenge of natural hazards [30 marks]' },
        { pageIndex: 2, text: 'Question 2 The living world [25 marks]' },
        { pageIndex: 3, text: 'Question 3 Coastal landscapes in the UK [15 marks]' },
        { pageIndex: 4, text: 'Question 4 River landscapes in the UK [15 marks]' },
        { pageIndex: 5, text: 'Question 5 Glacial landscapes in the UK [15 marks]' },
      ];

      const res = await DigitalPaperStructureService.resolveDigitalPaperStructure({
        pageTexts,
        geometryResults: pageTexts.map((_, i) => ({
          is_cover_page: i === 0,
          has_printed_questions: i > 0,
        })),
        board: 'AQA',
        paperCode: '8035/1',
        examSeries: 'May 2019',
        coverTotalMarks: 88,
      });

      expect(chatSpy).toHaveBeenCalledTimes(1);
      expect(chatSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        [],
        'lite',
        true,
        undefined,
        'blankPageCatalog'
      );
      expect(res?.source).toBe('llm_lite');
      expect(res?.checksumMatched).toBe(true);
    });
  });

  describe('5. Sub-question recovery guard in reconcileAndValidatePaperBudgets', () => {
    it('recovers omitted in-scope Q1.8 when present in DigitalPaperStructure and page OCR', () => {
      const task: any = {
        questionNumber: '1',
        sourcePages: [6],
        mathBlocks: [
          { pageIndex: 6, text: '01 8 Suggest one way the distribution of tropical storms could change [ 1 mark ]' },
        ],
        subQuestionPageMap: { '1.7': [6] },
        classificationStudentWork: '[SUB-QUESTION 1.7]\nNo, deaths decrease',
        markingScheme: {
          questionNumber: '1',
          isGeneric: true,
          totalMarks: 2,
          parentQuestionMarks: 2,
          subQuestionNumbers: ['1.7'],
          subQuestionMaxScores: { '1.7': 2 },
          subQuestionTexts: { '1.7': 'Do you agree? Use Figure 4.' },
        },
      };

      const report = reconcileAndValidatePaperBudgets({
        markingTasks: [task],
        digitalPaperStructure: {
          source: 'llm_lite',
          questions: [
            { questionNumber: '1.7', text: 'Do you agree? Use Figure 4.', marks: 2, pageIndices: [6] },
            { questionNumber: '1.8', text: 'Suggest one way the distribution of tropical storms could change.', marks: 1, pageIndices: [6] },
            { questionNumber: '2.1', text: 'Unrelated Q2 part', marks: 2, pageIndices: [12] },
          ],
          subQuestionMaxScoresByBase: { '1': { '1.7': 2, '1.8': 1 }, '2': { '2.1': 2 } },
          questionTotalsByBase: { '1': 3, '2': 2 },
          extractedTotalMarks: 5,
          checksumMatched: true,
        },
        isScopedMarking: true,
      });

      expect(task.markingScheme.subQuestionMaxScores['1.8']).toBe(1);
      expect(task.markingScheme.subQuestionTexts['1.8']).toContain('distribution of tropical storms');
      expect(task.markingScheme.subQuestionNumbers).toContain('1.8');
      expect(task.subQuestionPageMap['1.8']).toEqual([6]);
      expect(task.classificationStudentWork).toContain('[SUB-QUESTION 1.8]');
      expect(task.markingScheme.totalMarks).toBe(3);
      expect(report.repairedQuestions).toContain('1');
      // Never pulls in out-of-scope Q2.1
      expect(task.markingScheme.subQuestionMaxScores['2.1']).toBeUndefined();
    });
  });

  describe('6. ClassificationService attempted_only scope prunes blank questionOnly tasks', () => {
    it('skips pure questionOnly tasks and keeps questionAnswer tasks in attempted_only scope', async () => {
      const origEnv = process.env.DISABLE_SMALL_UPLOAD_MAPPER_SKIP;
      process.env.DISABLE_SMALL_UPLOAD_MAPPER_SKIP = 'true';
      const origNodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'test';

      try {
        const clsSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
          content: JSON.stringify({
            pageIndex: 0,
            category: 'questionAnswer',
            questions: [{ questionNumber: '1', text: 'Q1', studentWork: 'ans', subQuestions: [] }],
          }),
          usageTokens: 100,
        } as any);

        const images = [
          { pageIndex: 0, imageData: 'data:image/jpeg;base64,AAA', fileName: 'p0.jpg' },
          { pageIndex: 1, imageData: 'data:image/jpeg;base64,BBB', fileName: 'p1.jpg' },
        ];
        const pageMaps = [
          { pageIndex: 0, questions: ['1'], category: 'questionAnswer' as const },
          { pageIndex: 1, questions: ['2'], category: 'questionOnly' as const },
        ];

        const results = await ClassificationService.classifyMultipleImages(
          images,
          'fast' as any,
          false,
          undefined,
          pageMaps,
          false,
          { type: 'attempted_only', label: 'Attempted Questions Only' }
        );

        // Only page 0 (questionAnswer) should be sent to Vision Classification; page 1 (questionOnly) is pruned
        expect(clsSpy).toHaveBeenCalledTimes(1);
        expect(results).toHaveLength(2);
      } finally {
        process.env.DISABLE_SMALL_UPLOAD_MAPPER_SKIP = origEnv;
        process.env.NODE_ENV = origNodeEnv;
      }
    });
  });
});
