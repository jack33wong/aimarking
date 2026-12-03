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
      expect(result).toContain('## STUDENT INSTRUCTION (USER REQUEST)');
      expect(result).toContain('mark usine marking scheme and strict');
      expect(result).toContain('strict');
    });

    it('returns empty string for empty or system upload placeholders', () => {
      expect(MarkingPromptService.formatStudentInstruction('')).toBe('');
      expect(MarkingPromptService.formatStudentInstruction(undefined)).toBe('');
      expect(MarkingPromptService.formatStudentInstruction('Uploaded document for analysis')).toBe('');
      expect(MarkingPromptService.formatStudentInstruction('I have uploaded 1 file(s) for marking.')).toBe('');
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
