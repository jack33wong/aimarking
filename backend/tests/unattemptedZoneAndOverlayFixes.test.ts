import { describe, it, expect } from '@jest/globals';
import {
  buildUnattemptedQuestionResult,
  normalizeUnattemptedSubQuestionAnnotations
} from '../services/marking/MarkingExecutor.js';
import { SessionManagementService } from '../services/sessionManagementService.js';
import { MarkingPromptAdapter } from '../services/marking/core/MarkingPromptAdapter.js';
import { CalloutPlacementEngine } from '../services/marking/overlay/CalloutPlacementEngine.js';
import { ChatContextBuilder } from '../services/marking/ChatContextBuilder.js';

describe('Unattempted Pill Zone Scoping, PageScores, OCR Compaction, Overlay & Chat Context Fixes', () => {
  describe('Step 1: buildUnattemptedQuestionResult & normalizeUnattemptedSubQuestionAnnotations', () => {
    const globalZones: Record<string, any[]> = {
      '1': [{ pageIndex: 1, x: 100, startY: 200, width: 1400, endY: 800 }],
      '2': [{ pageIndex: 4, x: 100, startY: 200, width: 1400, endY: 800 }],
      '3': [{ pageIndex: 8, x: 100, startY: 200, width: 1400, endY: 800 }],
      '4': [{ pageIndex: 12, x: 100, startY: 200, width: 1400, endY: 800 }],
      '5': [{ pageIndex: 14, x: 100, startY: 200, width: 1400, endY: 800 }],
    };

    const pageDimensions = new Map<number, { width: number; height: number }>([
      [1, { width: 1650, height: 2339 }],
      [4, { width: 1650, height: 2339 }],
      [8, { width: 1650, height: 2339 }],
      [12, { width: 1650, height: 2339 }],
      [14, { width: 1650, height: 2339 }],
      [17, { width: 1650, height: 2339 }],
      [18, { width: 1650, height: 2339 }],
      [20, { width: 1650, height: 2339 }],
      [23, { width: 1650, height: 2339 }],
      [27, { width: 1650, height: 2339 }],
    ]);

    it('never leaks Q6–Q9 dotted sub-questions (6.1..9.2) onto Q1–Q5 pages via numeric suffix collisions', () => {
      const configs = [
        { q: '6', sourcePages: [17, 18], subs: { '6.1': 2, '6.2': 2, '6.3': 3, '6.4': 2, '6.5': 2 }, total: 11 },
        { q: '7', sourcePages: [19, 20], subs: { '7.1': 3, '7.2': 3, '7.3': 2, '7.4': 3 }, total: 11 },
        { q: '8', sourcePages: [22, 23], subs: { '8.1': 2, '8.2': 2, '8.3': 2, '8.4': 2, '8.5': 3, '8.6': 2 }, total: 13 },
        { q: '9', sourcePages: [26, 27], subs: { '9.1': 6, '9.2': 5 }, total: 11 },
      ];

      for (const cfg of configs) {
        const task: any = {
          questionNumber: cfg.q,
          questionText: `Question ${cfg.q}`,
          sourcePages: cfg.sourcePages,
          pageDimensions,
          subQuestionPageMap: {
            '1': [1],
            '2': [4],
            '3': [8],
            '4': [12],
            '5': [14],
          },
          markingScheme: {
            totalMarks: cfg.total,
            subQuestionMaxScores: cfg.subs,
          },
        };

        const result = buildUnattemptedQuestionResult(task, globalZones, cfg.total);
        expect(result.annotations.length).toBe(Object.keys(cfg.subs).length);
        for (const anno of result.annotations) {
          expect(cfg.sourcePages).toContain(anno.pageIndex);
          expect([1, 4, 8, 12, 14]).not.toContain(anno.pageIndex);
        }
      }
    });

    it('normalizeUnattemptedSubQuestionAnnotations never hijacks blank sub-question 6.1 onto Q1 zone', () => {
      const normalized = normalizeUnattemptedSubQuestionAnnotations(
        [
          {
            action: 'not_attempted',
            text: 'Not attempted',
            reasoning: 'Not attempted',
            subQuestion: '6.1',
            pageIndex: 18,
          },
        ],
        [],
        globalZones,
        { subQuestionMaxScores: { '6.1': 2 } },
        pageDimensions,
        18
      );
      expect(normalized).toHaveLength(1);
      expect(normalized[0].pageIndex).toBe(18);
    });
  });

  describe('Step 2: SessionManagementService.buildPageScoresFromResults', () => {
    it('reads sourceImageIndices, splits multi-page questions per page, and never shows -46 on Page 2', () => {
      const results: any[] = [
        {
          questionNumber: '1',
          sourceImageIndices: [1, 2, 3],
          score: { awardedMarks: 9, totalMarks: 9 },
          totalMarks: 9,
          markingScheme: {
            subQuestionMaxScores: { '1.1': 1, '1.2': 1, '1.3': 1, '1.4': 1, '1.5': 2, '1.6': 2, '1.7': 1 }
          },
          annotations: [
            { subQuestion: '1.1', text: 'A1', action: 'tick', pageIndex: 1 },
            { subQuestion: '1.2', text: 'A1', action: 'tick', pageIndex: 1 },
            { subQuestion: '1.3', text: 'A1', action: 'tick', pageIndex: 2 },
            { subQuestion: '1.4', text: 'A1', action: 'tick', pageIndex: 2 },
            { subQuestion: '1.5', text: 'A1', action: 'tick', pageIndex: 2 },
            { subQuestion: '1.5', text: 'A1', action: 'tick', pageIndex: 2 },
            { subQuestion: '1.6', text: 'A1', action: 'tick', pageIndex: 3 },
            { subQuestion: '1.6', text: 'A1', action: 'tick', pageIndex: 3 },
            { subQuestion: '1.7', text: 'A1', action: 'tick', pageIndex: 3 },
          ],
        },
        {
          questionNumber: '6',
          sourceImageIndices: [18],
          score: { awardedMarks: 0, totalMarks: 11 },
          totalMarks: 11,
          annotations: [{ subQuestion: '6.1', text: 'Not attempted', action: 'not_attempted', pageIndex: 18 }],
        },
        {
          questionNumber: '7',
          sourceImageIndices: [20],
          score: { awardedMarks: 0, totalMarks: 11 },
          totalMarks: 11,
          annotations: [{ subQuestion: '7.1', text: 'Not attempted', action: 'not_attempted', pageIndex: 20 }],
        },
        {
          questionNumber: '8',
          sourceImageIndices: [23],
          score: { awardedMarks: 0, totalMarks: 13 },
          totalMarks: 13,
          annotations: [{ subQuestion: '8.1', text: 'Not attempted', action: 'not_attempted', pageIndex: 23 }],
        },
        {
          questionNumber: '9',
          sourceImageIndices: [27],
          score: { awardedMarks: 0, totalMarks: 11 },
          totalMarks: 11,
          annotations: [{ subQuestion: '9.1', text: 'Not attempted', action: 'not_attempted', pageIndex: 27 }],
        },
      ];

      const pageScores = SessionManagementService.buildPageScoresFromResults(results);
      expect(pageScores.find(p => p.pageIndex === 1)).toEqual({
        pageIndex: 1,
        awarded: 2,
        max: 2,
        lost: 0,
        questions: ['1'],
      });
      expect(pageScores.find(p => p.pageIndex === 2)).toEqual({
        pageIndex: 2,
        awarded: 4,
        max: 4,
        lost: 0,
        questions: ['1'],
      });
      expect(pageScores.find(p => p.pageIndex === 3)).toEqual({
        pageIndex: 3,
        awarded: 3,
        max: 3,
        lost: 0,
        questions: ['1'],
      });
      expect(pageScores.find(p => p.pageIndex === 18)).toEqual({
        pageIndex: 18,
        awarded: 0,
        max: 11,
        lost: 11,
        questions: ['6'],
      });
    });
  });

  describe('Step 4: MarkingPromptAdapter.compactPromptBlocksForWire', () => {
    it('keeps stylus handwriting blocks misclassified as isPrinted=true with OCR typos when absent from questionTextCorpus', () => {
      const blocks = [
        { id: 'p0_ocr_1', text: 'is a ban as ousitive', isPrinted: true, isHandwritten: false },
        { id: 'p0_ocr_2', text: 'electrons embedaed in it.', isPrinted: true, isHandwritten: false },
        { id: 'p0_ocr_3', text: 'Describe the plum pudding model of the atom.', isPrinted: true, isHandwritten: false },
      ];
      const questionTextCorpus = 'The discovery of the electron led to the plum pudding model of the atom. Describe the plum pudding model of the atom.';
      const studentWorkText = 'the plum pudding model is a ball of positive charge with negative electrons embedded in it.';

      const compacted = MarkingPromptAdapter.compactPromptBlocksForWire(blocks, questionTextCorpus, studentWorkText);
      const ids = compacted.map((b: any) => b.id);
      expect(ids).toContain('p0_ocr_1');
      expect(ids).toContain('p0_ocr_2');
      expect(ids).not.toContain('p0_ocr_3');
    });

    it('keeps non-corpus blocks even if Mathpix sets isPrinted=true and block has >=4 words', () => {
      const blocks = [
        { id: 'p0_ocr_10', text: 'graphite layers weak forces between them', isPrinted: true, isHandwritten: false },
      ];
      const compacted = MarkingPromptAdapter.compactPromptBlocksForWire(
        blocks,
        'Describe the structure and bonding of graphite.',
        'carbon forms three covalent bonds'
      );
      expect(compacted.map((b: any) => b.id)).toContain('p0_ocr_10');
    });
  });

  describe('Step 5: CalloutPlacementEngine printedPromptRects & zone clamping', () => {
    const styleConfig = {
      fontFamily: 'Arial, sans-serif',
      baseReasoningFontSize: 34,
      baseReferenceHeight: 2400,
    };

    it('avoids overlapping a printed question header directly above the cross symbol', () => {
      const printedPromptRects = [{ x: 120, y: 180, w: 1200, h: 70 }];
      const svg = CalloutPlacementEngine.renderTeacherStyleReasoning(
        {
          annotation: { action: 'cross', text: 'A0', subQuestion: '4.5' } as any,
          symbolRect: { x: 250, y: 270, w: 110, h: 48 },
          studentRect: { x: 220, y: 265, w: 900, h: 60 },
          reasoningText: 'Reactivity decreases down Group 7',
          subQuestion: '4.5',
          color: '#e60000',
        },
        1650,
        2339,
        [],
        [{ x: 220, y: 265, w: 900, h: 60 }],
        [{ label: '4.5', pageIndex: 13, x: 100, startY: 170, width: 1450, endY: 950 }],
        styleConfig,
        undefined,
        [],
        printedPromptRects
      );

      const rectMatch = svg.match(/<rect x="(\d+)" y="(\d+)" width="(\d+)" height="(\d+)"/);
      expect(rectMatch).toBeTruthy();
      const rx = Number(rectMatch![1]);
      const ry = Number(rectMatch![2]);
      const rw = Number(rectMatch![3]);
      const rh = Number(rectMatch![4]);
      const prompt = printedPromptRects[0];
      const overlapsPrompt =
        rx < prompt.x + prompt.w &&
        rx + rw > prompt.x &&
        ry < prompt.y + prompt.h &&
        ry + rh > prompt.y;
      expect(overlapsPrompt).toBe(false);
    });

    it('clamps callout inside sub-question zone and suppresses leader lines crossing a printed prompt', () => {
      const printedPromptRects = [{ x: 120, y: 540, w: 1100, h: 60 }];
      const svg = CalloutPlacementEngine.renderTeacherStyleReasoning(
        {
          annotation: { action: 'cross', text: 'A0', subQuestion: '4.1' } as any,
          symbolRect: { x: 700, y: 340, w: 110, h: 48 },
          studentRect: { x: 350, y: 320, w: 180, h: 60 },
          reasoningText: 'Range -70 to -20; Ans: -34 °C',
          subQuestion: '4.1',
          color: '#e60000',
        },
        1650,
        2339,
        [],
        [{ x: 350, y: 320, w: 180, h: 60 }],
        [{ label: '4.1', pageIndex: 12, x: 100, startY: 180, width: 1450, endY: 520 }],
        styleConfig,
        undefined,
        [],
        printedPromptRects
      );

      const rectMatch = svg.match(/<rect x="(\d+)" y="(\d+)" width="(\d+)" height="(\d+)"/);
      expect(rectMatch).toBeTruthy();
      const ry = Number(rectMatch![2]);
      const rh = Number(rectMatch![4]);
      expect(ry + rh).toBeLessThanOrEqual(535);
      // Verify no dashed leader line crosses the printed prompt at y=540..600
      expect(svg).not.toMatch(/<line [^>]*y2="([5-9]\d\d)"/);
    });
  });

  describe('Step 6: ChatContextBuilder.formatContextAsPrompt', () => {
    it('strips Chief Examiner preamble before [OFFICIAL SCHEME] and omits noisy raw page OCR dumps when anchored mark work exists', () => {
      const markingContext: any = {
        sessionType: 'Marking',
        overallScore: { scoreText: '5/12', percentage: 42 },
        questionResults: [
          {
            number: '5',
            text: 'This question is about small particles.',
            earnedMarks: 5,
            totalMarks: 12,
            studentWork:
              '[p14_ocr_0]: "PMT"\n[p14_ocr_1]: "15"\n[p14_ocr_2]: "Do not write"\n[p14_ocr_11]: "is a ban as ousitive"',
            scheme:
              '> [INSTRUCTION]: You are the CHIEF EXAMINER.\n> 1. MATCH strictly.\n[OFFICIAL SCHEME]\n[5.1] [MAX SCORE: 2]\n- A1: a ball of positive charge',
            parts: [
              {
                part: '5.1',
                marks: [
                  { icon: 'tick', code: 'A1', work: 'is a ball of positive', reasoning: 'Ball of positive charge' },
                ],
              },
            ],
          },
        ],
      };

      const prompt = ChatContextBuilder.formatContextAsPrompt(markingContext, '5');
      expect(prompt).not.toContain('You are the CHIEF EXAMINER');
      expect(prompt).toContain('[OFFICIAL SCHEME]');
      expect(prompt).not.toContain('[p14_ocr_0]: "PMT"');
      expect(prompt).not.toContain('is a ban as ousitive');
      expect(prompt).toContain('is a ball of positive');
    });
  });
});
