import { resolveSubjectProfile, buildUniversalEnglishRubricFallback } from '../config/subjectProfiles.js';
import { englishLoRSystemPrompt, englishLoRUserPrompt } from '../config/prompts/english_lor_marking_prompt.js';
import { inferExamBoardFromPaperCode, inferSubjectFromPaperCode } from '../services/marking/PreInspectService.js';
import { MarkingSchemeParserService } from '../services/marking/MarkingSchemeParserService.js';
import { PaperSplitterService } from '../services/marking/PaperSplitterService.js';
import { extractPastedQuestionPromptFromCustomText } from '../services/marking/MarkingScopeUtils.js';
import {
  hasExplicitWrittenQuestionNumber,
  matchUnnumberedSeparateAnswerToReferencePdf,
  type ReferenceQuestionCandidate,
} from '../services/marking/SeparateAnswerMatcher.js';
import { AdminAlertService } from '../services/AdminAlertService.js';
import { UserFacingError } from '../utils/UserFacingError.js';
import type { StandardizedPage } from '../types/markingRouter.js';
import type { GeometryAnalysisResult } from '../services/marking/ImageGeometryService.js';

function makePage(pageIndex: number, fileName: string, sourceIndex?: number): StandardizedPage {
  const p: StandardizedPage = {
    pageIndex,
    originalPageIndex: pageIndex,
    imageData: `data:image/jpeg;base64,mock_${pageIndex}`,
    originalFileName: fileName,
    width: 800,
    height: 1100,
  };
  if (sourceIndex !== undefined) {
    (p as any)._sourceIndex = sourceIndex;
  }
  return p;
}

describe('IGCSE English (4EA1), Blank QP PDF + Loose Answers, CustomText Prompt & Session Digest Fixes', () => {
  describe('1. IGCSE English Language Subject & Board Resolution', () => {
    it('recognizes Edexcel IGCSE 4EA1/01, 4EB1/01, and CIE 0500 as English Language (never Mathematics)', () => {
      expect(inferExamBoardFromPaperCode('4EA1/01')).toBe('Pearson Edexcel');
      expect(inferSubjectFromPaperCode('4EA1/01')).toBe('English Language');
      expect(inferSubjectFromPaperCode('4EB1/01')).toBe('English Language');
      expect(inferSubjectFromPaperCode('0500/12')).toBe('English Language');
      expect(inferSubjectFromPaperCode('4ET1/01')).toBe('English Literature');

      expect(resolveSubjectProfile({ paperCode: '4EA1/01' }).key).toBe('ENGLISH_LANGUAGE');
      expect(resolveSubjectProfile({ fileNames: ['4ea1-01-que-20250524.pdf'] }).key).toBe('ENGLISH_LANGUAGE');
      expect(resolveSubjectProfile({ paperCode: '4ET1/01' }).key).toBe('ENGLISH_LITERATURE');
      expect(MarkingSchemeParserService.isMathematicsOrEnglishLanguage('', '4EA1/01')).toBe(true);
    });
  });

  describe('2. PaperSplitter Guard C: Blank Reference QP PDF + Loose Handwritten Images', () => {
    it('allows 1 blank Reference Question Paper PDF + loose handwritten answer images in 1 bucket', () => {
      const pdfPages = Array.from({ length: 4 }, (_, i) => makePage(i, '4ea1-01-que-20250524.pdf', 0));
      const loosePages = [makePage(4, 'PXL_1.jpg'), makePage(5, 'PXL_2.jpg')];
      const pages = [...pdfPages, ...loosePages];

      const geo: GeometryAnalysisResult[] = [
        { is_acceptable_quality: true, needs_rotation: 0, is_two_page_spread: false, is_marking_scheme: false, is_supported_doc: true, detected_subject: 'ENGLISH_LANGUAGE', paper_code_hint: '4EA1/01', is_cover_page: true, has_handwriting: false, has_printed_questions: false },
        { is_acceptable_quality: true, needs_rotation: 0, is_two_page_spread: false, is_marking_scheme: false, is_supported_doc: true, detected_subject: 'ENGLISH_LANGUAGE', paper_code_hint: '4EA1/01', is_cover_page: false, has_handwriting: false, has_printed_questions: true },
        { is_acceptable_quality: true, needs_rotation: 0, is_two_page_spread: false, is_marking_scheme: false, is_supported_doc: true, detected_subject: 'ENGLISH_LANGUAGE', paper_code_hint: '4EA1/01', is_cover_page: false, has_handwriting: false, has_printed_questions: true },
        { is_acceptable_quality: true, needs_rotation: 0, is_two_page_spread: false, is_marking_scheme: false, is_supported_doc: true, detected_subject: 'ENGLISH_LANGUAGE', paper_code_hint: '4EA1/01', is_cover_page: false, has_handwriting: false, has_printed_questions: true },
        { is_acceptable_quality: true, needs_rotation: 0, is_two_page_spread: false, is_marking_scheme: false, is_supported_doc: true, detected_subject: 'ENGLISH_LANGUAGE', is_cover_page: false, has_handwriting: true, has_printed_questions: false },
        { is_acceptable_quality: true, needs_rotation: 0, is_two_page_spread: false, is_marking_scheme: false, is_supported_doc: true, detected_subject: 'ENGLISH_LANGUAGE', is_cover_page: false, has_handwriting: true, has_printed_questions: false },
      ];

      const buckets = PaperSplitterService.splitIntoPaperBuckets({
        standardizedPages: pages,
        lightweightPages: pages,
        geometryResults: geo,
        interceptedSchemeImages: [],
        deferredSchemePdfFiles: [],
        files: [],
      });

      expect(buckets).toHaveLength(1);
      expect(buckets[0].standardizedPages).toHaveLength(6);
      expect(buckets[0].paperCodeHint).toBe('4EA1/01');
    });

    it('still rejects a handwritten student PDF mixed with loose handwritten images', () => {
      const pages = [makePage(0, 'student-work.pdf', 0), makePage(1, 'student-work.pdf', 0), makePage(2, 'extra.jpg')];
      const geo: GeometryAnalysisResult[] = [
        { is_acceptable_quality: true, needs_rotation: 0, is_two_page_spread: false, is_marking_scheme: false, is_supported_doc: true, detected_subject: 'MATHS', is_cover_page: false, has_handwriting: true },
        { is_acceptable_quality: true, needs_rotation: 0, is_two_page_spread: false, is_marking_scheme: false, is_supported_doc: true, detected_subject: 'MATHS', is_cover_page: false, has_handwriting: true },
        { is_acceptable_quality: true, needs_rotation: 0, is_two_page_spread: false, is_marking_scheme: false, is_supported_doc: true, detected_subject: 'MATHS', is_cover_page: false, has_handwriting: true },
      ];

      let caught: any;
      try {
        PaperSplitterService.splitIntoPaperBuckets({
          standardizedPages: pages,
          lightweightPages: pages,
          geometryResults: geo,
          interceptedSchemeImages: [],
          deferredSchemePdfFiles: [],
          files: [],
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(UserFacingError);
      expect(caught.code).toBe('MIXED_MULTI_PAPER_UPLOAD_NOT_SUPPORTED');
    });
  });

  describe('3. Pasted Question Prompt Fallback & 45-Mark English LoR Rubric + OCR Spelling Guard', () => {
    const pastedQ7 = `7 ‘Our years at school should be the happiest time of our lives.’
Write a guide for staff at schools suggesting ways in which they can make school life
a positive experience for their students.
Your guide may include:
• what is offered in terms of subjects, activities, facilities
• the attitudes and/or approaches that should be encouraged
• any other points you wish to make.
Your response will be marked for the accurate and appropriate use of vocabulary, spelling,
punctuation and grammar.
(Total for Question 7 = 45 marks)`;

    it('extracts pasted exam question prompts from customText while ignoring short user instructions', () => {
      expect(extractPastedQuestionPromptFromCustomText(pastedQ7)).toBe(pastedQ7.trim());
      expect(extractPastedQuestionPromptFromCustomText('Mark the transactional writing I did the guide')).toBeNull();
      expect(extractPastedQuestionPromptFromCustomText('mark Q7')).toBeNull();
      expect(extractPastedQuestionPromptFromCustomText('Please can you mark my transactional writing guide?')).toBeNull();
      expect(extractPastedQuestionPromptFromCustomText('Attached marking scheme for this paper')).toBeNull();
    });

    it('scales buildUniversalEnglishRubricFallback to 45 marks (27 AO5 + 18 AO6) from pasted question text', () => {
      const rubric = buildUniversalEnglishRubricFallback({
        subjectKey: 'ENGLISH_LANGUAGE',
        questionNumber: '1',
        questionText: pastedQ7,
        totalMarks: 0,
      });

      expect(rubric).toContain('45 Marks = AO5: 27 marks + AO6: 18 marks');
      expect(rubric).toContain('AO5 Content & Organisation (27 marks)');
      expect(rubric).toContain('AO6 Technical Accuracy / SPaG (18 marks)');
    });

    it('replaces Maths [GENERIC_GCSE_LOGIC] with English LoR rubric and includes OCR spelling guard', () => {
      const sysPrompt = englishLoRSystemPrompt('ENGLISH_LANGUAGE');
      expect(sysPrompt).toContain('CRITICAL OCR SPELLING GUARD');
      expect(sysPrompt).toContain('4EA1');

      const userPrompt = englishLoRUserPrompt({
        qNum: '1',
        questionText: pastedQ7,
        schemeText: '\n[GENERIC_GCSE_LOGIC]\n> Output B1/M1/A1',
        studentWork: '[ID: p0_q1_line_1] will not only boost their grades',
        ocrBlocks: [{ id: 'p0_ocr_1', text: 'will not only boosh' }],
      });

      expect(userPrompt).not.toContain('[GENERIC_GCSE_LOGIC]');
      expect(userPrompt).not.toContain('B1/M1/A1');
      expect(userPrompt).toContain('45 Marks = AO5: 27 marks + AO6: 18 marks');
      expect(userPrompt).toContain('STRICTLY FOR COORDINATE ANCHORING ONLY');
    });

    it('falls back to Dual-AO Writing rubric (not 8-mark AO2 Reading) when questionText is empty but studentWork is a Transactional Writing guide', () => {
      const rubric = buildUniversalEnglishRubricFallback({
        subjectKey: 'ENGLISH_LANGUAGE',
        questionNumber: '1',
        questionText: 'See attached question page(s)',
        studentWork: '[ID: p0_q1_line_1] Transactional Writing: Guide\n[ID: p0_q1_line_2] How to make school a productive place: guide for teachers',
        totalMarks: 0,
      });

      expect(rubric).toContain('WRITING RUBRIC — DUAL-AO');
      expect(rubric).not.toContain('AO2 LEVEL-OF-RESPONSE RUBRIC (8 Marks');
    });

    it('defaults to 45 marks (27 AO5 + 18 AO6) for Edexcel IGCSE 4EA1/01 writing even when Stage-2 strips "(Total for Question 7 = 45 marks)"', () => {
      const rubric = buildUniversalEnglishRubricFallback({
        subjectKey: 'ENGLISH_LANGUAGE',
        questionNumber: '7',
        questionText: 'Write a guide for staff at schools suggesting ways in which they can make school life a positive experience for their students.',
        paperCode: '4EA1/01',
        totalMarks: 0,
      });

      expect(rubric).toContain('45 Marks = AO5: 27 marks + AO6: 18 marks');
    });
  });

  describe('4. Session Digest Title Overwrite & Retry File Deduplication', () => {
    it('overwrites PRE_INSPECT bannerTitle with real MARKING session title and deduplicates retried files', async () => {
      const prevEmail = process.env.ADMIN_ALERT_EMAIL;
      const prevSmtpUser = process.env.SMTP_USER;
      const prevSmtpPass = process.env.SMTP_PASS;
      const prevMode = process.env.MARKING_LOG_EMAIL_MODE;

      process.env.ADMIN_ALERT_EMAIL = 'admin@example.com';
      process.env.SMTP_USER = 'bot@example.com';
      process.env.SMTP_PASS = 'secret';
      process.env.MARKING_LOG_EMAIL_MODE = 'all';

      const sentEmails: any[] = [];
      AdminAlertService.setTransporterForTesting({
        sendMail: async (mailOptions: any) => {
          sentEmails.push(mailOptions);
          return { messageId: `mock-${sentEmails.length}` };
        },
      } as any);

      const sessionId = `sub-digest-fix-${Date.now()}`;
      const preId = `pre-inspect-${Date.now()}`;

      try {
        AdminAlertService.recordSessionTurn({
          sessionId: preId,
          turnType: 'PRE_INSPECT',
          userId: 'uid-test-digest',
          userEmail: 'student@example.com',
          sessionTitle: 'Pearson Edexcel · 4EA1/01 · English Language · Ready to mark',
          model: 'lite',
          logsText: 'pre-inspect log',
          lineCount: 1,
          durationMs: 500,
        });

        AdminAlertService.mergePreInspectDigestIntoSession(preId, sessionId);

        // Turn 1 failed with photo1 + photo2
        AdminAlertService.recordSessionTurn({
          sessionId,
          turnType: 'MARKING',
          userId: 'uid-test-digest',
          userEmail: 'student@example.com',
          sessionTitle: 'Marking Session',
          error: new Error('Temporary error'),
          uploadedFiles: [
            { filename: 'PXL_1.jpg', url: 'https://storage.example.com/turn1/PXL_1.jpg', sizeBytes: 123456 },
            { filename: 'PXL_2.jpg', url: 'https://storage.example.com/turn1/PXL_2.jpg', sizeBytes: 234567 },
          ],
          model: 'fast',
          logsText: 'failed turn',
          lineCount: 1,
          durationMs: 1000,
        });

        // Turn 2 succeeded with same photo1 + photo2 (new signed URLs, same filename & sizeBytes) and real title
        AdminAlertService.recordSessionTurn({
          sessionId,
          turnType: 'MARKING',
          userId: 'uid-test-digest',
          userEmail: 'student@example.com',
          sessionTitle: 'Edexcel IGCSE English Language 4EA1/01',
          result: {
            studentScore: { awardedMarks: 33, totalMarks: 45, scoreText: '33/45' },
          },
          uploadedFiles: [
            { filename: 'PXL_1.jpg', url: 'https://storage.example.com/turn2/PXL_1.jpg', sizeBytes: 123456 },
            { filename: 'PXL_2.jpg', url: 'https://storage.example.com/turn2/PXL_2.jpg', sizeBytes: 234567 },
          ],
          model: 'fast',
          logsText: 'success turn',
          lineCount: 1,
          durationMs: 2000,
        });

        await AdminAlertService.flushSessionDigest(sessionId);

        expect(sentEmails).toHaveLength(1);
        const mail = sentEmails[0];
        expect(mail.text).toContain('Edexcel IGCSE English Language 4EA1/01');
        expect(mail.text).not.toContain('Ready to mark');
        expect(mail.text).toContain('33/45');

        // Retried photos with same filename + sizeBytes should appear only once each (turn2 URLs deduped)
        expect(mail.html).toContain('https://storage.example.com/turn1/PXL_1.jpg');
        expect(mail.html).toContain('https://storage.example.com/turn1/PXL_2.jpg');
        expect(mail.html).not.toContain('https://storage.example.com/turn2/PXL_1.jpg');
        expect(mail.html).not.toContain('https://storage.example.com/turn2/PXL_2.jpg');
        const pxl1TextLines = mail.text.split('\n').filter((l: string) => l.includes('PXL_1.jpg'));
        const pxl2TextLines = mail.text.split('\n').filter((l: string) => l.includes('PXL_2.jpg'));
        expect(pxl1TextLines).toHaveLength(1);
        expect(pxl2TextLines).toHaveLength(1);
      } finally {
        await AdminAlertService.flushAllSessionDigests();
        AdminAlertService.setTransporterForTesting(null);
        process.env.ADMIN_ALERT_EMAIL = prevEmail;
        process.env.SMTP_USER = prevSmtpUser;
        process.env.SMTP_PASS = prevSmtpPass;
        process.env.MARKING_LOG_EMAIL_MODE = prevMode;
      }
    });
  });

  describe('5. SeparateAnswerMatcher: Tier 1 Auto-Match & Tier 2 Ambiguity Pause', () => {
    const edexcel4EA1Candidates: ReferenceQuestionCandidate[] = [
      { baseQNum: '1', text: 'From lines 1-4, select two words or phrases that describe how people reacted to Rose dancing in the park. (Total for Question 1 = 2 marks)', subQuestionsMap: new Map() },
      { baseQNum: '2', text: "Look again at lines 17-28. In your own words, describe Rose's experiences on the dance show. (Total for Question 2 = 4 marks)", subQuestionsMap: new Map() },
      { baseQNum: '3', text: "From lines 29-40, explain what we learn about Rose's time at school. (Total for Question 3 = 5 marks)", subQuestionsMap: new Map() },
      { baseQNum: '4', text: 'How does the writer, Benjamin Zephaniah, use language and structure in Text Two to convey his views about being dyslexic? (12 marks)', subQuestionsMap: new Map() },
      { baseQNum: '5', text: 'Compare how the writers present their ideas and perspectives about the experiences described. (22 marks)', subQuestionsMap: new Map() },
      { baseQNum: '6', text: 'In our lives, there are certain people or things that inspire us. Write the text for a speech on this topic to be delivered to your peers. (Total for Question 6 = 45 marks)', subQuestionsMap: new Map() },
      { baseQNum: '7', text: 'Our years at school should be the happiest time of our lives. Write a guide for staff at schools suggesting ways in which they can make school life a positive experience for their students. (Total for Question 7 = 45 marks)', subQuestionsMap: new Map() },
    ];

    it('detects whether loose handwritten lines explicitly include a question number', () => {
      expect(hasExplicitWrittenQuestionNumber(['Transactional Writing: Guide', 'How to make school a productive place'], '1')).toBe(false);
      expect(hasExplicitWrittenQuestionNumber(['Question 7', 'How to make school a productive place'], '7')).toBe(true);
      expect(hasExplicitWrittenQuestionNumber(['Q7) Transactional Writing'], '7')).toBe(true);
    });

    it('Tier 1: matches "Mark the transactional writing I did the guide" + essay heading directly to Question 7', () => {
      const res = matchUnnumberedSeparateAnswerToReferencePdf({
        candidates: edexcel4EA1Candidates,
        customText: 'Mark the transactional writing I did the guide',
        studentLines: [
          'Transactional Writing: Guide',
          'How to make school a productive place: guide for teachers to deal with rowdy toddlers to grumpy teenagers.',
          'How to make school a positive environment',
          'In this section, I will list some ways staff can make school more enjoyable and less stressful.',
        ],
        paperLabel: '4EA1/01',
      });

      expect(res.status).toBe('matched');
      expect(res.matchedBaseQNum).toBe('7');
      expect(res.confidence).toBe('high');
      expect(res.matchedCandidate?.text).toContain('Total for Question 7 = 45 marks');
    });

    it('Tier 1: matches explicitly when user replies "Q7" in follow-up', () => {
      const res = matchUnnumberedSeparateAnswerToReferencePdf({
        candidates: edexcel4EA1Candidates,
        customText: 'Q7',
        studentLines: ['Some essay without a clear heading'],
        paperLabel: '4EA1/01',
      });

      expect(res.status).toBe('matched');
      expect(res.matchedBaseQNum).toBe('7');
      expect(res.confidence).toBe('explicit');
    });

    it('Tier 2: returns ambiguous clarificationReply listing PDF questions when no clear match exists', () => {
      const res = matchUnnumberedSeparateAnswerToReferencePdf({
        candidates: edexcel4EA1Candidates,
        customText: '',
        studentLines: [
          'This is an interesting topic with many different viewpoints.',
          'First of all, we should consider the overall impact carefully.',
        ],
        paperLabel: '4EA1/01',
      });

      expect(res.status).toBe('ambiguous');
      expect(res.clarificationReply).toContain('4EA1/01');
      expect(res.clarificationReply).toContain('**Question 6**');
      expect(res.clarificationReply).toContain('**Question 7**');
      expect(res.clarificationReply).toContain('no credits have been used yet');
    });
  });
});
