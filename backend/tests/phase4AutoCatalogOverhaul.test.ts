import { MarkingSchemeParserService, flattenBlankPageQuestionsResponse } from '../services/marking/MarkingSchemeParserService.js';
import { MarkingSchemeOrchestrationService } from '../services/marking/MarkingSchemeOrchestrationService.js';
import { QuestionDetectionService } from '../services/marking/questionDetectionService.js';
import { ExamCatalogRepository } from '../services/marking/catalog/ExamCatalogRepository.js';
import { AdminAlertService } from '../services/AdminAlertService.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import { UsageTracker } from '../utils/UsageTracker.js';
import { buildCatalogDocId } from '../domain/curriculum/index.js';
import { buildIntakePdfArtifact, isDigitalPdfForAutoCatalog } from '../services/marking/stages/PipelineTypes.js';

describe('Phase 4: Auto-Catalog Overhaul (Digital-Only + Recoverable JSON)', () => {
  const prevAdminEmail = process.env.ADMIN_ALERT_EMAIL;
  const prevSmtpUser = process.env.SMTP_USER;
  const prevSmtpPass = process.env.SMTP_PASS;

  beforeEach(() => {
    process.env.ADMIN_ALERT_EMAIL = 'admin@test.local';
    process.env.SMTP_USER = 'sender@test.local';
    process.env.SMTP_PASS = 'test-pass';
    AdminAlertService.setTransporterForTesting(null);
  });

  afterEach(() => {
    if (prevAdminEmail === undefined) delete process.env.ADMIN_ALERT_EMAIL;
    else process.env.ADMIN_ALERT_EMAIL = prevAdminEmail;
    if (prevSmtpUser === undefined) delete process.env.SMTP_USER;
    else process.env.SMTP_USER = prevSmtpUser;
    if (prevSmtpPass === undefined) delete process.env.SMTP_PASS;
    else process.env.SMTP_PASS = prevSmtpPass;
    AdminAlertService.setTransporterForTesting(null);
    jest.restoreAllMocks();
  });

  describe('Digital-only Auto-Catalog gates', () => {
    test('skips standalone QP persistence with 0 LLM calls when qpSourceIsDigitalPdf=false', async () => {
      const llmSpy = jest.spyOn(ModelProvider, 'callGeminiChat');
      const existsSpy = jest.spyOn(MarkingSchemeParserService, 'examPaperExistsInDatabase');

      const res = await MarkingSchemeParserService.persistStandaloneQuestionPaperIfComplete({
        board: 'AQA',
        paperCode: '8464/B/1F',
        examSeries: 'June 2022',
        subject: 'Combined Science: Trilogy',
        hasCoverVerifiedMetadata: true,
        extractedQuestions: [
          { questionNumber: '1', text: 'Q1 text', marks: 10 },
          { questionNumber: '2', text: 'Q2 text', marks: 15 },
          { questionNumber: '3', text: 'Q3 text', marks: 20 },
        ],
        paperStatedTotal: 70,
        qpSourceIsDigitalPdf: false,
      });

      expect(res.persisted).toBe(false);
      expect(llmSpy).not.toHaveBeenCalled();
      expect(existsSpy).not.toHaveBeenCalled();
    });

    test('skips MS + QP persistence with 0 LLM calls when sourceIsDigitalPdf=false', async () => {
      const saveMsSpy = jest.spyOn(MarkingSchemeParserService, 'saveOfficialSchemeToDatabase');
      const saveQpSpy = jest.spyOn(MarkingSchemeParserService, 'saveOfficialExamPaperQuestionsToDatabase');
      const blankVisionSpy = jest.spyOn(MarkingSchemeParserService, 'extractQuestionsFromBlankPages');

      const res = await MarkingSchemeParserService.persistOfficialPastPaperIfComplete({
        parsedScheme: {
          examDetails: {
            board: 'AQA',
            paperCode: '8464/B/1F',
            exam_series: 'June 2022',
            subject: 'Combined Science: Trilogy',
            totalMarks: 10,
          },
          questions: {
            '1': { marks: [{ mark: 'B1', value: 1, answer: 'A' }, { mark: 'B1', value: 1, answer: 'B' }, { mark: 'B1', value: 1, answer: 'C' }] },
            '2': { marks: [{ mark: 'B1', value: 1, answer: 'D' }, { mark: 'B1', value: 1, answer: 'E' }, { mark: 'B1', value: 1, answer: 'F' }] },
            '3': { marks: [{ mark: 'B1', value: 1, answer: 'G' }, { mark: 'B1', value: 1, answer: 'H' }, { mark: 'B1', value: 1, answer: 'I' }, { mark: 'B1', value: 1, answer: 'J' }] },
          },
        },
        extractedQuestions: [
          { questionNumber: '1', text: 'Q1 text' },
          { questionNumber: '2', text: 'Q2 text' },
          { questionNumber: '3', text: 'Q3 text' },
        ],
        paperStatedTotal: 10,
        sourceIsDigitalPdf: false,
        qpSourceIsDigitalPdf: true,
      });

      expect(res.persisted).toBe(false);
      expect(saveMsSpy).not.toHaveBeenCalled();
      expect(saveQpSpy).not.toHaveBeenCalled();
      expect(blankVisionSpy).not.toHaveBeenCalled();
    });

    test('skips Vision blank-page extraction for non-digital QP even when MS is digital', async () => {
      jest.spyOn(MarkingSchemeParserService, 'saveOfficialSchemeToDatabase').mockResolvedValue('official_aqa_8464_b_1f_summer_2022');
      jest.spyOn(MarkingSchemeParserService, 'schemeExistsInDatabase').mockResolvedValue(false);
      const blankVisionSpy = jest.spyOn(MarkingSchemeParserService, 'extractQuestionsFromBlankPages');
      const saveQpSpy = jest.spyOn(MarkingSchemeParserService, 'saveOfficialExamPaperQuestionsToDatabase');

      const res = await MarkingSchemeParserService.persistOfficialPastPaperIfComplete({
        parsedScheme: {
          examDetails: {
            board: 'AQA',
            paperCode: '8464/B/1F',
            exam_series: 'June 2022',
            subject: 'Combined Science: Trilogy',
            totalMarks: 9,
          },
          questions: {
            '1': { marks: [{ mark: 'B1', value: 3, answer: 'Ans 1' }] },
            '2': { marks: [{ mark: 'B1', value: 3, answer: 'Ans 2' }] },
            '3': { marks: [{ mark: 'B1', value: 3, answer: 'Ans 3' }] },
          },
          subQuestionMaxScores: { '1': 3, '2': 3, '3': 3 },
        },
        extractedQuestions: [{ questionNumber: '1', text: 'Only Q1 extracted' }],
        paperStatedTotal: 9,
        blankMappedPages: [{ pageIndex: 2, questionNumbers: ['2', '3'], imageData: 'data:image/jpeg;base64,AA==' }],
        sourceIsDigitalPdf: true,
        qpSourceIsDigitalPdf: false,
      });

      expect(res.schemePersisted).toBe(true);
      expect(res.paperPersisted).toBe(false);
      expect(blankVisionSpy).not.toHaveBeenCalled();
      expect(saveQpSpy).not.toHaveBeenCalled();
    });

    test('persists born-digital Maths MS with corrupted math-symbol glyphs while skipping scanned CamScanner QP (WMA14/01A Summer 2025)', async () => {
      const saveMsSpy = jest
        .spyOn(MarkingSchemeParserService, 'saveOfficialSchemeToDatabase')
        .mockResolvedValue('official_pearson_edexcel_wma14_01a_summer_2025');
      jest.spyOn(MarkingSchemeParserService, 'schemeExistsInDatabase').mockResolvedValue(false);
      const blankVisionSpy = jest.spyOn(MarkingSchemeParserService, 'extractQuestionsFromBlankPages');
      const saveQpSpy = jest.spyOn(MarkingSchemeParserService, 'saveOfficialExamPaperQuestionsToDatabase');

      const msPage = 'Pearson Edexcel International A Level Pure Mathematics P4 WMA14/01A Scheme Marks \uFFFD '.repeat(16);
      const msPages = Array.from({ length: 32 }, () => msPage);
      const msTotalChars = msPages.reduce((sum, p) => sum + p.replace(/\s+/g, '').length, 0);
      const msArt = buildIntakePdfArtifact({
        fileIndex: 1,
        originalName: 'IAL_MATHS_2025_MayJune_P4A_MS (1).pdf',
        sha256: 'ms-wma14-01a',
        extracted: { pages: msPages, totalChars: msTotalChars, hasCorruptedGlyphs: true },
      });
      const qpArt = buildIntakePdfArtifact({
        fileIndex: 0,
        originalName: 'CamScanner 12-19-2026 08.44 (1).pdf',
        sha256: 'qp-camscanner-19p',
        extracted: { pages: Array.from({ length: 19 }, () => 'CamScanner'), totalChars: 190, hasCorruptedGlyphs: false },
      });

      const res = await MarkingSchemeParserService.persistOfficialPastPaperIfComplete({
        parsedScheme: {
          examDetails: {
            board: 'Pearson Edexcel',
            paperCode: 'WMA14/01A',
            exam_series: 'Summer 2025',
            subject: 'Mathematics',
            totalMarks: 9,
          },
          questions: {
            '1': { marks: [{ mark: 'M1', value: 3, answer: '17 ln 3 - 4' }] },
            '2': { marks: [{ mark: 'A1', value: 3, answer: '5/48' }] },
            '3': { marks: [{ mark: 'A1', value: 3, answer: 'y^2 = ln((x^2-17)/8)' }] },
          },
          subQuestionMaxScores: { '1': 3, '2': 3, '3': 3 },
        },
        extractedQuestions: [
          { questionNumber: '1', text: 'Q1 text' },
          { questionNumber: '2', text: 'Q2 text' },
          { questionNumber: '3', text: 'Q3 text' },
        ],
        paperStatedTotal: 9,
        hasSeparateOfficialSchemeUpload: true,
        sourceIsDigitalPdf: isDigitalPdfForAutoCatalog(msArt),
        qpSourceIsDigitalPdf: Boolean(qpArt.isDigitalTextRich),
      });

      expect(msArt.isDigitalTextRich).toBe(false);
      expect(isDigitalPdfForAutoCatalog(msArt)).toBe(true);
      expect(qpArt.isDigitalTextRich).toBe(false);
      expect(res.schemePersisted).toBe(true);
      expect(res.paperPersisted).toBe(false);
      expect(saveMsSpy).toHaveBeenCalledTimes(1);
      expect(blankVisionSpy).not.toHaveBeenCalled();
      expect(saveQpSpy).not.toHaveBeenCalled();
    });
  });

  describe('Digital-first text-only QP extraction (0 Vision tokens)', () => {
    test('extractQuestionsFromDigitalPdfText sends empty images[] and records into UsageTracker.autoCatalog', async () => {
      const tracker = new UsageTracker();
      const llmSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockImplementation(
        async (_sys, _usr, images, _model, _json, tr, phase) => {
          expect(images).toEqual([]);
          if (tr) tr.recordPhaseUsage(phase || 'blankPageCatalog', 4000, 900, 0, 'gemini-3.5-flash-lite', 0.0021);
          return {
            content: JSON.stringify({
              questions: [
                { questionNumber: '1', text: '', marks: null, subQuestions: [{ part: '1', text: 'Acid in stomach [1 mark]', marks: 1 }, { part: '2', text: 'Enzyme [1 mark]', marks: 1 }] },
                { questionNumber: '2', text: 'Photosynthesis experiment [8 marks]', marks: 8, subQuestions: [] },
              ],
            }),
            modelName: 'gemini-3.5-flash-lite',
            usageTokens: 4900,
            inputTokens: 4000,
            outputTokens: 900,
          } as any;
        }
      );

      const pageTexts = [
        'There are no questions printed on this page',
        '01.1 Which organ produces hydrochloric acid? [1 mark]\n01.2 Name the enzyme. [1 mark]',
        '02 Describe photosynthesis experiment. [8 marks]',
      ];

      const extracted = await MarkingSchemeParserService.extractQuestionsFromDigitalPdfText({
        pageTexts,
        label: 'AQA 8464/B/1F June 2022',
        tracker,
      });

      expect(llmSpy).toHaveBeenCalledTimes(1);
      expect(extracted.length).toBeGreaterThanOrEqual(3);
      expect(tracker.calculateCost('fast').autoCatalog).toBeCloseTo(0.0021, 6);
    });
  });

  describe('Recoverable JSON logging + Admin Alert Email attachment', () => {
    test('incomplete digital QP attaches auto-catalog-recovery-question_paper-*.json to active session digest email', async () => {
      const sendMail = jest.fn().mockResolvedValue({ messageId: 'mock-msg-id' });
      AdminAlertService.setTransporterForTesting({ sendMail } as any);

      const sessionId = 'sub-phase4-recovery-qp';
      AdminAlertService.recordSessionTurn({
        sessionId,
        userId: 'user-1',
        turnType: 'MARKING',
        model: 'fast',
        durationMs: 12000,
        lineCount: 1,
        logsText: 'Sample marking log',
      });

      jest.spyOn(MarkingSchemeParserService, 'examPaperExistsInDatabase').mockResolvedValue(false);
      jest.spyOn(MarkingSchemeParserService, 'extractQuestionsFromDigitalPdfText').mockResolvedValue([
        { questionNumber: '1', text: 'Question 1 text', marks: 20 },
        { questionNumber: '2', text: 'Question 2 text', marks: 25 },
        { questionNumber: '3', text: 'Question 3 text', marks: 20 },
      ]);
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      const res = await MarkingSchemeParserService.persistStandaloneQuestionPaperIfComplete({
        board: 'AQA',
        paperCode: '8464/B/1F',
        examSeries: 'June 2022',
        subject: 'Combined Science: Trilogy',
        hasCoverVerifiedMetadata: true,
        extractedQuestions: [],
        paperStatedTotal: 70, // 65 != 70 -> triggers recovery JSON
        qpSourceIsDigitalPdf: true,
        digitalQpPageTexts: ['01 Question 1 [20 marks]', '02 Question 2 [25 marks]', '03 Question 3 [20 marks]'],
        auditContext: { sessionId, sourceFileName: '8464_B_1F_QP.pdf' },
      });

      expect(res.persisted).toBe(false);
      const loggedRecovery = logSpy.mock.calls.some((args) =>
        String(args[0] || '').includes('[AUTO-CATALOG-RECOVERY-JSON]')
      );
      expect(loggedRecovery).toBe(true);

      const flushed = await AdminAlertService.flushSessionDigest(sessionId);
      expect(flushed).toBe(true);
      expect(sendMail).toHaveBeenCalledTimes(1);

      const mailArgs = sendMail.mock.calls[0][0];
      expect(mailArgs.attachments).toHaveLength(2);
      const recoveryAtt = mailArgs.attachments.find((a: any) =>
        a.filename.startsWith('auto-catalog-recovery-question_paper-official_paper_aqa_8464_b_1f_summer_2022')
      );
      expect(recoveryAtt).toBeDefined();
      const parsedJson = JSON.parse(recoveryAtt.content);
      expect(parsedJson.recoveryMeta.artifactType).toBe('question_paper');
      expect(parsedJson.recoveryMeta.reasons.join(' ')).toContain('65');
      expect(parsedJson.extractedQuestions).toHaveLength(3);
    });

    test('incomplete digital MS emits auto-catalog-recovery-marking_scheme-*.json', async () => {
      const sendMail = jest.fn().mockResolvedValue({ messageId: 'mock-ms-id' });
      AdminAlertService.setTransporterForTesting({ sendMail } as any);

      const sessionId = 'sub-phase4-recovery-ms';
      AdminAlertService.recordSessionTurn({
        sessionId,
        userId: 'user-1',
        turnType: 'MARKING',
        model: 'fast',
        durationMs: 12000,
        lineCount: 1,
        logsText: 'Sample MS log',
      });

      const res = await MarkingSchemeParserService.persistOfficialPastPaperIfComplete({
        parsedScheme: {
          examDetails: {
            board: 'AQA',
            paperCode: '8464/B/1F',
            exam_series: 'June 2022',
            subject: 'Combined Science: Trilogy',
            totalMarks: 70,
          },
          questions: {
            '1': { marks: [{ mark: 'B1', value: 10, answer: 'A' }] },
            '2': { marks: [{ mark: 'B1', value: 10, answer: 'B' }] },
            '3': { marks: [{ mark: 'B1', value: 10, answer: 'C' }] },
          },
          subQuestionMaxScores: { '1': 10, '2': 10, '3': 10 },
        },
        extractedQuestions: [],
        paperStatedTotal: 70,
        sourceIsDigitalPdf: true,
        qpSourceIsDigitalPdf: false,
        auditContext: { sessionId, sourceFileName: '8464_B_1F_MS.pdf' },
      });

      expect(res.persisted).toBe(false);
      await AdminAlertService.flushSessionDigest(sessionId);
      expect(sendMail).toHaveBeenCalledTimes(1);
      const recoveryAtt = sendMail.mock.calls[0][0].attachments.find((a: any) =>
        a.filename.startsWith('auto-catalog-recovery-marking_scheme-official_aqa_8464_b_1f_summer_2022')
      );
      expect(recoveryAtt).toBeDefined();
      const parsedJson = JSON.parse(recoveryAtt.content);
      expect(parsedJson.recoveryMeta.artifactType).toBe('marking_scheme');
      expect(parsedJson.examDetails.paperCode).toBe('8464/B/1F');
    });
  });

  describe('Canonical buildCatalogDocId prefixes', () => {
    test('aligns MS, QP, and Examiner Report doc IDs using canonical sitting keys', () => {
      expect(buildCatalogDocId('AQA', '8464/B/1F', 'June 2022', 'official')).toBe('official_aqa_8464_b_1f_summer_2022');
      expect(buildCatalogDocId('AQA', '8464/B/1F', 'June 2022', 'official_paper')).toBe('official_paper_aqa_8464_b_1f_summer_2022');
      expect(buildCatalogDocId('AQA', '8464/B/1F', 'June 2022', 'official_examiner_report')).toBe('official_examiner_report_aqa_8464_b_1f_summer_2022');
      expect(buildCatalogDocId('AQA', '8464/B/1F', 'June 2022', 'examiner_report')).toBe('official_examiner_report_aqa_8464_b_1f_summer_2022');
    });
  });

  describe('Diagonal AQA sub-question flattening & metadata sanitization (8464/B/1F 70/70 regression)', () => {
    const aqa8464RawQuestions = [
      {
        questionNumber: '1',
        text: 'Digestion stem',
        marks: null,
        subQuestions: [
          { part: '1', text: 'Which organ is the stomach? [1 mark]', marks: 1 },
          { part: '2', text: 'Enzyme in stomach [1 mark]', marks: 1 },
          { part: '3', text: 'pH in stomach [2 marks]', marks: 2 },
          { part: '4', text: 'Bile organ [1 mark]', marks: 1 },
          { part: '5', text: 'Bile role [1 mark]', marks: 1 },
          { part: '6', text: 'Food test matching [2 marks]', marks: 2 },
          { part: '7', text: 'Safety precaution [1 mark]', marks: 1 },
          { part: '8', text: 'Positive test [1 mark]', marks: 1 },
          { part: '9', text: 'Starch absorption [1 mark]', marks: 1 },
        ],
      },
      {
        questionNumber: '2',
        text: 'Photosynthesis stem',
        marks: null,
        subQuestions: [
          { part: '1', text: 'Part 2.1 [2 marks]', marks: 2 },
          { part: '2', text: 'Part 2.2 [1 mark]', marks: 1 },
          { part: '3', text: 'Part 2.3 [2 marks]', marks: 2 },
          { part: '4', text: 'Part 2.4 [2 marks]', marks: 2 },
          { part: '5', text: 'Part 2.5 [2 marks]', marks: 2 },
          { part: '6', text: 'Part 2.6 [2 marks]', marks: 2 },
          { part: '7', text: 'Part 2.7 [1 mark]', marks: 1 },
          { part: '8', text: 'Complete Figure 5 bar chart [4 marks]', marks: 4 },
          { part: '9', text: 'Colour of light [1 mark]', marks: 1 },
        ],
      },
      {
        questionNumber: '3',
        text: 'Cells stem',
        marks: null,
        subQuestions: [
          { part: '1', text: 'Part 3.1 [1 mark]', marks: 1 },
          { part: '2', text: 'Part 3.2 [1 mark]', marks: 1 },
          { part: '3', text: 'Part 3.3 [2 marks]', marks: 2 },
          { part: '4', text: 'Part 3.4 [1 mark]', marks: 1 },
          { part: '5', text: 'Part 3.5 [1 mark]', marks: 1 },
          { part: '6', text: 'Part 3.6 [2 marks]', marks: 2 },
          { part: '7', text: 'Part 3.7 [1 mark]', marks: 1 },
        ],
      },
      {
        questionNumber: '4',
        text: 'Smoking stem',
        marks: null,
        subQuestions: [
          { part: '1', text: 'Part 4.1 [1 mark]', marks: 1 },
          { part: '2', text: 'Part 4.2 [1 mark]', marks: 1 },
          { part: '3', text: 'Part 4.3 [1 mark]', marks: 1 },
          { part: '4', text: 'Part 4.4 [1 mark]', marks: 1 },
          { part: '5', text: 'Part 4.5 [1 mark]', marks: 1 },
          { part: '6', text: 'Part 4.6 [1 mark]', marks: 1 },
          { part: '7', text: 'Part 4.7 [1 mark]', marks: 1 },
          { part: '8', text: 'Part 4.8 [2 marks]', marks: 2 },
          { part: '9', text: 'Part 4.9 [1 mark]', marks: 1 },
        ],
      },
      {
        questionNumber: '5',
        text: 'Disease stem',
        marks: null,
        subQuestions: [
          { part: '1', text: 'Part 5.1 [1 mark]', marks: 1 },
          { part: '2', text: 'Part 5.2 [1 mark]', marks: 1 },
          { part: '3', text: 'Part 5.3 [1 mark]', marks: 1 },
          { part: '4', text: 'Part 5.4 [1 mark]', marks: 1 },
          { part: '5', text: 'Part 5.5 [1 mark]', marks: 1 },
          { part: '6', text: 'Part 5.6 [1 mark]', marks: 1 },
          { part: '7', text: 'Part 5.7 [2 marks]', marks: 2 },
          { part: '8', text: 'Part 5.8 [1 mark]', marks: 1 },
        ],
      },
      {
        questionNumber: '6',
        text: 'Respiration stem',
        marks: null,
        subQuestions: [
          { part: '1', text: 'Part 6.1 [1 mark]', marks: 1 },
          { part: '2', text: 'Part 6.2 [1 mark]', marks: 1 },
          { part: '3', text: 'Part 6.3 [1 mark]', marks: 1 },
          { part: '4', text: 'Part 6.4 [1 mark]', marks: 1 },
          { part: '5', text: 'Part 6.5 [2 marks]', marks: 2 },
          { part: '6', text: 'Part 6.6 [6 marks]', marks: 6 },
          { part: '7', text: 'Part 6.7 [2 marks]', marks: 2 },
        ],
      },
    ];

    test('flattenBlankPageQuestionsResponse preserves all diagonal sub-questions (1.1..6.6) and totals 70/70', () => {
      const flattened = flattenBlankPageQuestionsResponse(aqa8464RawQuestions);
      const byKey = new Map(flattened.map((q) => [q.questionNumber, q]));

      for (const diag of ['1.1', '2.2', '3.3', '4.4', '5.5', '6.6']) {
        expect(byKey.has(diag)).toBe(true);
      }
      expect(byKey.get('1.1')?.marks).toBe(1);
      expect(byKey.get('2.2')?.marks).toBe(1);
      expect(byKey.get('3.3')?.marks).toBe(2);
      expect(byKey.get('4.4')?.marks).toBe(1);
      expect(byKey.get('5.5')?.marks).toBe(1);
      expect(byKey.get('6.6')?.marks).toBe(6);

      const subSum = flattened
        .filter((q) => q.questionNumber.includes('.'))
        .reduce((sum, q) => sum + (q.marks || 0), 0);
      expect(subSum).toBe(70);

      // Also verify nested letter/roman and pre-qualified parts
      const nestedAndPrefixed = flattenBlankPageQuestionsResponse([
        {
          questionNumber: '13',
          text: 'Main 13',
          subQuestions: [
            {
              part: 'a',
              text: '',
              subQuestions: [
                { part: 'i', text: 'Sub 13ai', marks: 2 },
                { part: 'ii', text: 'Sub 13aii', marks: 3 },
              ],
            },
          ],
        },
        {
          questionNumber: '1',
          text: '',
          subQuestions: [
            { part: '01.1', text: 'Prefixed 01.1', marks: 1 },
            { part: '2.3', text: 'Prefixed 2.3', marks: 2 },
          ],
        },
      ]);
      const keys = nestedAndPrefixed.map((q) => q.questionNumber);
      expect(keys).toContain('13ai');
      expect(keys).toContain('13aii');
      expect(keys).toContain('1.1');
      expect(keys).toContain('2.3');
    });

    test('persistStandaloneQuestionPaperIfComplete saves 8464/B/1F 70/70 with sanitized subject/qualification/tier', async () => {
      jest.spyOn(MarkingSchemeParserService, 'examPaperExistsInDatabase').mockResolvedValue(false);
      jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
        content: JSON.stringify({ questions: aqa8464RawQuestions }),
        modelName: 'gemini-3.5-flash-lite',
        usageTokens: 5000,
        inputTokens: 3000,
        outputTokens: 2000,
      } as any);
      const saveSpy = jest
        .spyOn(ExamCatalogRepository, 'saveStandaloneQuestionPaperToDatabase')
        .mockResolvedValue(true);

      const res = await MarkingSchemeParserService.persistStandaloneQuestionPaperIfComplete({
        board: 'AQA',
        paperCode: '8464/B/1F',
        examSeries: 'June 2022',
        subject: 'UNSUPPORTED_SUBJECT',
        hasCoverVerifiedMetadata: true,
        extractedQuestions: [],
        paperStatedTotal: 70,
        qpSourceIsDigitalPdf: true,
        digitalQpPageTexts: [
          '01.1 Which organ in the human body is the stomach? Tick one box. [1 mark]',
          '02.2 Name the green pigment found inside plant leaves. [1 mark]',
          '06.6 Explain the process of aerobic and anaerobic respiration in muscles. [6 marks]',
        ],
      });

      expect(res.persisted).toBe(true);
      expect(saveSpy).toHaveBeenCalledTimes(1);
      const savedArgs = saveSpy.mock.calls[0][0];
      expect(savedArgs.subject).not.toBe('UNSUPPORTED_SUBJECT');
      expect(savedArgs.subject).toMatch(/Combined Science/i);
      expect(savedArgs.qualification).toBe('GCSE');
      expect(savedArgs.tier).toBe('Foundation');
      expect(savedArgs.totalMarks).toBe(70);
      expect(savedArgs.extractedMarksSum).toBe(70);
    });

    test('orchestrateMarkingSchemeLookup handles standalone QP-only DB match (hasMarkingScheme: false) without crashing', async () => {
      const detectSpy = jest
        .spyOn(QuestionDetectionService.getInstance(), 'detectQuestion')
        .mockResolvedValue({
          found: true,
          match: {
            board: 'AQA',
            qualification: 'GCSE',
            paperCode: '8464/B/1F',
            examSeries: 'June 2022',
            tier: 'Foundation',
            subject: 'Combined Science: Trilogy',
            paperTitle: 'AQA Combined Science: Trilogy 8464/B/1F June 2022',
            questionNumber: '1',
            databaseQuestionText: 'Foods are digested before they are absorbed into the blood.',
            confidence: 0.96,
            marks: 11,
            parentQuestionMarks: 11,
            markingScheme: undefined,
          },
        } as any);

      const res = await MarkingSchemeOrchestrationService.orchestrateMarkingSchemeLookup(
        [
          {
            questionNumber: '1',
            text: 'Foods are digested before they are absorbed into the blood.',
            sourceImageIndex: 1,
          },
        ],
        { questions: [{ questionNumber: '1', text: 'Foods are digested before they are absorbed into the blood.', sourceImageIndex: 1 }] },
        '8464/B/1F June 2022'
      );

      expect(detectSpy).toHaveBeenCalled();
      const schemes = Array.from(res.markingSchemesMap.values());
      expect(schemes).toHaveLength(1);
      const q1Scheme = schemes[0];
      expect(q1Scheme.isGeneric).toBe(true);
      expect(q1Scheme.totalMarks).toBe(11);
      expect(q1Scheme.subject).toBe('Combined Science: Trilogy');
      expect(q1Scheme.generalMarkingGuidance).toBeTruthy();
      const q1Match = res.detectionResults[0].detectionResult.match;
      expect(q1Match.board).toBe('AQA');
      expect(q1Match.paperCode).toBe('8464/B/1F');
      expect(q1Match.subject).toBe('Combined Science: Trilogy');
    });
  });
});
