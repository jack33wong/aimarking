import { parseExamPaperHint } from '../services/marking/MarkingSchemeOrchestrationService.js';
import { MarkingPromptService } from '../services/marking/MarkingPromptService.js';
import { AnnotationCollisionService } from '../services/marking/AnnotationCollisionService.js';
import { ChatContextBuilder } from '../services/marking/ChatContextBuilder.js';
import { latexToPlainText } from '../utils/TextNormalizationUtils.js';
import { buildContextualSystemPrompt } from '../config/prompts/contextual_system_prompt.js';

describe('Log analysis fixes (hint parsing, student instruction forwarding, MATCHED collision separation)', () => {
  describe('parseExamPaperHint', () => {
    it('extracts paperCode and examSeries from combined CIE hint like "0580/23 May/June 2026"', () => {
      expect(parseExamPaperHint('0580/23 May/June 2026')).toEqual({
        paperCode: '0580/23',
        examSeries: 'May/June 2026'
      });
    });

    it('extracts bare paperCode without series and normalizes hyphens to slashes', () => {
      expect(parseExamPaperHint('0580/23')).toEqual({ paperCode: '0580/23', examSeries: undefined });
      expect(parseExamPaperHint('1ma1-1h June 2024')).toEqual({
        paperCode: '1MA1/1H',
        examSeries: 'June 2024'
      });
    });

    it('preserves WJEC hyphenated paper codes with optional series', () => {
      expect(parseExamPaperHint('C700U10-1 Summer 2025')).toEqual({
        paperCode: 'C700U10-1',
        examSeries: 'Summer 2025'
      });
    });

    it('rejects plain words and bare 4-digit years', () => {
      expect(parseExamPaperHint('GCSE Maths')).toEqual({});
      expect(parseExamPaperHint('2026')).toEqual({});
      expect(parseExamPaperHint('')).toEqual({});
    });
  });

  describe('MarkingPromptService.formatStudentInstruction', () => {
    it('formats real user instructions with strictness guidance', () => {
      const result = MarkingPromptService.formatStudentInstruction(
        'mark usine marking scheme and strict cuz i have mocks tmrw and wanna see my weakness'
      );
      expect(result).toContain('## MANDATORY USER INSTRUCTIONS (FOLLOW STRICTLY)');
      expect(result).toContain('mark usine marking scheme and strict');
      expect(result).toContain('strict');
    });

    it('returns empty string for empty or system upload placeholders', () => {
      expect(MarkingPromptService.formatStudentInstruction('')).toBe('');
      expect(MarkingPromptService.formatStudentInstruction(undefined)).toBe('');
      expect(MarkingPromptService.formatStudentInstruction('Uploaded document for analysis')).toBe('');
      expect(MarkingPromptService.formatStudentInstruction('I have uploaded 1 file(s) for marking.')).toBe('');
    });

    it('preserves multi-sentence student instructions up to 1500 characters without premature truncation', () => {
      const longNote =
        'Mark this according to Cambridge 2059 Pak Studies P1 paper. ' +
        'Except question 1B which was an MCQ, so add +1 for part B. ' +
        'For the 10 marker questions, because my hand was in pain, I swapped the answers: ' +
        'I wrote the refugee answer in Ayub Khan and Ayub Khan in refugee. ' +
        'Also I wrote Ayub Khan in bullet points — do not cut marks because of this. '.repeat(4);
      expect(longNote.length).toBeGreaterThan(400);
      expect(longNote.length).toBeLessThan(1500);
      const result = MarkingPromptService.formatStudentInstruction(longNote);
      expect(result).toContain('swapped the answers');
      expect(result).toContain('do not cut marks because of this.');
      expect(result).not.toContain('…');

      const hugeNote = 'word '.repeat(400); // 2000 chars
      const truncated = MarkingPromptService.formatStudentInstruction(hugeNote);
      expect(truncated).toContain('…');
    });
  });

  describe('AnnotationCollisionService.resolveCollisions', () => {
    it('separates duplicate MATCHED annotations sharing the same OCR block (e.g. Q8 M0 & A0 at (72, 1330))', () => {
      const annotations: any[] = [
        {
          text: 'M0',
          action: 'cross',
          subQuestion: '8a',
          pageIndex: 6,
          ocr_match_status: 'MATCHED',
          linked_ocr_id: 'p6_ocr_8',
          bbox: [72, 1330, 80, 30]
        },
        {
          text: 'A0',
          action: 'cross',
          subQuestion: '8a',
          pageIndex: 6,
          ocr_match_status: 'MATCHED',
          linked_ocr_id: 'p6_ocr_8',
          bbox: [72, 1330, 80, 30]
        }
      ];

      const resolved = AnnotationCollisionService.resolveCollisions(annotations);
      expect(resolved[0].bbox[1]).toBe(1330);
      expect(resolved[1].bbox[1]).toBeGreaterThanOrEqual(1330 + 48);
    });

    it('keeps non-colliding MATCHED annotations immovable', () => {
      const annotations: any[] = [
        {
          text: 'M1',
          action: 'tick',
          subQuestion: '11',
          pageIndex: 7,
          ocr_match_status: 'MATCHED',
          linked_ocr_id: 'p7_ocr_21',
          bbox: [204, 1580, 80, 30]
        },
        {
          text: 'A1',
          action: 'tick',
          subQuestion: '11',
          pageIndex: 7,
          ocr_match_status: 'MATCHED',
          linked_ocr_id: 'p7_ocr_23',
          bbox: [1311, 2048, 80, 30]
        }
      ];

      const resolved = AnnotationCollisionService.resolveCollisions(annotations);
      expect(resolved[0].bbox[1]).toBe(1580);
      expect(resolved[1].bbox[1]).toBe(2048);
    });

    it('cascades cleanly when 3 MATCHED annotations share the same OCR block', () => {
      const annotations: any[] = [
        { text: 'M1', pageIndex: 2, ocr_match_status: 'MATCHED', linked_ocr_id: 'p2_ocr_1', bbox: [100, 500, 60, 25] },
        { text: 'M1', pageIndex: 2, ocr_match_status: 'MATCHED', linked_ocr_id: 'p2_ocr_1', bbox: [100, 500, 60, 25] },
        { text: 'A1', pageIndex: 2, ocr_match_status: 'MATCHED', linked_ocr_id: 'p2_ocr_1', bbox: [100, 500, 60, 25] }
      ];

      const resolved = AnnotationCollisionService.resolveCollisions(annotations);
      const ys = resolved.map(a => a.bbox[1]);
      expect(ys[0]).toBe(500);
      expect(ys[1]).toBeGreaterThanOrEqual(ys[0] + 48);
      expect(ys[2]).toBeGreaterThanOrEqual(ys[1] + 48);
    });

    it('does not domino-push subsequent lines when two MATCHED ticks share the same line_id & action (Q13ai B1+B1 -> B0)', () => {
      const annotations: any[] = [
        {
          line_id: 'p0_q13_line_1',
          text: 'B1',
          action: 'tick',
          subQuestion: '13ai',
          pageIndex: 5,
          ocr_match_status: 'MATCHED',
          linked_ocr_id: 'p0_ocr_7',
          bbox: [123, 240, 800, 65]
        },
        {
          line_id: 'p0_q13_line_1',
          text: 'B1',
          action: 'tick',
          subQuestion: '13ai',
          pageIndex: 5,
          ocr_match_status: 'MATCHED',
          linked_ocr_id: 'p0_ocr_7',
          bbox: [123, 240, 800, 65]
        },
        {
          line_id: 'p0_q13_line_2',
          text: 'B0',
          action: 'cross',
          subQuestion: '13ai',
          pageIndex: 5,
          ocr_match_status: 'MATCHED',
          linked_ocr_id: 'p0_ocr_9',
          bbox: [124, 313, 520, 48]
        },
        {
          line_id: 'p0_q13_line_4',
          text: 'B1',
          action: 'tick',
          subQuestion: '13aii',
          pageIndex: 5,
          ocr_match_status: 'MATCHED',
          linked_ocr_id: 'p0_ocr_16',
          bbox: [136, 438, 120, 40]
        }
      ];

      const resolved = AnnotationCollisionService.resolveCollisions(annotations);
      const b0 = resolved.find(a => a.text === 'B0');
      const steamB1 = resolved.find(a => a.subQuestion === '13aii');
      // B0 stays on line 2 (y=313) instead of being domino-pushed to y=386 into 13aii
      expect(b0.bbox[1]).toBe(313);
      // 13aii steam tick stays at y=438 instead of being pushed down to y=495
      expect(steamB1.bbox[1]).toBe(438);
    });

    it('orders M1 above A1 when both sit on the same horizontal band (Q7bii)', () => {
      const annotations: any[] = [
        {
          line_id: 'p0_q7_line_5',
          text: 'A1',
          action: 'tick',
          subQuestion: '7bii',
          pageIndex: 0,
          ocr_match_status: 'MATCHED',
          linked_ocr_id: 'p0_ocr_16',
          bbox: [681, 753, 80, 46]
        },
        {
          line_id: 'p0_q7_line_3',
          text: 'M1',
          action: 'tick',
          subQuestion: '7bii',
          pageIndex: 0,
          ocr_match_status: 'MATCHED',
          linked_ocr_id: 'p0_ocr_15',
          bbox: [619, 755, 80, 46]
        }
      ];

      const resolved = AnnotationCollisionService.resolveCollisions(annotations);
      const m1 = resolved.find(a => a.text === 'M1');
      const a1 = resolved.find(a => a.text === 'A1');
      expect(m1.bbox[1]).toBeLessThan(a1.bbox[1]);
    });

    it('clamps shifted MATCHED annotations inside their sub-question zone floor', () => {
      const annotations: any[] = [
        {
          line_id: 'p0_line_1',
          text: 'M1',
          action: 'tick',
          subQuestion: '13ai',
          pageIndex: 0,
          ocr_match_status: 'MATCHED',
          linked_ocr_id: 'p0_ocr_1',
          bbox: [100, 300, 120, 50]
        },
        {
          line_id: 'p0_line_2',
          text: 'A0',
          action: 'cross',
          subQuestion: '13ai',
          pageIndex: 0,
          ocr_match_status: 'MATCHED',
          linked_ocr_id: 'p0_ocr_1',
          bbox: [100, 305, 120, 50]
        }
      ];
      const semanticZones = {
        '13ai': [{ startY: 290, endY: 370, pageIndex: 0 }]
      };

      const resolved = AnnotationCollisionService.resolveCollisions(annotations, semanticZones);
      const a0 = resolved.find(a => a.text === 'A0');
      expect(a0.bbox[1]).toBeLessThanOrEqual(370 - 50 - 5);
    });
  });

  describe('SVGOverlayService ink-aware & right-edge placement', () => {
    it('places full-width line badge strictly above the student line instead of stamping over handwriting (Q13ai)', async () => {
      const { SVGOverlayService } = await import('../services/marking/svgOverlayService.js');
      const annotations: any[] = [
        {
          line_id: 'p0_q13_line_1',
          action: 'tick',
          text: 'B1 B1',
          subQuestion: '13ai',
          pageIndex: 0,
          ocr_match_status: 'MATCHED',
          bbox: [123, 240, 1450, 65] // spans past 90% of 1650px width
        }
      ];
      const studentWorkRects = [{ x: 123, y: 240, w: 1450, h: 65 }];
      const svg = (SVGOverlayService as any).createSVGOverlay(
        annotations,
        1650,
        2400,
        { width: 1650, height: 2400 },
        undefined,
        undefined,
        false,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        studentWorkRects
      );
      const yMatch = svg.match(/<text[^>]*\by="([\d.]+)"[^>]*>✓<\/text>/);
      expect(yMatch).toBeTruthy();
      const renderedY = parseFloat(yMatch![1]);
      // Must be strictly above y=240 (student line top), not overlapping [240..305]
      expect(renderedY).toBeLessThan(240);
    });

    it('nudges badge right off trailing ink onto clean paper (Q7a "ball")', async () => {
      const { SVGOverlayService } = await import('../services/marking/svgOverlayService.js');
      const annotations: any[] = [
        {
          line_id: 'p0_q7_line_1',
          action: 'tick',
          text: 'B1',
          subQuestion: '7a',
          pageIndex: 0,
          ocr_match_status: 'MATCHED',
          bbox: [240, 456, 360, 46] // ends at x=600; simulated ink extends to x=670
        }
      ];
      const fakeInkMap = {
        getInkDensity: (rx: number, _ry: number, rw: number, _rh: number) => {
          // Simulate trailing handwritten "ball" ink occupying x in [580, 680]
          const overlap = Math.max(0, Math.min(rx + rw, 680) - Math.max(rx, 580));
          return overlap > 0 ? 0.12 : 0.01;
        }
      };
      const svg = (SVGOverlayService as any).createSVGOverlay(
        annotations,
        1650,
        2400,
        { width: 1650, height: 2400 },
        undefined,
        undefined,
        false,
        undefined,
        false,
        fakeInkMap
      );
      const xMatch = svg.match(/<text[^>]*\bx="([\d.]+)"[^>]*>✓<\/text>/);
      expect(xMatch).toBeTruthy();
      const renderedX = parseFloat(xMatch![1]);
      expect(renderedX).toBeGreaterThanOrEqual(680);
    });
  });

  describe('Follow-up chat mistake grounding & fraction formatting', () => {
    it('parenthesizes compound fractions in latexToPlainText while keeping simple fractions clean', () => {
      expect(latexToPlainText('\\frac{6 + 5y}{y - 2}')).toBe('(6 + 5y)/(y - 2)');
      expect(latexToPlainText('\\frac{-6 + 5y}{y - 2}')).toBe('(-6 + 5y)/(y - 2)');
      expect(latexToPlainText('\\frac{9}{50}')).toBe('9/50');
      expect(latexToPlainText('\\frac{-3}{2}')).toBe('-3/2');
      expect(latexToPlainText('2\\frac{4}{5}')).toBe('2 4/5');
    });

    it('includes anchored student work line (m.work) on each mark in ChatContextBuilder.formatContextAsPrompt', () => {
      const prompt = ChatContextBuilder.formatContextAsPrompt(
        {
          sessionType: 'Marking',
          totalQuestionsMarked: 1,
          overallScore: { awardedMarks: 5, totalMarks: 6, percentage: 83, scoreText: '5/6' },
          examPapers: [],
          questionResults: [
            {
              number: '17',
              text: 'Rearrange y = 2(x - 3)/(x - 5) to write x in terms of y.',
              earnedMarks: 5,
              totalMarks: 6,
              studentWork: 'x = (-6 + 5y)/(y - 2)\n(6 + 5y)/(y - 2)',
              parts: [
                {
                  part: 'b',
                  marks: [
                    {
                      icon: '✗',
                      code: 'A0',
                      work: '(6 + 5y)/(y - 2)',
                      reasoning: 'Sign error in numerator; Ans: (5y-6)/(y-2)'
                    }
                  ]
                }
              ]
            }
          ],
          followUpHistory: []
        } as any,
        'Explain Question 17: where did my working go wrong?'
      );

      expect(prompt).toContain('[✗] A0 on "(6 + 5y)/(y - 2)" (Sign error in numerator; Ans: (5y-6)/(y-2))');
    });

    it('includes mistake-grounding rule in maths contextual system prompt', () => {
      const sysPrompt = buildContextualSystemPrompt('MATHS');
      expect(sysPrompt).toContain('Explaining Marked Paper Mistakes');
      expect(sysPrompt).toContain('NEVER invent fake exam-board formatting rules');
    });
  });
});
