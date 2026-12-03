import { describe, it, expect } from '@jest/globals';
import { englishLoRSystemPrompt } from '../config/prompts/english_lor_marking_prompt.js';
import { buildContextualSystemPrompt } from '../config/prompts/contextual_system_prompt.js';
import { enrichAnnotationsWithPositions } from '../services/marking/AnnotationEnrichmentService.js';
import { buildLoRCustomPromptSummary } from '../services/sessionManagementService.js';

describe('English LoR Essay Accuracy, Grounding & Annotation Anchoring', () => {
  it('enforces PAF check, AO6 sentence-demarcation calibration, AO6 punctuation tags, and verbatim quotes in English LoR prompt', () => {
    const prompt = englishLoRSystemPrompt('ENGLISH_LANGUAGE');

    expect(prompt).toContain('PURPOSE, AUDIENCE & FORM (PAF) CHECK');
    expect(prompt).toContain('AO6 SENTENCE DEMARCATION CALIBRATION');
    expect(prompt).toContain('MATCH ON-SCRIPT AO6 ANNOTATIONS TO FEEDBACK');
    expect(prompt).toContain('STRICT VERBATIM QUOTE GROUNDING');
  });

  it('instructs follow-up chat not to repeat [SHOW_WORK_Q:X] on consecutive turns or brief mark-split queries', () => {
    const chatPrompt = buildContextualSystemPrompt('ENGLISH_LANGUAGE');

    expect(chatPrompt).toContain('immediately preceding reply');
    expect(chatPrompt).toContain('brief score/mark-split question');
  });

  it('anchors AO6 Spelling circle onto "suceed" after interior gapped OCR blocks ("ya", "MUST") instead of boxing "you MUST"', () => {
    // Reproduces Page 2 of session sub-1796318851298-81oqft:
    // Line reads: "teaching kids that you MUST suceed and"
    // Mathpix emitted p1_ocr_67 spanning "that ... suceed and" with text "bhab suceed and",
    // while emitting "ya" (p1_ocr_68) and "MUST" (p1_ocr_69) as interior sibling blocks.
    const pageDimensions = new Map<number, { width: number; height: number }>([
      [1, { width: 1000, height: 1400 }]
    ]);

    const stepsDataForMapping = [
      {
        id: 'p1_ocr_67',
        pageIndex: 1,
        text: 'bhab suceed and',
        isHandwritten: true,
        bbox: [400, 500, 500, 40] // x: 400..900 (covers "that you MUST suceed and")
      },
      {
        id: 'p1_ocr_68',
        pageIndex: 1,
        text: 'ya',
        isHandwritten: true,
        bbox: [510, 502, 50, 36] // x: 510..560
      },
      {
        id: 'p1_ocr_69',
        pageIndex: 1,
        text: 'MUST',
        isHandwritten: true,
        bbox: [575, 500, 145, 40] // x: 575..720
      }
    ];

    const annotations = [
      {
        pageIndex: 1,
        line_id: 'p1_q5_line_12',
        linked_ocr_id: 'p1_ocr_67',
        ocr_match_status: 'MATCHED',
        subQuestion: '',
        action: 'circle',
        text: '[AO6] Spelling',
        student_text: 'suceed',
        reasoning: "Spelling: 'suceed' -> 'succeed'"
      }
    ] as any[];

    const enriched = enrichAnnotationsWithPositions(
      annotations,
      stepsDataForMapping,
      '5',
      1,
      pageDimensions
    );

    expect(enriched).toHaveLength(1);
    const [bx, , bw] = enriched[0].bbox!;
    // Must start at or after the right edge of "MUST" (x = 720), NOT over "you MUST" (x ~ 550)
    expect(bx).toBeGreaterThanOrEqual(715);
    expect(bx + bw).toBeLessThanOrEqual(905);
    // Clean vision-verified student_text must be preserved (NOT overwritten by "bhab suceed and")
    expect(enriched[0].studentText).toBe('suceed');
    expect(enriched[0].student_text).toBe('suceed');
  });

  it('preserves clean AI student_text for English AO annotations instead of noisy raw OCR ("E100", "robe ?")', () => {
    const pageDimensions = new Map<number, { width: number; height: number }>([
      [0, { width: 1000, height: 1400 }]
    ]);

    const stepsDataForMapping = [
      {
        id: 'p0_ocr_60',
        pageIndex: 0,
        text: '" Mum ! Dad ! Can you buy me robe ? "',
        isHandwritten: true,
        bbox: [150, 820, 620, 42]
      },
      {
        id: 'p0_ocr_24',
        pageIndex: 0,
        text: 'E100',
        isHandwritten: true,
        bbox: [200, 300, 90, 36]
      }
    ];

    const annotations = [
      {
        pageIndex: 0,
        linked_ocr_id: 'p0_ocr_60',
        ocr_match_status: 'MATCHED',
        subQuestion: '',
        action: 'tick',
        text: '[AO5 L3]',
        student_text: '"Mum! Dad! Can you buy me robux?"',
        reasoning: 'Effective dialogue illustrating parental pressure'
      },
      {
        pageIndex: 0,
        linked_ocr_id: 'p0_ocr_24',
        ocr_match_status: 'MATCHED',
        subQuestion: '',
        action: 'tick',
        text: '[AO5 L3]',
        student_text: '£100',
        reasoning: 'Clear contrast highlighting escalating costs'
      }
    ] as any[];

    const enriched = enrichAnnotationsWithPositions(
      annotations,
      stepsDataForMapping,
      '5',
      0,
      pageDimensions
    );

    expect(enriched).toHaveLength(2);
    const dialogueAnno = enriched.find(a => a.linked_ocr_id === 'p0_ocr_60');
    const costAnno = enriched.find(a => a.linked_ocr_id === 'p0_ocr_24');
    expect(dialogueAnno?.studentText).toBe('"Mum! Dad! Can you buy me robux?"');
    expect(costAnno?.studentText).toBe('£100');
  });

  it('builds a direct initial chat summary with AO5/AO6 marks and short feedback when user asks in customText', () => {
    const mockResults = [
      {
        questionNumber: '5',
        rubricEvaluation: {
          awardedMarks: 23,
          maxMarks: 40,
          levelLabel: 'Level 3 (Consistent, Clear)',
          aoBreakdown: [
            { ao: 'AO5', awardedMarks: 14, maxMarks: 24, level: 3, levelLabel: 'Level 3 (Consistent, Clear)' },
            { ao: 'AO6', awardedMarks: 9, maxMarks: 16, level: 3, levelLabel: 'Level 3 (Mostly Secure)' }
          ],
          coaching: {
            rationale: '**Engaging headline**: Topical subheadings hook the reader. | **Clear progression**: Logical flow.',
            nextLevelGap: '**Match audience**: Address college readers, not parents. | **Fix comma splices**: Use full stops or semicolons.'
          }
        }
      }
    ] as any[];

    const summary = buildLoRCustomPromptSummary(
      mockResults,
      'Mark using AQA English language paper 2 section B question 5 mark scheme. Give an AO5 mark out of 24 and an AO6 mark out of 16. Give simple short feedback positive and improvement'
    );

    expect(summary).toContain('**Question 5 — 23/40**');
    expect(summary).toContain('**AO5**: **14/24**');
    expect(summary).toContain('**AO6**: **9/16**');
    expect(summary).toContain('**What worked:**');
    expect(summary).toContain('**To improve:**');

    // Should stay empty when no customText is provided (so PerformanceSummaryPanel is not duplicated)
    expect(buildLoRCustomPromptSummary(mockResults, '')).toBe('');
  });
});
