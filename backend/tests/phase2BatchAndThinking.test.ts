import { describe, it, expect, jest, afterEach } from '@jest/globals';
import {
  isEligiblePointBasedBatchTask,
  shouldUseMinimalMarkingThinking,
  precomputePointBasedBatches
} from '../services/marking/MarkingExecutor.js';
import { ModelProvider } from '../utils/ModelProvider.js';

function makeTask(overrides: Record<string, any> = {}): any {
  const qNum = String(overrides.questionNumber ?? '1');
  const sourcePages = overrides.sourcePages ?? [0];
  const images = overrides.images ?? sourcePages.map((p: number) => `data:image/jpeg;base64,img_${p}`);
  return {
    questionNumber: qNum,
    questionText: overrides.questionText ?? 'Define osmosis. [2]',
    sourcePages,
    images,
    imageData: images[0],
    classificationStudentWork: overrides.classificationStudentWork ?? `[ID: p0_q${qNum}_line_1] Movement of water from high to low water potential`,
    mathBlocks: overrides.mathBlocks ?? [
      { id: `p${sourcePages[0]}_ocr_1`, pageIndex: sourcePages[0], text: 'Movement of water from high to low water potential' }
    ],
    markingScheme: overrides.markingScheme ?? {
      questionNumber: qNum,
      totalMarks: overrides.totalMarks ?? 2,
      isGeneric: overrides.isGeneric ?? false,
      subject: overrides.subject ?? 'Biology',
      questionMarks: {
        marks: [{ mark: 'B1', answer: 'Net movement of water' }],
        totalMarks: overrides.totalMarks ?? 2
      }
    },
    ...overrides
  };
}

describe('Phase 2 Cost Refactor: Multi-Page Point Batching & Adaptive MINIMAL Thinking', () => {
  const origForceBatch = process.env.FORCE_POINT_BASED_BATCH_MARKING;

  afterEach(() => {
    jest.restoreAllMocks();
    if (origForceBatch === undefined) delete process.env.FORCE_POINT_BASED_BATCH_MARKING;
    else process.env.FORCE_POINT_BASED_BATCH_MARKING = origForceBatch;
  });

  describe('isEligiblePointBasedBatchTask (multi-page & 7-14 mark support)', () => {
    it('accepts 2-page 10-mark Biology/CompSci point-based questions while rejecting >14m or LoR essays', () => {
      const bioQ1 = makeTask({
        questionNumber: '1',
        sourcePages: [0, 1],
        totalMarks: 7,
        isGeneric: true
      });
      const csQ10 = makeTask({
        questionNumber: '10',
        sourcePages: [5, 6],
        totalMarks: 10,
        subject: 'Computer Science',
        isGeneric: true
      });
      const essay20m = makeTask({
        questionNumber: '13',
        sourcePages: [10, 11],
        totalMarks: 20,
        markingScheme: {
          questionNumber: '13',
          totalMarks: 20,
          levels: [{ level: 4, markRange: '16-20', descriptor: 'Sustained evaluation' }]
        }
      });
      const tooManyPages = makeTask({
        questionNumber: '14',
        sourcePages: [0, 1, 2, 3],
        totalMarks: 10
      });

      expect(isEligiblePointBasedBatchTask(bioQ1)).toBe(true);
      expect(isEligiblePointBasedBatchTask(csQ10)).toBe(true);
      expect(isEligiblePointBasedBatchTask(essay20m)).toBe(false);
      expect(isEligiblePointBasedBatchTask(tooManyPages)).toBe(false);
    });
  });

  describe('shouldUseMinimalMarkingThinking', () => {
    it('returns true for official-MS <= 2m short answers on fast / gemini-helium', () => {
      const q1 = makeTask({ questionNumber: '1', totalMarks: 2, isGeneric: false });
      const q2 = makeTask({ questionNumber: '2', totalMarks: 1, isGeneric: false });

      expect(shouldUseMinimalMarkingThinking([q1, q2], 'fast')).toBe(true);
      expect(shouldUseMinimalMarkingThinking([q1], 'gemini-helium' as any)).toBe(true);
    });

    it('returns false for generic no-MS, >=3m, proof/show-that, drawing, English, or pro/thinking tiers', () => {
      const official2m = makeTask({ questionNumber: '1', totalMarks: 2, isGeneric: false });
      const generic2m = makeTask({ questionNumber: '2', totalMarks: 2, isGeneric: true });
      const official3m = makeTask({ questionNumber: '3', totalMarks: 3, isGeneric: false });
      const official7m = makeTask({ questionNumber: '4', totalMarks: 7, isGeneric: false });
      const proof2m = makeTask({ questionNumber: '5', totalMarks: 2, isGeneric: false, questionText: 'Show that x^2 - 4x + 3 = 0. [2]' });
      const drawing2m = makeTask({ questionNumber: '6', totalMarks: 2, isGeneric: false, classificationStudentWork: '[ID: p0_visual_drawing_6_1] [DRAWING]' });
      const english2m = makeTask({ questionNumber: '7', totalMarks: 2, isGeneric: false, subject: 'English Language' });

      expect(shouldUseMinimalMarkingThinking([generic2m], 'fast')).toBe(false);
      expect(shouldUseMinimalMarkingThinking([official3m], 'fast')).toBe(false);
      expect(shouldUseMinimalMarkingThinking([official7m], 'fast')).toBe(false);
      expect(shouldUseMinimalMarkingThinking([proof2m], 'fast')).toBe(false);
      expect(shouldUseMinimalMarkingThinking([drawing2m], 'fast')).toBe(false);
      expect(shouldUseMinimalMarkingThinking([english2m], 'fast')).toBe(false);
      expect(shouldUseMinimalMarkingThinking([official2m], 'pro')).toBe(false);
      expect(shouldUseMinimalMarkingThinking([official2m], 'thinking')).toBe(false);
    });
  });

  describe('precomputePointBasedBatches (multi-page packing + adaptive MINIMAL thinking)', () => {
    it('packs two 2-page 10-mark generic questions into 1 batched call with explicit p0/p1 image mapping and LOW thinking', async () => {
      process.env.FORCE_POINT_BASED_BATCH_MARKING = 'true';

      const q1 = makeTask({ questionNumber: '1', sourcePages: [0, 1], totalMarks: 10, isGeneric: true });
      const q2 = makeTask({ questionNumber: '2', sourcePages: [2, 3], totalMarks: 10, isGeneric: true });

      const chatSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
        content: JSON.stringify({
          results: [
            { qn: '1', s: [8, 10], an: [{ a: 'tick', t: '+1', l: 'p0_q1_line_1', o: 'p0_ocr_1', q: '1a', r: 'Correct' }], fb: 'Good' },
            { qn: '2', s: [9, 10], an: [{ a: 'tick', t: '+1', l: 'p0_q2_line_1', o: 'p0_ocr_1', q: '2a', r: 'Correct' }], fb: 'Good' }
          ]
        }),
        finishReason: 'STOP',
        inputTokens: 4000,
        outputTokens: 300,
        usageTokens: 4300
      } as any);

      const precomp = await precomputePointBasedBatches([q1, q2], 'fast');

      expect(chatSpy).toHaveBeenCalledTimes(1);
      const [, userPrompt, batchImages, , , , , thinkingOverride, callOpts] = chatSpy.mock.calls[0];
      expect(batchImages).toHaveLength(4);
      expect(userPrompt).toContain('p0 -> Attached Image 1, p1 -> Attached Image 2');
      expect(userPrompt).toContain('p0 -> Attached Image 3, p1 -> Attached Image 4');
      expect(thinkingOverride).not.toBe('MINIMAL');
      expect((callOpts as any)?.forceThinkingLevel).toBeUndefined();
      expect(precomp.has('1')).toBe(true);
      expect(precomp.has('2')).toBe(true);
    });

    it('forces thinking=MINIMAL when batching trivial official-MS <= 2m questions on fast tier', async () => {
      process.env.FORCE_POINT_BASED_BATCH_MARKING = 'true';

      const q1 = makeTask({ questionNumber: '1', sourcePages: [0], totalMarks: 2, isGeneric: false });
      const q2 = makeTask({ questionNumber: '2', sourcePages: [1], totalMarks: 2, isGeneric: false });

      const chatSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
        content: JSON.stringify({
          results: [
            { qn: '1', s: [2, 2], an: [{ a: 'tick', t: '+1', l: 'p0_q1_line_1', o: 'p0_ocr_1', q: '1', r: 'Correct' }], fb: 'Good' },
            { qn: '2', s: [3, 3], an: [{ a: 'tick', t: '+1', l: 'p0_q2_line_1', o: 'p0_ocr_1', q: '2', r: 'Correct' }], fb: 'Good' }
          ]
        }),
        finishReason: 'STOP',
        inputTokens: 2500,
        outputTokens: 200,
        usageTokens: 2700
      } as any);

      const precomp = await precomputePointBasedBatches([q1, q2], 'fast');

      expect(chatSpy).toHaveBeenCalledTimes(1);
      const [, , , , , , , thinkingOverride, callOpts] = chatSpy.mock.calls[0];
      expect(thinkingOverride).toBe('MINIMAL');
      expect((callOpts as any)?.forceThinkingLevel).toBe(true);
      expect(precomp.has('1')).toBe(true);
      expect(precomp.has('2')).toBe(true);
    });
  });
});
