import { executeMarkingForQuestion } from '../services/marking/MarkingExecutor.js';
import { MarkingInstructionService } from '../services/marking/MarkingInstructionService.js';
import { ImageGeometryService } from '../services/marking/ImageGeometryService.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import { UsageTracker } from '../utils/UsageTracker.js';

describe('Phase 3: Cost Cut #1', () => {
  describe('Universal $0.00 unattempted fast-path', () => {
    const makeRes = () => ({ write: jest.fn(), flush: jest.fn() }) as any;

    test('short-circuits blank Generic-Mode task with known marks (0/10) with 0 LLM calls', async () => {
      const llmSpy = jest.spyOn(MarkingInstructionService, 'executeMarking');
      const task: any = {
        questionNumber: '3',
        questionText: 'See attached question page(s)',
        sourcePages: [11, 12],
        images: ['data:image/jpeg;base64,P11', 'data:image/jpeg;base64,P12'],
        mathBlocks: [],
        aiSegmentationResults: [],
        classificationStudentWork: "Student's Work:\n",
        subQuestionPageMap: { '3.1': [11], '3.2': [12] },
        pageDimensions: new Map([
          [11, { width: 1000, height: 1400 }],
          [12, { width: 1000, height: 1400 }],
        ]),
        markingScheme: {
          isGeneric: true,
          totalMarks: 10,
          subQuestionMaxScores: { '3.1': 4, '3.2': 6 },
        },
      };

      try {
        const result = await executeMarkingForQuestion(
          task,
          makeRes(),
          'sub-phase3-test-1',
          'fast',
          [],
          new UsageTracker()
        );
        expect(llmSpy).not.toHaveBeenCalled();
        expect(result.score.awardedMarks).toBe(0);
        expect(result.score.totalMarks).toBe(10);
        expect(result.annotations).toHaveLength(2);
        expect(result.annotations.every((a: any) => a.action === 'not_attempted')).toBe(true);
      } finally {
        llmSpy.mockRestore();
      }
    });

    test('short-circuits blank Generic-Mode scanned task (totalMarks=0) with 0 LLM calls and neutral pills (no 0/0)', async () => {
      const llmSpy = jest.spyOn(MarkingInstructionService, 'executeMarking');
      const task: any = {
        questionNumber: '3',
        questionText: 'See attached question page(s)',
        sourcePages: [11],
        images: ['data:image/jpeg;base64,P11'],
        mathBlocks: [],
        aiSegmentationResults: [],
        classificationStudentWork: "Student's Work:\n",
        subQuestionPageMap: { '3.1': [11], '3.2': [11] },
        pageDimensions: new Map([[11, { width: 1000, height: 1400 }]]),
        markingScheme: {
          isGeneric: true,
          totalMarks: 0,
          subQuestionMaxScores: {},
        },
      };

      try {
        const result = await executeMarkingForQuestion(
          task,
          makeRes(),
          'sub-phase3-test-2',
          'fast',
          [],
          new UsageTracker()
        );
        expect(llmSpy).not.toHaveBeenCalled();
        expect(result.score.awardedMarks).toBe(0);
        expect(result.score.totalMarks).toBe(0);
        expect(result.annotations).toHaveLength(2);
        expect(result.annotations.map((a: any) => a.subQuestion).sort()).toEqual(['3.1', '3.2']);
        expect(result.annotations.every((a: any) => a.action === 'not_attempted')).toBe(true);
        expect(result.annotations.every((a: any) => a.scoreBadgeText === undefined)).toBe(true);
      } finally {
        llmSpy.mockRestore();
      }
    });
  });

  describe('Compact Pre-Flight batch JSON schema', () => {
    test('expandCompactGeometryItem expands compact keys with exact defaults', () => {
      const expanded = ImageGeometryService.expandCompactGeometryItem({
        s: 'US',
        sn: 'Biology',
        b: 'AQA',
        pc: '8464/B/1F',
        pq: true,
        bp: 16,
        fq: 4,
      });

      expect(expanded.is_acceptable_quality).toBe(true);
      expect(expanded.page_layout).toBe('1x1');
      expect(expanded.document_role).toBe('student_paper');
      expect(expanded.detected_subject).toBe('UNSUPPORTED_SUBJECT');
      expect(expanded.is_supported_doc).toBe(false);
      expect(expanded.unsupported_subject_name).toBe('Biology');
      expect(expanded.exam_board).toBe('AQA');
      expect(expanded.paper_code_hint).toBe('8464/B/1F');
      expect(expanded.has_handwriting).toBe(false);
      expect(expanded.has_printed_questions).toBe(true);
      expect(expanded.booklet_page_number).toBe(16);
      expect(expanded.first_question_number).toBe(4);
    });

    test('expandCompactGeometryItem maps mark_scheme & examiner_report roles safely and preserves verbose payloads', () => {
      const ms = ImageGeometryService.expandCompactGeometryItem({ dr: 'ms', s: 'M' });
      expect(ms.document_role).toBe('mark_scheme');
      expect(ms.is_marking_scheme).toBe(true);
      expect(ms.is_supported_doc).toBe(true);

      const er = ImageGeometryService.expandCompactGeometryItem({ dr: 'er', ms: true, s: 'US' });
      expect(er.document_role).toBe('examiner_report');
      expect(er.is_marking_scheme).toBe(false);

      const verbose = ImageGeometryService.expandCompactGeometryItem({
        is_acceptable_quality: false,
        rejection_reason: 'Blurry photo',
        detected_subject: 'MATHS',
        is_supported_doc: true,
        has_handwriting: true,
      });
      expect(verbose.is_acceptable_quality).toBe(false);
      expect(verbose.rejection_reason).toBe('Blurry photo');
      expect(verbose.detected_subject).toBe('MATHS');
      expect(verbose.is_supported_doc).toBe(true);
      expect(verbose.has_handwriting).toBe(true);
    });

    test('analyzeBatch uses compact wire prompt without duplicate # Output Schema and normalizes compact pages', async () => {
      const spy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValueOnce({
        content: JSON.stringify({
          pages: [
            { s: 'US', sn: 'Biology', b: 'AQA', pc: '8464/B/1F', cov: true, tm: 70 },
            { s: 'US', sn: 'Biology', hw: true, pq: true, bp: 2, fq: 1 },
          ],
        }),
        modelName: 'gemini-3.5-flash-lite',
        usageTokens: 500,
        inputTokens: 400,
        outputTokens: 100,
      } as any);

      try {
        const results = await ImageGeometryService.analyzeBatch(
          [
            { imageData: 'data:image/jpeg;base64,P0', width: 1000, height: 1400 },
            { imageData: 'data:image/jpeg;base64,P1', width: 1000, height: 1400 },
          ],
          'lite' as any
        );

        expect(spy).toHaveBeenCalledTimes(1);
        const sysPrompt = spy.mock.calls[0][0];
        expect(sysPrompt).not.toContain('# Output Schema');
        expect(sysPrompt).toContain('# Compact Multi-Page Batch Output');
        expect(results).toHaveLength(2);
        expect(results[0].is_cover_page).toBe(true);
        expect(results[0].paper_code_hint).toBe('8464/B/1F');
        expect(results[0].paper_total_marks_hint).toBe(70);
        expect(results[1].has_handwriting).toBe(true);
        expect(results[1].has_printed_questions).toBe(true);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('UsageTracker autoCatalog accounting', () => {
    test('routes blankPageCatalog and autoCatalog calls into dedicated Auto-Catalog row and totals', () => {
      const tracker = new UsageTracker();
      tracker.recordPhaseUsage('blankPageCatalog', 5000, 1000, 0, 'gemini-3.5-flash-lite', 0.004);
      tracker.recordAutoCatalog(2000, 500, 0, 'gemini-3.5-flash-lite', 0.002);

      const costs = tracker.calculateCost('fast');
      expect(costs.autoCatalog).toBeCloseTo(0.006, 6);
      expect(costs.total).toBeCloseTo(0.006, 6);
      expect(tracker.getTotalRequests()).toBe(2);
      expect(tracker.getTotalTokens()).toBe(8500);
      expect(tracker.getRequestCounts().autoCatalog).toBe(2);

      const summary = tracker.getSummary('fast');
      expect(summary).toContain('Auto-Catalog');
      expect(summary).toContain('$0.006000');
    });
  });
});
