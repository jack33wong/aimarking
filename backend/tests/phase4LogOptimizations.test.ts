import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { MarkingPromptService } from '../services/marking/MarkingPromptService.js';
import { precomputePointBasedBatches } from '../services/marking/MarkingExecutor.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import { computeSafePdfRasterDensity } from '../services/pdf/PdfProcessingService.js';

function makeMathsTask(overrides: Record<string, any> = {}): any {
  const qNum = String(overrides.questionNumber ?? '1');
  const sourcePages = overrides.sourcePages ?? [0];
  const images = overrides.images ?? sourcePages.map((p: number) => `data:image/jpeg;base64,img_${p}`);
  return {
    questionNumber: qNum,
    questionText: overrides.questionText ?? 'Work out the value of x. [3]',
    sourcePages,
    images,
    imageData: images[0],
    classificationStudentWork: overrides.classificationStudentWork ?? `[ID: p0_q${qNum}_line_1] x = 5`,
    mathBlocks: overrides.mathBlocks ?? [
      { id: `p${sourcePages[0]}_ocr_1`, pageIndex: sourcePages[0], text: 'x = 5' }
    ],
    markingScheme: overrides.markingScheme ?? {
      questionNumber: qNum,
      totalMarks: overrides.totalMarks ?? 3,
      isGeneric: false,
      subject: 'Mathematics',
      questionMarks: {
        marks: [{ mark: 'M1', answer: 'Valid method' }, { mark: 'A1', answer: '5' }],
        totalMarks: overrides.totalMarks ?? 3
      }
    },
    ...overrides
  };
}

describe('Phase 4 Log Optimizations: Subject Tie-Breakers, Bucketed Static Batching & Oversized PDF DPI Cap', () => {
  const origForceBatch = process.env.FORCE_POINT_BASED_BATCH_MARKING;

  afterEach(() => {
    jest.restoreAllMocks();
    if (origForceBatch === undefined) delete process.env.FORCE_POINT_BASED_BATCH_MARKING;
    else process.env.FORCE_POINT_BASED_BATCH_MARKING = origForceBatch;
  });

  describe('MarkingPromptService.formatMarkingSchemeForPrompt', () => {
    it('excludes Science/Biology tie-breakers on QUANTITATIVE (Maths) schemes and preserves them on SCIENCE_DATA', () => {
      const scheme = {
        questionNumber: '1',
        totalMarks: 2,
        marks: [{ mark: 'M1', answer: '2x = 10' }, { mark: 'A1', answer: 'x = 5' }]
      } as any;

      const mathsFormatted = MarkingPromptService.formatMarkingSchemeForPrompt(scheme, { subjectFamily: 'QUANTITATIVE' });
      expect(mathsFormatted).not.toContain('Mitosis vs. Meiosis');
      expect(mathsFormatted).not.toContain('chloroplast');
      expect(mathsFormatted).not.toContain('REQUIRED UNITS ON FINAL ANSWERS');

      const scienceFormatted = MarkingPromptService.formatMarkingSchemeForPrompt(scheme, { subjectFamily: 'SCIENCE_DATA' });
      expect(scienceFormatted).toContain('Mitosis vs. Meiosis');
      expect(scienceFormatted).toContain('REQUIRED UNITS ON FINAL ANSWERS');
    });

    it('omits repeated > [INSTRUCTION] header when omitOfficialInstructions is true', () => {
      const scheme = {
        questionNumber: '2',
        totalMarks: 3,
        marks: [{ mark: 'M1', answer: 'Method' }, { mark: 'A1', answer: 'Ans' }]
      } as any;

      const compact = MarkingPromptService.formatMarkingSchemeForPrompt(scheme, {
        subjectFamily: 'QUANTITATIVE',
        omitOfficialInstructions: true
      });
      expect(compact).toContain('[OFFICIAL SCHEME]');
      expect(compact).not.toContain('> [INSTRUCTION]:');
    });
  });

  describe('precomputePointBasedBatches bucketing & static system prompt', () => {
    it('buckets non-adjacent MINIMAL tasks (Q10 & Q13 separated by Q12 [DRAWING]) into 1 call with static system prompt', async () => {
      process.env.FORCE_POINT_BASED_BATCH_MARKING = 'true';

      const q10 = makeMathsTask({ questionNumber: '10', sourcePages: [9], totalMarks: 3 });
      const q12Drawing = makeMathsTask({
        questionNumber: '12',
        sourcePages: [10],
        totalMarks: 3,
        classificationStudentWork: '[ID: p0_visual_drawing_12_1] [DRAWING]'
      });
      const q13 = makeMathsTask({ questionNumber: '13', sourcePages: [11], totalMarks: 4 });

      const chatSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
        content: JSON.stringify({
          results: [
            { qn: '10', s: [3, 3], an: [{ a: 'tick', t: 'A1', l: 'p0_q10_line_1', o: 'p0_ocr_1', q: '10', r: 'Correct' }], fb: 'Good' },
            { qn: '13', s: [4, 4], an: [{ a: 'tick', t: 'A1', l: 'p0_q13_line_1', o: 'p0_ocr_1', q: '13', r: 'Correct' }], fb: 'Good' }
          ]
        }),
        finishReason: 'STOP',
        inputTokens: 3000,
        outputTokens: 200,
        usageTokens: 3200
      } as any);

      const precomp = await precomputePointBasedBatches([q10, q12Drawing, q13], 'fast');

      expect(chatSpy).toHaveBeenCalledTimes(1);
      const [sysPrompt, userPrompt, , , , , , thinkingOverride, callOpts] = chatSpy.mock.calls[0];
      const batchSuffix = sysPrompt.split('MULTI-QUESTION POINT-BASED BATCH MODE')[1] || '';
      expect(batchSuffix.length).toBeGreaterThan(0);
      expect(batchSuffix).not.toContain('Q10');
      expect(batchSuffix).not.toContain('Q13');
      expect(batchSuffix).not.toContain('2 QUESTIONS');
      expect(userPrompt).not.toContain('> [INSTRUCTION]:');
      expect(thinkingOverride).toBe('MINIMAL');
      expect((callOpts as any)?.forceThinkingLevel).toBe(true);
      expect(precomp.has('10')).toBe(true);
      expect(precomp.has('13')).toBe(true);
      expect(precomp.has('12')).toBe(false);
    });
  });

  describe('computeSafePdfRasterDensity', () => {
    it('preserves standard A4 density (260 DPI <=6p, 220 DPI 17p)', () => {
      const small = computeSafePdfRasterDensity(4, 595, 842);
      expect(small.density).toBe(260);
      expect(small.capped).toBe(false);

      const long = computeSafePdfRasterDensity(17, 595, 842);
      expect(long.density).toBe(220);
      expect(long.capped).toBe(false);
    });

    it('caps oversized iPhone-scan PDF page boxes so Ghostscript avoids 6400x11000px renders', () => {
      const oversized = computeSafePdfRasterDensity(17, 2101, 3654);
      expect(oversized.capped).toBe(true);
      expect(oversized.density).toBeLessThan(100);
      expect(oversized.density).toBeGreaterThanOrEqual(72);
    });
  });
});
