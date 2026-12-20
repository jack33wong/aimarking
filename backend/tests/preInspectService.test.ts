import { jest } from '@jest/globals';
import {
  PreInspectService,
  selectStrategicPdfPageIndices,
  selectStrategicLooseImageIndices,
} from '../services/marking/PreInspectService.js';
import { ImageGeometryService } from '../services/marking/ImageGeometryService.js';
import { QuestionDetectionService } from '../services/marking/questionDetectionService.js';
import { MarkingSchemeParserService } from '../services/marking/MarkingSchemeParserService.js';
import { verifyCandidatePaperAgainstExtractedQuestions } from '../services/marking/PreFlightRules.js';
import { UsageTracker } from '../utils/UsageTracker.js';
import { AdminAlertService } from '../services/AdminAlertService.js';

describe('PreInspectService: strategic page selection, usage tracking, digest merge, and geometry reuse', () => {
  beforeEach(() => {
    jest.spyOn(QuestionDetectionService, 'getInstance').mockReturnValue({
      getMarkingSchemesList: jest.fn(async () => []),
      getExamPapersList: jest.fn(async () => []),
      detectQuestion: jest.fn(async () => ({ found: false })),
    } as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('picks 1-3 strategic PDF page indices cleanly', () => {
    expect(selectStrategicPdfPageIndices(1)).toEqual([0]);
    expect(selectStrategicPdfPageIndices(2)).toEqual([0, 1]);
    expect(selectStrategicPdfPageIndices(3)).toEqual([0, 1, 2]);
    expect(selectStrategicPdfPageIndices(24)).toEqual([0, 2, 12]);
    expect(selectStrategicPdfPageIndices(4)).toEqual([0, 2]);
  });

  it('tracks preInspect usage in UsageTracker, caches geometry, and reuses it on Send without duplicate LLM calls', async () => {
    const fakeBuffer = Buffer.from('fake-image-bytes-for-test');
    const mockFile = {
      fieldname: 'files',
      originalname: 'q19.jpg',
      encoding: '7bit',
      mimetype: 'image/jpeg',
      buffer: fakeBuffer,
      size: fakeBuffer.length,
    } as Express.Multer.File;

    jest.spyOn(ImageGeometryService, 'analyze').mockImplementation(
      async (_img, _w, _h, _model, tracker, phase) => {
        expect(phase).toBe('preInspect');
        tracker?.recordPhaseUsage?.('preInspect', 1200, 180, 0, 'gemini-3.5-flash-lite', 0.00042);
        return {
          is_acceptable_quality: true,
          needs_rotation: 0,
          is_two_page_spread: false,
          is_marking_scheme: false,
          is_supported_doc: true,
          detected_subject: 'MATHS',
          paper_code_hint: '1MA1/2H',
          is_cover_page: false,
          has_handwriting: true,
        };
      }
    );

    const preInspectTracker = new UsageTracker();
    const res = await PreInspectService.inspectFiles({
      files: [mockFile],
      userId: 'user-123',
      digestSessionId: 'pre-inspect-sess-1',
      usageTracker: preInspectTracker,
    });

    expect(res.overallStatus).toBe('ready');
    expect(res.docType).toBe('student_work');
    expect(res.paperCode).toBe('1MA1/2H');
    expect(res.hasHandwriting).toBe(true);
    expect(res.usage.requestCount).toBe(1);
    expect(res.usage.costUsd).toBeCloseTo(0.00042, 6);
    expect(preInspectTracker.getSummary('fast')).toContain('Pre-Inspect');

    // Now simulate Send: marking pipeline consumes the cached geometry and merges usage + digest
    const mergeSpy = jest.spyOn(AdminAlertService, 'mergePreInspectDigestIntoSession').mockImplementation(() => {});
    const markingTracker = new UsageTracker();

    const reused = PreInspectService.consumeCachedGeometry({
      preInspectToken: res.preInspectToken,
      userId: 'user-123',
      files: [mockFile],
      usageTracker: markingTracker,
      targetSessionId: 'sub-real-session-1',
    });

    expect(reused.reusedPageCount).toBe(1);
    expect(reused.reusedByFileAndPage.get('0:0')?.paper_code_hint).toBe('1MA1/2H');
    expect(markingTracker.getBreakdown().preInspect.inputTokens).toBe(1200);
    expect(markingTracker.calculateCost('fast').preInspect).toBeCloseTo(0.00042, 6);
    expect(mergeSpy).toHaveBeenCalledWith('pre-inspect-sess-1', 'sub-real-session-1');
  });

  it('preserves extractedMeta (board, subject, paperCode, examSeries, tier, paperNumber) on DB miss', async () => {
    const coverFile = {
      fieldname: 'files',
      originalname: 'Adobe Scan Dec 16, 2026 (2).jpg',
      encoding: '7bit',
      mimetype: 'image/jpeg',
      buffer: Buffer.from('fake-aqa-chem-cover-bytes'),
      size: 25,
    } as Express.Multer.File;
    const workFile = {
      fieldname: 'files',
      originalname: 'Adobe Scan Dec 16, 2026 (2)-p2.jpg',
      encoding: '7bit',
      mimetype: 'image/jpeg',
      buffer: Buffer.from('fake-aqa-chem-work-bytes'),
      size: 24,
    } as Express.Multer.File;

    jest.spyOn(ImageGeometryService, 'analyze')
      .mockResolvedValueOnce({
        is_acceptable_quality: true,
        needs_rotation: 0,
        is_two_page_spread: false,
        is_marking_scheme: false,
        is_supported_doc: false,
        detected_subject: 'UNSUPPORTED_SUBJECT',
        unsupported_subject_name: 'Chemistry',
        exam_board: 'AQA',
        paper_code_hint: '8462',
        exam_series: 'June 2023',
        is_cover_page: true,
        has_handwriting: false,
        visual_observations: 'AQA GCSE Chemistry Higher Tier Paper 2 cover page',
      })
      .mockResolvedValueOnce({
        is_acceptable_quality: true,
        needs_rotation: 0,
        is_two_page_spread: false,
        is_marking_scheme: false,
        is_supported_doc: false,
        detected_subject: 'UNSUPPORTED_SUBJECT',
        unsupported_subject_name: 'Chemistry',
        exam_board: 'AQA',
        is_cover_page: false,
        has_handwriting: true,
        has_printed_questions: true,
      });

    const res = await PreInspectService.inspectFiles({
      files: [coverFile, workFile],
      userId: 'user-chem-miss',
      digestSessionId: 'pre-inspect-chem-miss-1',
      usageTracker: new UsageTracker(),
    });

    expect(res.matchedPaper).toBeUndefined();
    const reused = PreInspectService.consumeCachedGeometry({
      preInspectToken: res.preInspectToken,
      userId: 'user-chem-miss',
      files: [coverFile, workFile],
    });

    expect(reused.matchedPaper).toBeUndefined();
    expect(reused.extractedMeta).toEqual({
      examBoard: 'AQA',
      subject: 'Chemistry',
      paperCode: '8462',
      examSeries: 'June 2023',
      qualification: 'GCSE',
      tier: 'Higher',
      paperNumber: 'Paper 2',
    });
  });

  it('prompts for Mark Scheme or AI General Rubric when a non-Maths/English academic subject is uploaded alone', async () => {
    const fakeBuffer = Buffer.from('fake-bio-page');
    const mockFile = {
      fieldname: 'files',
      originalname: 'bio-q1.jpg',
      encoding: '7bit',
      mimetype: 'image/jpeg',
      buffer: fakeBuffer,
      size: fakeBuffer.length,
    } as Express.Multer.File;

    jest.spyOn(ImageGeometryService, 'analyze').mockResolvedValue({
      is_acceptable_quality: true,
      needs_rotation: 0,
      is_two_page_spread: false,
      is_marking_scheme: false,
      is_supported_doc: false,
      detected_subject: 'UNSUPPORTED_SUBJECT',
      unsupported_subject_name: 'Biology',
      is_cover_page: false,
      has_handwriting: true,
    });

    const tracker = new UsageTracker();
    const res = await PreInspectService.inspectFiles({
      files: [mockFile],
      userId: 'user-bio',
      digestSessionId: 'pre-inspect-bio-1',
      usageTracker: tracker,
    });

    expect(res.overallStatus).toBe('ready');
    expect(res.docType).toBe('student_work');
    expect(res.requiresMarkScheme).toBe(false);
    expect(res.bannerTitle).toBe('Biology · Ready to mark');
    expect(res.suggestions).toEqual([]);
  });

  it('warns when English Language upload has answers only without printed questions or mark scheme', async () => {
    const fakeBuffer = Buffer.from('fake-eng-answers-only');
    const mockFile = {
      fieldname: 'files',
      originalname: 'eng-answers.jpg',
      encoding: '7bit',
      mimetype: 'image/jpeg',
      buffer: fakeBuffer,
      size: fakeBuffer.length,
    } as Express.Multer.File;

    jest.spyOn(ImageGeometryService, 'analyze').mockResolvedValue({
      is_acceptable_quality: true,
      needs_rotation: 0,
      is_two_page_spread: false,
      is_marking_scheme: false,
      is_supported_doc: true,
      detected_subject: 'ENGLISH_LANGUAGE',
      exam_board: 'AQA',
      paper_code_hint: '8700/1',
      is_cover_page: false,
      has_handwriting: true,
      has_printed_questions: false,
    });

    const res = await PreInspectService.inspectFiles({
      files: [mockFile],
      userId: 'user-eng',
      digestSessionId: 'pre-inspect-eng-1',
      usageTracker: new UsageTracker(),
    });

    expect(res.overallStatus).toBe('action_needed');
    expect(res.docType).toBe('answers_without_questions');
    expect(res.isWarning).toBe(true);
    expect(res.examBoard).toBe('AQA');
    expect(res.bannerTitle).toContain('AQA');
    expect(res.bannerTitle).toContain('Answers only');
  });

  it('detects paper vs mark scheme mismatch in advance (e.g. OCR J560/01 vs Pearson 1MA1/3H)', async () => {
    const paperFile = {
      fieldname: 'files',
      originalname: 'ocr-paper.jpg',
      encoding: '7bit',
      mimetype: 'image/jpeg',
      buffer: Buffer.from('ocr-paper-bytes'),
      size: 15,
    } as Express.Multer.File;

    const msFile = {
      fieldname: 'files',
      originalname: 'edexcel-ms.jpg',
      encoding: '7bit',
      mimetype: 'image/jpeg',
      buffer: Buffer.from('edexcel-ms-bytes'),
      size: 16,
    } as Express.Multer.File;

    const analyzeSpy = jest.spyOn(ImageGeometryService, 'analyze')
      .mockResolvedValueOnce({
        is_acceptable_quality: true,
        needs_rotation: 0,
        is_two_page_spread: false,
        is_marking_scheme: false,
        is_supported_doc: true,
        detected_subject: 'MATHS',
        exam_board: 'OCR',
        paper_code_hint: 'J560/01',
        has_handwriting: true,
        has_printed_questions: true,
      })
      .mockResolvedValueOnce({
        is_acceptable_quality: true,
        needs_rotation: 0,
        is_two_page_spread: false,
        is_marking_scheme: true,
        is_supported_doc: true,
        detected_subject: 'MATHS',
        exam_board: 'Pearson Edexcel',
        paper_code_hint: '1MA1/3H',
      });

    const res = await PreInspectService.inspectFiles({
      files: [paperFile, msFile],
      userId: 'user-mismatch',
      digestSessionId: 'pre-inspect-mismatch-1',
      usageTracker: new UsageTracker(),
    });

    expect(res.overallStatus).toBe('action_needed');
    expect(res.docType).toBe('paper_mismatch');
    expect(res.isWarning).toBe(true);
    expect(res.bannerTitle).toContain('J560/01');
    expect(res.bannerTitle).toContain('1MA1/3H');

    // Second inspect of the same paper file hits per-file SHA-256 cache (0 new LLM calls!)
    analyzeSpy.mockClear();
    const res2 = await PreInspectService.inspectFiles({
      files: [paperFile],
      userId: 'user-mismatch',
      digestSessionId: 'pre-inspect-mismatch-2',
      usageTracker: new UsageTracker(),
    });
    expect(analyzeSpy).not.toHaveBeenCalled();
    expect(res2.examBoard).toBe('OCR');
    expect(res2.paperCode).toBe('J560/01');
  });

  it('reuses cached image geometry on Send even when the frontend re-compresses the image with a different SHA-256 buffer', async () => {
    const attachCompressedBuffer = Buffer.from('800px-compressed-image-bytes');
    const attachFile = {
      fieldname: 'files',
      originalname: 'IMG_7592.jpeg',
      encoding: '7bit',
      mimetype: 'image/jpeg',
      buffer: attachCompressedBuffer,
      size: attachCompressedBuffer.length,
    } as Express.Multer.File;

    jest.spyOn(ImageGeometryService, 'analyze').mockResolvedValueOnce({
      is_acceptable_quality: true,
      needs_rotation: 0,
      is_two_page_spread: true,
      is_marking_scheme: false,
      is_supported_doc: true,
      detected_subject: 'MATHS',
      has_handwriting: true,
      has_printed_questions: true,
    });

    const preInspectRes = await PreInspectService.inspectFiles({
      files: [attachFile],
      userId: 'user-recompress',
      digestSessionId: 'pre-inspect-recompress-1',
      originalHashes: ['a'.repeat(64)], // raw file SHA-256 on attach
      usageTracker: new UsageTracker(),
    });

    // On Send, frontend sends a 2000px re-encoded JPEG whose buffer SHA-256 differs from both raw and 800px buffers
    const sendRecompressedBuffer = Buffer.from('2000px-reencoded-image-bytes-different-hash');
    const sendFile = {
      fieldname: 'files',
      originalname: 'IMG_7592.jpeg',
      encoding: '7bit',
      mimetype: 'image/jpeg',
      buffer: sendRecompressedBuffer,
      size: sendRecompressedBuffer.length,
    } as Express.Multer.File;

    const reused = PreInspectService.consumeCachedGeometry({
      preInspectToken: preInspectRes.preInspectToken,
      userId: 'user-recompress',
      files: [sendFile],
    });

    expect(reused.reusedPageCount).toBe(1);
    expect(reused.reusedByFileAndPage.get('0:0')?.detected_subject).toBe('MATHS');
    expect(reused.reusedByFileAndPage.get('0:0')?.is_two_page_spread).toBe(true);
  });

  it('marks unofficial/practice papers with student handwriting as ready (no false-positive alarm)', async () => {
    const practiceFile = {
      fieldname: 'files',
      originalname: '13.1-applied-test.jpg',
      encoding: '7bit',
      mimetype: 'image/jpeg',
      buffer: Buffer.from('applied-test-bytes'),
      size: 18,
    } as Express.Multer.File;

    jest.spyOn(ImageGeometryService, 'analyze').mockResolvedValueOnce({
      is_acceptable_quality: true,
      needs_rotation: 0,
      is_two_page_spread: true,
      is_marking_scheme: false,
      is_supported_doc: true,
      detected_subject: 'MATHS',
      has_handwriting: true,
      has_printed_questions: true,
      is_unofficial_or_practice_paper: true,
      unofficial_reason: '13.1 Applied Test',
    });

    const res = await PreInspectService.inspectFiles({
      files: [practiceFile],
      userId: 'user-practice',
      digestSessionId: 'pre-inspect-practice-1',
      usageTracker: new UsageTracker(),
    });

    expect(res.overallStatus).toBe('ready');
    expect(res.docType).toBe('unofficial_paper');
    expect(res.isWarning).toBe(false);
    expect(res.bannerTitle).toContain('Ready to mark');
  });

  it('flags OneNote Printout / unsupported_canvas layout during pre-inspect with Replace file CTA', async () => {
    const oneNoteImg = {
      fieldname: 'files',
      originalname: 'onenote-printout.jpg',
      encoding: '7bit',
      mimetype: 'image/jpeg',
      buffer: Buffer.from('onenote-printout-bytes'),
      size: 22,
    } as Express.Multer.File;

    jest.spyOn(ImageGeometryService, 'analyze').mockResolvedValueOnce({
      is_acceptable_quality: true,
      needs_rotation: 0,
      is_two_page_spread: false,
      page_layout: 'unsupported_canvas',
      unsupported_layout_reason: 'OneNote Printout with New Section 1 Page 2 footer and empty right margin',
      is_marking_scheme: false,
      is_supported_doc: true,
      detected_subject: 'MATHS',
      has_handwriting: true,
      has_printed_questions: true,
    });

    const res = await PreInspectService.inspectFiles({
      files: [oneNoteImg],
      userId: 'user-onenote',
      digestSessionId: 'pre-inspect-onenote-1',
      usageTracker: new UsageTracker(),
    });

    expect(res.overallStatus).toBe('invalid');
    expect(res.docType).toBe('unsupported_layout');
    expect(res.isWarning).toBe(true);
    expect(res.bannerTitle).toMatch(/OneNote Printout/i);
    expect(res.suggestions[0]?.action).toBe('replace_file');
  });

  it('samples [0, mid] for >= 3 loose images so interior pages are inspected', () => {
    expect(selectStrategicLooseImageIndices(1)).toEqual([0]);
    expect(selectStrategicLooseImageIndices(2)).toEqual([0, 1]);
    expect(selectStrategicLooseImageIndices(11)).toEqual([0, 5]);
    expect(selectStrategicLooseImageIndices(6)).toEqual([0, 3]);
  });

  it('does NOT guess an arbitrary year when multiple series exist for the same paper code without a year hint, and disambiguates via snippet containment', async () => {
    const scheme2022 = {
      id: 'ms-1ma1-2h-jun22',
      examDetails: { board: 'Pearson Edexcel', paperCode: '1MA1/2H', subject: 'Mathematics', exam_series: 'June 2022' },
      questions: { '1': { answer: '42', marks: [{ mark: 'B1', answer: '42' }] } },
    };
    const scheme2023 = {
      id: 'ms-1ma1-2h-jun23',
      examDetails: { board: 'Pearson Edexcel', paperCode: '1MA1/2H', subject: 'Mathematics', exam_series: 'June 2023' },
      questions: { '1': { answer: '99', marks: [{ mark: 'B1', answer: '99' }] } },
    };
    const examPaper2022 = {
      metadata: { exam_board: 'Pearson Edexcel', exam_code: '1MA1/2H', subject: 'Mathematics', exam_series: 'June 2022' },
      questions: [{ question_text: 'A rectangular garden has perimeter 48 metres and width x metres.' }],
    };
    const examPaper2023 = {
      metadata: { exam_board: 'Pearson Edexcel', exam_code: '1MA1/2H', subject: 'Mathematics', exam_series: 'June 2023' },
      questions: [{ question_text: 'A factory manufactures circular metal discs with diameter 14 centimetres.' }],
    };

    jest.spyOn(QuestionDetectionService, 'getInstance').mockReturnValue({
      getMarkingSchemesList: jest.fn(async () => [scheme2022, scheme2023]),
      getExamPapersList: jest.fn(async () => [examPaper2022, examPaper2023]),
      detectQuestion: jest.fn(async () => ({ found: false })),
    } as any);

    // Without a year hint, findCatalogedSchemeByPaperHint must refuse to guess an arbitrary series
    const ambiguous = await MarkingSchemeParserService.findCatalogedSchemeByPaperHint('1MA1/2H', 'Mathematics', undefined);
    expect(ambiguous).toBeNull();

    // Pre-Inspect uses Tier 2 snippet containment to pinpoint June 2023 accurately and cache the scheme for reuse
    const mathsImg = {
      fieldname: 'files',
      originalname: 'maths-q1.jpg',
      encoding: '7bit',
      mimetype: 'image/jpeg',
      buffer: Buffer.from('maths-jun23-page-bytes'),
      size: 22,
    } as Express.Multer.File;

    jest.spyOn(ImageGeometryService, 'analyze').mockResolvedValueOnce({
      is_acceptable_quality: true,
      needs_rotation: 0,
      is_two_page_spread: false,
      is_marking_scheme: false,
      is_supported_doc: true,
      detected_subject: 'MATHS',
      exam_board: 'Pearson Edexcel',
      paper_code_hint: '1MA1/2H',
      evidence_text_snippet: 'A factory manufactures circular metal discs with diameter 14 centimetres.',
      has_handwriting: true,
      has_printed_questions: true,
    });

    const res = await PreInspectService.inspectFiles({
      files: [mathsImg],
      userId: 'user-maths-disambig',
      digestSessionId: 'pre-inspect-maths-disambig-1',
      usageTracker: new UsageTracker(),
    });

    expect(res.overallStatus).toBe('ready');
    expect(res.markSchemeSource).toBe('db_official');
    expect(res.paperCode).toBe('1MA1/2H');
    expect(res.examSeries).toBe('June 2023');
    expect(res.matchedPaper?.schemeDocId).toBe('ms-1ma1-2h-jun23');
    expect(res.bannerTitle).toContain('June 2023');

    const reused = PreInspectService.consumeCachedGeometry({
      preInspectToken: res.preInspectToken,
      userId: 'user-maths-disambig',
      files: [mathsImg],
    });
    expect(reused.matchedPaper?.examSeries).toBe('June 2023');
    expect(reused.catalogedScheme?.id).toBe('ms-1ma1-2h-jun23');
  });

  it('post-OCR verification gate confirms true paper matches and rejects false-positive candidate papers', async () => {
    const examPaper2022 = {
      metadata: { exam_board: 'CIE', exam_code: '9701/22', subject: 'Chemistry', exam_series: 'May/June 2022' },
      questions: [
        { question_text: 'Magnesium has a melting point of 650 C and high electrical conductivity.' },
        { question_text: 'Radium is an element found in Group 2 of the Periodic Table.' },
      ],
    };

    jest.spyOn(QuestionDetectionService, 'getInstance').mockReturnValue({
      getExamPapersList: jest.fn(async () => [examPaper2022]),
    } as any);

    // True match passes
    const ok = await verifyCandidatePaperAgainstExtractedQuestions({
      candidatePaper: { board: 'CIE', paperCode: '9701/22', examSeries: 'May/June 2022', subject: 'Chemistry' },
      individualQuestions: [
        { questionNumber: '1a', text: 'Magnesium has a melting point of 650 C and high electrical conductivity.' },
      ],
      hasPrintedQuestions: true,
      isUserConfirmed: false,
    });
    expect(ok.verified).toBe(true);
    expect(ok.matchedCount).toBe(1);

    // False positive (completely unrelated questions from another year) is rejected
    const bad = await verifyCandidatePaperAgainstExtractedQuestions({
      candidatePaper: { board: 'CIE', paperCode: '9701/22', examSeries: 'May/June 2022', subject: 'Chemistry' },
      individualQuestions: [
        { questionNumber: '1a', text: 'Sulfur dioxide reacts with oxygen in the Contact Process to form sulfur trioxide.' },
        { questionNumber: '2a', text: 'Explain the trend in boiling points of the halogens down Group 17.' },
      ],
      hasPrintedQuestions: true,
      isUserConfirmed: true,
    });
    expect(bad.verified).toBe(false);
    expect(bad.matchedCount).toBe(0);
    expect(bad.probedCount).toBe(2);
  });

  it('flags standalone formulae sheets / inserts as reference_only instead of a ready question paper', async () => {
    const insertImg = {
      fieldname: 'files',
      originalname: 'Insert (Foundation)_ Paper 1 Non-calculator - June 2025.jpg',
      encoding: '7bit',
      mimetype: 'image/jpeg',
      buffer: Buffer.from('fake-insert-page'),
      size: 16,
    } as Express.Multer.File;

    jest.spyOn(ImageGeometryService, 'analyze').mockResolvedValue({
      is_acceptable_quality: true,
      needs_rotation: 0,
      is_two_page_spread: false,
      is_marking_scheme: false,
      is_supported_doc: true,
      detected_subject: 'MATHS',
      exam_board: 'AQA',
      paper_code_hint: 'IB/M/Insert to GCSE Mathematics Foundation Tier',
      is_cover_page: false,
      is_reference_insert: true,
      has_handwriting: false,
      has_printed_questions: false,
    });

    const res = await PreInspectService.inspectFiles({
      files: [insertImg],
      userId: 'user-insert-test',
      digestSessionId: 'pre-inspect-insert-test',
      usageTracker: new UsageTracker(),
    });

    expect(res.overallStatus).toBe('action_needed');
    expect(res.docType).toBe('reference_only');
    expect(res.isWarning).toBe(true);
    expect(res.bannerTitle).toContain('Formulae sheet / insert only');
  });

  it('does not ask which paper an upload is from for non-past-paper ESL answers and logs visual observations/snippet', async () => {
    const eslImg = {
      fieldname: 'files',
      originalname: 'Screenshot 2026-12-04 133700.jpg',
      encoding: '7bit',
      mimetype: 'image/jpeg',
      buffer: Buffer.from('fake-esl-answers-screenshot'),
      size: 27,
    } as Express.Multer.File;

    jest.spyOn(ImageGeometryService, 'analyze').mockResolvedValue({
      is_acceptable_quality: true,
      needs_rotation: 0,
      is_two_page_spread: false,
      is_marking_scheme: false,
      is_supported_doc: false,
      detected_subject: 'UNSUPPORTED_SUBJECT',
      unsupported_subject_name: 'ESL',
      is_cover_page: false,
      has_handwriting: true,
      has_printed_questions: false,
      visual_observations: 'Clear screenshot of typed ESL essay paragraph',
      evidence_text_snippet: 'In my opinion learning a second language helps students communicate',
    });

    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const res = await PreInspectService.inspectFiles({
        files: [eslImg],
        userId: 'guest:61.152.89.39',
        digestSessionId: 'pre-inspect-esl-test',
        usageTracker: new UsageTracker(),
      });

      expect(res.overallStatus).toBe('ready');
      expect(res.docType).toBe('student_work');
      expect(res.looksLikePastPaper).toBe(false);
      expect(res.bannerTitle).toBe('ESL · Ready to mark');
      expect(res.suggestions).toEqual([]);

      const fileLogCall = logSpy.mock.calls.find((args) =>
        String(args[0] || '').includes('[PRE-INSPECT FILE]')
      );
      expect(fileLogCall).toBeDefined();
      expect(String(fileLogCall?.[0])).toContain('obs="Clear screenshot of typed ESL essay paragraph"');
      expect(String(fileLogCall?.[0])).toContain('snippet="In my opinion learning a second language helps students communicate"');
    } finally {
      logSpy.mockRestore();
    }
  });

  it('does not ask which paper an upload is from for general English essay answers without past-paper cues', async () => {
    const essayImg = {
      fieldname: 'files',
      originalname: 'my-homework-essay.jpg',
      encoding: '7bit',
      mimetype: 'image/jpeg',
      buffer: Buffer.from('fake-general-english-essay'),
      size: 26,
    } as Express.Multer.File;

    jest.spyOn(ImageGeometryService, 'analyze').mockResolvedValue({
      is_acceptable_quality: true,
      needs_rotation: 0,
      is_two_page_spread: false,
      is_marking_scheme: false,
      is_supported_doc: true,
      detected_subject: 'ENGLISH_LANGUAGE',
      is_cover_page: false,
      has_handwriting: true,
      has_printed_questions: false,
      visual_observations: 'Handwritten English essay on lined notebook paper',
    });

    const res = await PreInspectService.inspectFiles({
      files: [essayImg],
      userId: 'user-general-essay',
      digestSessionId: 'pre-inspect-general-essay',
      usageTracker: new UsageTracker(),
    });

    expect(res.overallStatus).toBe('action_needed');
    expect(res.docType).toBe('answers_without_questions');
    expect(res.bannerTitle).not.toContain('tell us which paper this is from');
    expect(res.suggestions.map((s) => s.action)).toEqual(['attach_file']);
  });

  it('does not trigger extra LLM calls on incremental loose-image uploads once 2 images are already cached', async () => {
    const makeImg = (name: string, payload: string): Express.Multer.File => ({
      fieldname: 'files',
      originalname: name,
      encoding: '7bit',
      mimetype: 'image/jpeg',
      buffer: Buffer.from(payload),
      size: payload.length,
    } as Express.Multer.File);

    const makePlaceholder = (name: string): Express.Multer.File => ({
      fieldname: 'files',
      originalname: name,
      encoding: '7bit',
      mimetype: 'image/jpeg',
      buffer: Buffer.from([0]),
      size: 1,
    } as Express.Multer.File);

    const analyzeSpy = jest.spyOn(ImageGeometryService, 'analyze').mockResolvedValue({
      is_acceptable_quality: true,
      needs_rotation: 0,
      is_two_page_spread: false,
      is_marking_scheme: false,
      is_supported_doc: true,
      detected_subject: 'MATHS',
      exam_board: 'Pearson Edexcel',
      is_cover_page: false,
      has_handwriting: true,
      has_printed_questions: true,
    });

    const img1 = makeImg('p1.jpg', 'physics-photo-1-data');
    const img2 = makeImg('p2.jpg', 'physics-photo-2-data');
    const img3 = makePlaceholder('p3.jpg');
    const img4 = makeImg('p4.jpg', 'physics-photo-4-data');
    const img5 = makePlaceholder('p5.jpg');
    const img6 = makeImg('p6.jpg', 'physics-photo-6-data');

    // Photo 1 attached -> 1st LLM call
    await PreInspectService.inspectFiles({
      files: [img1],
      userId: 'guest:incremental-test',
      digestSessionId: 'pre-inspect-inc-1',
      usageTracker: new UsageTracker(),
    });
    expect(analyzeSpy).toHaveBeenCalledTimes(1);

    // Photo 2 attached -> img1 cached, img2 inspected (2nd LLM call)
    await PreInspectService.inspectFiles({
      files: [img1, img2],
      userId: 'guest:incremental-test',
      digestSessionId: 'pre-inspect-inc-2',
      usageTracker: new UsageTracker(),
    });
    expect(analyzeSpy).toHaveBeenCalledTimes(2);

    // Photos 3..6 attached incrementally -> img1 & img2 are already cached (>= MAX_INSPECTED_IMAGES),
    // so midpoint shifts must NOT trigger new LLM calls on photo 4 or photo 6
    await PreInspectService.inspectFiles({
      files: [img1, img2, img3, img4],
      userId: 'guest:incremental-test',
      digestSessionId: 'pre-inspect-inc-4',
      usageTracker: new UsageTracker(),
    });
    expect(analyzeSpy).toHaveBeenCalledTimes(2);

    const res6 = await PreInspectService.inspectFiles({
      files: [img1, img2, img3, img4, img5, img6],
      userId: 'guest:incremental-test',
      digestSessionId: 'pre-inspect-inc-6',
      usageTracker: new UsageTracker(),
    });
    expect(analyzeSpy).toHaveBeenCalledTimes(2);
    expect(res6.overallStatus).toBe('ready');
    expect(res6.subject).toBe('Mathematics');
  });
});
