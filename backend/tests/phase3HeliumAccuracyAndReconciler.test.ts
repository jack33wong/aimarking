import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { ScoreAuditor } from '../services/marking/core/ScoreAuditor.js';
import { SecondPassVerifier } from '../services/marking/verification/SecondPassVerifier.js';
import { shouldUseMinimalMarkingThinking } from '../services/marking/MarkingExecutor.js';
import { MarkingInstructionService } from '../services/marking/MarkingInstructionService.js';
import { ClassificationService } from '../services/marking/ClassificationService.js';
import { rescueOrphanTopLineSpillover } from '../services/marking/PageSpilloverUtils.js';
import { SessionManagementService } from '../services/sessionManagementService.js';
import { applyPointBasedGuillotine } from '../services/marking/stages/MarkingVerificationStage.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import UsageTracker from '../utils/UsageTracker.js';

describe('Phase 3: Helium Classification & Marking Accuracy Overhaul', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('Step 1: Single Score-Reconciliation Authority & Vision-Aware SecondPassVerifier', () => {
    it('ScoreAuditor.enforceStrictBudget keeps A1 over excess M1 (A > B > M) and restores reading order', () => {
      const result = ScoreAuditor.enforceStrictBudget(
        [
          { action: 'tick', text: 'M1', subQuestion: '1', pageIndex: 0, reasoning: 'm1' },
          { action: 'tick', text: 'M1', subQuestion: '1', pageIndex: 0, reasoning: 'm2' },
          { action: 'tick', text: 'B1', subQuestion: '1', pageIndex: 0, reasoning: 'b1' },
          { action: 'tick', text: 'A1', subQuestion: '1', pageIndex: 0, reasoning: 'final answer' },
        ],
        { questionNumber: '1', totalMarks: 2, subQuestionMaxScores: { '1': 2 } }
      );

      expect(result.awardedMarks).toBe(2);
      // Selected B1 + A1, restored in original reading order [B1, A1]
      expect(result.annotations.map((a: any) => a.text)).toEqual(['B1', 'A1']);
    });

    it('applyPointBasedGuillotine preserves original reading order and returns ordinal-aware reconciledAwardedMarks', () => {
      const res = applyPointBasedGuillotine({
        annotations: [
          { action: 'tick', text: 'M1', subQuestion: 'a', pageIndex: 0 },
          { action: 'tick', text: 'M2', subQuestion: 'a', pageIndex: 0 },
          { action: 'tick', text: 'A1', subQuestion: 'a', pageIndex: 0 },
        ],
        questionNumber: '1',
        subQuestionBudgets: { '1a': 3 },
        totalBudget: 3,
        isGenericScheme: false,
        hasIncompleteBudgets: false,
      });

      expect(res.finalizedAnnotations.map((a: any) => a.text)).toEqual(['M1', 'M2', 'A1']);
      expect(res.reconciledAwardedMarks).toBe(3); // Ordinal M1=1, M2=1, A1=1
    });

    it('SecondPassVerifier attaches up to 2 pageImages with MEDIUM mediaResolution for disputed_frq', async () => {
      const chatSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
        content: JSON.stringify({
          confirmed: false,
          adjustedAwardedMarks: 6,
          adjustedLevel: null,
          adjustedLevelLabel: null,
          adjustedAoAwards: null,
          auditNote: 'Verified working on image.',
        }),
        usageTokens: 150,
      } as any);

      const res = await SecondPassVerifier.verifyIfEligible({
        questionId: '5',
        isLoRQuestion: false,
        totalMarks: 8,
        firstPassAwardedMarks: 4,
        rawAiStatedAwardedMarks: 7,
        questionText: 'Solve the differential equation.',
        studentWorkText: 'Student wrote dy/dx = 2x, integrated to y = x^2 + C, solved C = 3.',
        markingScheme: { totalMarks: 8, marks: [] },
        firstPassAnnotations: [],
        firstPassFeedback: 'Partial credit',
        pageImages: ['img1', 'img2', 'img3'],
        model: 'fast',
        tracker: new UsageTracker(),
        forceEnableInTest: true,
      });

      expect(res.adjusted).toBe(true);
      expect(res.awardedMarks).toBe(6);
      expect(chatSpy).toHaveBeenCalledTimes(1);
      const passedImages = chatSpy.mock.calls[0][2];
      const passedOpts = chatSpy.mock.calls[0][8];
      expect(passedImages).toEqual(['img1', 'img2']);
      expect(passedOpts?.defaultMediaResolution).toBe('MEDIUM');
    });
  });

  describe('Step 2: Thinking budgets, MAX_TOKENS recovery & student_text hydration', () => {
    it('shouldUseMinimalMarkingThinking returns true strictly for <=2m official-MS items', () => {
      const mk = (marks: number): any => ({
        questionNumber: '1',
        questionText: 'State the value.',
        classificationStudentWork: '42',
        markingScheme: { isGeneric: false, totalMarks: marks, subQuestionMaxScores: { '1': marks }, questionMarks: { marks: [] } },
      });
      expect(shouldUseMinimalMarkingThinking([mk(1)], 'fast')).toBe(true);
      expect(shouldUseMinimalMarkingThinking([mk(2)], 'fast')).toBe(true);
      expect(shouldUseMinimalMarkingThinking([mk(3)], 'fast')).toBe(false);
    });

    it('MarkingInstructionService.generateFromOCR hydrates student_text AFTER restorePhysicalTruth and retries MAX_TOKENS without downgrading thinking tier', async () => {
      const chatSpy = jest.spyOn(ModelProvider, 'callGeminiChat')
        .mockResolvedValueOnce({
          content: JSON.stringify({
            qn: '4',
            s: [1, 2],
            an: [{ a: 'tick', t: 'M1', l: 'p0_q4_line_1', o: 'p0_ocr_7', q: '4', r: 'Good start', p: 0 }],
            fb: 'Partial',
          }),
          finishReason: 'MAX_TOKENS',
          usageTokens: 200,
        } as any)
        .mockResolvedValueOnce({
          content: JSON.stringify({
            qn: '4',
            s: [2, 2],
            an: [
              { a: 'tick', t: 'M1', l: 'p0_q4_line_1', o: 'p0_ocr_7', q: '4', r: 'Method', p: 0 },
              { a: 'tick', t: 'A1', l: 'p0_q4_line_2', o: 'p0_ocr_8', q: '4', r: 'Answer', p: 0 },
            ],
            fb: 'Full marks',
          }),
          finishReason: 'STOP',
          usageTokens: 250,
        } as any);

      const res: any = await MarkingInstructionService.generateFromOCR(
        'thinking' as any,
        'x = 2\ny = 4',
        {
          questionNumber: '4',
          totalMarks: 2,
          isGeneric: false,
          marks: [{ mark: 'M1', value: 1, answer: 'x=2' }, { mark: 'A1', value: 1, answer: 'y=4' }],
        } as any,
        undefined,
        'Find x and y.',
        [
          { id: 'p5_ocr_7', globalBlockId: 'p5_ocr_7', text: 'x = 2', pageIndex: 5, coordinates: { x: 10, y: 20, width: 20, height: 10 } } as any,
          { id: 'p5_ocr_8', globalBlockId: 'p5_ocr_8', text: 'y = 4', pageIndex: 5, coordinates: { x: 10, y: 35, width: 20, height: 10 } } as any,
        ],
        'x = 2\ny = 4',
        '4',
        undefined,
        undefined,
        'data:image/png;base64,iVBORw0KGgo=',
        ['data:image/png;base64,iVBORw0KGgo='],
        undefined,
        [5],
        undefined,
        [5],
        new UsageTracker(),
        [
          { line_id: 'p5_q4_line_1', text: 'x = 2', pageIndex: 5 },
          { line_id: 'p5_q4_line_2', text: 'y = 4', pageIndex: 5 },
        ]
      );

      // Retried despite first response emitting 1 partial annotation, WITHOUT downgrading `thinking` tier to LOW!
      expect(chatSpy).toHaveBeenCalledTimes(2);
      const retryThinkingOverride = chatSpy.mock.calls[1][7];
      const retryOpts = chatSpy.mock.calls[1][8];
      expect(retryThinkingOverride).toBeUndefined();
      expect(retryOpts?.maxOutputTokensOverride).toBe(32768);
      // Both marks retained and student_text hydrated after restorePhysicalTruth!
      expect(res.annotations).toHaveLength(2);
      expect(res.annotations[0].student_text).toBe('x = 2');
      expect(res.annotations[1].student_text).toBe('y = 4');
    });
  });

  describe('Step 3: Classification MAX_TOKENS chunk split & spillover ocrSource tag', () => {
    it('ClassificationService splits a 2-page chunk on MAX_TOKENS_EXCEEDED into single-page retries', async () => {
      const chatSpy = jest.spyOn(ModelProvider, 'callGeminiChat')
        .mockRejectedValueOnce(new Error('MAX_TOKENS_EXCEEDED'))
        .mockResolvedValueOnce({
          content: JSON.stringify({ pages: [{ c: 'qa', qs: [{ qn: '1', t: 'Q1 text', w: [['ans1', 10, 20, 30, 10]] }] }] }),
          usageTokens: 100,
        } as any)
        .mockResolvedValueOnce({
          content: JSON.stringify({ pages: [{ c: 'qa', qs: [{ qn: '2', t: 'Q2 text', w: [['ans2', 10, 20, 30, 10]] }] }] }),
          usageTokens: 100,
        } as any);

      const results = await ClassificationService.classifyMultipleImages(
        [
          { pageIndex: 0, imageData: 'data:image/webp;base64,AAA', originalFileName: 'p1.jpg', width: 800, height: 1000 },
          { pageIndex: 1, imageData: 'data:image/webp;base64,BBB', originalFileName: 'p2.jpg', width: 800, height: 1000 },
        ] as any,
        'fast' as any,
        false,
        new UsageTracker(),
        [
          { pageIndex: 0, category: 'questionAnswer', questions: ['1'] },
          { pageIndex: 1, category: 'questionAnswer', questions: ['1'] },
        ] as any
      );

      expect(chatSpy).toHaveBeenCalledTimes(3); // 1 failed 2-page chunk + 2 succeeded 1-page splits
      expect(results).toHaveLength(2);
      expect(results[0].result.questions[0].text).not.toContain('MANUAL_REVIEW_REQUIRED_TOO_DENSE');
      expect(results[1].result.questions[0].text).not.toContain('MANUAL_REVIEW_REQUIRED_TOO_DENSE');
    });

    it('rescueOrphanTopLineSpillover stamps ocrSource: "mathpix" on rescued lines', () => {
      const q1: any = {
        questionNumber: '1',
        sourceImageIndex: 0,
        sourceImageIndices: [0],
        studentWork: 'step 1',
        studentWorkLines: [{ id: 'p0_q1_line_1', text: 'step 1', pageIndex: 0, position: { x: 100, y: 1200, width: 300, height: 40, pageIndex: 0 } }],
      };
      const q2: any = {
        questionNumber: '2',
        sourceImageIndex: 1,
        sourceImageIndices: [1],
        text: '',
        studentWork: 'F = ma',
        studentWorkLines: [{ id: 'p1_q2_line_1', text: 'F = ma', pageIndex: 1, position: { x: 100, y: 360, width: 300, height: 40, pageIndex: 1 } }],
      };
      const classificationResult: any = { questions: [q1, q2] };
      const allPagesOcrData: any[] = [
        { pageIndex: 0, ocrData: { mathBlocks: [{ globalBlockId: 'p0_ocr_1', mathpixLatex: 'step 1', coordinates: { x: 100, y: 1200, width: 300, height: 40 } }] } },
        {
          pageIndex: 1,
          ocrData: {
            mathBlocks: [
              { globalBlockId: 'p1_ocr_0', mathpixLatex: '= 5', coordinates: { x: 180, y: 180, width: 160, height: 45 } },
              { globalBlockId: 'p1_ocr_1', mathpixLatex: '(3) [PRINTED_INSTRUCTION [Q2]]', coordinates: { x: 120, y: 310, width: 60, height: 45 } },
              { globalBlockId: 'p1_ocr_2', mathpixLatex: 'F = ma', coordinates: { x: 200, y: 320, width: 300, height: 45 } },
            ],
          },
        },
      ];

      const rescues = rescueOrphanTopLineSpillover({
        classificationResult,
        allPagesOcrData,
        pageDimensionsMap: new Map([
          [0, { width: 1700, height: 2200 }],
          [1, { width: 1700, height: 2200 }],
        ]),
      });
      expect(rescues).toHaveLength(1);
      const rescuedLine = q1.studentWorkLines[q1.studentWorkLines.length - 1];
      expect(rescuedLine.ocrSource).toBe('mathpix');
    });
  });

  describe('Step 4: Master Performance Summary honors responseLanguage', () => {
    it('bypasses hardcoded English deterministic summary and injects RESPONSE LANGUAGE directive when Chinese is requested', async () => {
      let capturedPrompt = '';
      jest.spyOn(ModelProvider, 'callText').mockImplementation(async (_sys, user) => {
        capturedPrompt = user;
        return {
          content: JSON.stringify({ headline: '满分', radar: [], mastered: [], focusNext: [], questionTopics: [] }),
          usageTokens: 50,
        } as any;
      });

      await SessionManagementService.generateMasterPerformanceSummary(
        [
          {
            questionNumber: '1',
            questionText: 'Solve 2x = 6',
            score: { awardedMarks: 2, totalMarks: 2, scoreText: '2/2' },
            annotations: [{ action: 'tick', text: 'A1', reasoning: 'Correct' }],
          },
        ] as any,
        'fast',
        new UsageTracker(),
        undefined,
        undefined,
        undefined,
        { awardedMarks: 2, totalMarks: 2 },
        undefined,
        { type: 'general', label: 'General Mark Scheme' },
        null,
        'Chinese please'
      );

      expect(capturedPrompt).toContain('RESPONSE LANGUAGE:');
      expect(capturedPrompt).toContain('Chinese');
    });
  });
});
