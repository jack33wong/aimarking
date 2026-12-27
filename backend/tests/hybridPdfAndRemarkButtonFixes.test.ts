import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, afterEach, jest } from '@jest/globals';
import { buildIntakePdfArtifact, isDigitalPdfForAutoCatalog } from '../services/marking/stages/PipelineTypes.js';
import { hasSufficientDigitalTextForPrintedPages } from '../services/marking/stages/ClassificationAndOcrRunner.js';
import { ExamCatalogRepository } from '../services/marking/catalog/ExamCatalogRepository.js';
import * as firebaseConfig from '../config/firebase.js';
import {
  executeMarkingForQuestion,
  extractPrintedMarksTotal,
  reconcileAnnotationsWithVerifiedScore,
} from '../services/marking/MarkingExecutor.js';
import { MarkingInstructionService } from '../services/marking/MarkingInstructionService.js';
import { extractRemarkOfferTag } from '../routes/messages.js';
import { extractDeterministicInstructionProfile } from '../services/marking/MarkingScopeUtils.js';
import PdfProcessingService from '../services/pdf/PdfProcessingService.js';
import UsageTracker from '../utils/UsageTracker.js';

describe('Systematic Fixes: Hybrid PDFs, Verified SMO, Verifier Sync, Re-Mark Button & Unit Hygiene', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  // 1. Hybrid typed-on-scan PDF detection
  describe('buildIntakePdfArtifact hybrid typed-on-scan guard', () => {
    it('rejects 34-page scanned PDF with typed answers on only 10/34 pages (avgChars=131 >= 80)', () => {
      const pages = Array.from({ length: 34 }, (_, i) =>
        i < 10 ? 'A'.repeat(446) : ''
      );
      const totalChars = pages.reduce((sum, p) => sum + p.length, 0);
      expect(totalChars).toBe(4460);
      expect(totalChars / 34).toBeGreaterThan(80);

      const art = buildIntakePdfArtifact({
        fileIndex: 0,
        originalName: '2026 (1) (1).pdf',
        sha256: 'hybrid-wbi14',
        extracted: { pages, totalChars, hasCorruptedGlyphs: false },
      });
      expect(art.nonEmptyPageCount).toBe(10);
      expect(art.hasDigitalTextLayer).toBe(false);
      expect(art.isDigitalTextRich).toBe(false);
      expect(isDigitalPdfForAutoCatalog(art)).toBe(false);
    });

    it('keeps short 2-page PDF with 1 text-rich page eligible via avgChars fallback', () => {
      const pages = ['', 'Calculate the total number of T helper cells in the blood of an uninfected person. '.repeat(3)];
      const totalChars = pages.reduce((sum, p) => sum + p.length, 0);
      const art = buildIntakePdfArtifact({
        fileIndex: 0,
        originalName: 'short_q.pdf',
        sha256: 'short-2p',
        extracted: { pages, totalChars, hasCorruptedGlyphs: false },
      });
      expect(art.isDigitalTextRich).toBe(true);
    });

    it('keeps 32-page born-digital PDF as isDigitalTextRich=true', () => {
      const pages = Array.from({ length: 32 }, () => '01.1 Printed exam question text [2 marks] '.repeat(4));
      const totalChars = pages.reduce((sum, p) => sum + p.length, 0);
      const art = buildIntakePdfArtifact({
        fileIndex: 0,
        originalName: 'born_digital.pdf',
        sha256: 'digital-32p',
        extracted: { pages, totalChars, hasCorruptedGlyphs: false },
      });
      expect(art.hasDigitalTextLayer).toBe(true);
      expect(art.isDigitalTextRich).toBe(true);
    });
  });

  // 2. Vision-backed Fast-Digital-Mapper gate
  describe('hasSufficientDigitalTextForPrintedPages', () => {
    it('aborts FAST-DIGITAL-MAPPER when >25% of printed-question pages lack embedded PDF text', () => {
      const geometryResults = [
        { has_printed_questions: false },
        { has_printed_questions: true },
        { has_printed_questions: true },
        { has_printed_questions: true },
        { has_printed_questions: true },
      ];
      const digitalMapperTexts = [
        { pageIndex: 0, text: '' },
        { pageIndex: 1, text: 'Some embedded student answer text here with enough length.' },
        { pageIndex: 2, text: '' },
        { pageIndex: 3, text: '' },
        { pageIndex: 4, text: 'Another typed answer long enough to exceed 30 chars.' },
      ];

      const check = hasSufficientDigitalTextForPrintedPages(digitalMapperTexts, geometryResults);
      expect(check.printedQuestionPages).toBe(4);
      expect(check.emptyPrintedPages).toBe(2);
      expect(check.sufficient).toBe(false);
    });

    it('allows FAST-DIGITAL-MAPPER when embedded PDF text covers >=75% of printed-question pages', () => {
      const geometryResults = [
        { has_printed_questions: false },
        { has_printed_questions: true },
        { has_printed_questions: true },
        { has_printed_questions: true },
        { has_printed_questions: true },
      ];
      const digitalMapperTexts = [
        { pageIndex: 0, text: '' },
        { pageIndex: 1, text: '1(a) Complete the table showing structure of HIV and TMV. (3)' },
        { pageIndex: 2, text: '1(b) Calculate the total number of T helper cells. (2)' },
        { pageIndex: 3, text: '2(a) Explain how xylem transports water in plants. (3)' },
        { pageIndex: 4, text: '2(b) Describe a method using chromatography. (3)' },
      ];

      const check = hasSufficientDigitalTextForPrintedPages(digitalMapperTexts, geometryResults);
      expect(check.sufficient).toBe(true);
    });
  });

  // 3. Auto-Catalog QP corruption guard
  describe('ExamCatalogRepository QP missing-text guard', () => {
    it('refuses to persist a QP to fullExamPapers when >50% of sub-questions have text_missing=true', async () => {
      const setMock = jest.fn(async () => undefined);
      const getMock = jest.fn(async () => ({ exists: false, data: () => ({}) }));
      jest.spyOn(firebaseConfig, 'getFirestore').mockReturnValue({
        collection: () => ({
          doc: () => ({
            get: getMock,
            set: setMock,
          }),
        }),
      } as any);
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

      const parsedScheme = {
        examDetails: {
          board: 'Pearson Edexcel',
          paperCode: 'WBI14/01',
          exam_series: 'Summer 2026',
          subject: 'Biology',
          qualification: 'IAL',
          totalMarks: 20,
        },
        questions: {
          '1a': { marks: [{ mark: 'B1', value: 3, answer: 'Table' }] },
          '1bi': { marks: [{ mark: 'B1', value: 2, answer: 'Calc' }] },
          '1bii': { marks: [{ mark: 'B1', value: 3, answer: 'Latency' }] },
          '2a': { marks: [{ mark: 'B1', value: 3, answer: 'Xylem' }] },
          '2b': { marks: [{ mark: 'B1', value: 3, answer: 'Method' }] },
          '3a': { marks: [{ mark: 'B1', value: 6, answer: 'Eval' }] },
        },
      };

      // Only 1 sub-question has stem text; 5/6 (83%) are missing -> must abort persistence
      const extractedQuestions = [
        { questionNumber: '1', text: 'HIV and TMV.' },
        { questionNumber: '1a', text: 'Complete the table.' },
        { questionNumber: '2', text: 'Plants.' },
        { questionNumber: '3', text: 'Data.' },
      ];

      await ExamCatalogRepository.saveOfficialExamPaperQuestionsToDatabase(
        parsedScheme,
        extractedQuestions,
        () => true
      );

      expect(setMock).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('refusing to save corrupted QP'));
    });
  });

  // 4. Printed-marks-verified schemeMismatchOverride on locked user-uploaded scheme
  describe('extractPrintedMarksTotal & verified smo=true override', () => {
    it('sums printed mark brackets and ignores Total for Question banners', () => {
      const q7Text = [
        '**[7b]**: Abert\'s squirrels are found on the south side.',
        '**[7bi]**: Explain how the Kaibab squirrels could have evolved. (4)',
        '**[7ii]**: Comment on the relative lengths of these two squirrels. (2)',
        '(Total for Question 7 = 6 marks)',
      ].join('\n');
      expect(extractPrintedMarksTotal(q7Text)).toBe(6);

      const bracketText = 'Explain osmosis. [3 marks]\nGive one factor. [1 mark]';
      expect(extractPrintedMarksTotal(bracketText)).toBe(4);
      expect(extractPrintedMarksTotal('Explain osmosis.')).toBe(0);
    });

    it('honors smo=true under locked user-uploaded scheme when printed marks match AI total and contradict scheme', async () => {
      jest.spyOn(MarkingInstructionService, 'executeMarking').mockResolvedValue({
        annotations: [
          { id: 'a1', action: 'tick', text: '+1', subQuestion: '7ii', linked_ocr_id: 'p0_ocr_1', line_id: 'p0_l1', pageIndex: 0, reasoning: 'Comparison', visual_position: { x: 10, y: 10, width: 10, height: 10 } },
          { id: 'a2', action: 'tick', text: '+1', subQuestion: '7ii', linked_ocr_id: 'p0_ocr_2', line_id: 'p0_l2', pageIndex: 0, reasoning: '3.1% data', visual_position: { x: 10, y: 20, width: 10, height: 10 } },
          { id: 'a3', action: 'tick', text: '+1', subQuestion: '7bi', linked_ocr_id: 'p0_ocr_3', line_id: 'p0_l3', pageIndex: 0, reasoning: 'Reduced gene flow', visual_position: { x: 10, y: 30, width: 10, height: 10 } },
          { id: 'a4', action: 'tick', text: '+1', subQuestion: '7bi', linked_ocr_id: 'p0_ocr_4', line_id: 'p0_l4', pageIndex: 0, reasoning: 'Selection pressures', visual_position: { x: 10, y: 40, width: 10, height: 10 } },
          { id: 'a5', action: 'tick', text: '+1', subQuestion: '7bi', linked_ocr_id: 'p0_ocr_5', line_id: 'p0_l5', pageIndex: 0, reasoning: 'Survive and reproduce', visual_position: { x: 10, y: 50, width: 10, height: 10 } },
          { id: 'a6', action: 'tick', text: '+1', subQuestion: '7bi', linked_ocr_id: 'p0_ocr_6', line_id: 'p0_l6', pageIndex: 0, reasoning: 'Allele freq rises', visual_position: { x: 10, y: 60, width: 10, height: 10 } },
        ],
        usage: { llmTokens: 10, llmInputTokens: 5, llmOutputTokens: 5 },
        cleanedOcrText: 'ans',
        studentScore: { awardedMarks: 6, totalMarks: 6, scoreText: '6/6' },
        schemeMismatchOverride: true,
        taggedOcrBlocks: [1, 2, 3, 4, 5, 6].map((i) => ({
          id: `p0_ocr_${i}`,
          text: `line ${i}`,
          isHandwritten: true,
          isPrinted: false,
          coordinates: { x: 10, y: i * 10, width: 30, height: 10 },
        })),
      } as any);

      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const task: any = {
        questionNumber: '7',
        questionText: '**[7bi]**: Explain how Kaibab squirrels evolved. (4)\n**[7ii]**: Comment on relative lengths. (2)',
        sourcePages: [0],
        mathBlocks: [1, 2, 3, 4, 5, 6].map((i) => ({
          id: `p0_ocr_${i}`,
          globalBlockId: `p0_ocr_${i}`,
          text: `line ${i}`,
          isHandwritten: true,
          isPrinted: false,
          coordinates: { x: 10, y: i * 10, width: 30, height: 10 },
        })),
        originalImageData: 'data:image/png;base64,iVBORw0KGgo=',
        classificationBlocks: [],
        classificationStudentWork: 'Reduced gene flow and selection pressures.',
        markingScheme: {
          isGeneric: false,
          isUserUploadedLocked: true,
          paperTitle: 'Custom Uploaded Marking Scheme',
          totalMarks: 15,
          subQuestionMaxScores: { '7a': 1, '7bi': 1, '7bii': 1, '7biii': 1, '7c': 5, '7d': 3, '7ei': 1, '7eii': 2 },
          questionMarks: { marks: [] },
        },
      };

      const res = await executeMarkingForQuestion(
        task,
        { write: () => {}, flush: () => {} },
        'test-smo-verified',
        'fast' as any,
        [{
          pageIndex: 0,
          ocrData: {
            text: 'ans',
            dimensions: { width: 100, height: 100 },
            mathBlocks: [1, 2, 3, 4, 5, 6].map((i) => ({
              id: `p0_ocr_${i}`,
              globalBlockId: `p0_ocr_${i}`,
              text: `line ${i}`,
              isHandwritten: true,
              isPrinted: false,
              coordinates: { x: 10, y: i * 10, width: 30, height: 10 },
            })),
          }
        }] as any,
        new UsageTracker()
      );

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('[SCHEME-MISMATCH-VERIFIED]'));
      expect(res.score?.awardedMarks).toBe(6);
      expect(res.score?.totalMarks).toBe(6);
      expect((res as any).annotations.filter((a: any) => a.action === 'tick')).toHaveLength(6);
    });
  });

  // 5. SecondPassVerifier annotation reconciliation
  describe('reconcileAnnotationsWithVerifiedScore', () => {
    it('restores dropped positive ticks when verifier raises point-based score', () => {
      const preCap = [
        { id: 't1', action: 'tick', text: '+1', subQuestion: '7ii', reasoning: 'Comparison' },
        { id: 't2', action: 'tick', text: '+1', subQuestion: '7ii', reasoning: 'Data' },
        { id: 'c1', action: 'cross', text: '0', subQuestion: '7bi', reasoning: 'Sympatric' },
        { id: 't3', action: 'tick', text: '+1', subQuestion: '7bi', reasoning: 'Gene flow' },
        { id: 't4', action: 'tick', text: '+1', subQuestion: '7bi', reasoning: 'Selection' },
        { id: 't5', action: 'tick', text: '+1', subQuestion: '7bi', reasoning: 'Alleles' },
      ];
      const capped = [preCap[0], preCap[1], preCap[2], preCap[3]]; // only 3 ticks surviving

      const synced = reconcileAnnotationsWithVerifiedScore(capped, preCap, 5);
      const tickCount = synced.filter((a) => a.action === 'tick').length;
      expect(tickCount).toBe(5);
      expect(synced.map((a) => a.id)).toEqual(['t1', 't2', 'c1', 't3', 't4', 't5']);
    });

    it('trims excess trailing positive ticks when verifier lowers point-based score', () => {
      const current = [
        { id: 't1', action: 'tick', text: '+1', subQuestion: '1a', reasoning: 'A' },
        { id: 't2', action: 'tick', text: '+1', subQuestion: '1a', reasoning: 'B' },
        { id: 't3', action: 'tick', text: '+1', subQuestion: '1a', reasoning: 'C' },
      ];
      const synced = reconcileAnnotationsWithVerifiedScore(current, current, 2);
      expect(synced.filter((a) => a.action === 'tick')).toHaveLength(2);
      expect(synced.map((a) => a.id)).toEqual(['t1', 't2']);
    });
  });

  // 6. [OFFER_REMARK: ...] tag extraction and cleanup
  describe('extractRemarkOfferTag', () => {
    it('extracts question number and instruction and strips tag cleanly', () => {
      const raw = 'You missed 1b(ii). Click Apply & Re-Mark (Free) below.\n[OFFER_REMARK: Q=1 | Move 1b(ii) answer from Q4 to Q1 and re-mark]';
      const res = extractRemarkOfferTag(raw);
      expect(res.remarkAction).toEqual({
        targetQuestionNumber: '1',
        instruction: 'Move 1b(ii) answer from Q4 to Q1 and re-mark',
      });
      expect(res.cleanedText).toBe('You missed 1b(ii). Click Apply & Re-Mark (Free) below.');
      expect(res.cleanedText).not.toContain('OFFER_REMARK');
    });

    it('maps Q=ALL to targetQuestionNumber=null', () => {
      const res = extractRemarkOfferTag('Re-scoring paper.\n[OFFER_REMARK: Q=ALL | Mark attempted questions only]');
      expect(res.remarkAction).toEqual({
        targetQuestionNumber: null,
        instruction: 'Mark attempted questions only',
      });
      expect(res.cleanedText).toBe('Re-scoring paper.');
    });

    it('returns null remarkAction when no tag is present', () => {
      const res = extractRemarkOfferTag('Great job on Question 5c!');
      expect(res.remarkAction).toBeNull();
      expect(res.cleanedText).toBe('Great job on Question 5c!');
    });
  });

  // 7. MarkingScopeUtils "unit 4" hygiene
  describe('extractDeterministicInstructionProfile unit label hygiene', () => {
    it('does NOT trigger Units accuracy for exam unit labels like "This is may 2026 unit 4"', () => {
      const profile = extractDeterministicInstructionProfile('This is may 2026 unit 4');
      expect(profile.focusAreas || []).not.toContain('Units accuracy');
    });

    it('STILL triggers Units accuracy when user explicitly asks about units', () => {
      expect(extractDeterministicInstructionProfile('Check units strictly').focusAreas).toContain('Units accuracy');
      expect(extractDeterministicInstructionProfile('Pay attention to unit conversions').focusAreas).toContain('Units accuracy');
    });
  });

  // 8. Real Golden Bio PDF extraction check (when local PDF fixture is present)
  describe('Real Golden Bio PDF extraction smoke check', () => {
    const bioQpPath = path.resolve(
      process.cwd(),
      'tests/fixtures/golden/edexcel-2020-bio/January 2020 QP - Unit 1 Edexcel Biology A-level.pdf'
    );

    it('runs real extractPdfPagesText + buildIntakePdfArtifact on Edexcel WBI11/01 QP if present', async () => {
      if (!fs.existsSync(bioQpPath)) {
        return;
      }
      const buf = fs.readFileSync(bioQpPath);
      const extracted = await PdfProcessingService.extractPdfPagesText(buf);
      const art = buildIntakePdfArtifact({
        fileIndex: 0,
        originalName: path.basename(bioQpPath),
        sha256: 'golden-wbi11-qp',
        extracted,
      });
      expect(art.pageCount).toBeGreaterThan(5);
      expect(art.nonEmptyPageCount / art.pageCount).toBeGreaterThanOrEqual(0.5);
      expect(art.hasDigitalTextLayer).toBe(true);
    });
  });
});
