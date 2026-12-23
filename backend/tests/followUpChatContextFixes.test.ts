import { describe, it, expect } from '@jest/globals';
import { ChatContextBuilder } from '../services/marking/ChatContextBuilder.js';
import { formatYourWork } from '../routes/messages.js';

describe('Follow-up chat context fixes (multi-question detection & clean studentWork)', () => {
  describe('ChatContextBuilder.extractReferencedQuestionNumbers', () => {
    it('extracts conjoined lists, ranges, and repeated Q prefixes while ignoring scores and years', () => {
      expect(
        ChatContextBuilder.extractReferencedQuestionNumbers(
          'exaplain me question 4 and 5 like why is the mark so low'
        )
      ).toEqual(['4', '5']);

      expect(
        ChatContextBuilder.extractReferencedQuestionNumbers('explain Q4, 5, and 6')
      ).toEqual(['4', '5', '6']);

      expect(
        ChatContextBuilder.extractReferencedQuestionNumbers('compare questions 4 & 5b')
      ).toEqual(['4', '5']);

      expect(
        ChatContextBuilder.extractReferencedQuestionNumbers('check Q11-13')
      ).toEqual(['11', '12', '13']);

      expect(
        ChatContextBuilder.extractReferencedQuestionNumbers('Q4/Q5')
      ).toEqual(['4', '5']);

      expect(
        ChatContextBuilder.extractReferencedQuestionNumbers(
          'Why did Q4 get 2/8 and Q5 get 4/8?'
        )
      ).toEqual(['4', '5']);

      expect(
        ChatContextBuilder.extractReferencedQuestionNumbers('question 4 in 2017')
      ).toEqual(['4']);
    });
  });

  describe('Clean studentWork resolution in buildMarkingContext, formatContextAsPrompt & formatYourWork', () => {
    it('injects both Q4 and Q5 Deep Focus, preserves full clean Q4 essay, and resolves clean line text over garbled Vision OCR', async () => {
      const cleanQ4Essay = [
        '[ID: p0_q4_line_1] Learning theories believe that attachment is not innate, but shaped by food.',
        '[ID: p0_q4_line_5] Classical conditioning is attachment with association using UCS food and caregiver NS becoming CS.',
        '[ID: p0_q4_line_10] Operant conditioning uses positive and negative reinforcement.',
        '[ID: p0_q4_line_16] A strength is that it is scientifically objective and falsifiable.',
        '[ID: p1_q4_line_21] However, it is environmentally reductionist.',
        '[ID: p1_q4_line_33] rats and dogs do not share higher-order thinking.'
      ].join('\n');

      const cleanQ5Essay = [
        '[ID: p0_q5_line_3] Ainsworth studied Uganda and USA.',
        '[ID: p0_q5_line_11] Van Ijzendoorn and Kroonenberg conducted a meta-analysis of 32 studies.',
        '[ID: p0_q5_line_19] However, SSP is an imposed etic.',
        '[ID: p1_q5_line_26] However,'
      ].join('\n');

      const ctx = await ChatContextBuilder.buildMarkingContext({
        allQuestionResults: [
          {
            questionNumber: '4',
            questionText: 'Evaluate learning theories as an explanation of attachment. (8)',
            studentWork: cleanQ4Essay,
            score: { awardedMarks: 2, totalMarks: 8, scoreText: '2/8' },
            pageIndex: 6,
            annotations: [
              {
                action: 'tick',
                text: 'AO1',
                line_id: 'p0_q4_line_5',
                studentText: 'Classical conditioning is astanut with association . Phis',
                classificationText: '',
                reasoning: 'Accurate classical conditioning explanation'
              },
              {
                action: 'partial',
                text: '2/8 · L1',
                line_id: 'p1_q4_line_33',
                studentText: "rut , and dog , don't show .",
                classificationText: '',
                reasoning: 'No conclusion; capped at Level 1'
              }
            ]
          },
          {
            questionNumber: '5',
            questionText: 'Assess the generalisability of cross-cultural research into the development of children. (8)',
            studentWork: cleanQ5Essay,
            score: { awardedMarks: 4, totalMarks: 8, scoreText: '4/8' },
            pageIndex: 8,
            annotations: [
              {
                action: 'tick',
                text: 'AO1',
                line_id: 'p0_q5_line_3',
                studentText: 'Ainsworth did this by including ugonda',
                classificationText: '',
                reasoning: 'Accurate Ainsworth Uganda/USA details'
              }
            ]
          }
        ],
        questionDetection: null,
        markingSchemesMap: new Map(),
        detectionResults: [],
        overallScore: { awardedMarks: 6, totalMarks: 16, scoreText: '6/16' }
      } as any);

      const prompt = ChatContextBuilder.formatContextAsPrompt(ctx, ['4', '5']);
      expect(prompt).toContain('## Deep Focus: Question 4, Question 5');
      expect(prompt).toContain('Classical conditioning is attachment with association using UCS food and caregiver NS becoming CS.');
      expect(prompt).toContain('Operant conditioning uses positive and negative reinforcement.');
      expect(prompt).toContain('Van Ijzendoorn and Kroonenberg conducted a meta-analysis of 32 studies.');
      expect(prompt).not.toContain('astanut');
      expect(prompt).not.toContain("rut , and dog , don't show .");

      const yourWorkQ4 = formatYourWork(ctx, '4');
      expect(yourWorkQ4).toContain('Classical conditioning is attachment with association using UCS food and caregiver NS becoming CS.');
      expect(yourWorkQ4).toContain('rats and dogs do not share higher-order thinking.');
      expect(yourWorkQ4).not.toContain('astanut');
      expect(yourWorkQ4).not.toContain("rut , and dog , don't show .");
    });
  });
});
