import {
  isUnnumberedQuestionLabel,
  assignFallbackQuestionNumbers
} from '../services/marking/stages/ClassificationMappingStage';
import { MarkingTaskFactory } from '../services/marking/core/MarkingTaskFactory';
import { ClassificationMapper, type PageMap } from '../services/marking/ClassificationMapper';
import { MarkingSchemeOrchestrationService } from '../services/marking/MarkingSchemeOrchestrationService';
import { PdfProcessingService } from '../services/pdf/PdfProcessingService';

describe('Unnumbered question handling & fallback numbering', () => {
  describe('isUnnumberedQuestionLabel', () => {
    it('flags missing, blank, sentinel, and non-numeric labels as unnumbered', () => {
      expect(isUnnumberedQuestionLabel(null)).toBe(true);
      expect(isUnnumberedQuestionLabel(undefined)).toBe(true);
      expect(isUnnumberedQuestionLabel('')).toBe(true);
      expect(isUnnumberedQuestionLabel('   ')).toBe(true);
      expect(isUnnumberedQuestionLabel('none')).toBe(true);
      expect(isUnnumberedQuestionLabel('None')).toBe(true);
      expect(isUnnumberedQuestionLabel('null')).toBe(true);
      expect(isUnnumberedQuestionLabel('undefined')).toBe(true);
      expect(isUnnumberedQuestionLabel('unnumbered')).toBe(true);
      expect(isUnnumberedQuestionLabel('N/A')).toBe(true);
    });

    it('accepts valid numeric and scoped question numbers', () => {
      expect(isUnnumberedQuestionLabel('1')).toBe(false);
      expect(isUnnumberedQuestionLabel('4a')).toBe(false);
      expect(isUnnumberedQuestionLabel('Q12')).toBe(false);
      expect(isUnnumberedQuestionLabel('P4-2')).toBe(false);
      expect(isUnnumberedQuestionLabel('S2-4')).toBe(false);
    });
  });

  describe('assignFallbackQuestionNumbers', () => {
    it('assigns Q1..QN when all uploaded pages are unnumbered (e.g. cropped single photo)', () => {
      const questions = [
        { questionNumber: 'none', text: 'Find the equation of the circle', sourceImageIndex: 0 }
      ];

      const assignments = assignFallbackQuestionNumbers(questions);
      expect(assignments).toEqual([
        { pageIndex: 0, assignedQuestionNumber: '1', reason: 'single_or_all_unnumbered' }
      ]);
      expect(questions[0].questionNumber).toBe('1');
      expect((questions[0] as any).isSyntheticQuestionNumber).toBe(true);
      expect((questions[0] as any).sourceImageIndices).toEqual([0]);
    });

    it('infers exact 1-question sequential gap from neighboring pages', () => {
      const questions = [
        { questionNumber: '5', text: 'Sketch curve C', sourceImageIndex: 6 },
        { questionNumber: 'none', text: 'Snowboarder jump', sourceImageIndex: 9 },
        { questionNumber: '7', text: 'Factor theorem', sourceImageIndex: 10 }
      ];

      const assignments = assignFallbackQuestionNumbers(questions);
      expect(assignments).toEqual([
        { pageIndex: 9, assignedQuestionNumber: '6', reason: 'neighbor_gap' }
      ]);
      expect(questions[1].questionNumber).toBe('6');
    });

    it('appends after max when unnumbered page sits between consecutive numbers (compiled mock p4 between Q3 and Q4)', () => {
      const questions = [
        { questionNumber: '1', sourceImageIndex: 0 },
        { questionNumber: '2', sourceImageIndex: 2 },
        { questionNumber: '3', sourceImageIndex: 3 },
        { questionNumber: 'none', text: 'Figure 1 shows the circle C', sourceImageIndex: 4 },
        { questionNumber: '4', sourceImageIndex: 5 },
        { questionNumber: '11', sourceImageIndex: 14 }
      ];

      const assignments = assignFallbackQuestionNumbers(questions);
      expect(assignments).toEqual([
        { pageIndex: 4, assignedQuestionNumber: '12', reason: 'append_after_max' }
      ]);
      expect(questions[3].questionNumber).toBe('12');
    });

    it('assigns distinct fallback numbers to multiple unnumbered pages without merging them', () => {
      const questions = [
        { questionNumber: '1', sourceImageIndex: 0 },
        { questionNumber: 'none', text: 'Unnumbered A', sourceImageIndex: 1 },
        { questionNumber: 'none', text: 'Unnumbered B', sourceImageIndex: 2 },
        { questionNumber: '2', sourceImageIndex: 3 }
      ];

      const assignments = assignFallbackQuestionNumbers(questions);
      expect(assignments.map(a => a.assignedQuestionNumber)).toEqual(['3', '4']);
      expect(questions[1].questionNumber).toBe('3');
      expect(questions[2].questionNumber).toBe('4');
    });

    it('extracts explicit question number from printed footer (e.g. Total for Question 5 is 1 mark)', () => {
      const questions = [
        { questionNumber: '4', text: 'Work out -9 + 5', sourceImageIndex: 0 },
        { questionNumber: '6', text: 'Freddie adds labels to this diagram.', sourceImageIndex: 1 },
        { questionNumber: '31', text: 'Probability tree diagram', sourceImageIndex: 19 },
        { questionNumber: 'none', text: 'Solve p - 2 = 3 (Total for Question 5 is 1 mark)', sourceImageIndex: 1 }
      ];

      const assignments = assignFallbackQuestionNumbers(questions);
      expect(assignments).toEqual([
        { pageIndex: 1, assignedQuestionNumber: '5', reason: 'footer_or_text_label' }
      ]);
      expect(questions[3].questionNumber).toBe('5');
      expect((questions[3] as any).isSyntheticQuestionNumber).toBeUndefined();
    });

    it('infers gap using same-page numbered neighbor (Page 0 ends at Q4, Page 1 has [none, Q6])', () => {
      const questions = [
        { questionNumber: '4', text: 'Work out -9 + 5', sourceImageIndex: 0 },
        { questionNumber: '6', text: 'Freddie adds labels', sourceImageIndex: 1 },
        { questionNumber: '7', text: 'Factors of 20', sourceImageIndex: 2 },
        { questionNumber: '31', text: 'Probability tree', sourceImageIndex: 19 },
        { questionNumber: 'none', text: 'Solve p - 2 = 3', sourceImageIndex: 1 }
      ];

      const assignments = assignFallbackQuestionNumbers(questions);
      expect(assignments).toEqual([
        { pageIndex: 1, assignedQuestionNumber: '5', reason: 'neighbor_gap' }
      ]);
      expect(questions[4].questionNumber).toBe('5');
      expect((questions[4] as any).isSyntheticQuestionNumber).toBe(true);
    });
  });

  describe('Custom mark scheme missing-key handling', () => {
    it('returns found: false for question numbers missing from uploaded custom scheme while matching present keys', async () => {
      const customScheme = {
        examDetails: { board: 'Pearson Edexcel', paperCode: '1MA1/1F', subject: 'Mathematics' },
        questions: {
          '1': { marks: [{ code: 'B1', description: '0.38' }] },
          '5': { marks: [{ code: 'B1', description: '5' }] },
          '13a': { marks: [{ code: 'B1', description: '5a' }] },
        },
        subQuestionMaxScores: { '1': 1, '5': 1, '13a': 1 }
      };

      const questions = [
        { questionNumber: '1', text: 'Write 38% as a decimal.' },
        { questionNumber: '5', text: 'Solve p - 2 = 3' },
        { questionNumber: '13a', text: 'Simplify 15a/3' },
        { questionNumber: '32', text: 'Unknown synthetic question' },
      ];

      const res = await MarkingSchemeOrchestrationService.orchestrateMarkingSchemeLookup(
        questions,
        { questions },
        undefined,
        customScheme
      );

      const byQ = new Map(res.detectionResults.map(r => [r.question.questionNumber, r.detectionResult.found]));
      expect(byQ.get('1')).toBe(true);
      expect(byQ.get('5')).toBe(true);
      expect(byQ.get('13a')).toBe(true);
      expect(byQ.get('32')).toBe(false);
    });
  });

  describe('PdfProcessingService.normalizeExtractedMathText', () => {
    it('normalizes Unicode minus U+2212 to ASCII hyphen-minus', () => {
      expect(PdfProcessingService.normalizeExtractedMathText('−4 and (4, −2) and y = −4')).toBe('-4 and (4, -2) and y = -4');
    });
  });

  describe('MarkingTaskFactory defense-in-depth for "none" questions', () => {
    it('creates a marking task for a question with questionNumber "none" instead of silently dropping it', () => {
      const classificationResult = {
        questions: [
          {
            questionNumber: '3',
            text: 'Show that q = 1/20(3p+4)(3p-4)',
            sourceImageIndex: 3,
            sourceImageIndices: [3],
            studentWorkLines: [{ text: '9p^2 - 16 = 20q', position: { x: 10, y: 50, width: 40, height: 5 } }]
          },
          {
            questionNumber: 'none',
            text: 'Figure 1 shows the circle C with equation x^2 + y^2 - 12x + 10y = 0',
            sourceImageIndex: 4,
            sourceImageIndices: [4],
            studentWorkLines: [{ text: '(x-6)^2 + (y-5)^2 = 61', position: { x: 10, y: 70, width: 50, height: 5 } }]
          },
          {
            questionNumber: '4',
            text: 'Given 3^x = 3sqrt(3)(9^{y+1})',
            sourceImageIndex: 5,
            sourceImageIndices: [5],
            studentWorkLines: [{ text: 'y = 1/3 x - 1', position: { x: 10, y: 70, width: 30, height: 5 } }]
          }
        ]
      };

      const standardizedPages = [0, 1, 2, 3, 4, 5].map(idx => ({
        pageIndex: idx,
        imageData: `data:image/jpeg;base64,page${idx}`,
        originalFileName: `IMG_${idx}.jpeg`
      }));

      const allPagesOcrData = [3, 4, 5].map(idx => ({
        pageIndex: idx,
        ocrData: {
          mathBlocks: [
            {
              text: `line on page ${idx}`,
              coordinates: { x: 10, y: 70, width: 40, height: 5 }
            }
          ]
        }
      }));

      const tasks = MarkingTaskFactory.createTasksFromClassification(
        classificationResult,
        allPagesOcrData,
        new Map(),
        new Map([
          [3, { width: 1000, height: 1400 }],
          [4, { width: 1000, height: 1400 }],
          [5, { width: 1000, height: 1400 }]
        ]),
        standardizedPages
      );

      expect(tasks).toHaveLength(3);
      const circleTask = tasks.find(t => t.sourcePages.includes(4));
      expect(circleTask).toBeDefined();
      expect(circleTask!.questionNumber).toBe('5');
      expect(circleTask!.questionText).toContain('circle C');
    });
  });

  describe('ClassificationMapper.applyContinuationInheritance', () => {
    it('does not merge a standalone unnumbered page into the previous question', () => {
      const pages: PageMap[] = [
        { pageIndex: 3, category: 'questionAnswer', questions: [{ questionNumber: '3' }], flatQuestions: ['3'] },
        { pageIndex: 4, category: 'questionAnswer', questions: [], flatQuestions: [], isStandaloneNewAnswer: true },
        { pageIndex: 5, category: 'questionAnswer', questions: [{ questionNumber: '4' }], flatQuestions: ['4'] }
      ];

      const result = ClassificationMapper.applyContinuationInheritance(pages);
      expect(result[1].questions).toEqual([]);
      expect(result[1].flatQuestions).toEqual([]);
    });

    it('still inherits previous question number for genuine unnumbered continuation pages', () => {
      const pages: PageMap[] = [
        { pageIndex: 0, category: 'questionAnswer', questions: [{ questionNumber: '1' }], flatQuestions: ['1'] },
        { pageIndex: 1, category: 'questionAnswer', questions: [], flatQuestions: [] }
      ];

      const result = ClassificationMapper.applyContinuationInheritance(pages);
      expect(result[1].questions).toEqual([{ questionNumber: '1' }]);
      expect(result[1].flatQuestions).toEqual(['1']);
    });
  });
});
