import { describe, it, expect } from '@jest/globals';
import { ScoreAuditor } from '../services/marking/core/ScoreAuditor.js';
import { MarkingResultParser } from '../services/marking/MarkingResultParser.js';
import { HandwritingQualityService } from '../services/marking/HandwritingQualityService.js';
import { ClassificationMapper, type PageMap } from '../services/marking/ClassificationMapper.js';
import { SVGOverlayService } from '../services/marking/svgOverlayService.js';
import { MarkingSchemeParserService } from '../services/marking/MarkingSchemeParserService.js';

describe('English Literature / Standalone LoR Session Regressions (sub-1795893037191-vuscbv)', () => {
  describe('P0: LoR aoBreakdown zero-wipe & standalone SPaG reconciliation', () => {
    it('preserves Q26 score (7/30) when aoBreakdown contains qualitative commentary objects without numeric marks', () => {
      const rawResponse = {
        questionNumber: '26',
        meta: {
          detected_max_marks_from_text: 30,
          scheme_total_marks: 30,
          authoritative_total_marks: 30
        },
        rubricEvaluation: {
          scoringType: 'SINGLE_AO_LOR',
          awardedLevel: 2,
          levelLabel: 'Level 2 (Supported, relevant comments)',
          awardedMarks: 7,
          maxMarks: 30,
          rubricStamp: '[7/30 · Level 2]',
          aoBreakdown: [
            { ao: 'AO1', label: 'Response to text & comparison', comment: 'Simple comparative connection.' },
            { ao: 'AO2', label: "Writer's methods & language analysis", comment: 'Lacks close analysis.' },
            { ao: 'AO3', label: 'Contextual understanding', comment: 'Basic contextual awareness.' }
          ]
        },
        annotations: [
          { line_id: 'p0_q26_line_2', pageIndex: 0, subQuestion: '26', action: 'tick', text: 'L2 Context', reasoning: 'Relevant context' }
        ],
        studentScore: { awardedMarks: 7, totalMarks: 30, scoreText: '7/30' }
      };

      const scheme = { questionNumber: '26', totalMarks: 30, marks: [] };
      const parsed = MarkingResultParser.postProcessMarkingResponse(
        JSON.parse(JSON.stringify(rawResponse)),
        scheme,
        {},
        '26'
      );
      expect(parsed.studentScore.awardedMarks).toBe(7);
      expect(parsed.studentScore.totalMarks).toBe(30);
      expect(parsed.rubricEvaluation.awardedMarks).toBe(7);

      const reconciled = ScoreAuditor.reconcileLevelOfResponseScore(
        parsed.rubricEvaluation,
        parsed.studentScore,
        scheme,
        parsed.annotations,
        '26'
      );
      expect(reconciled.awardedMarks).toBe(7);
      expect(reconciled.totalMarks).toBe(30);
      expect(reconciled.scoreText).toBe('7/30');
    });

    it('still sums numeric Dual-AO aoBreakdown accurately (including legitimate 0/40)', () => {
      const dualNonZero = ScoreAuditor.reconcileLevelOfResponseScore(
        {
          scoringType: 'DUAL_AO_LOR',
          awardedMarks: 26,
          maxMarks: 40,
          aoBreakdown: [
            { ao: 'AO5', awardedMarks: 16, maxMarks: 24, level: 3 },
            { ao: 'AO6', awardedMarks: 10, maxMarks: 16, level: 3 }
          ]
        },
        { awardedMarks: 26, totalMarks: 40 },
        { totalMarks: 40 },
        [],
        '5'
      );
      expect(dualNonZero.awardedMarks).toBe(26);
      expect(dualNonZero.totalMarks).toBe(40);

      const dualZero = ScoreAuditor.reconcileLevelOfResponseScore(
        {
          scoringType: 'DUAL_AO_LOR',
          awardedMarks: 5, // stale/mismatched top-level number should be overridden by explicit 0/24 + 0/16
          maxMarks: 40,
          aoBreakdown: [
            { ao: 'AO5', awardedMarks: 0, maxMarks: 24, level: 0 },
            { ao: 'AO6', awardedMarks: 0, maxMarks: 16, level: 0 }
          ]
        },
        { awardedMarks: 0, totalMarks: 40 },
        { totalMarks: 40 },
        [],
        '5'
      );
      expect(dualZero.awardedMarks).toBe(0);
      expect(dualZero.totalMarks).toBe(40);
    });

    it('adds standalone rubricEvaluation.spag marks for Q31 (10/30 + 2/4 SPaG => 12/34) without double-counting', () => {
      const q31Response = {
        questionNumber: '31',
        meta: {
          detected_max_marks_from_text: 34,
          scheme_total_marks: 34,
          authoritative_total_marks: 34
        },
        rubricEvaluation: {
          scoringType: 'DUAL_AO_LOR',
          awardedLevel: 2,
          levelLabel: 'Level 2 (Supported)',
          awardedMarks: 10,
          maxMarks: 30,
          rubricStamp: '[12/34 · L2 (10/30) + SPaG 2/4]',
          aoBreakdown: {
            AO1: 'Supported response',
            AO2: 'Basic quotes',
            AO3: 'Basic awareness'
          },
          spag: { awardedMarks: 2, maxMarks: 4, feedback: 'Threshold performance' }
        },
        annotations: [
          { line_id: 'p0_q31_line_9', pageIndex: 0, subQuestion: '31', action: 'tick', text: 'L2 Thesis', reasoning: 'Clear thesis' }
        ],
        studentScore: { awardedMarks: 12, totalMarks: 34, scoreText: '12/34' }
      };

      // Case 1: Empty/unmatched official scheme (exact production failure mode)
      const parsedEmptyScheme = MarkingResultParser.postProcessMarkingResponse(
        JSON.parse(JSON.stringify(q31Response)),
        { questionNumber: '31', totalMarks: 0, marks: [] },
        {},
        '31'
      );
      expect(parsedEmptyScheme.studentScore.awardedMarks).toBe(12);
      expect(parsedEmptyScheme.studentScore.totalMarks).toBe(34);

      const reconciledEmptyScheme = ScoreAuditor.reconcileLevelOfResponseScore(
        parsedEmptyScheme.rubricEvaluation,
        parsedEmptyScheme.studentScore,
        { questionNumber: '31', totalMarks: 0, marks: [] },
        parsedEmptyScheme.annotations,
        '31'
      );
      expect(reconciledEmptyScheme.awardedMarks).toBe(12);
      expect(reconciledEmptyScheme.totalMarks).toBe(34);
      expect(reconciledEmptyScheme.scoreText).toBe('12/34');

      // Case 2: Reconciling when rubricEvaluation ALREADY includes SPaG (12/34) must NOT double-count to 14/38
      const alreadyCombined = ScoreAuditor.reconcileLevelOfResponseScore(
        {
          scoringType: 'DUAL_AO_LOR',
          awardedLevel: 2,
          levelLabel: 'Level 2',
          awardedMarks: 12,
          maxMarks: 34,
          spag: { awardedMarks: 2, maxMarks: 4, feedback: 'Threshold performance' }
        },
        { awardedMarks: 12, totalMarks: 34, scoreText: '12/34' },
        { totalMarks: 34, contentMaxMarks: 30, spagMaxMarks: 4 },
        [],
        '31'
      );
      expect(alreadyCombined.awardedMarks).toBe(12);
      expect(alreadyCombined.totalMarks).toBe(34);
    });
  });

  describe('P1: Handwriting grounding & Vision summary prompt calibration', () => {
    it('rejects LLM-fabricated intendedText (e.g. substituting a different poem title) and unflagged questions', () => {
      const baseSummary = {
        rating: 'fair' as const,
        label: 'Fair' as const,
        confidenceRate: 0.79,
        tip: 'Write key terms clearly in Q31.',
        issues: [
          {
            q: '26',
            pageIndex: 1,
            ocrText: 'In Promise',
            intendedText: "In 'Promise' the poet presents the speakers ideas about",
            note: 'Slightly ambiguous strokes.'
          },
          {
            q: '31',
            pageIndex: 2,
            ocrText: 'Keep labour cosas',
            intendedText: '"keep labour costs down."',
            note: 'Unclear letters here.'
          }
        ]
      };

      const merged = HandwritingQualityService.mergeSummaryHandwritingFeedback(
        baseSummary,
        'Write key quotations neatly.',
        [
          {
            q: '26',
            ocrText: 'In Promise the poet presents',
            intendedText: "In 'Checking Out Me History' the poet presents",
            note: 'Ensure titles and poem names are written clearly'
          },
          {
            q: '31',
            ocrText: 'Keep labour cosas',
            intendedText: 'keep labour costs down',
            note: 'Form ending letters distinctly in quoted evidence'
          },
          {
            q: '99',
            ocrText: 'invented',
            intendedText: 'fabricated',
            note: 'Should be ignored because Q99 had no deterministic issue'
          }
        ]
      );

      expect(merged.issues).toHaveLength(2);
      // Q26 hallucinated poem title must be rejected and reverted to deterministic base intendedText
      expect(merged.issues[0].q).toBe('26');
      expect(merged.issues[0].intendedText).toBe("In 'Promise' the poet presents the speakers ideas about");
      expect(merged.issues[0].intendedText).not.toContain('Checking Out Me History');
      // Q31 grounded text is preserved with the improved LLM note
      expect(merged.issues[1].q).toBe('31');
      expect(merged.issues[1].ocrText).toBe('Keep labour cosas');
      expect(merged.issues[1].intendedText).toBe('keep labour costs down');
      expect(merged.issues[1].note).toBe('Form ending letters distinctly in quoted evidence');
    });

    it('uses Vision LOW_LINE_CONF threshold (0.72) in formatForSummaryPrompt instead of Mathpix 0.85', () => {
      const analysis = HandwritingQualityService.analyze([
        {
          questionNumber: '26',
          score: { awardedMarks: 7, totalMarks: 30 },
          handwritingOcrLinks: [
            {
              lineId: 'p0_q26_line_2',
              classificationText: 'John Agard presents strong feelings by',
              linkedOcrId: 'p0_ocr_12',
              ocrText: 'John Agard presents strong feelings by',
              ocrMatchStatus: 'MATCHED',
              confidenceRate: 0.81,
              ocrSource: 'vision_verbatim'
            }
          ]
        }
      ]);

      expect(analysis).not.toBeNull();
      expect(analysis!.summary.rating).toBe('clear');
      expect(analysis!.isVisionVerbatim).toBe(true);

      const promptText = HandwritingQualityService.formatForSummaryPrompt(analysis);
      expect(promptText).toContain('no major stroke ambiguity');
      expect(promptText).not.toContain('low-clarity line');
    });
  });

  describe('P1: Mapper continuation guard & SVG double-circle suppression', () => {
    it('does not merge an unnumbered standalone new essay page into the previous question, while preserving genuine continuations', () => {
      const pages: PageMap[] = [
        { pageIndex: 0, questions: [{ questionNumber: '26' }], flatQuestions: ['26'], category: 'questionAnswer' },
        { pageIndex: 1, questions: [], flatQuestions: [], category: 'questionAnswer' }, // genuine continuation
        { pageIndex: 2, questions: [], flatQuestions: [], category: 'questionAnswer', isStandaloneNewAnswer: true } // new unseen poem essay
      ];

      const resolved = ClassificationMapper.applyContinuationInheritance(pages);
      expect(resolved[1].flatQuestions).toEqual(['26']);
      expect(resolved[2].questions).toEqual([]);
      expect(resolved[2].flatQuestions).toEqual([]);
    });

    it('renders circle annotations with text labels (e.g. [SPaG]) without a duplicate ⭕ glyph', () => {
      const svg = (SVGOverlayService as any).createSVGOverlay(
        [
          {
            action: 'circle',
            text: '[SPaG]',
            reasoning: "Missing apostrophe: Birling's",
            subQuestion: '31',
            pageIndex: 0,
            bbox: [400, 600, 140, 42]
          }
        ],
        1650,
        2339,
        { width: 1650, height: 2339 }
      );

      expect(svg).toContain('[SPaG]');
      expect(svg).not.toContain('⭕');
    });
  });

  describe('P2: Multi-option official mark scheme auto-catalog completeness', () => {
    const buildAqaLitPaper2Scheme = (overrides: any = {}) => {
      const questions: Record<string, any> = {};
      const subQuestionMaxScores: Record<string, number> = {};
      // Q1..Q24 Modern Texts (34m each), Q25..Q26 Poetry Anthology (30m each), Q27.1 (24m), Q27.2 (8m)
      for (let q = 1; q <= 24; q++) {
        questions[String(q)] = { paradigm: 'LEVEL_OF_RESPONSE', contentMaxMarks: 30, spagMaxMarks: 4, marks: [{ mark: 'AO1' }] };
        subQuestionMaxScores[String(q)] = 34;
      }
      for (let q = 25; q <= 26; q++) {
        questions[String(q)] = { paradigm: 'LEVEL_OF_RESPONSE', marks: [{ mark: 'AO1' }] };
        subQuestionMaxScores[String(q)] = 30;
      }
      questions['27.1'] = { paradigm: 'LEVEL_OF_RESPONSE', marks: [{ mark: 'AO1' }] };
      questions['27.2'] = { paradigm: 'LEVEL_OF_RESPONSE', marks: [{ mark: 'AO2' }] };
      subQuestionMaxScores['27.1'] = 24;
      subQuestionMaxScores['27.2'] = 8;

      return {
        examDetails: {
          board: 'AQA',
          subject: 'English Literature',
          qualification: 'GCSE',
          paperCode: '8702/2',
          exam_series: 'Specimen',
          paperTotalMarks: null,
          ...(overrides.examDetails || {})
        },
        documentCompleteness: {
          isComplete: true,
          firstQuestion: '1',
          lastQuestion: '27',
          reason: '',
          ...(overrides.documentCompleteness || {})
        },
        questions,
        subQuestionMaxScores
      };
    };

    it('accepts complete AQA 8702/2 multi-option mark scheme even when paperTotalMarks is null or 96 (< sum of all optional questions)', () => {
      const noTotalReport = MarkingSchemeParserService.assessSchemeCompleteness(
        buildAqaLitPaper2Scheme(),
        null
      );
      expect(noTotalReport.isComplete).toBe(true);
      expect(noTotalReport.reasons).toHaveLength(0);
      expect(noTotalReport.warnings.some(w => /Multi-option official scheme verified structurally/i.test(w))).toBe(true);

      const stated96Report = MarkingSchemeParserService.assessSchemeCompleteness(
        buildAqaLitPaper2Scheme({ examDetails: { paperTotalMarks: 96 } }),
        96
      );
      expect(stated96Report.isComplete).toBe(true);
      expect(stated96Report.reasons).toHaveLength(0);
      expect(stated96Report.warnings.some(w => /exceeds candidate paper total/i.test(w))).toBe(true);
    });

    it('still rejects incomplete multi-option schemes (missing questions or sum < stated total) and compulsory papers without stated total', () => {
      // Missing Q10 from AQA 8702/2 -> MUST reject
      const missingQ = buildAqaLitPaper2Scheme();
      delete missingQ.questions['10'];
      delete missingQ.subQuestionMaxScores['10'];
      const missingReport = MarkingSchemeParserService.assessSchemeCompleteness(missingQ, null);
      expect(missingReport.isComplete).toBe(false);
      expect(missingReport.reasons.some(r => r.includes('Missing question(s): 10'))).toBe(true);

      // Compulsory Biology paper with no stated paperTotalMarks -> MUST still reject
      const bioNoTotal = {
        examDetails: {
          board: 'AQA',
          subject: 'Biology',
          qualification: 'GCSE',
          paperCode: '8461/1H',
          exam_series: 'June 2024',
          paperTotalMarks: null
        },
        documentCompleteness: { isComplete: true, firstQuestion: '1', lastQuestion: '4', reason: '' },
        questions: {
          '1': { marks: [{ mark: 'B1' }] },
          '2': { marks: [{ mark: 'B1' }] },
          '3': { marks: [{ mark: 'B1' }] },
          '4': { marks: [{ mark: 'B1' }] }
        },
        subQuestionMaxScores: { '1': 20, '2': 20, '3': 20, '4': 20 }
      };
      const bioReport = MarkingSchemeParserService.assessSchemeCompleteness(bioNoTotal, null);
      expect(bioReport.isComplete).toBe(false);
      expect(bioReport.reasons.some(r => r.includes('paper total marks not stated'))).toBe(true);
    });

    it('promotes AQA AO4 [4 marks] SPaG and backfills shared Level 1–6 grids onto later-chunk questions without overwriting Section B/C grids', () => {
      const sectionALevels = [
        { level: 6, markRange: '26-30', descriptor: 'Section A critical analysis' },
        { level: 2, markRange: '6-10', descriptor: 'Section A supported comments' }
      ];
      const sectionBLevels = [
        { level: 6, markRange: '26-30', descriptor: 'Section B comparative analysis' },
        { level: 2, markRange: '6-10', descriptor: 'Section B supported comparison' }
      ];
      const unseen24Levels = [
        { level: 6, markRange: '21-24', descriptor: 'Unseen critical analysis' }
      ];

      const rawScheme = {
        examDetails: {
          board: 'AQA',
          subject: 'English Literature',
          qualification: 'GCSE',
          paperCode: '8702/2',
          exam_series: 'Specimen'
        },
        subQuestionMaxScores: {
          '1': 30, // only content marks extracted; AO4 [4 marks] is in notes
          '4': 30, // later chunk: no levels, AO4 [4 marks] in notes
          '25': 30, // Section B comparative grid
          '26': 30, // Section B missing levels -> should inherit Section B comparative grid, NOT Section A
          '27.1': 24
        },
        questions: {
          '1': {
            paradigm: 'LEVEL_OF_RESPONSE',
            answer: 'An Inspector Calls [30 marks] AO4 [4 marks]',
            levels: sectionALevels,
            indicativeContent: ['Sheila changes'],
            marks: [{ mark: 'AO1', comments: 'AO4 [4 marks]' }]
          },
          '4': {
            paradigm: 'LEVEL_OF_RESPONSE',
            answer: 'Blood Brothers [30 marks] AO4 [4 marks]',
            indicativeContent: ['Mickey and Edward'],
            marks: [{ mark: 'AO1', comments: 'AO4 [4 marks]' }]
          },
          '25': {
            paradigm: 'LEVEL_OF_RESPONSE',
            answer: 'Love and relationships',
            levels: sectionBLevels,
            indicativeContent: ['Follower'],
            marks: [{ mark: 'AO1' }]
          },
          '26': {
            paradigm: 'LEVEL_OF_RESPONSE',
            answer: 'Power and conflict',
            indicativeContent: ['Ozymandias'],
            marks: [{ mark: 'AO1' }]
          },
          '27.1': {
            paradigm: 'LEVEL_OF_RESPONSE',
            answer: 'Unseen poetry',
            levels: unseen24Levels,
            indicativeContent: ['To a Daughter Leaving Home'],
            marks: [{ mark: 'AO1' }]
          }
        }
      };

      const canonical = (MarkingSchemeParserService as any).canonicalizeParsedScheme(rawScheme);

      // Q1 and Q4 promote AO4 [4 marks] -> contentMaxMarks=30, spagMaxMarks=4, subQuestionMaxScores=34
      expect(canonical.questions['1'].spagMaxMarks).toBe(4);
      expect(canonical.questions['1'].contentMaxMarks).toBe(30);
      expect(canonical.subQuestionMaxScores['1']).toBe(34);

      expect(canonical.questions['4'].spagMaxMarks).toBe(4);
      expect(canonical.questions['4'].contentMaxMarks).toBe(30);
      expect(canonical.subQuestionMaxScores['4']).toBe(34);
      // Q4 (from later chunk with no Level table) backfills Section A's 30-mark grid
      expect(canonical.questions['4'].levels).toHaveLength(2);
      expect(canonical.questions['4'].levels[0].descriptor).toContain('Section A');

      // Q26 backfills Section B's comparative 30-mark grid (not Section A's)
      expect(canonical.questions['26'].levels).toHaveLength(2);
      expect(canonical.questions['26'].levels[0].descriptor).toContain('Section B comparative');
      expect(canonical.subQuestionMaxScores['26']).toBe(30);

      // Q27.1 preserves its 24-mark grid
      expect(canonical.questions['27.1'].levels[0].markRange).toBe('21-24');
    });
  });
});
