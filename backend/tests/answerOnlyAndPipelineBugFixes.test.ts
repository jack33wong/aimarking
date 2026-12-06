import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { PreInspectService } from '../services/marking/PreInspectService.js';
import { ImageGeometryService } from '../services/marking/ImageGeometryService.js';
import { UsageTracker } from '../utils/UsageTracker.js';
import { MarkingSchemeOrchestrationService } from '../services/marking/MarkingSchemeOrchestrationService.js';
import { questionDetectionService } from '../services/marking/questionDetectionService.js';
import { AnnotationLinker } from '../services/marking/core/AnnotationLinker.js';
import { scopeDuplicateMapperPages } from '../services/marking/DuplicateQuestionScopeService.js';

describe('Answer-only Maths pre-inspect, DB detection skip, and pipeline bug fixes', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
  });

  it('reminds user during pre-inspect for Maths answer-only uploads and allows proceeding with submit action', async () => {
    const mockFile = {
      fieldname: 'files',
      originalname: 'chc101-answers.jpg',
      encoding: '7bit',
      mimetype: 'image/jpeg',
      buffer: Buffer.from('fake-maths-answer-booklet-bytes'),
      size: 31,
    } as Express.Multer.File;

    jest.spyOn(ImageGeometryService, 'analyze').mockResolvedValue({
      is_acceptable_quality: true,
      needs_rotation: 0,
      is_two_page_spread: false,
      is_marking_scheme: false,
      is_supported_doc: true,
      detected_subject: 'MATHS',
      paper_code_hint: 'CHC101',
      is_cover_page: false,
      has_handwriting: true,
      has_printed_questions: false,
      first_question_number: 1,
    });

    const res = await PreInspectService.inspectFiles({
      files: [mockFile],
      userId: 'user-maths-answers-only',
      digestSessionId: 'pre-inspect-maths-ao-1',
      usageTracker: new UsageTracker(),
    });

    expect(res.overallStatus).toBe('action_needed');
    expect(res.docType).toBe('answers_without_questions');
    expect(res.isWarning).toBe(true);
    expect(res.bannerTitle).toContain('Answers only');
    expect(res.bannerTitle).toContain('press Send to check your working');
    expect(res.suggestions.some((s) => s.action === 'submit')).toBe(true);
    expect(res.suggestions.some((s) => s.action === 'attach_file')).toBe(true);
  });

  it('skips DB question detection completely when skipDbDetectionReason is provided for answer-only submissions', async () => {
    const detectSpy = jest.spyOn(questionDetectionService, 'detectQuestion');

    const individualQuestions = [
      { text: '', questionNumber: '1a', sourceImageIndex: 1, studentWork: '3A = ...' },
      { text: '3x - 2y = -6', questionNumber: '2', sourceImageIndex: 3, studentWork: 'x = 1.047' },
    ];
    const classificationResult = {
      pages: [
        { pageIndex: 1, questions: [{ questionNumber: '1a', text: '' }] },
        { pageIndex: 3, questions: [{ questionNumber: '2', text: '3x - 2y = -6' }] },
      ],
    };

    const result = await MarkingSchemeOrchestrationService.orchestrateMarkingSchemeLookup(
      individualQuestions,
      classificationResult,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      { skipDbDetectionReason: 'Answer-only submission (no printed questions detected)' }
    );

    expect(detectSpy).not.toHaveBeenCalled();
    expect(result.detectionStats.detected).toBe(0);
    expect(result.detectionStats.totalQuestions).toBe(2);
    expect(result.markingSchemesMap.size).toBeGreaterThan(0);
  });

  it('rescues mis-prefixed AI line_id in AnnotationLinker.postProcess instead of leaving (0,0)', () => {
    const stepsDataForMapping = [
      {
        line_id: 'p2_q1_line_15',
        globalBlockId: 'p2_q1_line_15',
        pageIndex: 2,
        text: '= -1',
        bbox: { x: 20, y: 40, width: 15, height: 4 },
      },
    ];
    const annotations = [
      {
        action: 'tick',
        text: 'M1',
        line_id: 'p1_q1_line_15', // Remapped from hallucinated p0_q1_line_15
        ocr_match_status: 'UNMATCHED',
        linked_ocr_id: null,
        reasoning: 'Correct determinant of C',
        subQuestion: '1d',
        pageIndex: 2,
      },
    ];

    const processed = AnnotationLinker.postProcess(
      annotations,
      stepsDataForMapping,
      { sourcePages: [1, 2] },
      {},
      new Map([[2, { width: 1800, height: 2500 }]])
    );

    expect(processed[0].line_id).toBe('p2_q1_line_15');
    expect(processed[0].pageIndex).toBe(2);
    expect((processed[0] as any)._path3Recovered).toBe(true);
    expect(processed[0].visual_position).toBeDefined();
    expect(processed[0].visual_position.x).toBeGreaterThan(0);
    expect(processed[0].visual_position.y).toBeGreaterThan(0);
  });

  it('does not split an adjacent single-question graph continuation sheet (Q5 on p5, Q5 graph on p6) into Section 2', () => {
    const pageMaps = [
      {
        pageIndex: 5,
        category: 'questionAnswer',
        questions: [
          { questionNumber: '5', subQuestions: [] },
          { questionNumber: '6', subQuestions: ['a', 'b', 'c'] },
        ],
        flatQuestions: ['5', '6a', '6b', '6c'],
      },
      {
        pageIndex: 6,
        category: 'questionAnswer',
        questions: [{ questionNumber: '5', subQuestions: [] }],
        flatQuestions: ['5'],
      },
      {
        pageIndex: 7,
        category: 'questionAnswer',
        questions: [
          { questionNumber: '6', subQuestions: ['d'] },
          { questionNumber: '7', subQuestions: ['a', 'b', 'c'] },
        ],
        flatQuestions: ['6d', '7a', '7b', '7c'],
      },
    ] as any[];

    const res = scopeDuplicateMapperPages(pageMaps);

    expect(res.didScope).toBe(false);
    expect(res.pageMaps[1].questions[0].questionNumber).toBe('5');
    expect(res.pageMaps[2].questions[0].questionNumber).toBe('6');
    expect(res.pageMaps[2].questions[1].questionNumber).toBe('7');
  });
});
