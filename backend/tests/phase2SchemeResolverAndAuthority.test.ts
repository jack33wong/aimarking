import { describe, it, expect, jest, afterEach } from '@jest/globals';
import {
  backfillSchemeExamDetailsFromCover,
  parseUploadedMarkScheme,
  resolveSchemeResolution,
} from '../services/marking/stages/SchemeResolver.js';
import { MarkingSchemeParserService } from '../services/marking/MarkingSchemeParserService.js';
import { MarkingSchemeOrchestrationService } from '../services/marking/MarkingSchemeOrchestrationService.js';
import { MarkingPromptService } from '../services/marking/MarkingPromptService.js';
import { ImageGeometryService } from '../services/marking/ImageGeometryService.js';
import PdfProcessingService from '../services/pdf/PdfProcessingService.js';
import { SecondPassVerifier } from '../services/marking/verification/SecondPassVerifier.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import UsageTracker from '../utils/UsageTracker.js';

describe('Phase 2: Unified SchemeResolver & SchemeAuthority Model', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('backfillSchemeExamDetailsFromCover', () => {
    it('fills placeholder examDetails from coverMeta without overwriting valid fields', () => {
      const parsedScheme: any = {
        examDetails: {
          board: 'AQA',
          paperCode: 'Uploaded',
          subject: 'General Subject',
          qualification: 'Unknown',
          exam_series: '2024',
        },
        questions: {},
      };
      backfillSchemeExamDetailsFromCover(parsedScheme, {
        examBoard: 'Pearson Edexcel',
        paperCode: '9MA0/01',
        subject: 'Mathematics',
        qualification: 'A-Level',
        examSeries: 'June 2024',
      } as any);

      expect(parsedScheme.examDetails.board).toBe('AQA'); // preserved
      expect(parsedScheme.examDetails.paperCode).toBe('9MA0/01'); // filled
      expect(parsedScheme.examDetails.subject).toBe('Mathematics'); // filled
      expect(parsedScheme.examDetails.qualification).toBe('A-Level'); // filled
      expect(parsedScheme.examDetails.exam_series).toBe('June 2024'); // bare year upgraded
    });
  });

  describe('parseUploadedMarkScheme unified 4-tier cascade', () => {
    it('hits Tier-0 binary cache without extracting text or rasterizing', async () => {
      const cachedScheme = { examDetails: { paperCode: '9MA0/01' }, questions: { '1': { marks: [] } } };
      jest.spyOn(MarkingSchemeParserService, 'getCachedSchemeByPdfBuffers').mockResolvedValue({
        cacheKey: 'k0',
        parsedScheme: cachedScheme,
      });
      const extractSpy = jest.spyOn(PdfProcessingService, 'extractPdfPagesText');
      const convertSpy = jest.spyOn(PdfProcessingService, 'convertPdfToImages');

      const pdfFile: any = {
        originalname: '9MA0_MS.pdf',
        mimetype: 'application/pdf',
        buffer: Buffer.from('%PDF-1.4 TEST'),
      };
      const res = await parseUploadedMarkScheme({
        pdfFiles: [pdfFile],
        schemeImages: [],
        sessionId: 's1',
        sourceFileName: '9MA0_MS.pdf',
      });

      expect(res.tierUsed).toBe('tier0_binary_cache');
      expect(res.parseStatus).toBe('complete');
      expect(res.parsedScheme._markingSchemeSource).toBe('user_uploaded');
      expect(extractSpy).not.toHaveBeenCalled();
      expect(convertSpy).not.toHaveBeenCalled();
    });

    it('reuses Stage 1A artifact for Tier-1 digital-text cache with 0 duplicate PDF extractions', async () => {
      jest.spyOn(MarkingSchemeParserService, 'getCachedSchemeByPdfBuffers').mockResolvedValue({
        cacheKey: 'k0',
        parsedScheme: null,
      });
      jest.spyOn(MarkingSchemeParserService, 'getCachedSchemeByDigitalText').mockResolvedValue({
        cacheKey: 't1',
        parsedScheme: { examDetails: { paperCode: '9MA0/02' }, questions: { '1': { marks: [] } } },
      });
      const extractSpy = jest.spyOn(PdfProcessingService, 'extractPdfPagesText');

      const pdfFile: any = {
        originalname: '9MA0_02_MS.pdf',
        mimetype: 'application/pdf',
        buffer: Buffer.from('%PDF-1.4 TEST2'),
        _intakePdfArtifact: {
          fileIndex: 0,
          originalName: '9MA0_02_MS.pdf',
          sha256: 'sha-ms-2',
          pageCount: 2,
          pageTexts: ['Page 1 mark scheme text', 'Page 2 mark scheme text'],
          totalChars: 48,
          nonEmptyPageCount: 2,
          isDigitalTextRich: true,
          hasDigitalTextLayer: true,
          hasCorruptedGlyphs: false,
        },
      };

      const res = await parseUploadedMarkScheme({
        pdfFiles: [pdfFile],
        schemeImages: [],
        sessionId: 's2',
        sourceFileName: '9MA0_02_MS.pdf',
        ctxForArtifacts: { files: [pdfFile], intakePdfArtifacts: new Map() },
      });

      expect(res.tierUsed).toBe('tier1_text_cache');
      expect(res.sourcePdfSha256).toBe('sha-ms-2');
      expect(extractSpy).not.toHaveBeenCalled();
    });

    it('uses batched analyzeBatch(lite) validation in Tier-3 when validateImagesWithGeometry=true', async () => {
      const batchSpy = jest.spyOn(ImageGeometryService, 'analyzeBatch').mockResolvedValue([
        { is_acceptable_quality: true, is_marking_scheme: false, detected_subject: 'ENGLISH_LANGUAGE' } as any,
      ]);
      const parseSpy = jest.spyOn(MarkingSchemeParserService, 'parseImagesToObject').mockResolvedValue({
        questions: { '1': { marks: [{ mark: 'B1', value: 1, answer: 'yes' }] } },
      });

      const res = await parseUploadedMarkScheme({
        pdfFiles: [],
        schemeImages: ['data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='],
        usageTracker: new UsageTracker(),
        sessionId: 's3',
        validateImagesWithGeometry: true,
        explicitMarkSchemeUpload: true,
      });

      expect(batchSpy).toHaveBeenCalledTimes(1);
      expect(batchSpy.mock.calls[0][1]).toBe('lite');
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(res.tierUsed).toBe('tier3_vision');
      expect(res.parseStatus).toBe('complete');
    });
  });

  describe('resolveSchemeResolution authority & coverage', () => {
    it('locks user_uploaded and user_pasted_rubric while keeping auto_db advisory', () => {
      const uploaded = resolveSchemeResolution({
        hasPhysicalUserUploadedScheme: true,
        inputMarkingScheme: { questions: { '1': {}, '2': {}, '3': {} } },
        inputMarkingSchemeCameFromDb: false,
        fileName: 'my-ms.pdf',
        individualQuestions: [{ questionNumber: '1' }, { questionNumber: '4' }],
      });
      expect(uploaded.source).toBe('user_uploaded');
      expect(uploaded.authority).toBe('locked');
      expect(uploaded.coverage.matchedKeys).toEqual(['1']);
      expect(uploaded.coverage.unmatchedStudentQuestions).toEqual(['4']);
      expect(uploaded.coverage.unusedSchemeKeys).toEqual(['2', '3']);

      const pasted = resolveSchemeResolution({
        hasPhysicalUserUploadedScheme: false,
        inputMarkingScheme: null,
        inputMarkingSchemeCameFromDb: false,
        hasPastedRubric: true,
        individualQuestions: [{ questionNumber: '1' }],
      });
      expect(pasted.source).toBe('user_pasted_rubric');
      expect(pasted.authority).toBe('locked');

      const autoDb = resolveSchemeResolution({
        hasPhysicalUserUploadedScheme: false,
        inputMarkingScheme: { questions: { '1': {} } },
        inputMarkingSchemeCameFromDb: true,
        individualQuestions: [{ questionNumber: '1' }],
        markingSchemesMap: new Map([['1', { isGeneric: false, questionNumber: '1' }]]),
      });
      expect(autoDb.source).toBe('auto_db');
      expect(autoDb.authority).toBe('advisory');
    });
  });

  describe('Precedence, non-numeric rubric keys, hybrid LoR+marks & verifier truncation', () => {
    it('orchestrateMarkingSchemeLookup prioritizes uploaded scheme even if hint says "general rubric"', async () => {
      const result = await MarkingSchemeOrchestrationService.orchestrateMarkingSchemeLookup(
        [{ questionNumber: '1', text: 'Solve x', sourceImageIndex: 0 }],
        { category: 'questionAnswer', questions: [{ questionNumber: '1', text: 'Solve x', sourceImageIndex: 0 }] },
        'generic mode general rubric',
        {
          examDetails: { board: 'Custom', paperCode: 'C1', subject: 'Maths' },
          questions: { '1': { marks: [{ mark: 'M1', value: 1, answer: 'x = 2' }] } },
          subQuestionMaxScores: { '1': 1 },
        }
      );

      const entry = Array.from(result.markingSchemesMap.values())[0];
      expect(entry.isGeneric).toBeFalsy();
      expect(entry.totalMarks).toBe(1);
    });

    it('canonicalizeParsedScheme preserves multiple non-numeric rubric criteria while dropping metadata keys', () => {
      const canonical = (MarkingSchemeParserService as any).canonicalizeParsedScheme({
        examDetails: { subject: 'History', paperCode: 'IB-P1' },
        questions: {
          instructions: { answer: 'Answer all criteria' },
          'Criterion A': {
            levels: [{ level: 1, markRange: '1-5', descriptor: 'Basic' }],
            totalMarks: 5,
          },
          'Criterion B': {
            levels: [{ level: 1, markRange: '1-10', descriptor: 'Developed' }],
            totalMarks: 10,
          },
        },
        subQuestionMaxScores: {
          'Criterion A': 5,
          'Criterion B': 10,
        },
      });

      expect(Object.keys(canonical.questions)).toEqual(['1', '2']);
      expect(canonical.questions['1'].originalRubricKey).toBe('Criterion A');
      expect(canonical.questions['2'].originalRubricKey).toBe('Criterion B');
      expect(canonical.subQuestionMaxScores['1']).toBe(5);
      expect(canonical.subQuestionMaxScores['2']).toBe(10);
      expect(canonical.isHolisticRubric).toBeFalsy();
    });

    it('MarkingPromptService.formatMarkingSchemeForPrompt renders both levels and substantive marks for hybrid schemes', () => {
      const formatted = MarkingPromptService.formatMarkingSchemeForPrompt({
        questionNumber: '1',
        totalMarks: 10,
        levels: [{ level: 2, markRange: '4-6', descriptor: 'Clear explanation' }],
        marks: [
          { mark: 'AO1', answer: 'Accurate factual knowledge' },
          { mark: 'AO2', answer: 'Well-reasoned analysis' },
        ],
      } as any);

      expect(formatted).toContain('[LEVEL DESCRIPTORS]');
      expect(formatted).toContain('[MARK POINTS / AO BREAKDOWN]');
      expect(formatted).toContain('Accurate factual knowledge');
      expect(formatted).toContain('Well-reasoned analysis');

      const pureLoR = MarkingPromptService.formatMarkingSchemeForPrompt({
        questionNumber: '1',
        totalMarks: 10,
        levels: [{ level: 2, markRange: '4-6', descriptor: 'Clear explanation' }],
        marks: [{ mark: 'Level of Response', answer: 'Holistic rubric band assessment' }],
      } as any);

      expect(pureLoR).toContain('[LEVEL DESCRIPTORS]');
      expect(pureLoR).not.toContain('[MARK POINTS / AO BREAKDOWN]');
    });

    it('SecondPassVerifier does not truncate a 12,000-char marking scheme at 8,000 chars', async () => {
      let capturedPrompt = '';
      jest.spyOn(ModelProvider, 'callGeminiChat').mockImplementation(async (_sys, user) => {
        capturedPrompt = user;
        return {
          content: JSON.stringify({
            confirmed: true,
            adjustedAwardedMarks: 12,
            adjustedLevel: 3,
            adjustedLevelLabel: 'Level 3',
            adjustedAoAwards: null,
            auditNote: 'Consistent.',
          }),
          usageTokens: 100,
        } as any;
      });

      const longTailMarker = 'UNIQUE_TAIL_CRITERION_XYZ';
      const bigIndicative = Array.from({ length: 120 }, (_, i) => `Point ${i}: ${'x'.repeat(80)}`);
      bigIndicative.push(longTailMarker);

      await SecondPassVerifier.verifyIfEligible({
        questionNumber: '1',
        questionText: 'Evaluate the impact.',
        studentWorkText: 'Student wrote a long essay discussing many points.',
        firstPassAwardedMarks: 10,
        totalMarks: 16,
        isLoRQuestion: true,
        forceEnableInTest: true,
        firstPassLevel: 3,
        firstPassLevelLabel: 'Level 3',
        firstPassAnnotations: [],
        firstPassFeedback: 'Good',
        markingScheme: {
          levels: [{ level: 3, markRange: '9-12', descriptor: 'Developed' }],
          indicativeContent: bigIndicative,
        },
        subjectFamily: 'HUMANITIES_ESSAY',
        model: 'fast',
        tracker: new UsageTracker(),
      } as any);

      expect(capturedPrompt.length).toBeGreaterThan(10000);
      expect(capturedPrompt).toContain(longTailMarker);
    });
  });
});
