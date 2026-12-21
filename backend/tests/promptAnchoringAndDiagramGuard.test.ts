import {
  MarkingPromptService,
  sanitizeStudentInstructionText
} from '../services/marking/MarkingPromptService.js';
import { detectPromptAnchoringAnomaly } from '../services/marking/MarkingExecutor.js';
import { buildDetectedPaperGroupsHelper } from '../services/marking/stages/PipelineQuotaHelpers.js';
import { AnnotationLinker } from '../services/marking/core/AnnotationLinker.js';
import { ChatContextBuilder } from '../services/marking/ChatContextBuilder.js';

const PASTED_SCORE_SHEET = `Q1:   9/10  (i) Correct answer: B, Encapsulation
Q2:   8/10  (c) Two operations: not solved
Q3:  10/10
Q4:   9/10  (b) Encapsulation: restricted access missing
Q5:  10/10
Q6:   7/10  Incorrect Student-Loan multiplicity; Incorrect Loan-Equipment multiplicity; EquipmentCategory-Equipment aggregation missing
Q7:   0/10  not solved
Q8:  10/10
Q9:   9/10  (a) Aggregation: independent existence missing
Q10:  6/10  (c) Input boundary values missing; (e, f) not solved

Total: 78/100

this is the mark scherme
and the qs paper mark tick next to each right answer and put marks for it next to it and then add total marks of that question next to the question number`;

describe('Prompt-anchoring, multi-paper, sanity retry, diagram clamping, and chat cleanup guards', () => {
  describe('Phase 1: MarkingPromptService.formatStudentInstruction & sanitizeStudentInstructionText', () => {
    it('strips pasted pre-graded score sheet from sub-1797823107428-r2vzmz while keeping max-mark budgets and formatting preference', () => {
      const sanitized = sanitizeStudentInstructionText(PASTED_SCORE_SHEET);
      expect(sanitized.strippedScoreSheet).toBe(true);
      expect(sanitized.extractedBudgets).toEqual([
        'Q1: max 10',
        'Q2: max 10',
        'Q3: max 10',
        'Q4: max 10',
        'Q5: max 10',
        'Q6: max 10',
        'Q7: max 10',
        'Q8: max 10',
        'Q9: max 10',
        'Q10: max 10'
      ]);
      expect(sanitized.sanitizedText).toContain('tick next to each right answer');
      expect(sanitized.sanitizedText).not.toContain('9/10');
      expect(sanitized.sanitizedText).not.toContain('0/10');
      expect(sanitized.sanitizedText).not.toContain('78/100');
      expect(sanitized.sanitizedText).not.toContain('not solved');
      expect(sanitized.sanitizedText).not.toContain('Student-Loan multiplicity');
      expect(sanitized.sanitizedText).not.toContain('B, Encapsulation');

      const formatted = MarkingPromptService.formatStudentInstruction(PASTED_SCORE_SHEET);
      expect(formatted).toContain('budgets ONLY — NOT awarded scores');
      expect(formatted).toContain('Q1: max 10');
      expect(formatted).toContain('NEVER copy awarded scores');
      expect(formatted).toContain('NEVER award marks to factually wrong definitions');
      expect(formatted).toContain('NEVER mark a visibly attempted answer or drawn diagram as "not solved"');
      expect(formatted).not.toContain('Student-Loan multiplicity');
      expect(formatted).not.toContain('78/100');
    });

    it('handles single-line flattened score sheets followed by non-score instruction', () => {
      const flat =
        'Q1: 9/10 (i) Correct answer: B, Encapsulation Q2: 8/10 (c) not solved Q3: 10/10 Total: 27/30 please mark strictly';
      const sanitized = sanitizeStudentInstructionText(flat);
      expect(sanitized.strippedScoreSheet).toBe(true);
      expect(sanitized.sanitizedText).toBe('please mark strictly');
      expect(sanitized.extractedBudgets).toEqual(['Q1: max 10', 'Q2: max 10', 'Q3: max 10']);
    });

    it('strips stray score references on multi-paper deferred runs when marked filename is not mentioned', () => {
      const result = sanitizeStudentInstructionText('Q7: 0/10 not solved\nmark strictly', {
        isMultiPaperDeferred: true,
        markedFileName: '224137.pdf'
      });
      expect(result.strippedScoreSheet).toBe(true);
      expect(result.sanitizedText).toBe('mark strictly');
    });

    it('leaves normal student instructions untouched', () => {
      const prompt = 'mark strictly and show units for every step';
      const formatted = MarkingPromptService.formatStudentInstruction(prompt);
      expect(formatted).toContain(prompt);
      expect(formatted).toContain('NEVER copy awarded scores');
      expect(formatted).not.toContain('budgets ONLY');
    });
  });

  describe('Phase 2: buildDetectedPaperGroupsHelper filename clarity', () => {
    it('appends distinct source filenames to generic Paper N labels', () => {
      const makeGeo = () => ({
        is_acceptable_quality: true,
        needs_rotation: 0,
        is_two_page_spread: false,
        is_marking_scheme: false,
        is_supported_doc: true,
        subject: 'Computer Science'
      });
      const files: any[] = [
        { originalname: '224137.pdf', mimetype: 'application/pdf', size: 1000, buffer: Buffer.alloc(0) },
        {
          originalname: 'P00224194_PasangLahmu_Winter2026.pdf',
          mimetype: 'application/pdf',
          size: 1000,
          buffer: Buffer.alloc(0)
        }
      ];
      const p1Pages = Array.from({ length: 7 }, (_, i) => ({
        pageIndex: i,
        _rawPageIndex: i,
        _fileIndex: 0,
        originalFileName: '224137.pdf',
        imageData: `p1-${i}`
      })) as any[];
      const p2Pages = Array.from({ length: 10 }, (_, i) => ({
        pageIndex: i,
        _rawPageIndex: 7 + i,
        _fileIndex: 1,
        originalFileName: 'P00224194_PasangLahmu_Winter2026.pdf',
        imageData: `p2-${i}`
      })) as any[];

      const groups = buildDetectedPaperGroupsHelper({
        paperBuckets: [
          {
            paperIndex: 0,
            paperLabel: 'Paper 1',
            subjectHint: 'Computer Science',
            standardizedPages: p1Pages,
            lightweightPages: p1Pages,
            geometryResults: p1Pages.map(makeGeo),
            interceptedSchemeImages: [],
            deferredSchemePdfFiles: []
          },
          {
            paperIndex: 1,
            paperLabel: 'Paper 2',
            subjectHint: 'Computer Science',
            standardizedPages: p2Pages,
            lightweightPages: p2Pages,
            geometryResults: p2Pages.map(makeGeo),
            interceptedSchemeImages: [],
            deferredSchemePdfFiles: []
          }
        ],
        studentRawPageCount: 17,
        maxFreePages: 50,
        files,
        interceptedSchemeMeta: [],
        computeSubjectVote: () => 'Computer Science'
      });

      expect(groups).toHaveLength(2);
      expect(groups![0].label).toBe('Paper 1 (224137.pdf)');
      expect(groups![1].label).toBe('Paper 2 (P00224194_PasangLahmu_Winter2026.pdf)');
    });
  });

  describe('Phase 3: detectPromptAnchoringAnomaly', () => {
    it('catches Q7 false "not solved" verdict on a [DRAWING] task', () => {
      const anomaly = detectPromptAnchoringAnomaly(
        {
          studentScore: { awardedMarks: 0, totalMarks: 10 },
          overallFeedback: 'Question 7 is marked 0/10 as not solved according to the provided mark scheme.',
          annotations: [
            {
              action: 'cross',
              text: '0',
              line_id: 'p0_q7_line_3',
              reasoning: 'Not solved per mark scheme; 0/10'
            }
          ]
        },
        {
          questionNumber: '7',
          classificationStudentWork: '[DRAWING]\nmenu / menuItems() / order / submit'
        },
        [
          { line_id: 'p0_visual_drawing_7_5', text: '[DRAWING]' },
          { line_id: 'p0_q7_line_3', text: '-> order / dispatched / completed' }
        ]
      );
      expect(anomaly).toMatch(/not solved/i);
    });

    it('catches Q1i MCQ self-contradiction (student wrote B) Encapsulation; reasoning says "Per scheme note: B, Encapsulation")', () => {
      const anomaly = detectPromptAnchoringAnomaly(
        {
          studentScore: { awardedMarks: 9, totalMarks: 10 },
          annotations: [
            {
              action: 'cross',
              text: '0',
              line_id: 'p0_q1_line_9',
              subQuestion: '1i',
              reasoning: 'Per scheme note: B, Encapsulation'
            }
          ]
        },
        { questionNumber: '1', classificationStudentWork: 'B) Encapsulation' },
        [{ line_id: 'p0_q1_line_9', text: 'B) Encapsulation' }]
      );
      expect(anomaly).toMatch(/MCQ self-contradiction/i);
    });

    it('returns null for legitimate 0-mark answers', () => {
      const anomaly = detectPromptAnchoringAnomaly(
        {
          studentScore: { awardedMarks: 0, totalMarks: 1 },
          annotations: [
            {
              action: 'cross',
              text: '0',
              line_id: 'p0_q1_line_9',
              subQuestion: '1i',
              reasoning: 'Incorrect; correct answer is C, Inheritance'
            }
          ]
        },
        { questionNumber: '1', classificationStudentWork: 'B) Encapsulation' },
        [{ line_id: 'p0_q1_line_9', text: 'B) Encapsulation' }]
      );
      expect(anomaly).toBeNull();
    });
  });

  describe('Phase 4: AnnotationLinker.postProcess PATH 3 diagram zone clamping', () => {
    it('clamps verbose Q6 diagram annotations inside Q6 Y-band and avoids overlapping coordinates', () => {
      const steps = [
        { line_id: 'p3_q6_line_1', pageIndex: 3, text: '(many)', bbox: { x: 20, y: 62, width: 20, height: 3 } },
        { line_id: 'p3_q6_line_2', pageIndex: 3, text: 'Student', bbox: { x: 20, y: 66, width: 20, height: 3 } },
        { line_id: 'p3_q6_line_3', pageIndex: 3, text: '[DRAWING]', bbox: { x: 18, y: 60, width: 60, height: 28 } }
      ];
      const annos = [
        {
          action: 'cross',
          text: '0',
          line_id: 'p3_q6_line_1',
          subQuestion: '6',
          pageIndex: 3,
          ocr_match_status: 'UNMATCHED',
          visual_position: 'above',
          reasoning: 'Incorrect Student-Loan multiplicity'
        },
        {
          action: 'cross',
          text: '0',
          line_id: 'p3_q6_line_1',
          subQuestion: '6',
          pageIndex: 3,
          ocr_match_status: 'UNMATCHED',
          visual_position: 'above',
          reasoning: 'Missing EquipmentCategory-Equipment aggregation'
        }
      ];

      const processed = AnnotationLinker.postProcess(annos, steps, { questionNumber: '6', sourcePages: [3] }, {});
      expect(processed).toHaveLength(2);

      for (const a of processed) {
        expect(a.visual_position.y).toBeGreaterThanOrEqual(61);
        expect(a.visual_position.y).toBeLessThanOrEqual(87);
        expect(a.visual_position.x).toBeGreaterThanOrEqual(74);
        expect(a.visual_position.x).toBeLessThanOrEqual(86);
      }
      expect(Math.abs(processed[0].visual_position.y - processed[1].visual_position.y)).toBeGreaterThanOrEqual(2.6);
    });
  });

  describe('Phase 5: ChatContextBuilder cleanup', () => {
    it('prefers clean classificationText over garbled OCR studentText and rescues tiny fragment "this"', async () => {
      const ctx = await ChatContextBuilder.buildMarkingContext({
        allQuestionResults: [
          {
            questionNumber: '10',
            score: { awardedMarks: 3, totalMarks: 10 },
            studentWork:
              '[SUB-QUESTION 10b]\n[ID: p0_q10_line_3] White-box testing is when the system is created\n[ID: p0_q10_line_4] and tested again; the bank employees can test\n[ID: p0_q10_line_5] this.\n[SUB-QUESTION 10e]\n[ID: p1_q10_line_13] security and reliability requirements are met.',
            annotations: [
              {
                subQuestion: '10a',
                text: '0',
                action: 'cross',
                studentText: 'is released; the developer can text this.',
                classificationText: 'Black-box testing is tested before release',
                reasoning: 'Missing internal code exclusion'
              },
              {
                subQuestion: '10b',
                text: '0',
                action: 'cross',
                studentText: 'this',
                classificationText: 'this',
                reasoning: 'Missing internal code/logic structure'
              },
              {
                subQuestion: '10e',
                text: '+1',
                action: 'tick',
                studentText: 'security and relabitity requiremends are met.',
                classificationText: 'security and reliability requirements are met.',
                reasoning: 'Valid benefit'
              }
            ]
          }
        ],
        questionDetection: { match: null },
        markingSchemesMap: new Map(),
        detectionResults: [],
        overallScore: { awardedMarks: 3, totalMarks: 10, percentage: 30, scoreText: '3/10' }
      });

      const q10 = ctx.questionResults[0];
      expect(q10.parts.find(p => p.part === '10a')?.marks[0].work).toBe('Black-box testing is tested before release');
      expect(q10.parts.find(p => p.part === '10b')?.marks[0].work).toContain('White-box testing');
      expect(q10.parts.find(p => p.part === '10e')?.marks[0].work).toBe(
        'security and reliability requirements are met.'
      );
    });
  });
});
