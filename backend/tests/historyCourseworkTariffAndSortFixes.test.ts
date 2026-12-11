import { jest } from '@jest/globals';
import { MarkingPromptService } from '../services/marking/MarkingPromptService.js';
import { SecondPassVerifier } from '../services/marking/verification/SecondPassVerifier.js';
import { AnnotationCollisionService } from '../services/marking/AnnotationCollisionService.js';
import { ModelProvider } from '../utils/ModelProvider.js';

describe('Generic LoR tariff, ceiling anti-inflation verifier, and multi-page annotation sorting', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('includes document context & IGCSE History 40-mark AO1+AO2 calibration without the 20-mark Poetry anchor bias', () => {
    const prompt = MarkingPromptService.formatMarkingSchemeForPrompt(
      {
        questionNumber: '1',
        marks: [],
        totalMarks: 0,
        isGeneric: true,
      } as any,
      {
        subjectFamily: 'HUMANITIES_ESSAY',
        subjectName: 'History',
        paperTitle: 'Ema Vieira 2027 IGCSE History Coursework (1).pdf',
      }
    );

    expect(prompt).toContain('[DOCUMENT CONTEXT]: History | Ema Vieira 2027 IGCSE History Coursework (1).pdf');
    expect(prompt).toContain('Cambridge IGCSE History (0470) Coursework = **40 marks**');
    expect(prompt).toContain('AO1 (knowledge) + AO2 (argument/significance) ONLY');
    expect(prompt).toContain('STRICT ANTI-INFLATION & CEILING DISCIPLINE');
    expect(prompt).not.toContain('Edexcel IGCSE Unseen Poetry = 20 marks');
    expect(prompt).not.toContain('"4/20 · L1"');
  });

  it('triggers MEDIUM thinking and CEILING-SCORE AUDIT in SecondPassVerifier for >=90% LoR essays and updates rubricStamp', async () => {
    const callSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
      content: JSON.stringify({
        confirmed: false,
        adjustedAwardedMarks: 16,
        adjustedLevel: 4,
        adjustedLevelLabel: 'Level 4',
        adjustedAoAwards: null,
        auditNote: 'Accepts forged Ernst confession as genuine and lacks comparative weighing against rival events.',
      }),
    } as any);

    const res = await SecondPassVerifier.verifyIfEligible({
      questionId: '1',
      isLoRQuestion: true,
      totalMarks: 20,
      firstPassAwardedMarks: 20,
      rubricEvaluation: {
        awardedLevel: 5,
        levelLabel: 'Level 5',
        awardedMarks: 20,
        maxMarks: 20,
        rubricStamp: '[20/20 · Level 5]',
      },
      questionText: 'Coursework Question: How significant was the Reichstag Fire for Germany?',
      studentWorkText: 'The Reichstag Fire of 27th February 1933 was a very important event in German history...',
      markingScheme: { totalMarks: 20, isGeneric: true },
      forceEnableInTest: true,
    });

    expect(callSpy).toHaveBeenCalledTimes(1);
    const [systemPromptArg, , , , , , , thinkingArg] = callSpy.mock.calls[0];
    expect(String(systemPromptArg)).toContain('CEILING-SCORE AUDIT');
    expect(thinkingArg).toBe('MEDIUM');

    expect(res.adjusted).toBe(true);
    expect(res.awardedMarks).toBe(16);
    expect(res.scoreText).toBe('16/20');
    expect(res.rubricEvaluation?.rubricStamp).toBe('[16/20 · Level 4]');
  });

  it('sorts multi-page annotations by pageIndex before Y coordinate in AnnotationCollisionService', () => {
    const input: any[] = [
      { id: 'p3_end', pageIndex: 3, subQuestion: '1', text: '20/20 · L5', action: 'tick', ocr_match_status: 'MATCHED', bbox: [241, 347, 100, 30] },
      { id: 'p1_mid', pageIndex: 1, subQuestion: '1', text: 'L5 Evaluation', action: 'tick', ocr_match_status: 'MATCHED', bbox: [242, 396, 100, 30] },
      { id: 'p0_a', pageIndex: 0, subQuestion: '1', text: 'L5 Analysis', action: 'tick', ocr_match_status: 'MATCHED', bbox: [241, 1404, 100, 30] },
      { id: 'p0_b', pageIndex: 0, subQuestion: '1', text: 'L5 Evidence', action: 'tick', ocr_match_status: 'MATCHED', bbox: [240, 1981, 100, 30] },
      { id: 'p2_a', pageIndex: 2, subQuestion: '1', text: 'L5 Impact', action: 'tick', ocr_match_status: 'MATCHED', bbox: [242, 916, 100, 30] },
    ];

    const resolved = AnnotationCollisionService.resolveCollisions(input);
    expect(resolved.map(a => a.text)).toEqual(['L5 Analysis', 'L5 Evidence', 'L5 Evaluation', 'L5 Impact', '20/20 · L5']);
  });
});
