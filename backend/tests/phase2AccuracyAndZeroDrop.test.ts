import { ClassificationService } from '../services/marking/ClassificationService.js';
import { MarkingTaskFactory } from '../services/marking/core/MarkingTaskFactory.js';
import { QuestionDetectionService } from '../services/marking/questionDetectionService.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import { resolveExecutionPlan } from '../config/aiModels.js';

describe('Phase 2: Accuracy & Zero-Drop', () => {
  describe('Structural JSON repair in ClassificationService', () => {
    const exactQ2CrashPayload =
      '{"pages":[{"c":"questionAnswer","qs":[{"qn":"2","sq":[{"pt":"8","t":"Complete Figure 5 bar chart [4 marks]","d":true,"dp":[28,285,44,342]},{"pt":"9","t":"Colour of light to use [1 mark]","w":[["[ticked] Blue",260,832,50,42]]}]}]}],"}';

    test('recovers exact 8464/B/1F Q2 Chunk 1 trailing glitch without dropping Q2.8 or Q2.9', () => {
      const repaired = ClassificationService.repairMalformedJson(exactQ2CrashPayload);
      expect(repaired).not.toBeNull();
      const parsed = JSON.parse(repaired!);
      const subQs = parsed.pages[0].qs[0].sq;
      expect(subQs).toHaveLength(2);
      expect(subQs[0].pt).toBe('8');
      expect(subQs[0].d).toBe(true);
      expect(subQs[1].pt).toBe('9');
      expect(subQs[1].w[0][0]).toBe('[ticked] Blue');

      // Also verify parseJsonWithSanitization integrates repair end-to-end
      const endToEnd = (ClassificationService as any).parseJsonWithSanitization(exactQ2CrashPayload);
      expect(endToEnd.pages[0].qs[0].sq).toHaveLength(2);
      expect(endToEnd.pages[0].qs[0].sq[1].w[0][0]).toBe('[ticked] Blue');
    });

    test('extracts balanced root object followed by trailing junk', () => {
      const raw = '{"pages":[{"c":"qa","qs":[{"qn":"1","w":[["42",10,20,10,5]]}]}]}trailing garbage"';
      const repaired = ClassificationService.repairMalformedJson(raw);
      expect(repaired).not.toBeNull();
      const parsed = JSON.parse(repaired!);
      expect(parsed.pages[0].qs[0].qn).toBe('1');
      expect(parsed.pages[0].qs[0].w[0][0]).toBe('42');
    });

    test('repairs genuinely truncated JSON via LIFO delimiter closing', () => {
      const truncated = '{"pages":[{"c":"qa","qs":[{"qn":"2","t":"Explain osmosis';
      const repaired = ClassificationService.repairMalformedJson(truncated);
      expect(repaired).not.toBeNull();
      const parsed = JSON.parse(repaired!);
      expect(parsed.pages[0].qs[0].qn).toBe('2');
      expect(parsed.pages[0].qs[0].t).toBe('Explain osmosis');
    });

    test('locks classification to gemini-helium (never Lite) and retries once on unparseable non-JSON', async () => {
      expect(resolveExecutionPlan('lite', 'classification').modelId).toBe('gemini-helium');

      const prevNodeEnv = process.env.NODE_ENV;
      const prevColdCache = process.env.EVAL_COLD_CACHE;
      process.env.NODE_ENV = 'production';
      process.env.EVAL_COLD_CACHE = 'true';

      const callSpy = jest
        .spyOn(ModelProvider, 'callGeminiChat')
        .mockResolvedValueOnce({
          content: 'Sorry, I cannot process this page as JSON.',
          modelName: 'gemini-helium',
          usageTokens: 100,
          inputTokens: 80,
          outputTokens: 20,
        } as any)
        .mockResolvedValueOnce({
          content: JSON.stringify({
            pages: [
              {
                c: 'questionOnly',
                qs: [
                  {
                    qn: '2',
                    t: 'Question 2',
                    sq: [{ pt: '8', t: 'Complete Figure 5 [4 marks]', d: true }],
                  },
                ],
              },
            ],
          }),
          modelName: 'gemini-helium',
          usageTokens: 300,
          inputTokens: 200,
          outputTokens: 100,
        } as any);

      try {
        const res = await ClassificationService.classifyMultipleImages(
          [{ imageData: 'data:image/jpeg;base64,AA==', pageIndex: 0 } as any],
          'fast' as any,
          false,
          undefined,
          [
            {
              pageIndex: 0,
              category: 'questionOnly',
              questions: ['2.8'],
            },
          ]
        );
        expect(callSpy).toHaveBeenCalledTimes(2);
        expect(callSpy.mock.calls[0][3]).not.toBe('lite');
        expect(callSpy.mock.calls[1][3]).not.toBe('lite');
        const allText = JSON.stringify(res);
        expect(allText).not.toContain('MANUAL_REVIEW_REQUIRED_JSON_ERROR');
        expect(allText).toContain('Complete Figure 5');
      } finally {
        callSpy.mockRestore();
        process.env.NODE_ENV = prevNodeEnv;
        if (prevColdCache === undefined) delete process.env.EVAL_COLD_CACHE;
        else process.env.EVAL_COLD_CACHE = prevColdCache;
      }
    });
  });

  describe('MarkingTaskFactory first-page preservation & digital mark recovery', () => {
    const makePage = (pageIndex: number) => ({
      pageIndex,
      imageData: `data:image/jpeg;base64,PAGE_${pageIndex}`,
      width: 1000,
      height: 1400,
    });

    test('preserves opening page of completely blank multi-page question (Q3 pages [11, 12, 13])', () => {
      const standardizedPages = [makePage(11), makePage(12), makePage(13)];
      const classificationResult = {
        questions: [
          {
            questionNumber: '3',
            text: 'Question 3',
            sourceImageIndex: 11,
            sourceImageIndices: [11, 12, 13],
            subQuestions: [
              { part: '1', text: 'Part 3.1', pageIndex: 11, studentWorkLines: [] },
              { part: '2', text: 'Part 3.2', pageIndex: 11, studentWorkLines: [] },
              { part: '3', text: 'Part 3.3', pageIndex: 11, studentWorkLines: [] },
              { part: '4', text: 'Part 3.4', pageIndex: 12, studentWorkLines: [] },
              { part: '5', text: 'Part 3.5', pageIndex: 13, studentWorkLines: [] },
            ],
          },
        ],
      };
      const allPagesOcrData = [
        { pageIndex: 11, ocrData: { mathBlocks: [] } },
        { pageIndex: 12, ocrData: { mathBlocks: [] } },
        { pageIndex: 13, ocrData: { mathBlocks: [] } },
      ];
      const markingSchemesMap = new Map<string, any>([
        ['3_scheme', { isGeneric: true, totalMarks: 0, subQuestionMaxScores: {} }],
      ]);
      const pageDims = new Map<number, { width: number; height: number }>([
        [11, { width: 1000, height: 1400 }],
        [12, { width: 1000, height: 1400 }],
        [13, { width: 1000, height: 1400 }],
      ]);

      const tasks = MarkingTaskFactory.createTasksFromClassification(
        classificationResult,
        allPagesOcrData,
        markingSchemesMap,
        pageDims,
        standardizedPages
      );
      expect(tasks).toHaveLength(1);
      expect(tasks[0].sourcePages).toEqual([11, 12, 13]);
      expect(tasks[0].images).toHaveLength(3);
    });

    test('still prunes leading pure intro cover sheet when later pages have OCR/work', () => {
      const standardizedPages = [makePage(10), makePage(11)];
      const classificationResult = {
        questions: [
          {
            questionNumber: '12',
            text: 'SECTION C Study Figures 1 and 2 before answering Question 12.',
            sourceImageIndex: 10,
            sourceImageIndices: [10, 11],
            subQuestions: [
              {
                part: 'a',
                text: 'Define PED [2 marks]',
                pageIndex: 11,
                studentWorkLines: [{ text: 'Responsiveness of demand', pageIndex: 11, position: { x: 10, y: 30, width: 40, height: 5 } }],
              },
            ],
          },
        ],
      };
      const allPagesOcrData = [
        { pageIndex: 10, ocrData: { mathBlocks: [] } },
        {
          pageIndex: 11,
          ocrData: {
            mathBlocks: [
              { text: '(a) Define PED [2 marks]', isHandwritten: false, pageIndex: 11, coordinates: { x: 10, y: 10, width: 80, height: 5 } },
            ],
          },
        },
      ];
      const markingSchemesMap = new Map<string, any>([
        ['12_scheme', { isGeneric: true, totalMarks: 0, subQuestionMaxScores: {} }],
      ]);
      const pageDims = new Map<number, { width: number; height: number }>([
        [10, { width: 1000, height: 1400 }],
        [11, { width: 1000, height: 1400 }],
      ]);

      const tasks = MarkingTaskFactory.createTasksFromClassification(
        classificationResult,
        allPagesOcrData,
        markingSchemesMap,
        pageDims,
        standardizedPages
      );
      expect(tasks).toHaveLength(1);
      expect(tasks[0].sourcePages).toEqual([11]);
      expect(tasks[0].images).toHaveLength(1);
    });

    test('recovers exact Generic-Mode sub-question marks from digital PDF text without bleeding into Q4', () => {
      const pageTextByPageIndex = new Map<number, string>([
        [
          11,
          [
            '03.1 Give one reason why cells need glucose.',
            '[1 mark]',
            '03.2 Describe the test for starch.',
            '[2 marks]',
            '03.3 Explain the result for iodine.',
            '[2 marks]',
          ].join('\n'),
        ],
        [
          12,
          [
            '03.4 State the independent variable.',
            '[1 mark]',
          ].join('\n'),
        ],
        [
          13,
          [
            '03.5 Name one control variable.',
            '[1 mark]',
            '03.6 Calculate the mean rate.',
            '[2 marks]',
            '03.7 Give one source of error.',
            '[1 mark]',
            '04.1 Explain why smoking causes cancer.',
            '[3 marks]',
          ].join('\n'),
        ],
      ]);

      const standardizedPages = [makePage(11), makePage(12), makePage(13)];
      const classificationResult = {
        questions: [
          {
            questionNumber: '3',
            text: 'Question 3',
            sourceImageIndex: 11,
            sourceImageIndices: [11, 12, 13],
            subQuestions: [
              { part: '1', text: 'Part 3.1', pageIndex: 11, studentWorkLines: [] },
              { part: '2', text: 'Part 3.2', pageIndex: 11, studentWorkLines: [] },
              { part: '3', text: 'Part 3.3', pageIndex: 11, studentWorkLines: [] },
              { part: '4', text: 'Part 3.4', pageIndex: 12, studentWorkLines: [] },
              { part: '5', text: 'Part 3.5', pageIndex: 13, studentWorkLines: [] },
              { part: '6', text: 'Part 3.6', pageIndex: 13, studentWorkLines: [] },
              { part: '7', text: 'Part 3.7', pageIndex: 13, studentWorkLines: [] },
            ],
          },
        ],
      };
      const allPagesOcrData = [
        { pageIndex: 11, ocrData: { mathBlocks: [] } },
        { pageIndex: 12, ocrData: { mathBlocks: [] } },
        { pageIndex: 13, ocrData: { mathBlocks: [] } },
      ];
      const markingSchemesMap = new Map<string, any>([
        ['3_scheme', { isGeneric: true, totalMarks: 0, subQuestionMaxScores: {} }],
      ]);
      const pageDims = new Map<number, { width: number; height: number }>([
        [11, { width: 1000, height: 1400 }],
        [12, { width: 1000, height: 1400 }],
        [13, { width: 1000, height: 1400 }],
      ]);

      const tasks = MarkingTaskFactory.createTasksFromClassification(
        classificationResult,
        allPagesOcrData,
        markingSchemesMap,
        pageDims,
        standardizedPages,
        undefined,
        undefined,
        pageTextByPageIndex
      );

      expect(tasks).toHaveLength(1);
      const scores = tasks[0].markingScheme.subQuestionMaxScores;
      expect(scores['3.1']).toBe(1);
      expect(scores['3.2']).toBe(2);
      expect(scores['3.3']).toBe(2);
      expect(scores['3.4']).toBe(1);
      expect(scores['3.5']).toBe(1);
      expect(scores['3.6']).toBe(2);
      expect(scores['3.7']).toBe(1);
      expect(scores['4.1']).toBeUndefined();
      expect(tasks[0].markingScheme.totalMarks).toBe(10);
    });

    test('extractPrintedMarksFromPageTexts parses AQA spaced (0 2 . 1) and split-line (02 / 1) headers without bleeding into Q3', () => {
      const pageTextByPageIndex = new Map<number, string>([
        [
          5,
          [
            '02',
            '1  Describe photosynthesis.',
            '[2 marks]',
            '02   .   2  Name the green pigment.',
            '[1 mark]',
            '0 2 . 3  Complete Table 1.',
            '[2 marks]',
          ].join('\n'),
        ],
        [
          6,
          [
            '0 2 . 4  Calculate the mean.',
            '[2 marks]',
            '02',
            '. 5  Explain the trend.',
            '[2 marks]',
            '0 2 . 6  Suggest one improvement.',
            '[2 marks]',
          ].join('\n'),
        ],
        [
          7,
          [
            '0 2 . 7  Give one control variable.',
            '[1 mark]',
            '0 2 . 8  Complete Figure 5 bar chart.',
            '[4 marks]',
            '0 2 . 9  Which colour of light should be used?',
            '[1 mark]',
            '0 3 . 1  Next question should not bleed in.',
            '[5 marks]',
          ].join('\n'),
        ],
      ]);

      const recovered = MarkingTaskFactory.extractPrintedMarksFromPageTexts({
        baseQNum: '2',
        pageIndices: [5, 6, 7],
        pageTextByIndex: pageTextByPageIndex,
        subLabels: ['2.1', '2.2', '2.3', '2.4', '2.5', '2.6', '2.7', '2.8', '2.9'],
      });

      expect(recovered.subScores).toEqual({
        '2.1': 2,
        '2.2': 1,
        '2.3': 2,
        '2.4': 2,
        '2.5': 2,
        '2.6': 2,
        '2.7': 1,
        '2.8': 4,
        '2.9': 1,
      });
      expect(recovered.subScores['3.1']).toBeUndefined();
      const sum = Object.values(recovered.subScores).reduce((a, b) => a + b, 0);
      expect(sum).toBe(17);
    });

    test('extractPrintedMarksFromPageTexts falls back to 1-to-1 ordered mapping or sum of brackets when headers are absent', () => {
      const noHeaderTexts = new Map<number, string>([
        [
          5,
          [
            'First question prompt [2 marks]',
            'Second prompt [1 mark]',
            'Third prompt [2 marks]',
            'Fourth prompt [2 marks]',
            'Fifth prompt [2 marks]',
            'Sixth prompt [2 marks]',
            'Seventh prompt [1 mark]',
            'Bar chart prompt [4 marks]',
            'Colour prompt [1 mark]',
          ].join('\n'),
        ],
      ]);

      const mapped = MarkingTaskFactory.extractPrintedMarksFromPageTexts({
        baseQNum: '2',
        pageIndices: [5],
        pageTextByIndex: noHeaderTexts,
        subLabels: ['2.1', '2.2', '2.3', '2.4', '2.5', '2.6', '2.7', '2.8', '2.9'],
      });
      expect(mapped.subScores['2.8']).toBe(4);
      expect(mapped.subScores['2.9']).toBe(1);
      expect(Object.values(mapped.subScores).reduce((a, b) => a + b, 0)).toBe(17);

      const summed = MarkingTaskFactory.extractPrintedMarksFromPageTexts({
        baseQNum: '2',
        pageIndices: [5],
        pageTextByIndex: noHeaderTexts,
        subLabels: ['2.1', '2.2'],
      });
      expect(Object.keys(summed.subScores)).toHaveLength(0);
      expect(summed.parentTotal).toBe(17);
    });
  });

  describe('questionDetectionService cross-tier / cross-component hard-block', () => {
    const qds = QuestionDetectionService.getInstance() as any;

    const papers = [
      {
        id: 'paper-bio-1h',
        metadata: { exam_board: 'AQA', exam_code: '8464/B/1H', exam_series: 'June 2022', tier: 'Higher', subject: 'Combined Science: Trilogy' },
      },
      {
        id: 'paper-chem-1f',
        metadata: { exam_board: 'AQA', exam_code: '8464/C/1F', exam_series: 'June 2022', tier: 'Foundation', subject: 'Combined Science: Trilogy' },
      },
    ];

    test('blocks Higher tier (8464/B/1H) and Chemistry (8464/C/1F) when hint is 8464/B/1F', () => {
      const matched = qds.filterPapersByHint(papers, 'AQA 8464/B/1F June 2022');
      expect(matched).toEqual([]);
    });

    test('returns exact matching 8464/B/1F paper when present alongside 8464/B/1H', () => {
      const withFoundation = [
        ...papers,
        {
          id: 'paper-bio-1f',
          metadata: { exam_board: 'AQA', exam_code: '8464/B/1F', exam_series: 'June 2022', tier: 'Foundation', subject: 'Combined Science: Trilogy' },
        },
      ];
      const matched = qds.filterPapersByHint(withFoundation, 'AQA 8464/B/1F June 2022');
      expect(matched).toHaveLength(1);
      expect(matched[0].id).toBe('paper-bio-1f');
    });
  });

  describe('ClassificationService cache key incorporates pageMaps categories', () => {
    test('produces distinct cache keys when pageMaps categories change (questionOnly vs questionAnswer) for identical images', () => {
      const images = [{ imageData: 'data:image/jpeg;base64,SAME_IMAGE_BYTES', pageIndex: 10 }];
      const computeKey = (ClassificationService as any).computeImagesCacheKey.bind(ClassificationService);

      const keyBlank = computeKey(images, 'fast', false, [
        { pageIndex: 10, category: 'questionOnly', questions: [{ questionNumber: '2', subQuestions: ['8', '9'] }] },
      ]);
      const keyAttempted = computeKey(images, 'fast', false, [
        { pageIndex: 10, category: 'questionAnswer', questions: [{ questionNumber: '2', subQuestions: ['8', '9'] }] },
      ]);
      const keyBlankAgain = computeKey(images, 'fast', false, [
        { pageIndex: 10, category: 'questionOnly', questions: [{ questionNumber: '2', subQuestions: ['8', '9'] }] },
      ]);

      expect(keyBlank).not.toBe(keyAttempted);
      expect(keyBlank).toBe(keyBlankAgain);
    });
  });
});
