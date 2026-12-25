import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { PdfProcessingService } from '../services/pdf/PdfProcessingService.js';
import { ImageGeometryService } from '../services/marking/ImageGeometryService.js';
import { MarkingSchemeParserService, mergeParsedSchemeChunks } from '../services/marking/MarkingSchemeParserService.js';
import { MarkingPromptAdapter } from '../services/marking/core/MarkingPromptAdapter.js';
import { shouldUseMinimalMarkingThinking } from '../services/marking/MarkingExecutor.js';
import { ModelProvider } from '../utils/ModelProvider.js';

async function createTextPdfBuffer(lines: string[]): Promise<Buffer> {
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([595, 842]);
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  lines.forEach((line, idx) => {
    page.drawText(line, { x: 50, y: 780 - idx * 24, size: 12, font });
  });
  return Buffer.from(await pdfDoc.save());
}

describe('Phase 5: LLM PDF role classification, Examiner Report exclusion, Auto-Catalog partial merge & cost cleanups', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    ImageGeometryService.clearPdfRoleCacheForTesting();
  });

  it('detectMarkSchemeFromHeaderText rejects Edexcel Principal Examiner Reports and accepts genuine Mark Schemes', () => {
    const pefPeek = PdfProcessingService.detectMarkSchemeFromHeaderText(
      "Pearson Edexcel International Advanced Level Psychology WPS03/01 January 2017 Examiners' Report Principal Examiner Feedback candidate performance on Question 1."
    );
    expect(pefPeek.hasTextLayer).toBe(true);
    expect(pefPeek.isExaminerReport).toBe(true);
    expect(pefPeek.isDigitalMarkScheme).toBe(false);

    const msPeek = PdfProcessingService.detectMarkSchemeFromHeaderText(
      'Pearson Edexcel Mark Scheme (Results) January 2017 International Advanced Level Psychology WPS03/01 General Marking Guidance.'
    );
    expect(msPeek.hasTextLayer).toBe(true);
    expect(msPeek.isExaminerReport).toBe(false);
    expect(msPeek.isDigitalMarkScheme).toBe(true);
  });

  it('ImageGeometryService.classifyPdfDocumentRole classifies digital PDFs via lite LLM and hits SHA-256 cache on repeat calls', async () => {
    const msBuf = await createTextPdfBuffer([
      'Pearson Edexcel Mark Scheme (Results)',
      'January 2017 WPS03/01 Psychology',
      'General Marking Guidance'
    ]);
    const pefBuf = await createTextPdfBuffer([
      'Pearson Edexcel Principal Examiner Feedback',
      'January 2017 WPS03/01 Examiners Report'
    ]);
    const qpBuf = await createTextPdfBuffer([
      'Pearson Edexcel IAL Psychology WPS03/01',
      'Write your answers in the spaces provided'
    ]);

    const callTextSpy = jest.spyOn(ModelProvider, 'callGeminiText')
      .mockResolvedValueOnce({
        content: JSON.stringify({
          document_role: 'mark_scheme',
          board: 'Pearson Edexcel',
          paper_code: 'WPS03/01',
          exam_series: 'January 2017',
          subject: 'Psychology',
          paper_total_marks: 64,
          is_unofficial: false
        }),
        usageTokens: 300
      } as any)
      .mockResolvedValueOnce({
        content: JSON.stringify({
          document_role: 'examiner_report',
          board: 'Pearson Edexcel',
          paper_code: 'WPS03/01',
          exam_series: 'January 2017',
          subject: 'Psychology',
          paper_total_marks: null,
          is_unofficial: false
        }),
        usageTokens: 280
      } as any)
      .mockResolvedValueOnce({
        content: JSON.stringify({
          document_role: 'student_paper',
          board: 'Pearson Edexcel',
          paper_code: 'WPS03/01',
          exam_series: 'January 2017',
          subject: 'Psychology',
          paper_total_marks: 64,
          is_unofficial: false
        }),
        usageTokens: 280
      } as any);

    const r1 = await ImageGeometryService.classifyPdfDocumentRole({ pdfBuffer: msBuf, originalName: 'doc1.pdf' });
    const r1Cached = await ImageGeometryService.classifyPdfDocumentRole({ pdfBuffer: msBuf, originalName: 'doc1_renamed.pdf' });
    const r2 = await ImageGeometryService.classifyPdfDocumentRole({ pdfBuffer: pefBuf, originalName: 'doc2.pdf' });
    const r3 = await ImageGeometryService.classifyPdfDocumentRole({ pdfBuffer: qpBuf, originalName: 'doc3.pdf' });

    expect(r1.document_role).toBe('mark_scheme');
    expect(r1.source).toBe('llm_text');
    expect(r1Cached.document_role).toBe('mark_scheme');
    expect(r1Cached.source).toBe('sha256_cache');
    expect(r2.document_role).toBe('examiner_report');
    expect(r2.isDigitalMarkScheme).toBe(false);
    expect(r2.isExaminerReport).toBe(true);
    expect(r3.document_role).toBe('student_paper');
    expect(callTextSpy).toHaveBeenCalledTimes(3); // 2nd call on msBuf hit SHA-256 cache!
  });

  it('ImageGeometryService.normalizeRawGeometryResult forces is_marking_scheme=false when document_role=examiner_report', () => {
    const normalized = (ImageGeometryService as any).normalizeRawGeometryResult({
      visual_observations: 'Examiner report discussing Q1 responses',
      is_acceptable_quality: true,
      rejection_reason: '',
      is_two_page_spread: false,
      is_marking_scheme: true,
      document_role: 'examiner_report',
      is_supported_doc: true,
      evidence_text_snippet: 'Examiners Report WPS03/01'
    });
    expect(normalized.document_role).toBe('examiner_report');
    expect(normalized.is_marking_scheme).toBe(false);
  });

  it('mergeParsedSchemeChunks ignores stray empty-disclaimer isUnofficialOrPractice=true on interior chunks', () => {
    const merged = mergeParsedSchemeChunks([
      {
        examDetails: {
          board: 'Pearson Edexcel',
          subject: 'Psychology',
          paperCode: 'WPS03/01',
          exam_series: 'January 2017',
          paperTotalMarks: 64
        },
        questions: { '1a': { marks: [{ mark: 'AO2', answer: 'Avoidant' }] } },
        subQuestionMaxScores: { '1a': 1 }
      },
      {
        examDetails: {
          board: 'Pearson Edexcel',
          subject: 'Psychology',
          paperCode: 'WPS03/01',
          exam_series: 'January 2017',
          isUnofficialOrPractice: true,
          sourceDisclaimer: ''
        },
        questions: { '2a': { marks: [{ mark: 'AO3', answer: 'Faster' }] } },
        subQuestionMaxScores: { '2a': 2 }
      }
    ]);
    expect(merged.examDetails.isUnofficialOrPractice).toBeUndefined();

    // Cover chunk (idx === 0) with explicit unofficial indicator MUST still taint
    const unofficialMerged = mergeParsedSchemeChunks([
      {
        examDetails: {
          board: 'Pearson Edexcel',
          subject: 'Psychology',
          paperCode: 'WPS03/01',
          isUnofficialOrPractice: true,
          sourceDisclaimer: 'Practice Paper - SaveMyExams'
        },
        questions: { '1a': { marks: [{ mark: 'AO2', answer: 'A' }] } },
        subQuestionMaxScores: { '1a': 1 }
      }
    ]);
    expect(unofficialMerged.examDetails.isUnofficialOrPractice).toBe(true);
  });

  it('persistOfficialPastPaperIfComplete partial-merges official multi-option papers (>=3 matched Qs) while skipping lined-paper stubs', async () => {
    const saveSchemeSpy = jest
      .spyOn(MarkingSchemeParserService, 'saveOfficialSchemeToDatabase')
      .mockResolvedValue('official_pearson_edexcel_wps03_01_january_2017');
    const savePaperSpy = jest
      .spyOn(MarkingSchemeParserService, 'saveOfficialExamPaperQuestionsToDatabase')
      .mockResolvedValue(undefined);

    const psychScheme = {
      examDetails: {
        board: 'Pearson Edexcel',
        subject: 'Psychology',
        qualification: 'IAL',
        paperCode: 'WPS03/01',
        exam_series: 'January 2017',
        paperTotalMarks: 64
      },
      documentCompleteness: { isComplete: true, lastQuestion: '4' },
      subQuestionMaxScores: { '1': 16, '2': 16, '3': 16, '4': 16 },
      questions: {
        '1': { marks: [{ mark: 'AO1' }, { mark: 'AO2' }] },
        '2': { marks: [{ mark: 'AO1' }, { mark: 'AO2' }] },
        '3': { marks: [{ mark: 'AO1' }, { mark: 'AO2' }] },
        '4': { marks: [{ mark: 'AO1' }, { mark: 'AO2' }] }
      }
    };

    // Case 1: 3 of 4 questions have real printed text (Q4 missing optional section) -> partial-merge into fullExamPapers
    const partialRes = await MarkingSchemeParserService.persistOfficialPastPaperIfComplete({
      parsedScheme: psychScheme,
      extractedQuestions: [
        { questionNumber: '1', text: 'A researcher replicated Ainsworth Strange Situation on two infants.' },
        { questionNumber: '2', text: 'Anton investigated the zone of proximal development with five year olds.' },
        { questionNumber: '3', text: 'Pawel and David carried out a structured observation to test conservation.' }
      ],
      paperStatedTotal: 64,
      isUnofficialOrPracticePaper: false
    });
    expect(partialRes.schemePersisted).toBe(true);
    expect(partialRes.paperPersisted).toBe(true);
    expect(savePaperSpy).toHaveBeenCalledWith(
      psychScheme,
      expect.any(Array),
      expect.any(Object),
      { allowPartialMerge: true }
    );

    // Case 2: Lined-paper upload (<3 non-empty stems) -> MUST skip fullExamPapers
    savePaperSpy.mockClear();
    const linedRes = await MarkingSchemeParserService.persistOfficialPastPaperIfComplete({
      parsedScheme: psychScheme,
      extractedQuestions: [{ questionNumber: '1', text: '' }],
      paperStatedTotal: 64,
      isUnofficialOrPracticePaper: false
    });
    expect(linedRes.schemePersisted).toBe(true);
    expect(linedRes.paperPersisted).toBe(false);
    expect(savePaperSpy).not.toHaveBeenCalled();
    expect(saveSchemeSpy).toHaveBeenCalledTimes(2);
  });

  it('compactPromptBlocksForWire strips Edexcel margin words, cross-boxes & barcode footers while preserving algebra and [QT]', () => {
    const blocks = [
      { id: 'p0_ocr_0', pageIndex: 0, text: '14 Evaluate cognitive behavioural therapy (CBT) as a treatment for anxiety disorders. [PRINTED_INSTRUCTION [Q14]]' },
      { id: 'p0_ocr_1', pageIndex: 0, text: 'DO' },
      { id: 'p0_ocr_2', pageIndex: 0, text: 'NOT' },
      { id: 'p0_ocr_3', pageIndex: 0, text: 'WRITE' },
      { id: 'p0_ocr_4', pageIndex: 0, text: 'IN' },
      { id: 'p0_ocr_5', pageIndex: 0, text: 'THIS' },
      { id: 'p0_ocr_6', pageIndex: 0, text: 'AREA' },
      { id: 'p0_ocr_7', pageIndex: 0, text: 'NOT X' },
      { id: 'p0_ocr_8', pageIndex: 0, text: 'XXXXXXXXX' },
      { id: 'p0_ocr_9', pageIndex: 0, text: 'P 5 2 192 RA 03 3 6' },
      { id: 'p0_ocr_10', pageIndex: 0, text: 'x = 5' },
      { id: 'p0_ocr_11', pageIndex: 0, text: 'CBT is a non-invasive therapy.' }
    ];
    const out = MarkingPromptAdapter.compactPromptBlocksForWire(
      blocks,
      'Evaluate cognitive behavioural therapy (CBT) as a treatment for anxiety disorders.',
      'x = 5\nCBT is a non-invasive therapy.'
    );
    const texts = out.map(b => b.text);
    expect(texts).toContain('[QT Q14]');
    expect(texts).toContain('x = 5');
    expect(texts).toContain('CBT is a non-invasive therapy.');
    expect(texts).not.toContain('DO');
    expect(texts).not.toContain('AREA');
    expect(texts).not.toContain('NOT X');
    expect(texts).not.toContain('XXXXXXXXX');
    expect(texts).not.toContain('P 5 2 192 RA 03 3 6');
  });

  it('shouldUseMinimalMarkingThinking reserves MINIMAL strictly for <=2m official-MS tasks and blocks 3m+/LoR/drawing', () => {
    const mkTask = (overrides: Record<string, any>) => ({
      questionNumber: '2',
      questionText: 'Answer briefly.',
      classificationStudentWork: 'Some student answer',
      markingScheme: {
        isGeneric: false,
        subject: 'Psychology',
        totalMarks: 2,
        questionMarks: { marks: [] },
        subQuestionMaxScores: { '2': 2 },
        ...(overrides.markingScheme || {})
      },
      ...(overrides.classificationStudentWork ? { classificationStudentWork: overrides.classificationStudentWork } : {})
    }) as any;

    expect(shouldUseMinimalMarkingThinking([mkTask({})], 'gemini-helium')).toBe(true);
    // 6-8m multi-part questions now receive full LOW reasoning instead of MINIMAL
    expect(
      shouldUseMinimalMarkingThinking(
        [mkTask({ markingScheme: { isGeneric: false, subject: 'Psychology', totalMarks: 6, questionMarks: { marks: [] }, subQuestionMaxScores: { '2a': 2, '2b': 1, '2c': 1, '2d': 2 } } })],
        'gemini-helium'
      )
    ).toBe(false);
    expect(
      shouldUseMinimalMarkingThinking(
        [mkTask({ markingScheme: { isGeneric: false, subject: 'Psychology', totalMarks: 8, questionMarks: { marks: [] }, subQuestionMaxScores: { '12a': 1, '12b': 1, '12c': 2, '12d': 4 } } })],
        'gemini-helium'
      )
    ).toBe(false);
    // 2m with drawing -> false
    expect(
      shouldUseMinimalMarkingThinking(
        [mkTask({ classificationStudentWork: '[DRAWING]' })],
        'gemini-helium'
      )
    ).toBe(false);
    // 8m LoR essay -> false
    expect(
      shouldUseMinimalMarkingThinking(
        [mkTask({ markingScheme: { isGeneric: false, subject: 'Psychology', totalMarks: 8, questionMarks: { marks: [] }, levels: [{ level: 1, markRange: '1-2', descriptor: 'Basic' }] } })],
        'gemini-helium'
      )
    ).toBe(false);
  });
});
