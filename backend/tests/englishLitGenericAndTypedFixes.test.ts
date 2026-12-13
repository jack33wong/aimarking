import { jest } from '@jest/globals';
import { MarkingPromptService } from '../services/marking/MarkingPromptService.js';
import { PreInspectService } from '../services/marking/PreInspectService.js';
import { ImageGeometryService } from '../services/marking/ImageGeometryService.js';
import { QuestionDetectionService } from '../services/marking/questionDetectionService.js';
import { HandwritingQualityService } from '../services/marking/HandwritingQualityService.js';
import { UsageTracker } from '../utils/UsageTracker.js';
import { resolveSubjectProfile } from '../config/subjectProfiles.js';

describe('English Literature generic rubric, typed student-work role, and typed-script detection', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('emits Level-of-Response generic rubric (without Maths B1/M1/A1 or unit rules) for ENGLISH_WRITING and HUMANITIES_ESSAY', () => {
    const litPrompt = MarkingPromptService.formatMarkingSchemeForPrompt(
      {
        questionNumber: '1',
        marks: [],
        totalMarks: 20,
        isGeneric: true,
      } as any,
      { subjectFamily: 'ENGLISH_WRITING' }
    );

    expect(litPrompt).toContain('[GENERIC_GCSE_LOGIC] [MAX SCORE: 20] [PARADIGM: LEVEL_OF_RESPONSE]');
    expect(litPrompt).toContain('Level-of-Response');
    expect(litPrompt).toContain('EVIDENCE-GROUNDED FEEDBACK');
    expect(litPrompt).not.toContain('m s⁻¹');
    expect(litPrompt).not.toContain('Output `B1`/`M1`/`A1`');

    const histPrompt = MarkingPromptService.formatMarkingSchemeForPrompt(
      {
        questionNumber: '4',
        marks: [],
        totalMarks: 16,
        isGeneric: true,
      } as any,
      { subjectFamily: 'HUMANITIES_ESSAY' }
    );

    expect(histPrompt).toContain('[PARADIGM: LEVEL_OF_RESPONSE]');
    expect(histPrompt).not.toContain('m s⁻¹');

    // Quantitative / default generic schemes keep the Maths/Science point-marking rubric
    const mathsPrompt = MarkingPromptService.formatMarkingSchemeForPrompt(
      {
        questionNumber: '1',
        marks: [],
        totalMarks: 4,
        isGeneric: true,
      } as any,
      { subjectFamily: 'QUANTITATIVE' }
    );

    expect(mathsPrompt).toContain('Output `B1`/`M1`/`A1`');
    expect(mathsPrompt).not.toContain('[PARADIGM: LEVEL_OF_RESPONSE]');
  });

  it('emits DYNAMIC_MIXED generic rubric supporting Level-of-Response and native +1/0 notation for SCIENCE_DATA and GENERAL', () => {
    const sciencePrompt = MarkingPromptService.formatMarkingSchemeForPrompt(
      {
        questionNumber: '3',
        marks: [],
        totalMarks: 6,
        isGeneric: true,
      } as any,
      { subjectFamily: 'SCIENCE_DATA', subjectName: 'Biology', examBoard: 'AQA', qualification: 'GCSE' }
    );

    expect(sciencePrompt).toContain('[GENERIC_GCSE_LOGIC] [MAX SCORE: 6] [PARADIGM: DYNAMIC_MIXED]');
    expect(sciencePrompt).toContain('[DOCUMENT CONTEXT]: AQA | GCSE | Biology');
    expect(sciencePrompt).toContain('LEVEL_OF_RESPONSE');
    expect(sciencePrompt).toContain('KEYWORD_POINT');
    expect(sciencePrompt).toContain('CALCULATION_STEP');
    expect(sciencePrompt).toContain('m s⁻¹');
    expect(sciencePrompt).not.toContain('Output `B1`/`M1`/`A1`');

    const generalPrompt = MarkingPromptService.formatMarkingSchemeForPrompt(
      {
        questionNumber: '1',
        marks: [],
        totalMarks: 8,
        isGeneric: true,
      } as any,
      { subjectFamily: 'GENERAL', subjectName: 'Music' }
    );

    expect(generalPrompt).toContain('[GENERIC_GCSE_LOGIC] [MAX SCORE: 8] [PARADIGM: DYNAMIC_MIXED]');
    expect(generalPrompt).toContain('[DOCUMENT CONTEXT]: Music');
    expect(generalPrompt).toContain('LEVEL_OF_RESPONSE');
    expect(generalPrompt).toContain('do NOT invent Maths `B1`/`M1`/`A1` codes');
    expect(generalPrompt).not.toContain('m s⁻¹');
    expect(generalPrompt).not.toContain('Output `B1`/`M1`/`A1`');
  });

  it('classifies typed digital student work (has_handwriting=false, has_printed_questions=false) as role=student_paper in PreInspectService', async () => {
    jest.spyOn(QuestionDetectionService, 'getInstance').mockReturnValue({
      getMarkingSchemesList: jest.fn(async () => []),
      getExamPapersList: jest.fn(async () => []),
      detectQuestion: jest.fn(async () => ({ found: false })),
    } as any);

    jest.spyOn(ImageGeometryService, 'analyze').mockResolvedValue({
      is_acceptable_quality: true,
      needs_rotation: 0,
      is_two_page_spread: false,
      is_marking_scheme: false,
      is_supported_doc: false,
      detected_subject: 'ENGLISH_LITERATURE',
      unsupported_subject_name: 'English Literature',
      is_cover_page: false,
      has_handwriting: false,
      has_printed_questions: false,
    } as any);

    const mockFile = {
      fieldname: 'files',
      originalname: 'notes-screenshot.jpg',
      encoding: '7bit',
      mimetype: 'image/jpeg',
      buffer: Buffer.from('typed-poetry-analysis-screenshot'),
      size: 32,
    } as Express.Multer.File;

    const res = await PreInspectService.inspectFiles({
      files: [mockFile],
      userId: 'user-typed-test',
      digestSessionId: 'pre-inspect-typed-test',
      usageTracker: new UsageTracker(),
    });

    expect(res.docType).toBe('student_work');
    expect(res.perFileRoles[0].role).toBe('student_paper');
  });

  it('marks HandwritingQualityService summary as isTyped=true when geometry confirms a typed script with 0 vision risks', () => {
    const result = HandwritingQualityService.analyze(
      [
        {
          questionNumber: '1',
          studentWork: "the statement 'leaves of every name' symbolises that everybody was invited.",
          handwritingOcrLinks: [
            {
              lineId: 'p0_q1_line_6',
              classificationText: "the statement 'leaves of every name'",
              linkedOcrId: 'p0_ocr_11',
              ocrText: "the statement ' leaves of every name '",
              ocrMatchStatus: 'MATCHED',
              isPrinted: false,
              ocrSource: 'vision_verbatim',
            },
          ],
          visionHandwritingRisks: [],
        },
      ],
      { isTypedScript: true }
    );

    expect(result).not.toBeNull();
    expect(result?.summary.isTyped).toBe(true);
    expect(result?.summary.rating).toBe('clear');
  });

  it('routes UNSUPPORTED_SUBJECT + English Literature to ENGLISH_LITERATURE (LEVEL_OF_RESPONSE + VISION_VERBATIM) so multi-page essays merge and avoid Mathpix', () => {
    const litProfile = resolveSubjectProfile({
      detectedSubject: 'UNSUPPORTED_SUBJECT',
      subject: 'English Literature',
      customText: 'How much out of 30 for this poetry comparison answer based on IGCSE edexcel english grading',
      fileNames: ['IMG20261206160050.jpg', 'IMG20261206160104.jpg'],
    });

    expect(litProfile.key).toBe('ENGLISH_LITERATURE');
    expect(litProfile.paradigm).toBe('LEVEL_OF_RESPONSE');
    expect(litProfile.ocrStrategy).toBe('VISION_VERBATIM');

    const historyProfile = resolveSubjectProfile({
      detectedSubject: 'UNSUPPORTED_SUBJECT',
      subject: 'History',
    });
    expect(historyProfile.key).toBe('UNIVERSAL_BYOMS');
    expect(historyProfile.ocrStrategy).toBe('VISION_VERBATIM');

    const bioProfile = resolveSubjectProfile({
      detectedSubject: 'UNSUPPORTED_SUBJECT',
      subject: 'Biology',
    });
    expect(bioProfile.key).toBe('UNIVERSAL_BYOMS');
    expect(bioProfile.ocrStrategy).toBe('MATHPIX_LATEX');
  });
});
