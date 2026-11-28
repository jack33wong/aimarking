import { MarkingPromptService } from '../services/marking/MarkingPromptService.js';
import { applyPointBasedGuillotine, recoverGenericTotalMarks } from '../services/marking/MarkingPipelineService.js';
import { ScoreAuditor } from '../services/marking/core/ScoreAuditor.js';

describe('Generic Mode Partial Sub-Question Budget & Guillotine Score Reconciliation', () => {
  it('omits [MAX SCORE] in prompt header when hasIncompleteSubQuestionBudgets is true', () => {
    const prompt = MarkingPromptService.formatMarkingSchemeForPrompt({
      questionNumber: '2',
      marks: [],
      totalMarks: 4,
      isGeneric: true,
      hasIncompleteSubQuestionBudgets: true,
      subQuestionNumbers: ['2i', '2ii', '2iii'],
      subQuestionMaxScores: { '2i': 4 }
    } as any);

    expect(prompt).toContain('[GENERIC_GCSE_LOGIC]');
    expect(prompt).not.toContain('[GENERIC_GCSE_LOGIC] [MAX SCORE: 4]');
    expect(prompt).toContain('[2i] [MAX SCORE: 4]');
    expect(prompt).toContain('[2ii] — Determine max marks');
  });

  it('reconciles awardedMarks and totalMarks to 15/15 on concise multi-mark generic questions with 0 crosses', () => {
    const task: any = {
      questionNumber: '2',
      markingScheme: {
        isGeneric: true,
        hasIncompleteSubQuestionBudgets: true,
        totalMarks: 0,
        parentQuestionMarks: 0
      }
    };
    const result: any = {
      score: {
        awardedMarks: 9,
        totalMarks: 15,
        scoreText: '9/15'
      }
    };
    const finalizedAnnotations = Array.from({ length: 9 }, () => ({
      action: 'tick',
      text: 'M1'
    }));

    recoverGenericTotalMarks({
      task,
      result,
      finalizedAnnotations,
      newAwarded: 9,
      aiStatedTotalMarks: 15,
      isGenericScheme: true,
      hasIncompleteBudgets: true,
      aiReportedTotalMarks: 15,
      aiReportedAwardedMarks: 15
    });

    expect(result.score.totalMarks).toBe(15);
    expect(result.score.awardedMarks).toBe(15);
    expect(task.markingScheme.totalMarks).toBe(15);
    expect(task.markingScheme.parentQuestionMarks).toBe(15);
  });

  it('respects explicit cross/zero-mark annotations when reconciling awardedMarks', () => {
    const task: any = {
      questionNumber: '3',
      markingScheme: {
        isGeneric: true,
        hasIncompleteSubQuestionBudgets: true,
        totalMarks: 10,
        parentQuestionMarks: 10
      }
    };
    const result: any = {
      score: {
        awardedMarks: 10,
        totalMarks: 15
      }
    };
    const finalizedAnnotations = [
      ...Array.from({ length: 10 }, () => ({ action: 'tick', text: 'M1' })),
      { action: 'cross', text: 'A0' },
      { action: 'cross', text: 'M0' }
    ];

    recoverGenericTotalMarks({
      task,
      result,
      finalizedAnnotations,
      newAwarded: 10,
      aiStatedTotalMarks: 15,
      isGenericScheme: true,
      hasIncompleteBudgets: true,
      aiReportedTotalMarks: 15,
      aiReportedAwardedMarks: 14
    });

    expect(result.score.totalMarks).toBe(15);
    expect(result.score.awardedMarks).toBe(13);
  });

  it('treats sequential CIE ordinal codes (M1 + M2) as 1 mark each without inflating Q1 or dropping M2 on Q6/Q2, while preserving genuine Maths B2 / A2 weights', () => {
    // 1) CIE Q1(b)(iv): M1 + M2 + A0 out of 3 -> 2/3 (NOT 3/3)
    const q1 = ScoreAuditor.reconcilePointBasedScore({
      enrichedAnnotations: [
        { subQuestion: '1biv', action: 'tick', text: 'M1' },
        { subQuestion: '1biv', action: 'tick', text: 'M2' },
        { subQuestion: '1biv', action: 'cross', text: 'A0' }
      ],
      scheme: { totalMarks: 3, subQuestionMaxScores: { '1biv': 3 } },
      studentScore: { awardedMarks: 2, totalMarks: 3 }
    });
    expect(q1.awardedMarks).toBe(2);
    expect(q1.annotations).toHaveLength(3);

    // 2) CIE Q6(c)(ii): M1 + M2 out of 2 -> 2/2 and BOTH ticks preserved
    const q6 = ScoreAuditor.reconcilePointBasedScore({
      enrichedAnnotations: [
        { subQuestion: '6cii', action: 'tick', text: 'M1' },
        { subQuestion: '6cii', action: 'tick', text: 'M2' }
      ],
      scheme: { totalMarks: 2, subQuestionMaxScores: { '6cii': 2 } },
      studentScore: { awardedMarks: 2, totalMarks: 2 }
    });
    expect(q6.awardedMarks).toBe(2);
    expect(q6.annotations).toHaveLength(2);

    // 3) Genuine Edexcel Maths standalone B2 (= 2 marks) and M1 + A2 (= 3 marks) remain untouched
    const maths = ScoreAuditor.reconcilePointBasedScore({
      enrichedAnnotations: [
        { subQuestion: '1a', action: 'tick', text: 'B2' },
        { subQuestion: '1b', action: 'tick', text: 'M1' },
        { subQuestion: '1b', action: 'tick', text: 'A2' }
      ],
      scheme: { totalMarks: 5, subQuestionMaxScores: { '1a': 2, '1b': 3 } },
      studentScore: { awardedMarks: 5, totalMarks: 5 }
    });
    expect(maths.awardedMarks).toBe(5);
    expect(maths.annotations).toHaveLength(3);

    // 4) applyPointBasedGuillotine (pipeline Guillotine) also keeps both M2 + M1 on CIE Q2(c)(iii)
    const guillotineRes = applyPointBasedGuillotine({
      annotations: [
        { subQuestion: '2ciii', action: 'tick', text: 'M2' },
        { subQuestion: '2ciii', action: 'tick', text: 'M1' }
      ],
      questionNumber: '2',
      subQuestionBudgets: { '2ciii': 2 },
      totalBudget: 11,
      isGenericScheme: false,
      hasIncompleteBudgets: false
    });
    expect(guillotineRes.finalizedAnnotations).toHaveLength(2);
  });
});
