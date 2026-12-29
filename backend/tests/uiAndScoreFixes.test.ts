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

    it('does NOT clamp a wide handwritten sentence (<=32 chars) when inkMap shows handwriting at the mid-line position (Q12b regression)', () => {
      // Simulates "so chickens are a normal good." spanning x=151..1320 (width=1169) with continuous ink
      const handwrittenInkMap = {
        getInkDensity: (rx: number, ry: number, rw: number, rh: number) => {
          // Handwritten line occupies x=151..1320, y=1500..1580
          const hOverlap = Math.min(rx + rw, 1320) - Math.max(rx, 151);
          const vOverlap = Math.min(ry + rh, 1580) - Math.max(ry, 1500);
          return hOverlap > 10 && vOverlap > 5 ? 0.14 : 0.005;
        }
      };

      const svg: string = (SVGOverlayService as any).createSVGOverlay(
        [
          {
            action: 'tick',
            text: '+2',
            subQuestion: '12b',
            studentText: 'so chichens are a normal good.',
            bbox: [151, 1510, 1169, 65]
          } as any
        ],
        1650,
        2339,
        { width: 1650, height: 2339 },
        undefined,
        undefined,
        false,
        [],
        false,
        handwrittenInkMap
      );

      const tickMatch = svg.match(/<text x="(\d+(?:\.\d+)?)"[^>]*>✓<\/text>/);
      expect(tickMatch).not.toBeNull();
      const tickX = parseFloat(tickMatch![1]);
      // Must stay past the end of the handwritten line (~1320), NOT clamped onto the middle of the sentence (~700)
      expect(tickX).toBeGreaterThanOrEqual(1320);
    });

    it('keeps LOR pills inside the right answer-box border, moves them above full-width prose to avoid ink overlap, and suppresses duplicate Final score reasoning (Q14 regression)', () => {
      // Line 1: full-width handwritten line y=139..195, x=133..1495 (clean whitespace above at y=70..130)
      // Line 9: last line y=843..895, x=163..680
      const page27InkMap = {
        getInkDensity: (rx: number, ry: number, rw: number, rh: number) => {
          const hitsLine1 = Math.min(rx + rw, 1495) > Math.max(rx, 133) && Math.min(ry + rh, 195) > Math.max(ry, 139);
          const hitsBody = Math.min(rx + rw, 1480) > Math.max(rx, 133) && Math.min(ry + rh, 830) > Math.max(ry, 200);
          const hitsLastLine = Math.min(rx + rw, 680) > Math.max(rx, 163) && Math.min(ry + rh, 895) > Math.max(ry, 843);
          return hitsLine1 || hitsBody || hitsLastLine ? 0.15 : 0.005;
        }
      };

      const svg: string = (SVGOverlayService as any).createSVGOverlay(
        [
          {
            action: 'partial',
            text: 'L2 Conclusion',
            subQuestion: '14',
            reasoning: 'Generic timeframe point; lacks comparative weighting.',
            bbox: [133, 139, 1362, 56]
          } as any,
          {
            action: 'partial',
            text: '16/20 · L4 KAA (10/12) + L3 Eval (6/8)',
            subQuestion: '14',
            reasoning: 'Final score: L4 KAA (10/12) + L3 Eval (6/8).',
            bbox: [163, 843, 517, 52]
          } as any
        ],
        1650,
        2339,
        { width: 1650, height: 2339 },
        undefined,
        undefined,
        false,
        [],
        false,
        page27InkMap
      );

      // Every pill <rect> must stay inside 95% of page width (1568px) so it never crosses the right exam border
      const rectMatches = Array.from(svg.matchAll(/<rect x="(\d+(?:\.\d+)?)" y="(\d+(?:\.\d+)?)" width="(\d+(?:\.\d+)?)" height="(\d+(?:\.\d+)?)" rx="/g));
      expect(rectMatches.length).toBeGreaterThanOrEqual(2);
      for (const m of rectMatches) {
        const rx = parseFloat(m[1]);
        const rw = parseFloat(m[3]);
        expect(rx + rw).toBeLessThanOrEqual(Math.round(1650 * 0.95));
      }

      // First pill (L2 Conclusion) must shift ABOVE line 1 (y < 139) so it does not cover "subsidy"
      const l2PillY = parseFloat(rectMatches[0][2]);
      const l2PillH = parseFloat(rectMatches[0][4]);
      expect(l2PillY + l2PillH).toBeLessThanOrEqual(142);

      // Duplicate "Final score: L4 KAA (10/12) + L3 Eval (6/8)" reasoning text must be suppressed
      expect(svg).not.toContain('Final score:');
    });
  });

  describe('Session sub-1798551811550-84sa8q circle & stamp placement regressions', () => {
    it('Test 2A: credits stamped non-split multi-page questions to their completion page (lastPage) so page circles match stamps', () => {
      const results: any[] = [
        {
          questionNumber: '1',
          pageIndex: 0,
          sourceImageIndices: [0],
          score: { awardedMarks: 1, totalMarks: 1 },
          rubricEvaluation: { scoringType: 'POINT_BASED', awardedMarks: 1, maxMarks: 1, rubricStamp: '[1/1 marks]' },
          annotations: []
        },
        {
          questionNumber: '2',
          pageIndex: 0,
          sourceImageIndices: [0],
          score: { awardedMarks: 2, totalMarks: 2 },
          rubricEvaluation: { scoringType: 'POINT_BASED', awardedMarks: 2, maxMarks: 2, rubricStamp: '[2/2 marks]' },
          annotations: []
        },
        {
          questionNumber: '3',
          pageIndex: 0,
          sourceImageIndices: [0, 1],
          score: { awardedMarks: 5, totalMarks: 6 },
          rubricEvaluation: { scoringType: 'SINGLE_AO_LOR', awardedMarks: 5, maxMarks: 6, rubricStamp: '[Level 3 (Clear, relevant) | 5/6 marks]' },
          annotations: [
            { action: 'tick', text: '[AO2 L3]', pageIndex: 0 },
            { action: 'tick', text: '[AO2 L3]', pageIndex: 0 }
          ]
        },
        {
          questionNumber: '4',
          pageIndex: 1,
          sourceImageIndices: [1, 2],
          score: { awardedMarks: 11, totalMarks: 15 },
          rubricEvaluation: { scoringType: 'SINGLE_AO_LOR', awardedMarks: 11, maxMarks: 15, rubricStamp: '[Level 3 (Clear, relevant) | 11/15 marks]' },
          annotations: [
            { action: 'tick', text: '[AO4 L3]', pageIndex: 1 },
            { action: 'tick', text: '[AO4 L3]', pageIndex: 2 }
          ]
        },
        {
          questionNumber: '5',
          pageIndex: 2,
          sourceImageIndices: [2, 3],
          score: { awardedMarks: 28, totalMarks: 40 },
          rubricEvaluation: { scoringType: 'DUAL_AO_LOR', awardedMarks: 28, maxMarks: 40, rubricStamp: '[AO5: 16/24 (L3) + AO6: 12/16 (L3) = 28/40]' },
          annotations: [
            { action: 'tick', text: '[AO5 L3]', pageIndex: 2 },
            { action: 'tick', text: '[AO5 L3]', pageIndex: 3 }
          ]
        }
      ];

      const pageScores = calculateQuestionFirstPageScores(results, null);

      expect(pageScores.get(0)?.[0].scoreText).toBe('3/3');
      expect(pageScores.get(1)?.[0].scoreText).toBe('5/6');
      expect(pageScores.get(2)?.[0].scoreText).toBe('11/15');
      expect(pageScores.get(3)?.[0].scoreText).toBe('28/40');

      let sumAwarded = 0;
      let sumTotal = 0;
      for (const scores of pageScores.values()) {
        for (const s of scores) {
          sumAwarded += s.awarded;
          sumTotal += s.total;
        }
      }
      expect(`${sumAwarded}/${sumTotal}`).toBe('47/64');
    });

    it('Test 2B: keeps rubric stamp anchored near its own question end, immune to bottom mobile ad banners and later questions', () => {
      const mobileAdInkMap = {
        getInkDensity: (_rx: number, ry: number, _rw: number, rh: number) => {
          // Dark mobile ad banner at y=2000..2280
          const hitsAd = Math.min(ry + rh, 2280) > Math.max(ry, 2000);
          return hitsAd ? 0.35 : 0.0;
        }
      };

      // Case 1: Q5 finishes at y=920 on Page 4, with dark ad banner at y=2000..2280
      const q5Svg: string = (SVGOverlayService as any).createRubricStampsSVG(
        [
          {
            questionNumber: '5',
            stampText: '[AO5: 16/24 (L3) + AO6: 12/16 (L3) = 28/40]',
            questionBottomY: 920
          }
        ],
        1080,
        2400,
        [],
        [{ x: 40, y: 120, w: 980, h: 800 }],
        mobileAdInkMap
      );
      const q5Rect = q5Svg.match(/<rect x="(\d+(?:\.\d+)?)" y="(\d+(?:\.\d+)?)"/);
      expect(q5Rect).not.toBeNull();
      const q5Y = parseFloat(q5Rect![2]);
      expect(q5Y).toBeGreaterThanOrEqual(920);
      expect(q5Y).toBeLessThan(1400);

      // Case 2: Q3 finishes at y=340, Q4 occupies y=420..1800, ad banner at y=2000..2280
      const q3Svg: string = (SVGOverlayService as any).createRubricStampsSVG(
        [
          {
            questionNumber: '3',
            stampText: '[Level 3 (Clear, relevant) | 5/6 marks]',
            questionBottomY: 340,
            nextQuestionTopY: 420,
            hasFollowingQuestion: true
          }
        ],
        1080,
        2400,
        [],
        [
          { x: 40, y: 200, w: 980, h: 140 },
          { x: 40, y: 420, w: 980, h: 1380 }
        ],
        mobileAdInkMap
      );
      const q3Rect = q3Svg.match(/<rect x="(\d+(?:\.\d+)?)" y="(\d+(?:\.\d+)?)"/);
      expect(q3Rect).not.toBeNull();
      const q3Y = parseFloat(q3Rect![2]);
      expect(q3Y).toBeLessThan(520);
    });
  });
});
