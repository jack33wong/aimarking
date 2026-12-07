import { jest } from '@jest/globals';
import { calculateOverallScore } from '../services/marking/MarkingHelpers.js';
import {
  buildUnattemptedQuestionResult,
  normalizeUnattemptedSubQuestionAnnotations
} from '../services/marking/MarkingExecutor.js';
import { MarkingSchemeParserService } from '../services/marking/MarkingSchemeParserService.js';
import { CatalogCompletenessValidator } from '../services/marking/catalog/CatalogCompletenessValidator.js';
import { ExamCatalogRepository } from '../services/marking/catalog/ExamCatalogRepository.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import { ImageUtils } from '../utils/ImageUtils.js';
import * as firebaseConfig from '../config/firebase.js';

describe('Geography BYOMS, Optional Paper Totals & Pill Placement Fixes', () => {
  it('caps full-paper optional-question denominator at authoritativePaperTotalMarks (116 -> 94) without affecting attempted-only scope', () => {
    const fullPaperResults: any[] = [
      { questionNumber: '1', score: { awardedMarks: 3, totalMarks: 4 } },
      { questionNumber: '2', score: { awardedMarks: 5, totalMarks: 8 } },
      { questionNumber: '3', score: { awardedMarks: 7, totalMarks: 7 } },
      { questionNumber: '4', score: { awardedMarks: 0, totalMarks: 8 } },
      { questionNumber: '5', score: { awardedMarks: 0, totalMarks: 7 } },
      { questionNumber: '6', score: { awardedMarks: 0, totalMarks: 12 } },
      { questionNumber: '7', score: { awardedMarks: 0, totalMarks: 8 } },
      { questionNumber: '8', score: { awardedMarks: 0, totalMarks: 18 } },
      { questionNumber: '9', score: { awardedMarks: 0, totalMarks: 18 } },
      { questionNumber: '10', score: { awardedMarks: 0, totalMarks: 8 } },
      { questionNumber: '11', score: { awardedMarks: 0, totalMarks: 18 } }
    ];

    const fullCapped = calculateOverallScore(fullPaperResults, undefined, 94);
    expect(fullCapped.overallScore).toBe(15);
    expect(fullCapped.totalPossibleScore).toBe(94);
    expect(fullCapped.overallScoreText).toBe('15/94');

    // Attempted-only scope (15/19) must NOT be altered by paperTotalMarks
    const attemptedOnly = calculateOverallScore(fullPaperResults.slice(0, 3), 'Attempted only', 94);
    expect(attemptedOnly.overallScore).toBe(15);
    expect(attemptedOnly.totalPossibleScore).toBe(19);
    expect(attemptedOnly.overallScoreText).toBe('15/19 (Attempted only)');
  });

  it('places unattempted 5ai/5aii/5aiii pills on Page 12 via normalized subQuestionPageMap instead of Page 11 Figure 5', () => {
    const task: any = {
      questionNumber: '5',
      sourcePages: [11, 12],
      subQuestionPageMap: {
        '5a': [11],
        '5a.i': [12],
        '5a.ii': [12],
        '5a.iii': [12],
        '5b': [12]
      },
      markingScheme: {
        totalMarks: 7,
        subQuestionMaxScores: {
          '5ai': 1,
          '5aii': 2,
          '5aiii': 2,
          '5b': 2
        }
      },
      pageDimensions: new Map([
        [11, { width: 1650, height: 2339 }],
        [12, { width: 1650, height: 2339 }]
      ])
    };

    // Parent zone "5" exists on Figure 5 page (11), but sub-questions are mapped to page 12
    const semanticZones = {
      '5': [{ pageIndex: 11, startY: 200, endY: 2000 }]
    };

    const result = buildUnattemptedQuestionResult(task, semanticZones, 7);
    expect(result.annotations).toHaveLength(4);
    for (const anno of result.annotations) {
      expect(anno.pageIndex).toBe(12);
    }
    // Verify distinct vertical positions (no stacking)
    const ys = result.annotations.map(a => a.bbox[1]);
    expect(new Set(ys).size).toBe(4);
  });

  it('spaces out multiple zoneless not_attempted pills on the same page in normalizeUnattemptedSubQuestionAnnotations', () => {
    const annotations = [
      { subQuestion: '8ai', pageIndex: 18, action: 'not_attempted', text: 'Not attempted', reasoning: 'Not attempted', bbox: [0, 0, 0, 0] },
      { subQuestion: '8aii', pageIndex: 18, action: 'not_attempted', text: 'Not attempted', reasoning: 'Not attempted', bbox: [0, 0, 0, 0] },
      { subQuestion: '8aiii', pageIndex: 18, action: 'not_attempted', text: 'Not attempted', reasoning: 'Not attempted', bbox: [0, 0, 0, 0] }
    ];
    const dims = new Map([[18, { width: 1650, height: 2339 }]]);

    const normalized = normalizeUnattemptedSubQuestionAnnotations(annotations, [], {}, {}, dims, 18);
    expect(normalized).toHaveLength(3);
    const ys = normalized.map(a => a.bbox[1]);
    expect(new Set(ys).size).toBe(3);
  });

  it('recovers a failed large mark scheme chunk by splitting it into two overlapping sub-batches', async () => {
    const fsSpy = jest.spyOn(firebaseConfig, 'getFirestore').mockReturnValue(null as any);
    const resizeSpy = jest.spyOn(ImageUtils, 'createLightweightCopy').mockImplementation(async (img) => img);
    const spy = jest.spyOn(ModelProvider, 'callGeminiChat').mockImplementation(async (_sys, userPrompt) => {
      if (userPrompt.includes('(batch 2 of 3)')) {
        throw new Error('Gemini API error: No content in response (finishReason=RECITATION)');
      }
      if (userPrompt.includes('part A') && !userPrompt.includes('paraphrase')) {
        // Simulate Part A hitting RECITATION on attempt 1 and succeeding on paraphrased retry
        throw new Error('Gemini API error: No content in response (finishReason=RECITATION)');
      }
      if (userPrompt.includes('part A')) {
        return {
          content: JSON.stringify({
            documentCompleteness: { isComplete: true },
            examDetails: { board: 'Pearson Edexcel', paperCode: '1GB0/02', series: 'Summer 2019', subject: 'Geography' },
            questions: { '3': { marks: 18, answer: 'Q3 scheme' } }
          })
        } as any;
      }
      if (userPrompt.includes('part B')) {
        return {
          content: JSON.stringify({
            documentCompleteness: { isComplete: true },
            examDetails: { board: 'Pearson Edexcel', paperCode: '1GB0/02', series: 'Summer 2019', subject: 'Geography' },
            questions: { '4': { marks: 18, answer: 'Q4 scheme' } }
          })
        } as any;
      }
      if (userPrompt.includes('(batch 1 of 3)')) {
        return {
          content: JSON.stringify({
            documentCompleteness: { isComplete: true },
            examDetails: { board: 'Pearson Edexcel', paperCode: '1GB0/02', series: 'Summer 2019', subject: 'Geography' },
            questions: { '1': { marks: 4, answer: 'Q1 scheme' }, '2': { marks: 8, answer: 'Q2 scheme' } }
          })
        } as any;
      }
      return {
        content: JSON.stringify({
          documentCompleteness: { isComplete: true },
          examDetails: { board: 'Pearson Edexcel', paperCode: '1GB0/02', series: 'Summer 2019', subject: 'Geography' },
          questions: { '5': { marks: 18, answer: 'Q5 scheme' } }
        })
      } as any;
    });

    try {
      // 28 dummy pages -> 3 batches (12, 12, 6); batch 2 fails and recovers via 2-way split
      const dummyImages = Array.from({ length: 28 }, (_, i) => `data:image/jpeg;base64,page_${i}_${Date.now()}`);
      const parsed = await MarkingSchemeParserService.parseImagesToObject(dummyImages);
      expect(parsed).not.toBeNull();
      expect(parsed.questions['1']).toBeDefined();
      expect(parsed.questions['3']).toBeDefined();
      expect(parsed.questions['4']).toBeDefined();
      expect(parsed.questions['5']).toBeDefined();
      expect(parsed.documentCompleteness?.isComplete).toBe(true);
    } finally {
      spy.mockRestore();
      resizeSpy.mockRestore();
      fsSpy.mockRestore();
    }
  });
});

describe('Auto-Catalog V2: Standalone Official Question Paper Persistence (No Mark Scheme)', () => {
  it('verifies compulsory paper by exact leaf mark sum without double-counting parent totals', () => {
    const questions = [
      { questionNumber: '1', text: 'Answer both parts. (Total for Question 1 = 5 marks)' },
      { questionNumber: '1a', text: 'Calculate 2 + 3. (2)' },
      { questionNumber: '1b', text: 'Solve 3x = 9. [3 marks]' },
      { questionNumber: '2', text: 'Factorise x^2 - 9. (4)' },
      { questionNumber: '3', text: 'Prove that the sum of two odd numbers is even. (6)' }
    ];

    const report = CatalogCompletenessValidator.assessStandaloneQuestionPaperCompleteness({
      extractedQuestions: questions,
      paperStatedTotal: 15,
      subject: 'Mathematics',
      paperCode: '1MA1/1H'
    });

    expect(report.isComplete).toBe(true);
    expect(report.extractedTotalMarks).toBe(15);
    expect(report.baseQuestionCount).toBe(3);
  });

  it('verifies multi-option paper when all Q1..Qn have text+marks and sum exceeds front-page total', () => {
    const questions = [
      { questionNumber: '1', text: 'Physical landscape question (10)' },
      { questionNumber: '2', text: 'Human landscape question (20)' },
      { questionNumber: '3', text: 'Fieldwork Option A (18)' },
      { questionNumber: '4', text: 'Fieldwork Option B (18)' }
    ];

    const report = CatalogCompletenessValidator.assessStandaloneQuestionPaperCompleteness({
      extractedQuestions: questions,
      paperStatedTotal: 48,
      subject: 'Geography',
      paperCode: '1GB0/02'
    });

    expect(report.isComplete).toBe(true);
    expect(report.extractedTotalMarks).toBe(66);
    expect(report.warnings.length).toBeGreaterThan(0);
  });

  it('verifies 4ET1/01 (English Literature) and 4EA1/01 (English Language) optional-choice papers by counting 1 question per optional group', () => {
    // 4ET1/01: Q1=20, Q2-Q3=30 each (EITHER/OR), Q4-Q17=40 each (EITHER/OR) -> 1 per group = 20 + 30 + 40 = 90
    const litQuestions = [
      { questionNumber: '1', text: 'Explore how the writer presents the stranger. (Total for Question 1 = 20 marks)' },
      { questionNumber: '2', text: 'EITHER\nCompare sympathy in Half-past Two and Poem at Thirty-Nine. (Total for Question 2 = 30 marks)' },
      { questionNumber: '3', text: 'OR\nCompare unhappy memories in My Last Duchess. (Total for Question 3 = 30 marks)' },
      ...Array.from({ length: 14 }, (_, i) => ({
        questionNumber: String(i + 4),
        text: `${i % 2 === 0 ? 'EITHER' : 'OR'}\nModern prose essay question ${i + 4}. (Total for Question ${i + 4} = 40 marks)`
      }))
    ];

    const litReport = CatalogCompletenessValidator.assessStandaloneQuestionPaperCompleteness({
      extractedQuestions: litQuestions,
      paperStatedTotal: 90,
      subject: 'English Literature',
      paperCode: '4ET1/01'
    });
    expect(litReport.isComplete).toBe(true);
    expect(litReport.warnings[0]).toContain('1 question counted per optional group = 90/90');

    // 4ET1/01 with Q2, Q3, Q9 missing printed marks (raw sum = 540, front-page = 90)
    const litPartialMarks = litQuestions.map((q) =>
      ['2', '3', '9'].includes(q.questionNumber)
        ? { questionNumber: q.questionNumber, text: q.text.replace(/\(Total for Question \d+ = \d+ marks\)/, '').trim() }
        : q
    );
    const litPartialReport = CatalogCompletenessValidator.assessStandaloneQuestionPaperCompleteness({
      extractedQuestions: litPartialMarks,
      paperStatedTotal: 90,
      subject: 'English Literature',
      paperCode: '4ET1/01'
    });
    expect(litPartialReport.isComplete).toBe(true);
    expect(litPartialReport.extractedTotalMarks).toBe(540);

    // 4EA1/01 (English Language A): Q1-Q5 = 45 marks, Q6-Q7 = 45 marks each (EITHER/OR) -> 1 per group = 90
    const langQuestions = [
      { questionNumber: '1', text: 'Select two words (Total for Question 1 = 2 marks)' },
      { questionNumber: '2', text: 'In your own words (Total for Question 2 = 4 marks)' },
      { questionNumber: '3', text: 'Describe what happens (Total for Question 3 = 5 marks)' },
      { questionNumber: '4', text: 'How does the writer use language (Total for Question 4 = 12 marks)' },
      { questionNumber: '5', text: 'Compare how the writers present (Total for Question 5 = 22 marks)' },
      { questionNumber: '6', text: 'EITHER\nWrite a guide for students (Total for Question 6 = 45 marks)' },
      { questionNumber: '7', text: 'OR\nWrite a letter to the newspaper editor (Total for Question 7 = 45 marks)' }
    ];
    const langReport = CatalogCompletenessValidator.assessStandaloneQuestionPaperCompleteness({
      extractedQuestions: langQuestions,
      paperStatedTotal: 90,
      subject: 'English Language',
      paperCode: '4EA1/01'
    });
    expect(langReport.isComplete).toBe(true);
    expect(langReport.warnings[0]).toContain('1 question counted per optional group = 90/90');
  });

  it('extracts unattempted blank pages and persists standalone QP when complete, and skips with 0 LLM calls if already in DB', async () => {
    const existsSpy = jest.spyOn(MarkingSchemeParserService, 'examPaperExistsInDatabase').mockResolvedValue(false);
    const saveSpy = jest.spyOn(ExamCatalogRepository, 'saveStandaloneQuestionPaperToDatabase').mockResolvedValue(true);
    const resizeSpy = jest.spyOn(ImageUtils, 'createLightweightCopy').mockImplementation(async (img) => img);
    const llmSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
      content: JSON.stringify({
        questions: [
          { questionNumber: '2', text: 'Explain coastal erosion.', marks: 6, subQuestions: [] },
          {
            questionNumber: '3',
            text: 'River processes.',
            marks: null,
            subQuestions: [
              { part: 'a', text: 'Name landform.', marks: 2 },
              { part: 'b', text: 'Explain formation.', marks: 4 }
            ]
          }
        ]
      })
    } as any);

    try {
      const res = await MarkingSchemeParserService.persistStandaloneQuestionPaperIfComplete({
        board: 'Edexcel',
        paperCode: '1GB0/02',
        examSeries: 'June 2019',
        subject: 'Geography',
        hasCoverVerifiedMetadata: true,
        paperStatedTotal: 16,
        extractedQuestions: [{ questionNumber: '1', text: 'Explain glaciation. (4)' }],
        blankMappedPages: [
          { pageIndex: 2, questionNumbers: ['2', '3a', '3b'], imageData: 'data:image/jpeg;base64,blank_p2' }
        ]
      });

      expect(res.persisted).toBe(true);
      expect(llmSpy).toHaveBeenCalledTimes(1);
      expect(saveSpy).toHaveBeenCalledTimes(1);

      // Now simulate paper already in DB -> MUST make 0 LLM calls
      existsSpy.mockResolvedValueOnce(true);
      llmSpy.mockClear();
      saveSpy.mockClear();

      const resExisting = await MarkingSchemeParserService.persistStandaloneQuestionPaperIfComplete({
        board: 'Edexcel',
        paperCode: '1GB0/02',
        examSeries: 'June 2019',
        subject: 'Geography',
        hasCoverVerifiedMetadata: true,
        paperStatedTotal: 16,
        extractedQuestions: [{ questionNumber: '1', text: 'Explain glaciation. (4)' }],
        blankMappedPages: [
          { pageIndex: 2, questionNumbers: ['2', '3a', '3b'], imageData: 'data:image/jpeg;base64,blank_p2' }
        ]
      });

      expect(resExisting.persisted).toBe(false);
      expect(llmSpy).toHaveBeenCalledTimes(0);
      expect(saveSpy).toHaveBeenCalledTimes(0);
    } finally {
      existsSpy.mockRestore();
      saveSpy.mockRestore();
      resizeSpy.mockRestore();
      llmSpy.mockRestore();
    }
  });

  it('enriches diagram-referencing Maths questions with self-contained [Diagram: ...] tags and skips non-Maths papers with 0 LLM calls', async () => {
    const resizeSpy = jest.spyOn(ImageUtils, 'createLightweightCopy').mockImplementation(async (img) => img);
    const llmSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
      content: JSON.stringify({
        diagrams: [
          {
            questionNumber: '2',
            description:
              '[Diagram: A Cartesian coordinate grid showing the graph of y = 2x^2 + 3x - 9. The x-axis ranges from -3 to 3, and the y-axis ranges from -10 to 11. The parabola opens upwards, crossing the y-axis at (0, -9).]'
          }
        ]
      })
    } as any);

    try {
      const mathQuestions = [
        { questionNumber: '1', text: 'Solve 3x + 5 = 20. (2)' },
        { questionNumber: '2', text: 'The diagram shows the graph of y = 2x^2 + 3x - 9. Find the roots. (3)' },
        { questionNumber: '3', text: 'The triangle ABC is shown. [Diagram: Right-angled triangle ABC with AB = 6cm, BC = 8cm, angle B = 90 degrees.] Find AC. (3)' }
      ];
      const attemptedPages = [
        { pageIndex: 1, questionNumbers: ['1'], imageData: 'data:image/jpeg;base64,p1' },
        { pageIndex: 2, questionNumbers: ['2'], imageData: 'data:image/jpeg;base64,p2' },
        { pageIndex: 3, questionNumbers: ['3'], imageData: 'data:image/jpeg;base64,p3' }
      ];

      // Non-Maths paper -> 0 LLM calls
      const geoOut = await MarkingSchemeParserService.enrichMathDiagramDescriptionsForCatalog({
        subject: 'Geography',
        paperCode: '1GB0/02',
        extractedQuestions: mathQuestions,
        attemptedQuestionPages: attemptedPages
      });
      expect(llmSpy).toHaveBeenCalledTimes(0);
      expect(geoOut[1].text).not.toContain('[Diagram:');

      // Maths paper -> only inspects Page 2 (Q2 needs diagram; Q1 has no visual cue; Q3 already has [Diagram: ...])
      const mathOut = await MarkingSchemeParserService.enrichMathDiagramDescriptionsForCatalog({
        subject: 'Mathematics',
        paperCode: '1MA1/1H',
        extractedQuestions: mathQuestions,
        attemptedQuestionPages: attemptedPages
      });
      expect(llmSpy).toHaveBeenCalledTimes(1);
      expect(mathOut[0].text).not.toContain('[Diagram:');
      expect(mathOut[1].text).toContain('[Diagram: A Cartesian coordinate grid showing the graph of y = 2x^2 + 3x - 9.');
      expect(mathOut[2].text).toContain('[Diagram: Right-angled triangle ABC');
    } finally {
      resizeSpy.mockRestore();
      llmSpy.mockRestore();
    }
  });
});
