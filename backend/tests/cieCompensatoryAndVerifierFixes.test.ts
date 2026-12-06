import { jest, describe, test, expect } from '@jest/globals';
import { MarkingResultParser } from '../services/marking/MarkingResultParser.js';
import { ScoreAuditor } from '../services/marking/core/ScoreAuditor.js';
import { SecondPassVerifier } from '../services/marking/verification/SecondPassVerifier.js';
import { countAwardedMarksFromAnnotationTexts } from '../services/marking/MarkingHelpers.js';
import { ModelProvider } from '../utils/ModelProvider.js';

describe('CIE Compensatory C1+A2 Scoring & Second-Pass Verifier Multi-Part Context', () => {
  test('MarkingResultParser respects per-subquestion CIE C1+A2 budget and prevents spurious disputed_frq trigger', () => {
    const rawAiResponse = {
      questionNumber: '2',
      meta: {
        detected_max_marks_from_text: 8,
        scheme_total_marks: 8,
        authoritative_total_marks: 8,
      },
      annotations: [
        { subQuestion: '2ai', action: 'tick', text: 'C1', reasoning: 'v = at' },
        { subQuestion: '2ai', action: 'tick', text: 'A2', reasoning: '38.2 m/s' },
        { subQuestion: '2aii', action: 'tick', text: 'C1', reasoning: 'F = ma' },
        { subQuestion: '2aii', action: 'tick', text: 'A2', reasoning: '1700 N' },
        { subQuestion: '2bi', action: 'tick', text: 'B1', reasoning: 'vector has direction' },
        { subQuestion: '2bii', action: 'tick', text: 'B1', reasoning: 'velocity changes' },
        { subQuestion: '2biii', action: 'cross', text: 'B0', reasoning: 'Circular reasoning' },
      ],
      studentScore: {
        awardedMarks: 6,
        totalMarks: 8,
        scoreText: '6/8',
      },
      overallFeedback: 'Lost 2 marks in 2(b)(iii) due to circular reasoning.',
    };

    const normalizedScheme: any = {
      questionNumber: '2',
      totalMarks: 8,
      subQuestionMaxScores: {
        '2ai': 2,
        '2aii': 2,
        '2bi': 1,
        '2bii': 1,
        '2biii': 2,
      },
    };

    const parsed = MarkingResultParser.postProcessMarkingResponse(
      rawAiResponse,
      normalizedScheme,
      {},
      '2'
    );

    expect(parsed.studentScore.awardedMarks).toBe(6);
    expect(parsed.studentScore.totalMarks).toBe(8);
    expect(parsed.studentScore.scoreText).toBe('6/8');
    expect((parsed as any)._rawAiStatedAwardedMarks).toBe(6);

    const reconciled = ScoreAuditor.reconcilePointBasedScore({
      enrichedAnnotations: parsed.annotations,
      scheme: normalizedScheme,
      studentScore: parsed.studentScore,
      meta: parsed.meta,
    });
    expect(reconciled.awardedMarks).toBe(6);
    expect(reconciled.totalMarks).toBe(8);

    const triggerCheck = SecondPassVerifier.shouldTrigger({
      questionId: '2',
      isLoRQuestion: false,
      totalMarks: reconciled.totalMarks,
      firstPassAwardedMarks: reconciled.awardedMarks,
      rawAiStatedAwardedMarks: (parsed as any)._rawAiStatedAwardedMarks,
      forceEnableInTest: true,
    });
    expect(triggerCheck.trigger).toBe(false);
  });

  test('countAwardedMarksFromAnnotationTexts caps CIE compensatory codes using subBudget', () => {
    expect(countAwardedMarksFromAnnotationTexts(['A2', 'C1'], 2)).toBe(2);
    expect(countAwardedMarksFromAnnotationTexts(['C1', 'C1', 'A3'], 3)).toBe(3);
    expect(countAwardedMarksFromAnnotationTexts(['B0'], 2)).toBe(0);
    // Standalone B2 on a 2-mark budget remains 2
    expect(countAwardedMarksFromAnnotationTexts(['B2'], 2)).toBe(2);
  });

  test('SecondPassVerifier includes subQuestion scheme, annotations, and feedback for disputed_frq', async () => {
    let capturedUserPrompt = '';
    const spy = jest.spyOn(ModelProvider, 'callGeminiChat').mockImplementation(async (_sys, user) => {
      capturedUserPrompt = String(user);
      return {
        content: JSON.stringify({
          confirmed: true,
          adjustedAwardedMarks: 6,
          adjustedLevel: null,
          adjustedLevelLabel: null,
          adjustedAoAwards: null,
          auditNote: 'Confirmed 6/8; 2(b)(iii) is circular and earns 0/2.',
        }),
      } as any;
    });

    try {
      const res = await SecondPassVerifier.verifyIfEligible({
        questionId: '2',
        isLoRQuestion: false,
        totalMarks: 8,
        firstPassAwardedMarks: 6,
        rawAiStatedAwardedMarks: 8,
        questionText: 'Fig. 2.1 shows a motorcyclist accelerating along a track.',
        studentWorkText: '2biii: opposing forces are not balanced, so there is a resultant force.',
        markingScheme: {
          totalMarks: 8,
          subQuestionMaxScores: { '2ai': 2, '2aii': 2, '2bi': 1, '2bii': 1, '2biii': 2 },
          subQuestionMarks: {
            '2biii': [{ mark: 'B2', answer: 'acceleration / change in velocity / direction' }],
          },
        },
        firstPassAnnotations: [
          { subQuestion: '2biii', action: 'cross', text: 'B0', reasoning: 'Circular reasoning' },
        ],
        firstPassFeedback: 'Marks were lost in 2(b)(iii) due to circular reasoning.',
        forceEnableInTest: true,
      });

      expect(res.triggered).toBe(true);
      expect(res.adjusted).toBe(false);
      expect(res.awardedMarks).toBe(6);
      expect(capturedUserPrompt).toContain('subQuestionMaxScores');
      expect(capturedUserPrompt).toContain('subQuestionMarks');
      expect(capturedUserPrompt).toContain('[2biii] ✗ B0 (Circular reasoning)');
      expect(capturedUserPrompt).toContain('Marks were lost in 2(b)(iii) due to circular reasoning.');
    } finally {
      spy.mockRestore();
    }
  });
});
