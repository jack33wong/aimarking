import {
  parseMarkingScope,
  applyScopeAndBlankPageHandling,
  isDeterministicPreCheckPauseIntent,
  hasTypedStudentAnswerInText,
  hasExplicitPreCheckCue,
  resolveUploadInstructionIntent
} from '../services/marking/MarkingScopeUtils.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import { calculateOverallScore, extractQuestionsFromClassification } from '../services/marking/MarkingHelpers.js';
import {
  buildUnattemptedQuestionResult,
  normalizeUnattemptedSubQuestionAnnotations,
  executeMarkingForQuestion
} from '../services/marking/MarkingExecutor.js';
import { AnnotationLinker } from '../services/marking/core/AnnotationLinker.js';
import { enrichAnnotationsWithPositions } from '../services/marking/AnnotationEnrichmentService.js';
import { SVGOverlayService } from '../services/marking/svgOverlayService.js';
import markingSchemePrompt from '../config/prompts/marking_scheme_system_prompt.js';
import { UNIVERSAL_BYOMS_MARKING_SYSTEM_PROMPT } from '../config/prompts/universal_byoms_marking_prompt.js';
import markingBasicPrompt from '../config/prompts/marking_basic_system_prompt.js';
import markingFallbackPrompt from '../config/prompts/marking_fallback_system_prompt.js';

describe('1. Scope-Aware Blank Question Page Handling', () => {
  it('parses explicit page and question scopes from Student Input', () => {
    expect(parseMarkingScope('only mark to page 8')).toEqual({
      type: 'pages',
      minPage: 1,
      maxPage: 8,
      label: 'Pages 1–8'
    });

    expect(parseMarkingScope('Please mark Q1-Q12')).toEqual({
      type: 'questions',
      minQuestion: 1,
      maxQuestion: 12,
      label: 'Q1–Q12'
    });

    expect(parseMarkingScope('mark pages 3 to 7')).toEqual({
      type: 'pages',
      minPage: 3,
      maxPage: 7,
      label: 'Pages 3–7'
    });

    expect(parseMarkingScope('only mark Q3, Q5, Q7')).toEqual({
      type: 'questions',
      questionNumbers: new Set([3, 5, 7]),
      label: 'Q3, Q5, Q7'
    });

    // Paper codes or generic input without scope cues return null
    expect(parseMarkingScope('Edexcel 1MA1/1F June 2023')).toBeNull();
    expect(parseMarkingScope('')).toBeNull();
    expect(parseMarkingScope(undefined)).toBeNull();
  });

  it('unscoped partial paper keeps blank mapped question pages in Marking Mode (never [PIPELINE-META])', () => {
    const allClassificationResults: any[] = [
      { pageIndex: 0, result: { category: 'frontPage', questions: [] } },
      { pageIndex: 1, result: { category: 'questionAnswer', questions: [{ questionNumber: '1', studentWork: '2+2=4' }] } },
      { pageIndex: 2, result: { category: 'questionOnly', questions: [{ questionNumber: '2', text: 'Find x' }] } },
      { pageIndex: 3, result: { category: 'questionOnly', questions: [] } } // genuine blank filler page
    ];

    const { excludedPageIndices, preservedBlankQuestionPageIndices } = applyScopeAndBlankPageHandling({
      allClassificationResults,
      markingScope: null,
      hasAnyStudentWork: true,
      ejectedPureReferenceFiles: false
    });

    expect(excludedPageIndices).toEqual([]);
    expect(preservedBlankQuestionPageIndices).toEqual([2]);
    // Page 2 stays in Marking Mode with isUnattempted=true
    expect(allClassificationResults[2].result.category).toBe('questionAnswer');
    expect(allClassificationResults[2].result.questions).toHaveLength(1);
    expect(allClassificationResults[2].result.questions[0].isUnattempted).toBe(true);
    // Page 3 (no mapped questions) safely becomes metadata
    expect(allClassificationResults[3].result.category).toBe('metadata');
  });

  it('scoped partial paper excludes out-of-scope pages and labels overallScoreText with scope', () => {
    const scope = parseMarkingScope('only mark to page 8')!;
    const allClassificationResults: any[] = Array.from({ length: 10 }, (_, idx) => ({
      pageIndex: idx,
      result: {
        category: idx < 8 ? 'questionAnswer' : 'questionOnly',
        questions: [{ questionNumber: String(idx + 1), text: `Question ${idx + 1}` }]
      }
    }));

    const { excludedPageIndices } = applyScopeAndBlankPageHandling({
      allClassificationResults,
      markingScope: scope,
      hasAnyStudentWork: true,
      ejectedPureReferenceFiles: false
    });

    // Pages 9 and 10 (0-based indices 8, 9) are excluded
    expect(excludedPageIndices).toEqual([8, 9]);
    expect(allClassificationResults[8].result.category).toBe('metadata');
    expect(allClassificationResults[8].result._excludedByScope).toBe(true);
    expect(allClassificationResults[8].result.questions).toEqual([]);
    expect(allClassificationResults[7].result.category).toBe('questionAnswer');

    const mockResults: any[] = [
      { questionNumber: '1', score: { awardedMarks: 14, totalMarks: 20 } },
      { questionNumber: '2', score: { awardedMarks: 12, totalMarks: 18 } }
    ];
    const overall = calculateOverallScore(mockResults, scope.label);
    expect(overall.overallScoreText).toBe('26/38 (Pages 1–8)');
  });

  it('100% blank paper preserves questionOnly routing without promoting to Marking Mode', () => {
    const allClassificationResults: any[] = [
      { pageIndex: 0, result: { category: 'questionOnly', questions: [{ questionNumber: '1', text: 'Solve x' }] } },
      { pageIndex: 1, result: { category: 'questionOnly', questions: [{ questionNumber: '2', text: 'Solve y' }] } }
    ];

    const { preservedBlankQuestionPageIndices } = applyScopeAndBlankPageHandling({
      allClassificationResults,
      markingScope: null,
      hasAnyStudentWork: false,
      ejectedPureReferenceFiles: false
    });

    expect(preservedBlankQuestionPageIndices).toEqual([]);
    expect(allClassificationResults.every(r => r.result.category === 'questionOnly')).toBe(true);
  });

  it('scoped marking (attempted_only, question exclusion, or page/question range) excludes blank questions from denominator and suppresses Not attempted annotations', () => {
    const attemptedScope = parseMarkingScope('Only mark attempted questions')!;
    expect(attemptedScope).toEqual({
      type: 'attempted_only',
      label: 'Attempted Questions Only'
    });

    const excludeScope = parseMarkingScope('skip question 5')!;
    expect(excludeScope).toEqual({
      type: 'questions',
      excludedQuestionNumbers: new Set([5]),
      label: 'Excluding Q5'
    });

    const allClassificationResults: any[] = [
      { pageIndex: 0, result: { category: 'questionAnswer', questions: [{ questionNumber: '1', studentWork: 'x = 4' }] } },
      { pageIndex: 1, result: { category: 'questionOnly', questions: [{ questionNumber: '2', text: 'Blank Q2' }] } },
      {
        pageIndex: 2,
        result: {
          category: 'questionAnswer',
          questions: [
            { questionNumber: '3', studentWork: 'y = 10' },
            { questionNumber: '4', text: 'Blank Q4 on shared page', studentWork: '', studentWorkLines: [] }
          ]
        }
      }
    ];

    const { excludedPageIndices, preservedBlankQuestionPageIndices } = applyScopeAndBlankPageHandling({
      allClassificationResults,
      markingScope: attemptedScope,
      hasAnyStudentWork: true,
      ejectedPureReferenceFiles: false
    });

    // Blank page 1 (Q2) is excluded as metadata (NOT promoted to questionAnswer with isUnattempted)
    expect(excludedPageIndices).toEqual([1]);
    expect(preservedBlankQuestionPageIndices).toEqual([]);
    expect(allClassificationResults[1].result.category).toBe('metadata');
    expect(allClassificationResults[1].result.questions).toEqual([]);
    // Shared page 2 keeps attempted Q3 and strips unattempted Q4
    expect(allClassificationResults[2].result.questions.map((q: any) => q.questionNumber)).toEqual(['3']);
  });

  it('detects pre-check pause intent ("check hand written only" / "first confirm if u can see the handwriting") and resolves LLM intent with CTA reply without starting marking', async () => {
    expect(isDeterministicPreCheckPauseIntent('check hand written only')).toBe(true);
    expect(
      isDeterministicPreCheckPauseIntent(
        'Okay so this is my solved paper I will send the mark scheme but first confirm if u can see the handwriting'
      )
    ).toBe(true);
    expect(isDeterministicPreCheckPauseIntent('only mark Q1 to Q4')).toBe(false);

    const spy = jest.spyOn(ModelProvider, 'callGeminiText').mockResolvedValue({
      content: JSON.stringify({
        action: 'PAUSE_FOR_CHECK',
        checkType: 'HANDWRITING_READABILITY',
        checkReply: '✅ Your handwriting is clearly visible across 14 of 20 pages on 0610_s26_qp_41.pdf (Cambridge IGCSE Biology 0610/41). Marking is paused — click below when ready!',
        scopeMode: 'FULL_PAPER',
        includePages: [],
        includeQuestions: [],
        excludeQuestions: [],
        scopeLabel: ''
      }),
      usageTokens: 120
    } as any);

    const res = await resolveUploadInstructionIntent({
      customText: 'check hand written only',
      geometrySummary: {
        totalPages: 20,
        handwrittenPageCount: 14,
        handwrittenOneBasedPages: [2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 14, 15, 17, 18],
        acceptableQualityPageCount: 20,
        detectedSubjectName: 'Biology',
        paperCodeHint: '0610/41',
        examBoardHint: 'CIE',
        fileNames: ['0610_s26_qp_41.pdf'],
        hasUploadedMarkingScheme: false,
        requiresExternalMarkingScheme: true
      }
    });

    expect(res.action).toBe('PAUSE_FOR_CHECK');
    expect(res.checkReply).toContain('14 of 20 pages');

    // When bypassPreCheckPause is true (user clicked CTA button), it proceeds with MARK_NOW
    spy.mockRestore();
  });

  it('never false-triggers HANDWRITING_READABILITY pause when student uploads a printed question sheet (0 handwriting) and types their own answer ("my anwser: ... mark /6")', async () => {
    const nat5HistoryPrompt =
      'nat 5 history Explain the reasons why there was a decline in heavy industry in Scotland after the Great War. ' +
      'my anwser: there was a lack of demand becuase the war had ended therefore no one needed or wanted things they previously needed for the war like ships and munitions. ' +
      'it was often cheaper to producde things like ships steel and munitions elsewhere this meant that scottish heavy industry suffered becuase of this. ' +
      'the lack of modernisation in scottish industry made them decline becuase they were old and slow and expensive at making coal munitons and ships mark /6 i know i did 3 i just wanna see if theyre right';

    expect(hasTypedStudentAnswerInText(nat5HistoryPrompt)).toBe(true);
    expect(hasExplicitPreCheckCue(nat5HistoryPrompt)).toBe(false);
    expect(isDeterministicPreCheckPauseIntent(nat5HistoryPrompt)).toBe(false);

    // Even if the LLM erroneously returns PAUSE_FOR_CHECK (HANDWRITING_READABILITY), the guardrail overrides it to MARK_NOW + containsTypedAnswer: true
    const spy = jest.spyOn(ModelProvider, 'callGeminiText').mockResolvedValue({
      content: JSON.stringify({
        action: 'PAUSE_FOR_CHECK',
        checkType: 'HANDWRITING_READABILITY',
        checkReply: 'I noticed 0 of 1 pages with readable handwriting detected. Could you confirm if the image is clear?',
        containsTypedAnswer: false,
        scopeMode: 'FULL_PAPER',
        includePages: [],
        includeQuestions: [],
        excludeQuestions: [],
        scopeLabel: ''
      }),
      usageTokens: 175
    } as any);

    const res = await resolveUploadInstructionIntent({
      customText: nat5HistoryPrompt,
      geometrySummary: {
        totalPages: 1,
        handwrittenPageCount: 0,
        handwrittenOneBasedPages: [],
        acceptableQualityPageCount: 1,
        detectedSubjectName: 'History',
        fileNames: ['images (22).jpg'],
        hasUploadedMarkingScheme: false,
        requiresExternalMarkingScheme: true
      }
    });

    expect(res.action).toBe('MARK_NOW');
    expect(res.containsTypedAnswer).toBe(true);

    spy.mockRestore();
  });

  it('never misclassifies a pasted exam question prompt (without student answer) as containsTypedAnswer=true even if preFlight LLM hallucinates it', async () => {
    const pastedIgcseQuestion =
      'English language A question: How does the writer present the importance of money and possessions in The Necklace?\n' +
      'In your answer, you should write about:\n' +
      'how money and possessions are described\n' +
      'how the people in the story are affected by money and possessions\n' +
      'the use of language and structure.\n' +
      'You should support your answer with close reference to the story, including brief quotations.\n' +
      '(30)\n' +
      '(Total for Question 1 = 30 marks)';

    expect(hasTypedStudentAnswerInText(pastedIgcseQuestion)).toBe(false);

    // Simulate preFlight LLM falsely returning containsTypedAnswer: true when the uploaded essay PDF has 0 handwritten pages
    const spy = jest.spyOn(ModelProvider, 'callGeminiText').mockResolvedValue({
      content: JSON.stringify({
        action: 'MARK_NOW',
        checkType: null,
        checkReply: '',
        containsTypedAnswer: true,
        scopeMode: 'FULL_PAPER',
        includePages: [],
        includeQuestions: [],
        excludeQuestions: [],
        scopeLabel: ''
      }),
      usageTokens: 120
    } as any);

    const res = await resolveUploadInstructionIntent({
      customText: pastedIgcseQuestion,
      geometrySummary: {
        totalPages: 1,
        handwrittenPageCount: 0,
        handwrittenOneBasedPages: [],
        acceptableQualityPageCount: 1,
        detectedSubjectName: 'English Literature',
        fileNames: ['Untitled document (1).pdf', 'Screenshot 2026-12-03 at 09.25.37.png'],
        hasUploadedMarkingScheme: true,
        requiresExternalMarkingScheme: false
      }
    });

    expect(res.action).toBe('MARK_NOW');
    expect(res.containsTypedAnswer).toBe(false);

    spy.mockRestore();
  });
});

describe('2. Neutral UX for Unattempted Questions', () => {
  it('buildUnattemptedQuestionResult short-circuits to 0/max with neutral not_attempted pill and no cross', () => {
    const task: any = {
      questionNumber: '15',
      sourcePages: [10],
      pageDimensions: new Map([[10, { width: 1650, height: 2339 }]]),
      markingScheme: {
        totalMarks: 5,
        subQuestionMaxScores: { '15a': 2, '15b': 3 }
      }
    };
    const zones = {
      '15a': [{ pageIndex: 10, x: 150, startY: 300, width: 1200, endY: 700 }],
      '15b': [{ pageIndex: 10, x: 150, startY: 800, width: 1200, endY: 1200 }]
    };

    const res = buildUnattemptedQuestionResult(task, zones, 5);
    expect(res.score.awardedMarks).toBe(0);
    expect(res.score.totalMarks).toBe(5);
    expect(res.score.scoreText).toBe('0/5');
    expect(res.annotations).toHaveLength(2);
    expect(res.annotations.every((a: any) => a.action === 'not_attempted' && a.isUnattempted)).toBe(true);
    expect((res.annotations[0] as any).scoreBadgeText).toBe('0/2');
    expect((res.annotations[1] as any).scoreBadgeText).toBe('0/3');

    const svg = (SVGOverlayService as any).createSVGOverlay(
      res.annotations,
      1650,
      2339,
      { width: 1650, height: 2339 },
      [{ scoreText: '0/5' }]
    ) as string;

    expect(svg).toContain('Not attempted');
    expect(svg).toContain('0/2');
    expect(svg).toMatch(/<text[^>]*>0<\/text><line[^>]*\/><text[^>]*>5<\/text>/);
    expect(svg).not.toContain('✗');
  });

  it('normalizeUnattemptedSubQuestionAnnotations converts blank sub-question crosses into neutral pills', () => {
    const rawAnnos: any[] = [
      { action: 'tick', text: 'M1', subQuestion: '5a', pageIndex: 2, bbox: [200, 400, 300, 40] },
      { action: 'cross', text: 'M0', subQuestion: '5b', pageIndex: 2, reasoning: 'Not attempted', bbox: [0, 0, 0, 0] },
      { action: 'cross', text: 'A0', subQuestion: '5b', pageIndex: 2, reasoning: 'No attempt', bbox: [0, 0, 0, 0] }
    ];
    const stepsData = [
      { line_id: 'p2_q5_line_1', subQuestionLabel: '5a', text: '2x = 10' }
    ];
    const zones = {
      '5b': [{ pageIndex: 2, x: 150, startY: 900, width: 1200, endY: 1300 }]
    };
    const scheme = { totalMarks: 4, subQuestionMaxScores: { '5a': 2, '5b': 2 } };
    const dims = new Map([[2, { width: 1650, height: 2339 }]]);

    const normalized = normalizeUnattemptedSubQuestionAnnotations(rawAnnos, stepsData, zones, scheme, dims, 2);
    expect(normalized).toHaveLength(2);
    expect(normalized[0].action).toBe('tick');
    expect(normalized[1].action).toBe('not_attempted');
    expect(normalized[1].text).toBe('Not attempted');
    expect(normalized[1].scoreBadgeText).toBe('0/2');
  });
});

describe('3. PATH 3 Right-Edge Recovery, Shared line_id Stacking & VISUAL Diagram Anchoring', () => {
  it('PATH 3 anchors UNMATCHED lines to box.x + box.width + padding (never box center)', () => {
    const annotations: any[] = [
      {
        action: 'tick',
        text: 'M1',
        subQuestion: '3a',
        line_id: 'p0_q3_line_1',
        ocr_match_status: 'UNMATCHED',
        pageIndex: 0
      }
    ];
    const stepsData = [
      {
        line_id: 'p0_q3_line_1',
        pageIndex: 0,
        text: '3x + 5 = 20',
        bbox: [10, 30, 25, 4], // percentage: x=10, w=25 -> right edge = 35
        unit: 'percentage',
        isHandwritten: true
      }
    ];

    const out = AnnotationLinker.postProcess(annotations, stepsData, { questionNumber: '3', sourcePages: [0] }, {});
    // Must be to the right of box.x + box.width (35), NOT center (22.5)
    expect(out[0].visual_position.x).toBeGreaterThan(35);
    expect(out[0]._path3Recovered).toBe(true);
  });

  it('horizontally stacks marks targeting the same line_id with different actions without overlap', () => {
    const annotations: any[] = [
      { action: 'tick', text: 'M1', line_id: 'p0_q4_line_2', bbox: [200, 600, 300, 42] },
      { action: 'cross', text: 'A0', line_id: 'p0_q4_line_2', bbox: [200, 600, 300, 42] }
    ];

    const svg = (SVGOverlayService as any).createSVGOverlay(
      annotations,
      1650,
      2339,
      { width: 1650, height: 2339 }
    ) as string;

    const tickX = Number(svg.match(/<text x="([^"]+)"[^>]*>✓<\/text>/)![1]);
    const crossX = Number(svg.match(/<text x="([^"]+)"[^>]*>✗<\/text>/)![1]);
    // Cross must be placed strictly to the right of the tick + M1 badge
    expect(crossX).toBeGreaterThan(tickX + 80);
  });

  it('anchors VISUAL annotations to the diagram bounding box rather than nearby arithmetic working', () => {
    const annotations: any[] = [
      {
        action: 'tick',
        text: 'B1',
        subQuestion: '6a',
        line_id: 'p0_ocr_arith',
        linked_ocr_id: 'p0_ocr_arith',
        ocr_match_status: 'VISUAL',
        pageIndex: 0
      }
    ];
    const combinedBlocks: any[] = [
      {
        line_id: 'p0_ocr_arith',
        pageIndex: 0,
        text: '4 × 5 = 20',
        bbox: [150, 200, 220, 40],
        unit: 'pixels',
        isHandwritten: true
      },
      {
        line_id: 'p0_visual_drawing_6_1',
        pageIndex: 0,
        subQuestionLabel: '6a',
        text: '[DRAWING]',
        bbox: [20, 45, 50, 30], // percentage -> x=330, y=1052.55, w=825, h=701.7
        unit: 'percentage',
        isHandwritten: true
      }
    ];

    const enriched = enrichAnnotationsWithPositions(
      annotations,
      combinedBlocks,
      '6',
      0,
      new Map([[0, { width: 1650, height: 2339 }]])
    );

    expect(enriched[0].bbox[0]).toBeCloseTo(330, 0);
    expect(enriched[0].bbox[1]).toBeCloseTo(1052.55, 0);
    expect(enriched[0].bbox[2]).toBeCloseTo(825, 0);
  });

  it('never shifts not_attempted or out-of-task VISUAL annotations to an excluded page via HIGH-PAGE', () => {
    const annotations: any[] = [
      {
        action: 'not_attempted',
        text: 'Not attempted',
        subQuestion: '1b',
        ocr_match_status: 'VISUAL',
        pageIndex: 0,
        visual_position: { x: 65, y: 24, width: 20, height: 2 }
      }
    ];

    const task: any = {
      questionNumber: '1',
      sourcePages: [1],
      pageMap: { 1: 0 }
    };

    // Simulate leaked semanticZones from excluded Page 19 (e.g. Q29b)
    const semanticZones: Record<string, Array<{ startY: number; endY: number; pageIndex: number; x: number }>> = {
      '1b': [
        { startY: 20, endY: 35, pageIndex: 1, x: 10 },
        { startY: 50, endY: 70, pageIndex: 19, x: 10 }
      ]
    };

    const enriched = enrichAnnotationsWithPositions(
      annotations,
      [],
      '1',
      1,
      new Map([[1, { width: 1650, height: 2339 }], [19, { width: 1650, height: 2339 }]]),
      undefined,
      task,
      undefined,
      0,
      0,
      semanticZones
    );

    expect(enriched[0].pageIndex).toBe(1);
  });
});

describe('4. Margin Clamping, Cover-Page Offset & Row-End Anchoring', () => {
  it('clamps all symbol X coordinates inside pageWidth * 0.90', () => {
    const annotations: any[] = [
      { action: 'tick', text: 'M1 A1', bbox: [1300, 500, 280, 42] } // right edge = 1580 > 1485
    ];

    const svg = (SVGOverlayService as any).createSVGOverlay(
      annotations,
      1650,
      2339,
      { width: 1650, height: 2339 }
    ) as string;

    const tickX = Number(svg.match(/<text x="([^"]+)"[^>]*>✓<\/text>/)![1]);
    expect(tickX).toBeLessThan(1650 * 0.90);
  });

  it('offsets cover-page total score upward and leftward away from candidate info box border', () => {
    const svg = (SVGOverlayService as any).createSVGOverlay(
      [],
      1650,
      2339,
      { width: 1650, height: 2339 },
      undefined,
      '68/80',
      true // cover/meta page
    ) as string;

    const match = svg.match(/<text x="([^"]+)" y="([^"]+)"[^>]*>68<\/text><line[^>]*\/><text[^>]*>80<\/text>/);
    expect(match).not.toBeNull();
    const x = Number(match![1]);
    const y = Number(match![2]);
    // Leftward of 90% width (away from right border) and high in the header
    expect(x).toBeLessThanOrEqual(Math.round(1650 * 0.90));
    expect(y).toBeLessThan(130);
  });

  it('anchors tick/cross to the rightmost student work block sharing the same horizontal y-band', () => {
    const annotations: any[] = [
      { action: 'tick', text: 'M1', bbox: [200, 700, 160, 40] } // left block ends at 360
    ];
    const allPageStudentRects = [
      { x: 200, y: 700, w: 160, h: 40 },
      { x: 400, y: 704, w: 280, h: 38 } // rightmost block on same y-band ends at 680
    ];

    const svg = (SVGOverlayService as any).createSVGOverlay(
      annotations,
      1650,
      2339,
      { width: 1650, height: 2339 },
      undefined,
      undefined,
      false,
      [],
      false,
      undefined,
      undefined,
      undefined,
      allPageStudentRects
    ) as string;

    const tickX = Number(svg.match(/<text x="([^"]+)"[^>]*>✓<\/text>/)![1]);
    // Must anchor to the right of 680 (rightmost block), NOT 360
    expect(tickX).toBeGreaterThanOrEqual(680);
  });
});

describe('5. Annotation Comment Readability, Unified Handwritten Font & Collision-Free Layout', () => {
  it('renders comments at 1.2%-1.4% page height on rgba(255, 255, 255, 0.75) pill, single-line when space is open, clamped within <= 90% width', () => {
    const actualWidth = 1650;
    const actualHeight = 2339;
    const annotations: any[] = [
      {
        action: 'cross',
        text: 'B0',
        reasoning: 'Subtracted wrong way; Ans: 5',
        bbox: [200, 900, 350, 42]
      }
    ];

    const svg = (SVGOverlayService as any).createSVGOverlay(
      annotations,
      actualWidth,
      actualHeight,
      { width: actualWidth, height: actualHeight }
    ) as string;

    // Subtle translucent white pill backdrop
    const pillMatch = svg.match(/<rect x="([^"]+)" y="([^"]+)" width="([^"]+)" height="([^"]+)" rx="[^"]+" fill="rgba\(255, 255, 255, 0\.75\)" \/>/);
    expect(pillMatch).not.toBeNull();
    const pillX = Number(pillMatch![1]);
    const pillW = Number(pillMatch![3]);
    expect(pillX + pillW).toBeLessThanOrEqual(Math.round(actualWidth * 0.90));

    // Entire short comment stays on 1 single line when open space is available (no orphan wrap)
    expect(svg).toContain('>Subtracted wrong way; Ans: 5</text>');

    // Font size within 1.2%–1.4% of page height
    const textFontMatch = svg.match(/font-size="(\d+)" font-weight="bold">Subtracted wrong way; Ans: 5/);
    expect(textFontMatch).not.toBeNull();
    const fontSize = Number(textFontMatch![1]);
    const pctHeight = fontSize / actualHeight;
    expect(pctHeight).toBeGreaterThanOrEqual(0.012);
    expect(pctHeight).toBeLessThanOrEqual(0.0141);
  });

  it('wraps or shifts comments cleanly when right-hand space is blocked by ink', () => {
    const actualWidth = 1650;
    const actualHeight = 2339;
    const annotations: any[] = [
      {
        action: 'cross',
        text: 'A0',
        reasoning: 'Divide by 1000 to convert grams to kilograms; Ans: 56',
        bbox: [200, 900, 400, 42]
      }
    ];
    // Simulate heavy printed ink across the right side of the same row (x >= 950, y around 860..960)
    const blockedRightInkMap = {
      getInkDensity: (px: number, py: number, pw: number, ph: number) => {
        const overlapsRightBlock = px + pw > 950 && py < 960 && py + ph > 860;
        return overlapsRightBlock ? 0.35 : 0;
      }
    };

    const svg = (SVGOverlayService as any).createSVGOverlay(
      annotations,
      actualWidth,
      actualHeight,
      { width: actualWidth, height: actualHeight },
      undefined,
      undefined,
      false,
      [],
      false,
      blockedRightInkMap
    ) as string;

    const pillMatch = svg.match(/<rect x="([^"]+)" y="([^"]+)" width="([^"]+)" height="([^"]+)" rx="[^"]+" fill="rgba\(255, 255, 255, 0\.75\)" \/>/);
    expect(pillMatch).not.toBeNull();
    const pillX = Number(pillMatch![1]);
    const pillY = Number(pillMatch![2]);
    const pillW = Number(pillMatch![3]);
    const pillH = Number(pillMatch![4]);
    // Chosen pill must avoid the high-ink right-side obstacle
    expect(blockedRightInkMap.getInkDensity(pillX, pillY, pillW, pillH)).toBe(0);
    expect(pillX + pillW).toBeLessThanOrEqual(Math.round(actualWidth * 0.90));
  });

  it('moves 6-char top-left total score (51/108) away from high-ink top-left printed question text', () => {
    const actualWidth = 1650;
    const actualHeight = 2339;
    // Simulate tightly cropped top-left "1. (a) Calculate each of the following." at x: 40..720, y: 20..180
    const topLeftInkMap = {
      getInkDensity: (px: number, py: number, pw: number, ph: number) => {
        const overlapsTopLeftHeader = px < 720 && px + pw > 40 && py < 180 && py + ph > 20;
        return overlapsTopLeftHeader ? 0.25 : 0;
      }
    };

    const svg = (SVGOverlayService as any).createSVGOverlay(
      [],
      actualWidth,
      actualHeight,
      { width: actualWidth, height: actualHeight },
      [{ scoreText: '5/7' }],
      '51/108',
      false,
      [],
      false,
      topLeftInkMap
    ) as string;

    const match = svg.match(/<text x="([^"]+)" y="([^"]+)"[^>]*>51<\/text><line[^>]*\/><text[^>]*>108<\/text>/);
    expect(match).not.toBeNull();
    const scoreX = Number(match![1]);
    // Must shift right past the top-left ink region (x >= 720) into open header space
    expect(scoreX).toBeGreaterThanOrEqual(720);
    expect(svg).toContain('transform="rotate(-2.5,');
  });

  it('uses unified Kalam handwritten font family across scores, badges, ticks, comments, and Not attempted pills', () => {
    const annotations: any[] = [
      { action: 'tick', text: 'B1', bbox: [200, 400, 200, 40] },
      { action: 'cross', text: 'B0', reasoning: 'Subtracted wrong way; Ans: 5', bbox: [200, 800, 250, 40] },
      { action: 'not_attempted', text: 'Not attempted', bbox: [400, 1600, 200, 40] }
    ];

    const svg = (SVGOverlayService as any).createSVGOverlay(
      annotations,
      1650,
      2339,
      { width: 1650, height: 2339 },
      [{ scoreText: '5/7' }],
      '51/108',
      false
    ) as string;

    const textFontFamilies = [...svg.matchAll(/<text[^>]*font-family="([^"]+)"/g)].map(m => m[1]);
    expect(textFontFamilies.length).toBeGreaterThanOrEqual(6);
    for (const ff of textFontFamilies) {
      expect(ff).toContain("'Kalam'");
      expect(ff).not.toBe('Arial, sans-serif');
    }
  });
});

describe('6. Marking Prompt Comment Rules', () => {
  it('all marking system prompts enforce Missing: for omitted steps and reason + Ans: for standalone A0', () => {
    const rawPrompts: any[] = [
      markingSchemePrompt(false),
      markingSchemePrompt(true),
      UNIVERSAL_BYOMS_MARKING_SYSTEM_PROMPT('Mathematics'),
      markingBasicPrompt,
      markingFallbackPrompt
    ];
    const prompts: string[] = rawPrompts.map(p => (typeof p === 'function' ? p() : p));

    for (const prompt of prompts) {
      expect(prompt).toContain('Missing:');
      expect(prompt).toContain('Divide by 1000; Ans: 56');
      expect(prompt).toContain('not_attempted');
    }
  });
});

describe('7. Blank Trailing Stubs (Q22-Q24) & Shared-Page Blank Short-Circuit (Q13)', () => {
  it('extractQuestionsFromClassification preserves isUnattempted blank question stubs with empty text', () => {
    const classification = {
      questions: [
        { questionNumber: '21', text: 'Solve equation', studentWork: 'x = 2', sourceImageIndex: 19 },
        { questionNumber: '22', text: '', studentWork: '', sourceImageIndex: 20, isUnattempted: true },
        { questionNumber: '23', text: '', studentWork: '', sourceImageIndex: 21, isUnattempted: true },
        { questionNumber: '24', text: '', studentWork: '', sourceImageIndex: 22, isUnattempted: true }
      ]
    };

    const extracted = extractQuestionsFromClassification(classification);
    expect(extracted.map(q => q.questionNumber)).toEqual(['21', '22', '23', '24']);
  });

  it('executeMarkingForQuestion short-circuits blank Q13 to 0/3 even when sibling Q12 has handwritten OCR on the same page', async () => {
    const task: any = {
      questionNumber: '13',
      questionText: 'Prove that the sum of any two consecutive triangular numbers is a square number.',
      sourcePages: [12],
      pageDimensions: new Map([[12, { width: 1650, height: 2339 }]]),
      classificationStudentWork: "Student's Work:\n",
      aiSegmentationResults: [],
      // Sibling Q12 handwritten OCR block is at y=400 (outside Q13's zone [1150..2100])
      mathBlocks: [
        { text: 'x^3 - 3x^2 - 13x - 15', isHandwritten: true, pageIndex: 12, coordinates: { x: 200, y: 400, width: 400, height: 40 } }
      ],
      semanticZones: {
        '13': [{ pageIndex: 12, x: 150, startY: 1150, width: 1300, endY: 2100 }]
      },
      markingScheme: {
        totalMarks: 3,
        questionNumber: '13'
      }
    };

    const mockRes = { write: () => {}, flush: () => {} };
    const result = await executeMarkingForQuestion(task, mockRes, 'sub-test-q13', 'fast');
    expect(result.score.awardedMarks).toBe(0);
    expect(result.score.totalMarks).toBe(3);
    expect(result.score.scoreText).toBe('0/3');
    expect(result.usageTokens).toBe(0);
    expect(result.annotations).toHaveLength(1);
    expect(result.annotations[0].action).toBe('not_attempted');
  });

  it('Iron Dome never snaps a blank sub-question not_attempted pill (Q19b on P20) back onto an answered sibling page (Q19a on P18)', () => {
    const annotations: any[] = [
      {
        action: 'not_attempted',
        text: 'Not attempted',
        subQuestion: '19b',
        pageIndex: 20,
        isPhysicalPage: true,
        line_id: null,
        ocr_match_status: 'VISUAL',
        visual_position: { x: 50, y: 60, width: 10, height: 5 }
      }
    ];
    const task: any = {
      questionNumber: '19',
      sourcePages: [18, 19, 20]
    };
    // Blank P20 skipped OCR, so semanticZones['19b'] fell back to P18
    const semanticZones = {
      '19a': [{ pageIndex: 18, x: 100, startY: 100, width: 1400, endY: 2000 }],
      '19b': [{ pageIndex: 18, x: 100, startY: 100, width: 1400, endY: 2000 }]
    };

    const processed = AnnotationLinker.postProcess(
      annotations,
      [],
      task,
      semanticZones,
      new Map([
        [18, { width: 1650, height: 2339 }],
        [19, { width: 1650, height: 2339 }],
        [20, { width: 1650, height: 2339 }]
      ])
    );

    expect(processed[0].pageIndex).toBe(20);
  });
});
