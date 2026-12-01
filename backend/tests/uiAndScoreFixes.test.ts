import {
  countAwardedMarksFromAnnotationTexts,
  calculateQuestionFirstPageScores
} from '../services/marking/MarkingHelpers.js';
import { SVGOverlayService } from '../services/marking/svgOverlayService.js';

describe('UI & Pipeline Score/Placement Fixes', () => {
  describe('countAwardedMarksFromAnnotationTexts', () => {
    it('counts +1, bare integers, coded marks, and ignores 0 / Not attempted', () => {
      expect(countAwardedMarksFromAnnotationTexts(['+1', '0', '+1'])).toBe(2);
      expect(countAwardedMarksFromAnnotationTexts(['1', '0', '1', '1'])).toBe(3);
      expect(countAwardedMarksFromAnnotationTexts(['B1', 'B0', 'B1'])).toBe(2);
      expect(countAwardedMarksFromAnnotationTexts(['M1', 'M2', 'A1'])).toBe(3);
      expect(countAwardedMarksFromAnnotationTexts(['Not attempted', '0', 'B0'])).toBe(0);
    });
  });

  describe('calculateQuestionFirstPageScores (multi-page splitting)', () => {
    it('splits multi-page questions across pages by sub-question while preserving total marks', () => {
      const results: any[] = [
        {
          questionNumber: '1',
          pageIndex: 1,
          score: { awardedMarks: 3, totalMarks: 3 },
          markingScheme: { totalMarks: 3, subQuestionMaxScores: { '1a': 1, '1b': 1, '1c': 1 } },
          annotations: [
            { subQuestion: '1a', text: '1', pageIndex: 1 },
            { subQuestion: '1b', text: '1', pageIndex: 1 },
            { subQuestion: '1c', text: '1', pageIndex: 1 }
          ]
        },
        {
          questionNumber: '2',
          pageIndex: 1,
          score: { awardedMarks: 6, totalMarks: 10 },
          markingScheme: {
            totalMarks: 10,
            subQuestionMaxScores: { '2a': 1, '2b': 2, '2c': 1, '2d': 2, '2e': 4 }
          },
          annotations: [
            { subQuestion: '2a', text: '1', pageIndex: 1 },
            { subQuestion: '2b', text: '0', pageIndex: 1 },
            { subQuestion: '2c', text: '1', pageIndex: 2 },
            { subQuestion: '2d', text: '0', pageIndex: 2 },
            { subQuestion: '2e', text: '1', pageIndex: 2 },
            { subQuestion: '2e', text: '1', pageIndex: 2 },
            { subQuestion: '2e', text: '1', pageIndex: 2 },
            { subQuestion: '2e', text: '1', pageIndex: 2 }
          ]
        },
        {
          questionNumber: '11',
          pageIndex: 9,
          score: { awardedMarks: 3, totalMarks: 5 },
          markingScheme: {
            totalMarks: 5,
            subQuestionMaxScores: { '11a': 1, '11b': 2, '11c': 2 }
          },
          annotations: [
            { subQuestion: '11a', text: '0', pageIndex: 9 },
            { subQuestion: '11b', text: '+1', pageIndex: 10 },
            { subQuestion: '11b', text: '+1', pageIndex: 10 },
            { subQuestion: '11c', text: '+1', pageIndex: 10 },
            { subQuestion: '11c', text: '0', pageIndex: 10 }
          ]
        },
        {
          questionNumber: '12',
          pageIndex: 10,
          score: { awardedMarks: 1, totalMarks: 3 },
          markingScheme: { totalMarks: 3, subQuestionMaxScores: { '12a': 2, '12b': 1 } },
          annotations: [
            { subQuestion: '12a', text: 'B1', pageIndex: 10 },
            { subQuestion: '12a', text: 'B0', pageIndex: 10 },
            { subQuestion: '12b', text: 'B0', pageIndex: 10 }
          ]
        }
      ];

      const pageScores = calculateQuestionFirstPageScores(results, null);

      expect(pageScores.get(1)?.[0].scoreText).toBe('4/6');   // Q1 (3/3) + Q2a-2b (1/3)
      expect(pageScores.get(2)?.[0].scoreText).toBe('5/7');   // Q2c-2e (5/7)
      expect(pageScores.get(9)?.[0].scoreText).toBe('0/1');   // Q11a (0/1)
      expect(pageScores.get(10)?.[0].scoreText).toBe('4/7');  // Q11b-11c (3/4) + Q12 (1/3)
    });

    it('falls back to minPage when a multi-page question has no subQuestionMaxScores', () => {
      const results: any[] = [
        {
          questionNumber: '10',
          pageIndex: 4,
          score: { awardedMarks: 14, totalMarks: 20 },
          markingScheme: { totalMarks: 20 },
          annotations: [
            { subQuestion: '10', text: 'L3', pageIndex: 4 },
            { subQuestion: '10', text: 'AO1', pageIndex: 5 }
          ]
        }
      ];

      const pageScores = calculateQuestionFirstPageScores(results, null);
      expect(pageScores.get(4)?.[0].scoreText).toBe('14/20');
      expect(pageScores.get(5)).toBeUndefined();
    });

    it('splits multi-page questions when markingScheme is plain-text schemeTextForPrompt', () => {
      const results: any[] = [
        {
          questionNumber: '2',
          pageIndex: 1,
          totalMarks: 10,
          score: { awardedMarks: 6, totalMarks: 10 },
          markingScheme: `[OFFICIAL SCHEME]
[2a] [MAX SCORE: 1] [PARADIGM: KEYWORD_POINT]
- 1 mark: 227
[2b] [MAX SCORE: 2] [PARADIGM: KEYWORD_POINT]
- 1 mark: E
- 1 mark: 3
[2c] [MAX SCORE: 1] [PARADIGM: KEYWORD_POINT]
- 1 mark: 10001100
[2d] [MAX SCORE: 2] [PARADIGM: CALCULATION_STEP]
- 1 mark: method
- 1 mark: 10011101
[2e] [MAX SCORE: 4] [PARADIGM: CALCULATION_STEP]
- 4 marks: addition`,
          annotations: [
            { subQuestion: '2a', text: 'B1', pageIndex: 1 },
            { subQuestion: '2b', text: 'B0', pageIndex: 1 },
            { subQuestion: '2c', text: 'B1', pageIndex: 2 },
            { subQuestion: '2d', text: 'A0', pageIndex: 2 },
            { subQuestion: '2e', text: 'M1', pageIndex: 2 },
            { subQuestion: '2e', text: 'B1', pageIndex: 2 },
            { subQuestion: '2e', text: 'B1', pageIndex: 2 },
            { subQuestion: '2e', text: 'B1', pageIndex: 2 }
          ]
        }
      ];

      const pageScores = calculateQuestionFirstPageScores(results, null);
      expect(pageScores.get(1)?.[0].scoreText).toBe('1/3');
      expect(pageScores.get(2)?.[0].scoreText).toBe('5/7');
    });
  });

  describe('SVGOverlayService placement guards', () => {
    it('places Not attempted pill below a full-width printed question prompt instead of overlapping it', () => {
      const svg: string = (SVGOverlayService as any).createSVGOverlay(
        [
          {
            action: 'not_attempted',
            text: 'Not attempted',
            scoreBadgeText: '0/2',
            subQuestion: '8b',
            bbox: [220, 2024, 1200, 45]
          } as any
        ],
        1650,
        2339,
        { width: 1650, height: 2339 }
      );

      const rectMatch = svg.match(/<rect x="(\d+)" y="(\d+)" width="(\d+)" height="(\d+)" rx="/);
      expect(rectMatch).not.toBeNull();
      const pillY = parseInt(rectMatch![2], 10);
      expect(pillY).toBeGreaterThanOrEqual(2024 + 45);
    });

    it('clamps merged multi-column table OCR blocks (even when tall) back to the left column for short student answers', () => {
      const svg: string = (SVGOverlayService as any).createSVGOverlay(
        [
          {
            action: 'tick',
            text: 'B1',
            subQuestion: '9',
            studentText: 'Persistant cookies',
            bbox: [276, 775, 1150, 95]
          } as any
        ],
        1650,
        2339,
        { width: 1650, height: 2339 }
      );

      const tickMatch = svg.match(/<text x="(\d+(?:\.\d+)?)"[^>]*>✓<\/text>/);
      expect(tickMatch).not.toBeNull();
      const tickX = parseFloat(tickMatch![1]);
      // Without the table-bleed guard, tickX would be clamped near pageRightLimit (~1380).
      // With the guard, it stays right next to the left-column answer (< 950).
      expect(tickX).toBeLessThan(950);
    });
  });
});
