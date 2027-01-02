import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterEach, jest } from '@jest/globals';
import { GOLDEN_FOLDER_MANIFEST } from './fixtures/golden/manifest.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import * as SchemeResolverModule from '../services/marking/stages/SchemeResolver.js';
import * as MarkingExecutorModule from '../services/marking/MarkingExecutor.js';
import * as OutputAndPersistenceRunnerModule from '../services/marking/stages/OutputAndPersistenceRunner.js';
import * as ExamCatalogRepositoryModule from '../services/marking/catalog/ExamCatalogRepository.js';
import * as AdminRoutesModule from '../routes/admin.js';
import * as SchemeAndReindexRunnerModule from '../services/marking/stages/SchemeAndReindexRunner.js';
import * as SubjectGateAndSplittingRunnerModule from '../services/marking/stages/SubjectGateAndSplittingRunner.js';
import { runSchemeAndReindexStage } from '../services/marking/stages/SchemeAndReindexRunner.js';
import {
  MarkingSchemeParserService,
  mergeParsedSchemeChunks,
  flattenBlankPageQuestionsResponse,
} from '../services/marking/MarkingSchemeParserService.js';
import { pruneUnattemptedOptionalTasks } from '../services/marking/stages/PipelineQuotaHelpers.js';
import * as QuestionBudgetResolverModule from '../domain/marking/QuestionBudgetResolver.js';
import {
  reconcileAndValidatePaperBudgets,
  buildStructureMapsFromQuestions,
  resolveGenericGroupBudget,
} from '../domain/marking/QuestionBudgetResolver.js';
import { ClassificationMapper } from '../services/marking/ClassificationMapper.js';
import { DigitalPaperStructureService } from '../services/marking/DigitalPaperStructureService.js';
import {
  planMarkingChunksForTask,
  reassembleChunkedQuestionResults,
} from '../domain/marking/MarkingChunkPlanner.js';
import * as TextNormalizationUtilsModule from '../utils/TextNormalizationUtils.js';
import * as MarkingInstructionServiceModule from '../services/marking/MarkingInstructionService.js';
import { MarkingSchemeOrchestrationService } from '../services/marking/MarkingSchemeOrchestrationService.js';
import { PaperSplitterService } from '../services/marking/PaperSplitterService.js';
import * as RemarkPipelineServiceModule from '../services/marking/RemarkPipelineService.js';
import { CatalogCompletenessValidator } from '../services/marking/catalog/CatalogCompletenessValidator.js';
import * as SubjectProfilesModule from '../config/subjectProfiles.js';
import { UNIVERSAL_BYOMS_MARKING_SYSTEM_PROMPT } from '../config/prompts/universal_byoms_marking_prompt.js';
import { MarkingOutputService } from '../services/marking/MarkingOutputService.js';
import { SVGOverlayService, formatMarginReasoningText } from '../services/marking/svgOverlayService.js';
import {
  calculateOverallScore,
  calculateQuestionFirstPageScores,
  calculatePerPageScores,
  getQuestionSortValue,
  isGenericVisualDiagramMcq,
  extractStudentSelectedMcqLetter,
} from '../services/marking/MarkingHelpers.js';
import { SecondPassVerifier } from '../services/marking/verification/SecondPassVerifier.js';
import { PhotoQualityService } from '../services/marking/PhotoQualityService.js';
import { ImageGeometryService } from '../services/marking/ImageGeometryService.js';
import { MarkingZoneService } from '../services/marking/MarkingZoneService.js';
import { ZoneArchitect } from '../services/marking/core/ZoneArchitect.js';
import { AnnotationLinker } from '../services/marking/core/AnnotationLinker.js';
import {
  comparePageSortEntries,
  computeIsScrambledPdf,
  assignFallbackQuestionNumbers,
} from '../services/marking/stages/ClassificationMappingStage.js';
import {
  parseMarkingScope,
  applyScopeAndBlankPageHandling,
} from '../services/marking/MarkingScopeUtils.js';
import { compileMarkingPolicy } from '../services/marking/stages/PolicyCompiler.js';
import { evaluatePipelineHealth } from '../domain/marking/PipelineCircuitBreaker.js';
import { verifySchemeAlignment } from '../services/marking/SchemeAlignmentVerifier.js';
import { ScoreAuditor } from '../services/marking/core/ScoreAuditor.js';
import { detectMarkSchemePageFromText } from '../domain/marking/MarkSchemePageDetector.js';
import { hasSufficientDigitalTextForPrintedPages } from '../services/marking/stages/ClassificationAndOcrRunner.js';
import { resolvePreInspectCachedGeometryForPage } from '../services/marking/stages/IntakeRasterizationRunner.js';
import {
  SLIM_NON_DB_QUESTION_TEXT_SYSTEM_RULE,
  SLIM_SCANNED_UPLOADED_MS_SYSTEM_RULE,
  ANTI_RECITATION_RETRY_SYSTEM_RULE,
} from '../services/marking/ClassificationDbSkipGuard.js';
import { SessionManagementService } from '../services/sessionManagementService.js';
import { UsageTracker } from '../utils/UsageTracker.js';
import { AdminAlertService } from '../services/AdminAlertService.js';
import { executeAutoCatalogJob } from '../services/marking/catalog/AutoCatalogEngine.js';
import { QuestionDetectionService } from '../services/marking/questionDetectionService.js';
import { PdfProcessingService } from '../services/pdf/PdfProcessingService.js';
import { ExamCatalogRepository } from '../services/marking/catalog/ExamCatalogRepository.js';
import { MarkingResultParser } from '../services/marking/MarkingResultParser.js';
import { buildUniversalEnglishRubricFallback } from '../config/subjectProfiles.js';
import { GradeBoundaryService } from '../services/marking/GradeBoundaryService.js';
import { ChatContextBuilder } from '../services/marking/ChatContextBuilder.js';
import { buildContextualSystemPrompt } from '../config/prompts/contextual_system_prompt.js';
import { isGlobalPaperQuery } from '../routes/messages.js';
import {
  extractDeterministicInstructionProfile,
  resolveUploadInstructionIntent,
} from '../services/marking/MarkingScopeUtils.js';
import { refineMarkingPolicyWithIntent } from '../services/marking/stages/PolicyCompiler.js';
import { MarkingPromptService } from '../services/marking/MarkingPromptService.js';
import { ClassificationService } from '../services/marking/ClassificationService.js';
import * as ClassificationServiceModule from '../services/marking/ClassificationService.js';
import * as ClassificationMappingStageModule from '../services/marking/stages/ClassificationMappingStage.js';
import * as ImageGeometryServiceModule from '../services/marking/ImageGeometryService.js';
import { MarkingTaskFactory } from '../services/marking/core/MarkingTaskFactory.js';
import { scopeDuplicateMapperPages } from '../services/marking/DuplicateQuestionScopeService.js';
import {
  resolveQuestionScoringMode,
  synthesizeHolisticRubricEvaluation,
  validateAndAuditPaperScoringInvariants,
} from '../domain/marking/ScoringContract.js';

const GOLDEN_ROOT = path.resolve(process.cwd(), 'tests/fixtures/golden');
const REPO_ROOT = path.resolve(process.cwd(), '..');

function walkFiles(dir: string, exts: string[]): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'build' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

describe('Golden Regression Matrix (7 Requirements TDD Suite — $0.00 Offline)', () => {
  beforeAll(() => {
    jest.spyOn(ModelProvider, 'callGeminiChat').mockImplementation(async () => {
      throw new Error('EXTERNAL_API_BLOCKED: Golden matrix tests must never call live LLMs.');
    });
    jest.spyOn(ModelProvider, 'callGeminiText').mockImplementation(async () => {
      throw new Error('EXTERNAL_API_BLOCKED: Golden matrix tests must never call live LLMs.');
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    // Re-arm cost safety guards after restoreAllMocks
    jest.spyOn(ModelProvider, 'callGeminiChat').mockImplementation(async () => {
      throw new Error('EXTERNAL_API_BLOCKED: Golden matrix tests must never call live LLMs.');
    });
    jest.spyOn(ModelProvider, 'callGeminiText').mockImplementation(async () => {
      throw new Error('EXTERNAL_API_BLOCKED: Golden matrix tests must never call live LLMs.');
    });
  });

  // =========================================================================
  // 0. Manifest & Real Golden Fixture Sanity
  // =========================================================================
  describe('0. Golden Folder Manifest Coverage (All 17 Folders)', () => {
    it('declares all 17 golden folders with unique IDs and valid files when present on disk', () => {
      expect(GOLDEN_FOLDER_MANIFEST).toHaveLength(17);
      const ids = new Set(GOLDEN_FOLDER_MANIFEST.map((g) => g.id));
      expect(ids.size).toBe(17);

      for (const spec of GOLDEN_FOLDER_MANIFEST) {
        const folderPath = path.join(GOLDEN_ROOT, spec.dir);
        if (!fs.existsSync(folderPath)) continue;
        if (spec.digestFile) {
          const digestPath = path.join(folderPath, spec.digestFile);
          expect(fs.existsSync(digestPath)).toBe(true);
        }
        for (const f of spec.files) {
          const filePath = path.join(folderPath, f.diskName);
          if (fs.existsSync(filePath)) {
            expect(fs.statSync(filePath).size).toBeGreaterThan(0);
          }
        }
      }
    });

    it('extracts readable digital text from available official MS PDFs in golden folders', async () => {
      const sampleMs = path.join(GOLDEN_ROOT, 'aqa-2025-bio/June 2025 MS.pdf');
      if (!fs.existsSync(sampleMs)) return;
      const buf = fs.readFileSync(sampleMs);
      const extracted = await PdfProcessingService.extractPdfPagesText(buf);
      expect(extracted.pages.length).toBeGreaterThan(0);
      expect(extracted.totalChars).toBeGreaterThan(100);
    });
  });

  // =========================================================================
  // 1. Requirement 1: Custom Marking Scheme Respect + Tier 1.5 Verified DB Reuse
  // =========================================================================
  describe('Req 1: Custom Marking Scheme (Tier 1.5 + Fail-Closed Pause + Locked MS)', () => {
    const curatedDbScheme = {
      id: 'official_pearson_edexcel_wec11_01_january_2024',
      examDetails: {
        board: 'Pearson Edexcel',
        paperCode: 'WEC11/01',
        exam_series: 'January 2024',
        subject: 'Economics',
        paperTotalMarks: 8,
      },
      subQuestionMaxScores: { '1': 1, '2': 1, '3': 4, '4': 2 },
      questions: {
        '1': { totalMarks: 1, marks: [{ mark: '1', answer: 'The only correct answer is C symmetric information equilibrium' }] },
        '2': { totalMarks: 1, marks: [{ mark: '1', answer: 'The only correct answer is D sea defences public goods' }] },
        '3': { totalMarks: 4, marks: [{ mark: 'K2', answer: 'producer surplus willingness receive' }, { mark: 'A2', answer: 'supply shifts rightward cost reduction' }] },
        '4': { totalMarks: 2, marks: [{ mark: 'K2', answer: 'external benefits positive consumption externality' }] },
      },
    };

    const matchingDigitalPages = [
      'Mark Scheme (Results)\nJanuary 2024\nPearson Edexcel International Advanced Level\nIn Economics (WEC11) Paper 01\nTotal 8 marks',
      'Question 1\nThe only correct answer is C symmetric information equilibrium (1 mark)\nQuestion 2\nThe only correct answer is D sea defences public goods (1 mark)\nQuestion 3\nproducer surplus willingness receive; supply shifts rightward cost reduction (4 marks)\nQuestion 4\nexternal benefits positive consumption externality (2 marks)',
    ];

    it('Tier 1.5 matches an official digital MS PDF whose cover, questions, marks, and answer tokens all match curated DB', () => {
      const verifyFn = (SchemeResolverModule as any).verifyUploadedDigitalMsMatchesDbScheme;
      expect(typeof verifyFn).toBe('function');

      const res = verifyFn({
        pageTexts: matchingDigitalPages,
        dbScheme: curatedDbScheme,
        coverMeta: {
          board: 'Pearson Edexcel',
          paperCode: 'WEC11/01',
          examSeries: 'January 2024',
          hasHeaderText: true,
          hasUnofficialIndicator: false,
        },
      });
      expect(res.matched).toBe(true);
      expect(res.matchedTokens).toBeGreaterThanOrEqual(2);
    });

    it('Tier 1.5 REJECTS modified, trimmed, unofficial, or wrong-series digital MS PDFs (forcing Tier 2 LLM extraction)', () => {
      const verifyFn = (SchemeResolverModule as any).verifyUploadedDigitalMsMatchesDbScheme;
      expect(typeof verifyFn).toBe('function');

      // 1) Teacher edited answer text in Q3
      const editedRes = verifyFn({
        pageTexts: [
          matchingDigitalPages[0],
          'Question 1\nThe only correct answer is C symmetric information equilibrium (1 mark)\nQuestion 2\nThe only correct answer is D sea defences public goods (1 mark)\nQuestion 3\ncompletely custom rubric for elasticity taxation (4 marks)\nQuestion 4\ncustom rewritten environmental criteria (2 marks)',
        ],
        dbScheme: curatedDbScheme,
        coverMeta: { board: 'Pearson Edexcel', paperCode: 'WEC11/01', examSeries: 'January 2024', hasHeaderText: true },
      });
      expect(editedRes.matched).toBe(false);

      // 2) Teacher trimmed PDF to only Q1-Q2 of a 4-question DB scheme
      const trimmedRes = verifyFn({
        pageTexts: [
          matchingDigitalPages[0],
          'Question 1\nThe only correct answer is C symmetric information equilibrium (1 mark)\nQuestion 2\nThe only correct answer is D sea defences public goods (1 mark)',
        ],
        dbScheme: curatedDbScheme,
        coverMeta: { board: 'Pearson Edexcel', paperCode: 'WEC11/01', examSeries: 'January 2024', hasHeaderText: true },
      });
      expect(trimmedRes.matched).toBe(false);

      // 3) Unofficial / custom teacher indicator on cover
      const unofficialRes = verifyFn({
        pageTexts: matchingDigitalPages,
        dbScheme: curatedDbScheme,
        coverMeta: {
          board: 'Pearson Edexcel',
          paperCode: 'WEC11/01',
          examSeries: 'January 2024',
          hasHeaderText: true,
          hasUnofficialIndicator: true,
        },
      });
      expect(unofficialRes.matched).toBe(false);

      // 4) Wrong exam series
      const wrongSeriesRes = verifyFn({
        pageTexts: matchingDigitalPages,
        dbScheme: curatedDbScheme,
        coverMeta: { board: 'Pearson Edexcel', paperCode: 'WEC11/01', examSeries: 'Summer 2024', hasHeaderText: true },
      });
      expect(wrongSeriesRes.matched).toBe(false);
    });

    it('parseUploadedMarkScheme hits Tier 1.5 at $0.00 and warms Tier-0/1 cache without calling tryParseDigitalPdfScheme', async () => {
      jest.spyOn(MarkingSchemeParserService, 'getCachedSchemeByPdfBuffers').mockResolvedValue({
        cacheKey: 'raw_sha_key',
        parsedScheme: null,
      });
      jest.spyOn(MarkingSchemeParserService, 'getCachedSchemeByDigitalText').mockResolvedValue({
        cacheKey: 'text_v1:canon_key',
        parsedScheme: null,
      });
      jest.spyOn(ExamCatalogRepository, 'getCatalogedSchemeFromDatabase').mockResolvedValue(
        JSON.parse(JSON.stringify(curatedDbScheme))
      );
      const cacheSpy = jest.spyOn(MarkingSchemeParserService, 'cacheSchemeByPdfBuffers').mockResolvedValue(undefined);
      const llmParseSpy = jest.spyOn(MarkingSchemeParserService, 'tryParseDigitalPdfScheme');

      const pdfFile: any = {
        originalname: 'WEC11_01_Jan2024_MS.pdf',
        mimetype: 'application/pdf',
        buffer: Buffer.from('%PDF-1.4 curated'),
        _intakePdfArtifact: {
          fileIndex: 0,
          originalName: 'WEC11_01_Jan2024_MS.pdf',
          sha256: 'curated-sha-1',
          pageCount: 2,
          pageTexts: matchingDigitalPages,
          totalChars: matchingDigitalPages.join('').length,
          nonEmptyPageCount: 2,
          isDigitalTextRich: true,
          hasDigitalTextLayer: true,
          hasCorruptedGlyphs: false,
        },
      };

      const res = await SchemeResolverModule.parseUploadedMarkScheme({
        pdfFiles: [pdfFile],
        schemeImages: [],
        sessionId: 's-tier15',
        sourceFileName: 'WEC11_01_Jan2024_MS.pdf',
        ctxForArtifacts: { files: [pdfFile], intakePdfArtifacts: new Map() },
      });

      expect(res.tierUsed).toBe('tier1_5_verified_db');
      expect(res.parsedScheme?._markingSchemeSource).toBe('user_uploaded');
      expect(llmParseSpy).not.toHaveBeenCalled();
      expect(cacheSpy).toHaveBeenCalledWith(
        'raw_sha_key',
        expect.anything(),
        2,
        'text_v1:canon_key'
      );
    });

    it('parseUploadedMarkScheme re-parses FULL digital PDF when scoped slice misses a requested targetQuestionNumber', async () => {
      jest.spyOn(MarkingSchemeParserService, 'getCachedSchemeByPdfBuffers').mockResolvedValue({
        cacheKey: 'raw_slice',
        parsedScheme: null,
      });
      jest.spyOn(MarkingSchemeParserService, 'getCachedSchemeByDigitalText').mockResolvedValue({
        cacheKey: 'text_slice',
        parsedScheme: null,
      });
      jest.spyOn(ExamCatalogRepository, 'getCatalogedSchemeFromDatabase').mockResolvedValue(null);

      const tryParseSpy = jest
        .spyOn(MarkingSchemeParserService, 'tryParseDigitalPdfScheme')
        .mockResolvedValueOnce({
          _isScopedPartialParse: true,
          examDetails: { paperCode: '8461/1H' },
          questions: { '1': { marks: [{ mark: '1', answer: 'a' }] } },
        })
        .mockResolvedValueOnce({
          examDetails: { paperCode: '8461/1H' },
          questions: {
            '1': { marks: [{ mark: '1', answer: 'a' }] },
            '2': { marks: [{ mark: '1', answer: 'b' }] },
          },
        });

      const pages = Array.from({ length: 10 }, (_, i) => `Page ${i + 1} content for Question ${i + 1} marking scheme`);
      const pdfFile: any = {
        originalname: 'bio_ms.pdf',
        mimetype: 'application/pdf',
        buffer: Buffer.from('%PDF-1.4 sliced'),
        _intakePdfArtifact: {
          fileIndex: 0,
          originalName: 'bio_ms.pdf',
          sha256: 'slice-sha',
          pageCount: 10,
          pageTexts: pages,
          totalChars: pages.join('').length,
          nonEmptyPageCount: 10,
          isDigitalTextRich: true,
          hasDigitalTextLayer: true,
          hasCorruptedGlyphs: false,
        },
      };

      const res = await SchemeResolverModule.parseUploadedMarkScheme({
        pdfFiles: [pdfFile],
        schemeImages: [],
        sessionId: 's-reslice',
        sourceFileName: 'bio_ms.pdf',
        ctxForArtifacts: { files: [pdfFile], intakePdfArtifacts: new Map() },
        targetQuestionNumbers: ['1', '2'],
        allowScopedSlicing: true,
      });

      expect(tryParseSpy).toHaveBeenCalledTimes(2);
      expect(tryParseSpy.mock.calls[1][0].targetQuestionNumbers).toBeUndefined();
      expect(Object.keys(res.parsedScheme?.questions || {})).toEqual(['1', '2']);
      expect(res.parseStatus).toBe('complete');
    });

    it('runSchemeAndReindexStage pauses with 0 credits (and NO "Rubric" text) when uploaded MS fails to parse', async () => {
      const orchSpy = jest.spyOn(MarkingSchemeOrchestrationService, 'orchestrateMarkingSchemeLookup');
      jest.spyOn(SessionManagementService, 'uploadOriginalFiles').mockResolvedValue({
        originalImageLinks: [],
        pdfLinks: [],
      } as any);
      jest.spyOn(SessionManagementService, 'persistMarkingSession').mockImplementation(
        async (markingContext: any) => ({
          sessionId: markingContext.submissionId,
          sessionTitle: 'Paused MS Parse Failure',
          unifiedSession: {
            id: markingContext.submissionId,
            messages: [markingContext.userMessage, markingContext.aiMessage],
          },
        }) as any
      );
      const progressEvents: any[] = [];
      let earlyPayload: any = null;

      const ctx: any = {
        req: { body: {} },
        files: [
          { originalname: 'student.pdf', mimetype: 'application/pdf', buffer: Buffer.from('s') },
          { originalname: 'custom_ms.pdf', mimetype: 'application/pdf', buffer: Buffer.from('m') },
        ],
        pdfContext: {
          originalFileType: 'pdf',
          originalPdfLink: 'https://example.com/student.pdf',
          originalFileName: 'student.pdf',
          pdfContexts: [
            { originalFileName: 'student.pdf', url: 'https://example.com/student.pdf' },
            { originalFileName: 'custom_ms.pdf', url: 'https://example.com/custom_ms.pdf' },
          ],
        },
        submissionId: 'sub-ms-fail',
        options: { customText: '', userId: 'u1' },
        progressCallback: (ev: any) => progressEvents.push(ev),
        usageTracker: new UsageTracker(),
        startTime: Date.now(),
        stepTimings: {},
        totalLLMTokens: 0,
        actualModel: 'fast',
        logStep: () => () => {},
        userId: 'u1',
        isAuthenticated: true,
        isPdf: false,
        isMultiplePdfs: true,
        standardizedPages: [{ pageIndex: 0, originalFileName: 'student.pdf', imageData: 'data:image/jpeg;base64,AA' }],
        geometryResults: [{ is_marking_scheme: false, has_printed_questions: true, has_handwriting: true }],
        interceptedSchemeImages: [],
        interceptedSchemeMeta: [],
        allPagesOcrData: [{ pageIndex: 0, ocrData: { text: '1. Find x', mathBlocks: [] } }],
        pageDimensionsMap: new Map([[0, { width: 1000, height: 1400 }]]),
        deferredSchemePdfFiles: [{ originalname: 'custom_ms.pdf', mimetype: 'application/pdf', buffer: Buffer.from('m') }],
        deferredExaminerReportPdfFiles: [],
        geoSubjectVote: 'MATHS',
        uploadedFileNames: ['student.pdf', 'custom_ms.pdf'],
        subjectProfile: { key: 'MATHS', displayName: 'Mathematics', paradigm: 'POINT_BASED', ocrStrategy: 'MATHPIX_LATEX' },
        subjectGate: { confident: true, key: 'MATHS', reason: 'test' },
        allClassificationResults: [{ pageIndex: 0, result: { category: 'questionAnswer', questions: [{ questionNumber: '1', text: 'Find x' }] } }],
        allQuestions: [{ questionNumber: '1', text: 'Find x' }],
        classificationResult: { questions: [{ questionNumber: '1', text: 'Find x' }] },
        individualQuestions: [{ questionNumber: '1', text: 'Find x' }],
        globalQuestionText: '1. Find x',
        inputMarkingScheme: undefined,
        inputMarkingSchemeCameFromDb: false,
        preResolvedOrchestrationResult: null,
        schemeParserPromise: Promise.resolve(null),
        examinerReportParserPromise: Promise.resolve(null),
      };

      const outcome = await runSchemeAndReindexStage(ctx);
      earlyPayload = outcome.earlyReturn;

      expect(orchSpy).not.toHaveBeenCalled();
      expect(earlyPayload).toBeDefined();
      expect(earlyPayload.isPreCheckPause ?? earlyPayload.aiMessage?.isPreCheckPause).toBe(true);
      expect(earlyPayload.canReplaceMarkScheme ?? earlyPayload.aiMessage?.canReplaceMarkScheme).toBe(true);
      expect(earlyPayload.requiresMarkingScheme ?? earlyPayload.aiMessage?.requiresMarkingScheme).toBe(true);
      const aiText = String(earlyPayload.aiMessage?.content || '');
      expect(aiText.toLowerCase()).not.toContain('rubric');
      expect(aiText).toMatch(/General Mark(?:ing)? Scheme/i);
    });

    it('resolveSchemeMismatchOverride respects locked custom MS unless printed marks verify a genuine contradiction', () => {
      const resolveFn = (MarkingExecutorModule as any).resolveSchemeMismatchOverride;
      expect(typeof resolveFn).toBe('function');

      // Custom MS with rawSmo=false -> locked
      expect(resolveFn({
        isLockedUserUploadedScheme: true,
        rawSmo: false,
        printedMarksTotal: 6,
        parsedTotalMarks: 10,
        schemeTotalMarks: 10,
      })).toEqual({ isSchemeMismatchOverride: false, hasVerifiedPrintedMismatch: false });

      // Spurious AI smo=true where printed marks do NOT corroborate -> locked
      expect(resolveFn({
        isLockedUserUploadedScheme: true,
        rawSmo: true,
        printedMarksTotal: 0,
        parsedTotalMarks: 6,
        schemeTotalMarks: 10,
      })).toEqual({ isSchemeMismatchOverride: false, hasVerifiedPrintedMismatch: false });

      // Verified contradiction (commit 66089cb2 contract preserved)
      expect(resolveFn({
        isLockedUserUploadedScheme: true,
        rawSmo: true,
        printedMarksTotal: 6,
        parsedTotalMarks: 6,
        schemeTotalMarks: 15,
      })).toEqual({ isSchemeMismatchOverride: true, hasVerifiedPrintedMismatch: true });
    });
  });

  // =========================================================================
  // 2. Requirement 2: Total Mark of the Paper
  // =========================================================================
  describe('Req 2: Total Mark of the Paper (Cover Priority + BUDGET_MISMATCH + Scoped Totals)', () => {
    it('resolveAuthoritativePaperTotalMarks prioritizes front cover (80) over interior section totals (40, 40)', () => {
      const resolveTotalFn = (OutputAndPersistenceRunnerModule as any).resolveAuthoritativePaperTotalMarks;
      expect(typeof resolveTotalFn).toBe('function');

      const total = resolveTotalFn(
        [
          { is_marking_scheme: false, is_cover_page: true, paper_total_marks_hint: 80 },
          { is_marking_scheme: false, is_cover_page: false, paper_total_marks_hint: 40 },
          { is_marking_scheme: false, is_cover_page: false, paper_total_marks_hint: 40 },
        ],
        { examDetails: { paperTotalMarks: 40 } }
      );
      expect(total).toBe(80);
    });

    it('evaluatePipelineHealth flags BUDGET_MISMATCH when budgetAuditReport.status === "MISMATCH"', () => {
      const health = evaluatePipelineHealth({
        questionResults: [{ questionNumber: '1', score: { totalMarks: 72 }, annotations: [] }],
        totalPossibleScore: 72,
        expectedPaperTotalMarks: 80,
        budgetAuditReport: {
          paperTotal: 80,
          sumOfTasks: 72,
          taskCount: 14,
          status: 'MISMATCH',
          repairedQuestions: [],
        },
        usageSnapshot: { totalCostUsd: 0.12, phases: { marking: { requestCount: 5, costUsd: 0.08 } } },
      } as any);

      expect(health.healthy).toBe(false);
      expect(health.flags).toContain('BUDGET_MISMATCH');
    });

    it('calculateOverallScore computes exact totals for optional choice (80m), partial upload (20m), and attempted-only (68m)', () => {
      // Optional choice WEC11: Q1..Q12=60m, Q13=20m attempted, Q14=20m blank -> 80m
      const wecRes: any[] = [
        { questionNumber: '1', score: { awardedMarks: 50, totalMarks: 60 }, annotations: [{ action: 'tick' }] },
        { questionNumber: '13', score: { awardedMarks: 15, totalMarks: 20 }, annotations: [{ action: 'tick' }] },
        { questionNumber: '14', score: { awardedMarks: 0, totalMarks: 20 }, annotations: [{ action: 'not_attempted' }] },
      ];
      const wecScore = calculateOverallScore(wecRes, undefined, 80, [{ questions: ['13', '14'], choose: 1 }]);
      expect(wecScore.totalPossibleScore).toBe(80);
      expect(wecScore.overallScore).toBe(65);

      // Partial upload (Q13 screenshots): 20m
      const partial = calculateOverallScore([{ questionNumber: '13', score: { awardedMarks: 16, totalMarks: 20 } } as any], undefined, 80);
      expect(partial.totalPossibleScore).toBe(20);

      // Computer Science attempted-only (blank Q13 omitted): 68m
      const csAttempted = calculateOverallScore(
        [{ questionNumber: '1', score: { awardedMarks: 36, totalMarks: 68 } } as any],
        'Attempted Questions Only',
        75
      );
      expect(csAttempted.totalPossibleScore).toBe(68);
    });
  });

  // =========================================================================
  // 3. Requirement 3: Final Result Page & Question Ordering
  // =========================================================================
  describe('Req 3: Final Result Page & Question Ordering', () => {
    it('MarkingOutputService.generateOutput sorts updatedQuestionResults via canonical getQuestionSortValue', async () => {
      jest.spyOn(SVGOverlayService, 'burnSVGOverlayServerSide').mockResolvedValue('data:image/png;base64,OK');
      const unsorted: any[] = ['1.10', '1.2', '1.1', 'S2-2', 'S2-1', '12', '1'].map((q) => ({
        questionNumber: q,
        pageIndex: 0,
        score: { awardedMarks: 1, totalMarks: 1, scoreText: '1/1' },
        annotations: [],
      }));

      const out = await MarkingOutputService.generateOutput(
        [{ pageIndex: 0, originalFileName: 'p0.png', imageData: 'data:image/png;base64,AA', width: 1000, height: 1400 } as any],
        unsorted,
        { questions: [] },
        [],
        [],
        [],
        'sub-sort-test',
        {},
        new Map(),
        () => {},
        []
      );

      expect(out.updatedQuestionResults.map((r: any) => r.questionNumber)).toEqual([
        '1',
        '1.1',
        '1.2',
        '1.10',
        '12',
        'S2-1',
        'S2-2',
      ]);
      expect(getQuestionSortValue('1.2')).toBeLessThan(getQuestionSortValue('1.10'));
    });

    it('straightens shuffled teacher-maths loose upload [5,1,2,3,4] to [1,2,3,4,5]', () => {
      const entries = [
        { originalIdx: 0, isFrontCover: false, minQ: 5, bookletPage: 5, hasPrintedStem: true },
        { originalIdx: 1, isFrontCover: false, minQ: 1, bookletPage: 1, hasPrintedStem: true },
        { originalIdx: 2, isFrontCover: false, minQ: 2, bookletPage: 2, hasPrintedStem: true },
        { originalIdx: 3, isFrontCover: false, minQ: 3, bookletPage: 3, hasPrintedStem: true },
        { originalIdx: 4, isFrontCover: false, minQ: 4, bookletPage: 4, hasPrintedStem: true },
      ];
      entries.sort(comparePageSortEntries);
      expect(entries.map((e) => e.originalIdx)).toEqual([1, 2, 3, 4, 0]);
    });

    it('preserves physical order for single born-digital PDFs and compiled S2-scoped topic packs', () => {
      const scopedPack = [
        { minQ: 1, isFrontCover: false, bookletPage: 2, debugQ: '1' },
        { minQ: 6, isFrontCover: false, bookletPage: 9, debugQ: '6' },
        { minQ: 1, isFrontCover: false, bookletPage: 10, debugQ: 'S2-1' },
        { minQ: 2, isFrontCover: false, bookletPage: 11, debugQ: 'S2-2' },
      ];
      expect(
        computeIsScrambledPdf({
          pageSortMap: scopedPack,
          isPdf: true,
          isMultiplePdfs: false,
          isSingleStudentPdf: true,
        }).isScrambledPdf
      ).toBe(false);
    });
  });

  // =========================================================================
  // 4. Requirement 4: User Instruction "attempted only"
  // =========================================================================
  describe('Req 4: Follow User Instruction ("attempted only")', () => {
    it('parseMarkingScope matches concise phrases deterministically', () => {
      for (const phrase of [
        'attempted only',
        'only attempted',
        'answered only',
        'mark attempted only',
        'Mark Attempted Questions Only',
      ]) {
        expect(parseMarkingScope(phrase)?.type).toBe('attempted_only');
      }
    });

    it('compileMarkingPolicy preserves scope for "Mark Attempted Questions Only" without polluting sanitizedInstruction', () => {
      const policy = compileMarkingPolicy({ customText: 'Mark Attempted Questions Only' });
      expect(policy.scope?.type).toBe('attempted_only');
      expect(policy.sanitizedInstruction).toBe('');
    });

    it('applyScopeAndBlankPageHandling excludes blank Q13/Q14 under attempted_only scope', () => {
      const cls = [
        {
          pageIndex: 0,
          result: {
            category: 'questionAnswer',
            questions: [{ questionNumber: '12', studentWork: 'Attempted answer here' }],
          },
        },
        {
          pageIndex: 1,
          result: {
            category: 'questionOnly',
            questions: [{ questionNumber: '13', studentWork: '' }],
          },
        },
      ];
      const res = applyScopeAndBlankPageHandling({
        allClassificationResults: cls,
        markingScope: { type: 'attempted_only', label: 'Attempted Questions Only' },
        hasAnyStudentWork: true,
        ejectedPureReferenceFiles: false,
      });
      expect(res.excludedPageIndices).toEqual([1]);
      expect(cls[1].result.questions).toEqual([]);
    });

    it('applyScopedSubQuestionDenominatorReduction excludes skipped sub-questions for composite/LoR questions too (WEC11 Q12: 12a+12b = 6m)', () => {
      const reduceFn = (MarkingExecutorModule as any).applyScopedSubQuestionDenominatorReduction;
      expect(typeof reduceFn).toBe('function');

      const task: any = {
        questionNumber: '12',
        isScopedMarking: true,
        subQuestionPageMap: { '12a': [0], '12b': [0] },
        markingScheme: {
          totalMarks: 34,
          parentQuestionMarks: 34,
          subQuestionMaxScores: { '12a': 2, '12b': 4, '12c': 6, '12d': 8, '12e': 14 },
        },
      };
      const parsedScore = { awardedMarks: 5, totalMarks: 34, scoreText: '5/34' };
      const rubricEval: any = {
        scoringType: 'HYBRID',
        awardedMarks: 5,
        maxMarks: 34,
      };
      const subQuestionRubrics: any = {
        '12e': { awardedMarks: 0, maxMarks: 14, isUnattempted: true },
      };

      const res = reduceFn({
        task,
        questionId: '12',
        parsedScore,
        finalAnnotations: [
          { subQuestion: '12a', action: 'tick', text: '+2' },
          { subQuestion: '12b', action: 'tick', text: '+3' },
        ],
        skippedSubQuestionsInScopedMode: new Set(['12c', '12d', '12e']),
        excludedSubQuestionsInScopedMode: [],
        seenExcludedKeys: new Set<string>(),
        subQuestionRubrics,
        reconciledRubricEval: rubricEval,
        isLoRQuestion: true,
      });

      expect(res.parsedScore.awardedMarks).toBe(5);
      expect(res.parsedScore.totalMarks).toBe(6);
      expect(res.parsedScore.scoreText).toBe('5/6');
      expect(res.reconciledRubricEval.maxMarks).toBe(6);
      expect(res.subQuestionRubrics['12e']).toBeUndefined();
    });
  });

  // =========================================================================
  // 5. Requirement 5: No False Positive Question Detection
  // =========================================================================
  describe('Req 5: No False Positive Question Detection (Consensus + Verifier + No Phantoms)', () => {
    it('keeps DB consensus gate stripping rogue isolated match when document fails consensus', async () => {
      const qds = QuestionDetectionService.getInstance();
      jest.spyOn(qds, 'detectQuestion').mockImplementation(async (_t, qNum) => {
        if (String(qNum) === '1') {
          return {
            found: true,
            match: {
              board: 'Pearson Edexcel',
              qualification: 'IAL',
              paperCode: 'WEC11/01',
              examSeries: 'January 2024',
              paperTitle: 'WEC11 Jan 2024',
              confidence: 0.78,
              textSimilarity: 0.76,
              questionNumber: '1',
            },
          } as any;
        }
        return { found: false } as any;
      });

      const res = await MarkingSchemeOrchestrationService.orchestrateMarkingSchemeLookup(
        [
          { questionNumber: '1', text: 'Define opportunity cost', sourceImageIndex: 0 },
          { questionNumber: '2', text: 'Custom unrelated question 2', sourceImageIndex: 0 },
          { questionNumber: '3', text: 'Custom unrelated question 3', sourceImageIndex: 1 },
          { questionNumber: '4', text: 'Custom unrelated question 4', sourceImageIndex: 1 },
        ],
        { questions: [] }
      );
      expect(res.detectionStats.detected).toBe(0);
      expect(res.detectionResults[0].detectionResult.found).toBe(false);
    });

    it('verifySchemeAlignment rejects cross-sitting mismatch', async () => {
      jest.spyOn(ModelProvider, 'callGeminiText').mockResolvedValueOnce({
        content: JSON.stringify({
          paperAligned: false,
          checks: [{ q: '1', status: 'mismatch', reason: 'January 2024 scheme vs May 2024 question' }],
          summary: 'Cross-sitting mismatch',
        }),
      } as any);

      const res = await verifySchemeAlignment({
        individualQuestions: [{ questionNumber: '1', text: 'Which statement describes asymmetric information?' }],
        markingSchemesMap: new Map([
          ['1', { questionNumber: '1', totalMarks: 1, marks: [{ mark: '1', answer: 'The only correct answer is B (externalities)' }] }],
        ]),
        forceInTest: true,
      });
      expect(res.paperAligned).toBe(false);
      expect(res.mismatchedQuestionNumbers).toEqual(['1']);
    });

    it('assignFallbackQuestionNumbers merges unnumbered trailing continuation page onto Q14 instead of creating phantom Q15', () => {
      const questions: any[] = [
        { questionNumber: '13', text: 'Evaluate minimum prices', sourceImageIndex: 20, studentWork: 'Answer start' },
        { questionNumber: '14', text: 'Evaluate indirect taxes', sourceImageIndex: 21, studentWork: 'Tax shifts supply left' },
        { questionNumber: '', text: '', sourceImageIndex: 22, studentWork: 'In conclusion, elasticity determines incidence.' },
      ];
      const assigned = assignFallbackQuestionNumbers(questions, {
        knownValidBaseQuestions: new Set(['1', '2', '12', '13', '14']),
      });

      expect(assigned.some((a) => a.assignedQuestionNumber === '15')).toBe(false);
      expect(questions.map((q) => q.questionNumber)).toEqual(['13', '14']);
      const q14 = questions.find((q) => q.questionNumber === '14');
      expect(q14.studentWork).toContain('elasticity determines incidence');
      expect(q14.sourceImageIndices).toContain(22);
    });
  });

  // =========================================================================
  // 6. Requirement 6: Auto-Catalog Reliability + Log & Email Recovery JSON
  // =========================================================================
  describe('Req 6: Auto-Catalog Reliability & Canonical Manual Recovery JSON', () => {
    it('buildCanonicalQuestionPaperRecoveryPayload emits valid fullExamPapers JSON matching admin validateExamPaper rules', () => {
      const buildFn = (ExamCatalogRepositoryModule as any).buildCanonicalQuestionPaperRecoveryPayload;
      expect(typeof buildFn).toBe('function');

      const payload = buildFn({
        docId: 'official_paper_aqa_8461_1h_summer_2025',
        board: 'AQA',
        paperCode: '8461/1H',
        examSeries: 'June 2025',
        subject: 'Biology',
        qualification: 'GCSE',
        tier: 'Higher',
        extractedQuestions: [
          { questionNumber: '1.1', text: 'Name structure A.', parentText: 'Cell structure', marks: 1 },
          { questionNumber: '1.2', text: 'State the function of mitochondria.', parentText: 'Cell structure', marks: 2 },
          { questionNumber: '2', text: 'Describe osmosis.', marks: 4 },
        ],
        totalMarks: 7,
      });

      expect(payload.id).toBe('official_paper_aqa_8461_1h_summer_2025');
      expect(payload.metadata.exam_board).toBe('AQA');
      expect(payload.metadata.exam_code).toBe('8461/1H');
      expect(payload.metadata.exam_series).toBe('June 2025');
      expect(payload.metadata.total_marks).toBe(7);
      expect(payload.questions.length).toBeGreaterThanOrEqual(2);
      expect(payload.questions[0].question_number).toBe('1');
      expect(payload.questions[0].marks).toBe(3);
      expect(payload.questions[0].sub_questions).toHaveLength(2);
    });

    it('persistOfficialPastPaperIfComplete calls AdminAlertService.recordAutoCatalogRecovery on unexpected runtime exception', async () => {
      const recoverySpy = jest.spyOn(AdminAlertService, 'recordAutoCatalogRecovery').mockReturnValue({} as any);
      jest.spyOn(MarkingSchemeParserService, 'isOfficialPastPaperScheme').mockReturnValue(true);
      jest.spyOn(MarkingSchemeParserService, 'saveOfficialSchemeToDatabase').mockRejectedValue(
        new Error('FIRESTORE_TRANSIENT_FAILURE')
      );

      const res = await MarkingSchemeParserService.persistOfficialPastPaperIfComplete({
        parsedScheme: {
          examDetails: {
            board: 'AQA',
            paperCode: '8461/1H',
            exam_series: 'June 2025',
            subject: 'Biology',
            paperTotalMarks: 10,
          },
          questions: {
            '1': { marks: [{ mark: 'B1', value: 3, answer: 'nucleus' }] },
            '2': { marks: [{ mark: 'B1', value: 3, answer: 'osmosis' }] },
            '3': { marks: [{ mark: 'B1', value: 4, answer: 'mitosis' }] },
          },
          subQuestionMaxScores: { '1': 3, '2': 3, '3': 4 },
        },
        extractedQuestions: [
          { questionNumber: '1', text: 'Name the nucleus' },
          { questionNumber: '2', text: 'Define osmosis' },
          { questionNumber: '3', text: 'Describe mitosis' },
        ],
        paperStatedTotal: 10,
        sourceIsDigitalPdf: true,
        auditContext: { sessionId: 's-err-1', sourceFileName: 'bio.pdf' },
      });

      expect(res.persisted).toBe(false);
      expect(recoverySpy).toHaveBeenCalledTimes(1);
      expect(recoverySpy.mock.calls[0][0].reasons.join(' ')).toContain('FIRESTORE_TRANSIENT_FAILURE');
    });

    it('executeAutoCatalogJob records recovery JSON when job throws unexpectedly', async () => {
      const recoverySpy = jest.spyOn(AdminAlertService, 'recordAutoCatalogRecovery').mockReturnValue({} as any);
      jest.spyOn(MarkingSchemeParserService, 'persistOfficialPastPaperIfComplete').mockRejectedValue(
        new Error('WORKER_CRASH')
      );

      await expect(
        executeAutoCatalogJob({
          kind: 'official_ms_and_qp',
          jobId: 'job-crash-1',
          parsedScheme: {
            examDetails: { board: 'AQA', paperCode: '8461/1H', exam_series: 'June 2025', subject: 'Biology' },
            questions: { '1': { marks: [] } },
          },
          extractedQuestions: [{ questionNumber: '1', text: 'Stem' }],
          auditContext: { sessionId: 's-crash-1' },
        })
      ).rejects.toThrow('WORKER_CRASH');

      expect(recoverySpy).toHaveBeenCalledTimes(1);
      expect(recoverySpy.mock.calls[0][0].reasons.join(' ')).toContain('WORKER_CRASH');
    });

    it('Admin manual import normalizers strip recoveryMeta and preserve canonical docId', () => {
      const normMs = (AdminRoutesModule as any).normalizeManualMarkingSchemeUpload;
      const normQp = (AdminRoutesModule as any).normalizeManualExamPaperUpload;
      expect(typeof normMs).toBe('function');
      expect(typeof normQp).toBe('function');

      const msRes = normMs({
        recoveryMeta: { docId: 'official_aqa_8461_1h_summer_2025', reasons: ['incomplete'] },
        examDetails: { board: 'AQA', paperCode: '8461/1H', exam_series: 'June 2025' },
        questions: { '1': { marks: [{ mark: '1', answer: 'a' }] } },
      });
      expect(msRes.docId).toBe('official_aqa_8461_1h_summer_2025');
      expect(msRes.cleanData.recoveryMeta).toBeUndefined();

      const qpRes = normQp({
        id: 'official_paper_aqa_8461_1h_summer_2025',
        recoveryMeta: { docId: 'official_paper_aqa_8461_1h_summer_2025', reasons: ['incomplete'] },
        metadata: { exam_board: 'AQA', exam_code: '8461/1H' },
        questions: [{ question_number: '1', question_text: 'Name A', marks: 1 }],
      });
      expect(qpRes.docId).toBe('official_paper_aqa_8461_1h_summer_2025');
      expect(qpRes.cleanData.recoveryMeta).toBeUndefined();
    });
  });

  // =========================================================================
  // 7. Requirement 7: No User-Facing "Rubric" Copy + Core Accuracy Invariants
  // =========================================================================
  describe('Req 7: Zero User-Facing "Rubric" Guard & Core Accuracy Invariants', () => {
    it('never exposes standalone word "Rubric" in frontend JSX text or backend user-facing message helpers', () => {
      const frontendFiles = walkFiles(path.join(REPO_ROOT, 'frontend/src'), ['.ts', '.tsx', '.js', '.jsx']).filter(
        (f) => !f.includes('.test.') && !f.includes('__tests__')
      );
      const userVisibleRubricHits: string[] = [];
      const jsxTextRe = />\s*[^<{}]*\brubric\b[^<{}]*</i;
      const quotedUiRe = /["'`](?:[^"'`\\]*\b(?:General(?:\s+AI)?|Generic|AI|Custom|Official)\s+Rubric\b[^"'`\\]*)["'`]/i;

      for (const file of frontendFiles) {
        const content = fs.readFileSync(file, 'utf8');
        const lines = content.split(/\r?\n/);
        lines.forEach((line, idx) => {
          const t = line.trim();
          if (t.startsWith('//') || t.startsWith('/*') || t.startsWith('*') || t.startsWith('{/*')) return;
          if (jsxTextRe.test(line) || quotedUiRe.test(line)) {
            userVisibleRubricHits.push(`${path.relative(REPO_ROOT, file)}:${idx + 1}: ${t}`);
          }
        });
      }

      const backendUserCopyFiles = [
        'backend/services/marking/PreInspectService.ts',
        'backend/services/marking/stages/PipelineTypes.ts',
        'backend/services/marking/stages/SchemeAndReindexRunner.ts',
        'backend/services/marking/stages/SubjectGateAndSplittingRunner.ts',
      ];
      for (const rel of backendUserCopyFiles) {
        const full = path.join(REPO_ROOT, rel);
        if (!fs.existsSync(full)) continue;
        const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
        lines.forEach((line, idx) => {
          const t = line.trim();
          if (t.startsWith('//') || t.startsWith('/*') || t.startsWith('*') || t.startsWith('console.')) return;
          if (quotedUiRe.test(line)) {
            userVisibleRubricHits.push(`${rel}:${idx + 1}: ${t}`);
          }
        });
      }

      expect(userVisibleRubricHits).toEqual([]);
    });

    it('enforces core accuracy invariants (tick sync, Dual-AO LoR aliases, teacher-ink veto, hybrid PDF guard)', () => {
      // 1. Verifier tick reconciliation
      const synced = MarkingExecutorModule.reconcileAnnotationsWithVerifiedScore(
        [{ id: 't1', action: 'tick', text: '+1' }],
        [
          { id: 't1', action: 'tick', text: '+1' },
          { id: 't2', action: 'tick', text: '+1' },
        ],
        2
      );
      expect(synced).toHaveLength(2);

      // 2. Dual-AO LoR alias handling
      const lor = ScoreAuditor.reconcileLevelOfResponseScore(
        {
          type: 'DUAL_AO_LOR',
          awardedLevel: 3,
          awardedMarks: 14,
          maxMarks: 20,
          aoBreakdown: [
            { ao: 'KAA', level: 3, marks: 8, maxMarks: 12 },
            { ao: 'EV', level: 3, awarded: 6, max: 8 },
          ],
        },
        { awardedMarks: 14, totalMarks: 20 },
        { totalMarks: 20 },
        [],
        '13'
      );
      expect(lor.awardedMarks).toBe(14);
      expect(lor.totalMarks).toBe(20);

      // 3. Teacher-ink veto
      const teacherVeto = detectMarkSchemePageFromText(
        'Q1: Solve 3x = 12. x = 4 (M1 A1). Well done! Allow follow through.',
        { hasHandwriting: true }
      );
      expect(teacherVeto.isMarkScheme).toBe(false);

      // 4. Hybrid scanned-QP PDF rejection
      const hybrid = hasSufficientDigitalTextForPrintedPages(
        [
          { pageIndex: 0, text: '' },
          { pageIndex: 1, text: '' },
          { pageIndex: 2, text: 'Some typed answer' },
        ],
        [
          { has_printed_questions: true },
          { has_printed_questions: true },
          { has_printed_questions: true },
        ]
      );
      expect(hybrid.sufficient).toBe(false);
    });
  });

  // =========================================================================
  // 8. Golden Cassette Anomaly Fixes (Red -> Green)
  // =========================================================================
  describe('8. Golden Cassette Anomaly Fixes (Budget, Source Label, Chunk Total, Glyph Check)', () => {
    it('Fix 1A: prunes unattempted optional Q14 with Edexcel barcode/page-number noise while preserving compulsory numeric Maths tasks', () => {
      const q13Attempted: any = {
        questionNumber: '13',
        questionText: 'OR Evaluate free market economies. (Total for Question 13 = 20 marks)',
        sourcePages: [23],
        aiSegmentationResults: [{ content: 'A free market allocates resources via the price mechanism.' }],
        mathBlocks: [],
        classificationStudentWork: 'A free market allocates resources via the price mechanism.',
        markingScheme: { totalMarks: 20, isGeneric: false },
      };
      const q14UnattemptedNoise: any = {
        questionNumber: '14',
        questionText:
          'OR The Government of the United Arab Emirates provides free healthcare. (Total for Question 14 = 20 marks)',
        sourcePages: [24],
        aiSegmentationResults: [],
        classificationStudentWork: '',
        mathBlocks: [
          { isHandwritten: true, text: '[QT Q14]' },
          { isHandwritten: true, text: '20' },
          { isHandwritten: true, text: 'P 72 1 4' },
          { isHandwritten: true, text: 'A 020 2 8' },
          { isHandwritten: true, text: '3' },
        ],
        markingScheme: { totalMarks: 20, isGeneric: false },
      };
      const compulsoryNumeric: any = {
        questionNumber: '5',
        questionText: 'Find the value of x. [3 marks]',
        sourcePages: [4],
        aiSegmentationResults: [],
        classificationStudentWork: '',
        mathBlocks: [{ isHandwritten: true, text: '42' }],
        markingScheme: { totalMarks: 3, isGeneric: false },
      };

      const res = pruneUnattemptedOptionalTasks({
        markingTasks: [q13Attempted, q14UnattemptedNoise, compulsoryNumeric],
        allPagesOcrData: [
          { pageIndex: 23, ocrData: { text: 'Question 13 [X] Question 14 [ ]' } },
          { pageIndex: 24, ocrData: { text: 'OR The Government of the UAE (Total for Question 14 = 20 marks)' } },
          { pageIndex: 4, ocrData: { text: '5. Find the value of x. [3 marks]' } },
        ],
      });

      expect(res.prunedQuestionNumbers).toEqual(['14']);
      expect(res.keptTasks.map((t: any) => t.questionNumber)).toEqual(['13', '5']);

      // Also verifies VISION_VERBATIM printed stem blocks on a questionOnly/non-handwritten page
      // do not block pruning of unattempted optional Q14.
      const q14VisionVerbatimPrinted: any = {
        questionNumber: '14',
        questionText: 'OR The Government of the UAE...',
        sourcePages: [19],
        aiSegmentationResults: [],
        classificationStudentWork: '',
        mathBlocks: [
          {
            isHandwritten: true,
            pageIndex: 19,
            text: '14 The Government of the United Arab Emirates provides its citizens with free primary education',
          },
        ],
        markingScheme: { totalMarks: 20, isGeneric: false },
      };
      const resVision = pruneUnattemptedOptionalTasks({
        markingTasks: [q13Attempted, q14VisionVerbatimPrinted],
        allClassificationResults: [
          {
            pageIndex: 19,
            result: {
              category: 'questionOnly',
              optionalGroups: [{ questions: ['13', '14'], choose: 1 }],
            },
          },
        ],
      });
      expect(resVision.prunedQuestionNumbers).toEqual(['14']);
      expect(resVision.keptTasks.map((t: any) => t.questionNumber)).toEqual(['13']);
    });

    it('Fix 1B: reconciles generic tasks (sub-questioned and standalone) to checksum-verified DigitalPaperStructure (75m OK)', () => {
      const tasks: any[] = [
        {
          questionNumber: '1',
          sourcePages: [1],
          mathBlocks: [],
          markingScheme: {
            isGeneric: true,
            totalMarks: 12, // provisional wrong budget (+4)
            subQuestionMaxScores: { '1a': 6, '1b': 6 },
          },
        },
        {
          questionNumber: '6',
          sourcePages: [5],
          mathBlocks: [],
          markingScheme: {
            isGeneric: true,
            totalMarks: 10, // provisional wrong budget (+5)
            subQuestionMaxScores: {},
          },
        },
      ];
      const digitalPaperStructure: any = {
        source: 'llm_lite',
        checksumMatched: true,
        extractedTotalMarks: 75,
        expectedTotalMarks: 75,
        questions: [],
        subQuestionMaxScoresByBase: {
          '1': { '1a': 3, '1b': 5 },
        },
        questionTotalsByBase: {
          '1': 8,
          '6': 5,
        },
      };

      const report = reconcileAndValidatePaperBudgets({
        markingTasks: tasks,
        digitalPaperStructure,
        coverTotalMarks: 13,
      });

      expect(tasks[0].markingScheme.totalMarks).toBe(8);
      expect(tasks[1].markingScheme.totalMarks).toBe(5);
      expect(report.sumOfTasks).toBe(13);
      expect(report.status).toBe('OK');
    });

    it('Fix 2: populates resolvedMarkingSource for user_uploaded, official, and general modes without using "Rubric"', () => {
      const builder = (SchemeAndReindexRunnerModule as any).buildResolvedMarkingSource;
      expect(typeof builder).toBe('function');

      const uploadedMap = new Map<string, any>([['1', { isGeneric: false }]]);
      expect(
        builder({
          hasPhysicalUserUploadedScheme: true,
          inputMarkingSchemeCameFromDb: false,
          hasNonGenericFromUploadedMs: true,
          uploadedSchemeFileName: 'my_ms.pdf',
          uncoveredSchemeQuestions: ['2'],
          markingSchemesMap: uploadedMap,
        })
      ).toEqual({
        type: 'user_uploaded',
        label: 'my_ms.pdf',
        fileName: 'my_ms.pdf',
        uncoveredQuestions: ['2'],
      });

      const officialMap = new Map<string, any>([['1', { isGeneric: false }]]);
      const officialSrc = builder({
        hasPhysicalUserUploadedScheme: false,
        inputMarkingSchemeCameFromDb: false,
        hasNonGenericFromUploadedMs: false,
        markingSchemesMap: officialMap,
      });
      expect(officialSrc).toEqual({ type: 'official', label: 'Official Marking Scheme' });

      const genericMap = new Map<string, any>([['1', { isGeneric: true }]]);
      const genericSrc = builder({
        hasPhysicalUserUploadedScheme: false,
        inputMarkingSchemeCameFromDb: false,
        hasNonGenericFromUploadedMs: false,
        markingSchemesMap: genericMap,
      });
      expect(genericSrc).toEqual({ type: 'general', label: 'General Marking Scheme' });
      expect(JSON.stringify([officialSrc, genericSrc]).toLowerCase()).not.toContain('rubric');
    });

    it('Fix 3A: rejects partial-chunk paperTotalMarks (50) when merged non-optional questions sum to 100', () => {
      const merged = mergeParsedSchemeChunks([
        {
          examDetails: { board: 'Pearson Edexcel', paperCode: '9MA0/02', paperTotalMarks: null },
          questions: {
            '1': { totalMarks: 50, marks: ['M1'] },
          },
        },
        {
          examDetails: { board: 'Pearson Edexcel', paperCode: '9MA0/02', paperTotalMarks: 50 },
          questions: {
            '2': { totalMarks: 50, marks: ['A1'] },
          },
        },
      ]);
      expect(merged.examDetails.paperTotalMarks).toBeNull();

      const authTotal = OutputAndPersistenceRunnerModule.resolveAuthoritativePaperTotalMarks([], {
        examDetails: { paperTotalMarks: 50, hasOptionalQuestions: false },
        questions: {
          '1': { totalMarks: 50 },
          '2': { totalMarks: 50 },
        },
      });
      expect(authTotal).toBeNull();
    });

    it('Fix 3B: normalizes benign Word bullet PUA glyphs without flagging them corrupted, while still flagging MathType PUA', () => {
      const normalized = PdfProcessingService.normalizeExtractedMathText(
        '\uF0B7 bullet \uF0A7 square \uF0D8 arrow \uF0FC check \uF0A8 box \u22121'
      );
      expect(normalized).toBe('• bullet ▪ square • arrow ✓ check ☐ box -1');

      const analyzer = (PdfProcessingService as any).analyzeExtractedPdfGlyphs;
      expect(typeof analyzer).toBe('function');

      // 2% benign Word bullets -> NOT corrupted
      const benignPage = `${'A'.repeat(49)}\uF0B7`.repeat(10);
      const benignRes = analyzer([benignPage]);
      expect(benignRes.hasCorruptedGlyphs).toBe(false);

      // MathType PUA glyphs -> STILL corrupted (preserves Vision fallback on Maths 9MA0/02)
      const mathTypePage = `${'x + y = 1 '.repeat(10)}\uF0E6\uF0F6\uF075\uF0F2`;
      const mathRes = analyzer([mathTypePage]);
      expect(mathRes.hasCorruptedGlyphs).toBe(true);
    });
  });

  // =========================================================================
  // 9. Session sub-1798551811550-84sa8q Fixes (Red -> Green)
  // =========================================================================
  describe('9. POINT_BASED Zero-Annotation Score, out-of-N Max Marks & Follow-Up Predicted Grade', () => {
    it('Test 1A: preserves POINT_BASED score when annotations is empty, keeps unattempted at 0, and syncs rubricStamp on desync', () => {
      // Case 1: pre-scored Q1 (1/1, empty annotations, generic 6m scheme)
      const q1Parsed: any = {
        studentScore: { awardedMarks: 1, totalMarks: 1, scoreText: '1/1' },
        rubricEvaluation: {
          scoringType: 'POINT_BASED',
          awardedMarks: 1,
          maxMarks: 1,
          rubricStamp: '[1/1 marks]',
          aoBreakdown: [{ ao: 'AO1', awardedMarks: 1, maxMarks: 1 }],
        },
        annotations: [],
      };
      const q1AfterParser = MarkingResultParser.postProcessMarkingResponse(
        q1Parsed,
        { isGeneric: true, totalMarks: 6, marks: [], questionNumber: '1' } as any,
        {},
        '1'
      );
      expect(q1AfterParser.studentScore.awardedMarks).toBe(1);
      expect(q1AfterParser.studentScore.totalMarks).toBe(1);
      expect(q1AfterParser.studentScore.scoreText).toBe('1/1');

      const q1Reconciled = (ScoreAuditor.reconcilePointBasedScore as any)({
        enrichedAnnotations: [],
        scheme: { isGeneric: true, totalMarks: 6 },
        studentScore: q1AfterParser.studentScore,
        rubricEvaluation: q1AfterParser.rubricEvaluation,
      });
      expect(q1Reconciled.awardedMarks).toBe(1);
      expect(q1Reconciled.totalMarks).toBe(1);
      expect(q1Reconciled.scoreText).toBe('1/1');

      // Case 2: pre-scored Q2 (2/2, empty annotations)
      const q2Parsed: any = {
        studentScore: { awardedMarks: 2, totalMarks: 2, scoreText: '2/2' },
        rubricEvaluation: {
          scoringType: 'POINT_BASED',
          awardedMarks: 2,
          maxMarks: 2,
          rubricStamp: '[2/2 marks]',
          aoBreakdown: [{ ao: 'AO1', awardedMarks: 2, maxMarks: 2 }],
        },
        annotations: [],
      };
      const q2AfterParser = MarkingResultParser.postProcessMarkingResponse(
        q2Parsed,
        { isGeneric: true, totalMarks: 6, marks: [], questionNumber: '2' } as any,
        {},
        '2'
      );
      expect(q2AfterParser.studentScore.awardedMarks).toBe(2);
      expect(q2AfterParser.studentScore.totalMarks).toBe(2);
      expect(q2AfterParser.studentScore.scoreText).toBe('2/2');

      const q2Reconciled = (ScoreAuditor.reconcilePointBasedScore as any)({
        enrichedAnnotations: [],
        scheme: { isGeneric: true, totalMarks: 6 },
        studentScore: q2AfterParser.studentScore,
        rubricEvaluation: q2AfterParser.rubricEvaluation,
      });
      expect(q2Reconciled.awardedMarks).toBe(2);
      expect(q2Reconciled.totalMarks).toBe(2);
      expect(q2Reconciled.scoreText).toBe('2/2');

      // Case 3: genuine unattempted POINT_BASED stays 0/4
      const qUnattempted: any = {
        studentScore: { awardedMarks: 0, totalMarks: 4, scoreText: '0/4' },
        rubricEvaluation: {
          scoringType: 'POINT_BASED',
          awardedMarks: 0,
          maxMarks: 4,
          rubricStamp: '[0/4 marks]',
        },
        annotations: [],
      };
      const unattemptedAfterParser = MarkingResultParser.postProcessMarkingResponse(
        qUnattempted,
        { isGeneric: true, totalMarks: 4, marks: [], questionNumber: '3' } as any,
        {},
        '3'
      );
      expect(unattemptedAfterParser.studentScore.awardedMarks).toBe(0);
      expect(unattemptedAfterParser.studentScore.totalMarks).toBe(4);
      const unattemptedReconciled = (ScoreAuditor.reconcilePointBasedScore as any)({
        enrichedAnnotations: [],
        scheme: { isGeneric: true, totalMarks: 4 },
        studentScore: unattemptedAfterParser.studentScore,
        rubricEvaluation: unattemptedAfterParser.rubricEvaluation,
      });
      expect(unattemptedReconciled.awardedMarks).toBe(0);
      expect(unattemptedReconciled.totalMarks).toBe(4);

      // Case 4: desync guard — annotations exist so annotation sum (1) wins and rubricStamp syncs to 1/2
      const desyncRubric: any = {
        scoringType: 'POINT_BASED',
        awardedMarks: 2,
        maxMarks: 2,
        rubricStamp: '[2/2 marks]',
        aoBreakdown: [{ ao: 'AO1', awardedMarks: 2, maxMarks: 2 }],
      };
      const desyncReconciled = (ScoreAuditor.reconcilePointBasedScore as any)({
        enrichedAnnotations: [{ action: 'tick', text: '+1' }],
        scheme: { isGeneric: true, totalMarks: 2 },
        studentScore: { awardedMarks: 2, totalMarks: 2, scoreText: '2/2' },
        rubricEvaluation: desyncRubric,
      });
      expect(desyncReconciled.awardedMarks).toBe(1);
      expect(desyncReconciled.totalMarks).toBe(2);
      expect(desyncRubric.awardedMarks).toBe(1);
      expect(desyncRubric.rubricStamp).toContain('1/2');
      expect(desyncRubric.aoBreakdown[0].awardedMarks).toBe(1);
    });

    it('Test 1B: parses "out of N" max marks for smartEstimateMaxMarks and AO1 English fallback', () => {
      expect((MarkingSchemeOrchestrationService as any).smartEstimateMaxMarks('(Received: 1 out of 1)')).toBe(1);
      expect((MarkingSchemeOrchestrationService as any).smartEstimateMaxMarks('(Received: 2 out of 2)')).toBe(2);

      const q1Fallback = buildUniversalEnglishRubricFallback({
        subjectKey: 'ENGLISH_LANGUAGE',
        questionNumber: '1',
        questionText: '(Received: 1 out of 1)',
        totalMarks: 0,
      });
      expect(q1Fallback).toContain('POINT_BASED');
      expect(q1Fallback).toContain('1 Marks');
      expect(q1Fallback).not.toContain('6 Marks');
      expect(q1Fallback).not.toContain('LEVEL-OF-RESPONSE');

      const q2Fallback = buildUniversalEnglishRubricFallback({
        subjectKey: 'ENGLISH_LANGUAGE',
        questionNumber: '2',
        questionText: '(Received: 2 out of 2)',
        totalMarks: 0,
      });
      expect(q2Fallback).toContain('POINT_BASED');
      expect(q2Fallback).toContain('2 Marks');
      expect(q2Fallback).not.toContain('6 Marks');
      expect(q2Fallback).not.toContain('LEVEL-OF-RESPONSE');
    });

    it('Test 1C: infers exam clues for follow-up grade queries, formats Historical Reference boundaries, and allows indicative grades without "Rubric"', () => {
      const inferFn = (GradeBoundaryService as any).inferExamCluesForGradeLookup;
      expect(typeof inferFn).toBe('function');

      const gradeClues = inferFn({
        userMessage: 'What edexcel grade is that',
        markingContext: {
          detectedSubject: 'ENGLISH_LANGUAGE',
          overallScore: { awarded: 44, total: 64 },
        },
      });
      expect(gradeClues).toMatchObject({
        isGradeQuery: true,
        examBoard: 'Pearson Edexcel',
        subject: 'English Language',
        examCode: '1EN0/01',
        qualification: 'GCSE',
      });

      const nonGradeClues = inferFn({
        userMessage: 'Explain Q3 paragraph 2',
        markingContext: {
          detectedSubject: 'ENGLISH_LANGUAGE',
          overallScore: { awarded: 44, total: 64 },
        },
      });
      expect(nonGradeClues.isGradeQuery).toBe(false);

      const formatted = ChatContextBuilder.formatContextAsPrompt({
        sessionType: 'Marking',
        detectedSubject: 'ENGLISH_LANGUAGE',
        totalQuestionsMarked: 5,
        overallScore: { awarded: 44, total: 64, percentage: 69, scoreText: '44/64' },
        grade: {
          predicted: '7',
          boundaryType: 'Historical Reference (Pearson Edexcel 1EN0/01 June 2024)',
          boundaries: { '9': 56, '8': 51, '7': 46 },
          isHistoricalReference: true,
          referenceLabel: 'Pearson Edexcel 1EN0/01 (June 2024)',
        } as any,
        questionResults: [],
        followUpHistory: [],
      } as any);
      expect(formatted).toContain('Historical Reference');
      expect(formatted).toContain('Predicted Grade');
      expect(formatted).toContain('Grade 7: 46 marks');

      const sysPrompt = buildContextualSystemPrompt('ENGLISH_LANGUAGE');
      expect(sysPrompt).not.toContain('Just tell the user their score and explain that official grade boundaries are not available');
      expect(sysPrompt.toLowerCase()).toMatch(/indicative|estimated/);

      // Ensure no standalone "rubric" appears outside the negative instruction line
      const nonRuleRubricLines = sysPrompt
        .split(/\r?\n/)
        .filter((l) => /\brubric\b/i.test(l) && !/never use the word\s+["']?rubric["']?/i.test(l));
      expect(nonRuleRubricLines).toEqual([]);
    });
  });

  // =========================================================================
  // 10. Follow-Up Chat Fixes (sub-1798551811550-84sa8q Turns 1–5 — Red -> Green)
  // =========================================================================
  describe('10. Follow-Up Chat: Tariff/Section Focus, Typo Tolerance, Word Count & Prompt Cleanup', () => {
    it('resolves mark-tariff and section/writing references while ignoring ambiguous tariffs', () => {
      const questions = [
        { number: '1', totalMarks: 1, text: '(Received: 1 out of 1)' },
        { number: '2', totalMarks: 2, text: '(Received: 2 out of 2)' },
        { number: '3', totalMarks: 6, text: 'How does the writer use language?' },
        { number: '4', totalMarks: 15, text: 'Evaluate how successfully fear is created.' },
        { number: '5', totalMarks: 40, text: 'Section B: Imaginative Writing Prompt: Write about a time...' },
      ];
      const extract = ChatContextBuilder.extractReferencedQuestionNumbers as any;
      expect(extract('How many words was the 40 marker', questions)).toEqual(['5']);
      expect(extract('Explain the 15-mark question', questions)).toEqual(['4']);
      expect(extract('How can I improve my Section B creative writing?', questions)).toEqual(['5']);

      const ambiguousQuestions = [
        { number: '2', totalMarks: 6, text: 'Reading Q2' },
        { number: '3', totalMarks: 6, text: 'Reading Q3' },
      ];
      expect(extract('Check the 6 marker please', ambiguousQuestions)).toEqual([]);
    });

    it('handles "edexel" typo in grade clue inference and treats multi-word grade queries as global', () => {
      const clues = (GradeBoundaryService as any).inferExamCluesForGradeLookup({
        userMessage: 'What edexel grade is that',
        markingContext: {
          detectedSubject: 'ENGLISH_LANGUAGE',
          overallScore: { awarded: 44, total: 64 },
        },
      });
      expect(clues).toMatchObject({
        isGradeQuery: true,
        examBoard: 'Pearson Edexcel',
        subject: 'English Language',
        examCode: '1EN0/01',
        qualification: 'GCSE',
      });
      expect(isGlobalPaperQuery('What edexel grade is that')).toBe(true);
      expect(isGlobalPaperQuery('What AQA GCSE grade would 52/80 be?')).toBe(true);
    });

    it('computes deterministic body word counts, slices raw OCR dumps per question, and cleans AO/empty-criteria output', () => {
      const storyWords = Array.from({ length: 60 }, (_, i) => `word${i + 1}`).join(' ');
      const q5Work = [
        'Plan',
        'Option 1: Cave and monster.',
        'Candidate Answer (Question 5)',
        storyWords,
      ].join('\n');

      const q1RawDump = [
        '[p0_ocr_0]: "13:42"',
        '[p0_ocr_1]: "GCSE English Language - Paper 1"',
        '[p0_ocr_2]: "Question 1"',
        '[p0_ocr_3]: "( Received : 1 out of 1 )"',
        '[p0_ocr_4]: "Question 2"',
        '[p0_ocr_5]: "( Received : 2 out of 2 )"',
        '[p0_ocr_6]: "Question 3"',
        '[p0_ocr_7]: "Extract: We went into the complete darkness."',
        '[p0_ocr_8]: "Trooli"',
        '[p0_ocr_9]: "Full Fibre Deals"',
      ].join('\n');

      const formatted = ChatContextBuilder.formatContextAsPrompt({
        sessionType: 'Marking',
        detectedSubject: 'ENGLISH_LANGUAGE',
        totalQuestionsMarked: 3,
        overallScore: { awarded: 34, total: 47, percentage: 72, scoreText: '34/47' },
        questionResults: [
          {
            number: '1',
            text: '(Received: 1 out of 1)',
            totalMarks: 1,
            earnedMarks: 1,
            hasScheme: false,
            parts: [],
            studentWork: q1RawDump,
            scheme: '[1]',
          },
          {
            number: '3',
            text: 'Language analysis',
            totalMarks: 6,
            earnedMarks: 5,
            hasScheme: false,
            parts: [],
            studentWork: 'Short answer line.',
            rubricEvaluation: {
              rubricStamp: '[Level 3 (Clear, relevant) | 5/6 marks]',
              aoBreakdown: [
                {
                  ao: 'AO2',
                  skill: '',
                  level: 3,
                  levelLabel: 'Level 3 (Clear, relevant)',
                  awardedMarks: 5,
                  maxMarks: 6,
                },
              ],
            },
          },
          {
            number: '5',
            text: 'Section B: Imaginative Writing',
            totalMarks: 40,
            earnedMarks: 28,
            hasScheme: false,
            parts: [],
            studentWork: q5Work,
          },
        ],
        followUpHistory: [],
      } as any);

      // Exact deterministic body word count excluding Plan & Candidate Answer header
      expect(formatted).toContain('Exact word count: 60 words');

      // Q1 raw OCR slice keeps Q1 line and drops Question 3 extract + Trooli ad
      const q1Section = formatted.split('### Question 3:')[0];
      expect(q1Section).toContain('( Received : 1 out of 1 )');
      expect(q1Section).not.toContain('Trooli');
      expect(q1Section).not.toContain('complete darkness');

      // Empty generic marking criteria suppressed
      expect(formatted).not.toContain('STRICTLY follow the provided marking criteria above');

      // Clean AO formatting (no empty () and no duplicated "Level 3 (Level 3")
      expect(formatted).not.toContain('AO2 ()');
      expect(formatted).not.toContain('Level 3 (Level 3');
      expect(formatted).toContain('- AO2: Level 3 (Clear, relevant) — 5/6 marks');
    });
  });

  // =========================================================================
  // 11. Architectural Upgrade (4 Phases — Red -> Green)
  // =========================================================================
  describe('11. Architectural Upgrade: Unified Scoring Contract, LLM Input Separation, Helium Max-Marks & Full-Paper Chat', () => {
    it('Test 11A: unifies HOLISTIC vs ADDITIVE scoring contract (Business Studies 13/20 != 20/20) and enforces cross-layer invariants', () => {
      // Exact reproduction of sub-1798571446747-vhg29y (Business Studies Practice 20 marker)
      const bsRaw = MarkingResultParser.normalizeWireResponse({
        qn: '1',
        s: [13, 20],
        an: [
          { a: 'tick', t: 'L2 Knowledge', l: 'p0_q1_line_1', o: 'p0_ocr_4', q: '1', r: 'Accurate definitions' },
          { a: 'tick', t: 'L3 Analysis', l: 'p0_q1_line_9', o: 'p0_ocr_27', q: '1', r: 'Clear R&D cost chain' },
          { a: 'tick', t: 'L3 Counter-argument', l: 'p0_q1_line_17', o: 'p0_ocr_42', q: '1', r: 'Long-term limitation' },
          { a: 'tick', t: 'L3 Evidence', l: 'p1_q1_line_29', o: 'p1_ocr_7', q: '1', r: 'Uses 21% share' },
          { a: 'circle', t: '[Flaw]', l: 'p1_q1_line_31', o: 'p1_ocr_10', q: '1', r: 'Bikes vs electric trucks' },
          { a: 'circle', t: '[Flaw]', l: 'p1_q1_line_38', o: 'p1_ocr_22', q: '1', r: 'Use differentiation' },
          { a: 'tick', t: 'L3 Analysis', l: 'p1_q1_line_49', o: 'p1_ocr_49', q: '1', r: 'Links costs to liquidity' },
          { a: 'tick', t: 'L3 Evaluation', l: 'p2_q1_line_55', o: 'p2_ocr_5', q: '1', r: 'Good depends on' },
          { a: 'tick', t: 'L3 Conclusion', l: 'p2_q1_line_70', o: 'p2_ocr_52', q: '1', r: 'Clear final judgement' },
          { a: 'partial', t: '13/20 · L3', l: 'p2_q1_line_74', o: 'p2_ocr_62', q: '1', r: 'Lacks Extract H data' },
        ],
        fb: 'Strong Level 3 essay.',
      });
      const bsScheme: any = {
        isGeneric: true,
        totalMarks: 0,
        marks: [],
        questionNumber: '1',
        generalMarkingGuidance: '[GENERIC_GCSE_LOGIC] [PARADIGM: LEVEL_OF_RESPONSE]',
      };
      expect(
        resolveQuestionScoringMode({
          wireMode: bsRaw.scoringMode,
          rubricEvaluation: bsRaw.rubricEvaluation,
          annotations: bsRaw.annotations,
          scheme: bsScheme,
          studentScore: bsRaw.studentScore,
        }).mode
      ).toBe('HOLISTIC');

      const bsAfterParser = MarkingResultParser.postProcessMarkingResponse(bsRaw, bsScheme, {}, '1');
      expect(bsAfterParser.studentScore.awardedMarks).toBe(13);
      expect(bsAfterParser.studentScore.totalMarks).toBe(20);
      expect(bsAfterParser.rubricEvaluation).toBeDefined();
      expect(bsAfterParser.rubricEvaluation.awardedMarks).toBe(13);
      expect(bsAfterParser.rubricEvaluation.maxMarks).toBe(20);
      expect(bsAfterParser.rubricEvaluation.scoringType).toBe('SINGLE_AO_LOR');

      const bsAudited = ScoreAuditor.reconcileLevelOfResponseScore(
        bsAfterParser.rubricEvaluation,
        bsAfterParser.studentScore,
        bsScheme,
        bsAfterParser.annotations,
        '1'
      );
      expect(bsAudited.awardedMarks).toBe(13);
      expect(bsAudited.totalMarks).toBe(20);

      // Explicit wire mode="HOLISTIC" preserves score without summing ticks
      const explicitHolistic = MarkingResultParser.normalizeWireResponse({
        qn: '1',
        mode: 'HOLISTIC',
        s: [14, 20],
        an: [{ a: 'tick', t: 'Good point' }],
      });
      expect(explicitHolistic.scoringMode).toBe('HOLISTIC');
      const holisticOut = MarkingResultParser.postProcessMarkingResponse(
        explicitHolistic,
        { isGeneric: true, totalMarks: 20, marks: [], questionNumber: '1' } as any,
        {},
        '1'
      );
      expect(holisticOut.studentScore.awardedMarks).toBe(14);
      expect(holisticOut.studentScore.totalMarks).toBe(20);

      // Explicit wire mode="ADDITIVE" sums additive mark codes
      const explicitAdditive = MarkingResultParser.normalizeWireResponse({
        qn: '2',
        mode: 'ADDITIVE',
        s: [3, 4],
        an: [
          { a: 'tick', t: 'M1' },
          { a: 'tick', t: 'A1' },
        ],
      });
      expect(explicitAdditive.scoringMode).toBe('ADDITIVE');
      const additiveOut = MarkingResultParser.postProcessMarkingResponse(
        explicitAdditive,
        { isGeneric: false, totalMarks: 4, marks: [], questionNumber: '2' } as any,
        {},
        '2'
      );
      expect(additiveOut.studentScore.awardedMarks).toBe(2);
      expect(additiveOut.studentScore.totalMarks).toBe(4);

      // Synthesize helper sanity
      const synth = synthesizeHolisticRubricEvaluation({
        studentScore: { awardedMarks: 13, totalMarks: 20 },
        annotations: [{ action: 'partial', text: '13/20 · L3' }],
        overallFeedback: 'Clear balanced essay',
      });
      expect(synth.awardedLevel).toBe(3);
      expect(synth.rubricStamp).toContain('13/20');

      // Invariant gate detects & auto-syncs drifted rubricEvaluation
      const driftedQ: any = {
        questionNumber: '1',
        score: { awardedMarks: 1, totalMarks: 2 },
        rubricEvaluation: {
          awardedMarks: 2,
          maxMarks: 2,
          rubricStamp: '[2/2 marks]',
          aoBreakdown: [{ ao: 'AO1', awardedMarks: 2, maxMarks: 2 }],
        },
      };
      const driftedInv = validateAndAuditPaperScoringInvariants({
        allQuestionResults: [driftedQ],
        overallScore: 1,
        totalPossibleScore: 2,
        pageScoresMap: new Map([[0, [{ awarded: 1, total: 2, scoreText: '1/2' }]]]),
      });
      expect(driftedInv.ok).toBe(false);
      expect(driftedInv.violations.length).toBeGreaterThan(0);
      expect(driftedQ.rubricEvaluation.awardedMarks).toBe(1);
      expect(driftedQ.rubricEvaluation.rubricStamp).toContain('1/2');
      expect(driftedQ.rubricEvaluation.aoBreakdown[0].awardedMarks).toBe(1);

      // Clean paper passes with 0 violations
      const cleanInv = validateAndAuditPaperScoringInvariants({
        allQuestionResults: [driftedQ],
        overallScore: 1,
        totalPossibleScore: 2,
        pageScoresMap: new Map([[0, [{ awarded: 1, total: 2, scoreText: '1/2' }]]]),
      });
      expect(cleanInv.ok).toBe(true);
      expect(cleanInv.violations).toEqual([]);
    });

    it('Test 11B: separates Stage 1B gradingInstructions vs pastedReferenceMaterial, eliminates false Units accuracy, and preserves full extract', async () => {
      const padding = 'The electric truck market continues expanding rapidly with strong policy backing. '.repeat(22);
      const teslaPrompt =
        `mark my resoonse off ial edexcel pearson mark scheme Extract H The electric truck market ${padding} ` +
        `Extract E Tesla sold 1 million units globally. The company started production of the Cybertruck in 2023.`;

      // Deterministic regex safeguard must NOT trigger Units accuracy from "1 million units" inside Extract E
      expect(extractDeterministicInstructionProfile(teslaPrompt).focusAreas || []).not.toContain('Units accuracy');
      // Genuine unit instruction must still trigger
      expect(extractDeterministicInstructionProfile('Check units strictly').focusAreas).toContain('Units accuracy');

      jest.spyOn(ModelProvider, 'callGeminiText').mockResolvedValueOnce({
        content: JSON.stringify({
          action: 'MARK_NOW',
          scopeMode: 'FULL_PAPER',
          gradingInstructions: 'Mark response using official Edexcel Pearson mark scheme',
          hasPastedReferenceMaterial: true,
          requestedExamBoard: 'Pearson Edexcel',
          focusAreas: [],
        }),
      } as any);

      const intent = await resolveUploadInstructionIntent({
        customText: teslaPrompt,
        geometrySummary: {
          totalPages: 3,
          handwrittenPageCount: 3,
          handwrittenOneBasedPages: [1, 2, 3],
          acceptableQualityPageCount: 3,
          detectedSubjectName: 'Business Studies',
          fileNames: ['page1.png', 'page2.png', 'page3.png'],
          hasUploadedMarkingScheme: false,
          requiresExternalMarkingScheme: false,
        },
      });

      const basePolicy = compileMarkingPolicy({ customText: teslaPrompt });
      const refined = refineMarkingPolicyWithIntent(basePolicy, intent);

      expect(refined.profile.focusAreas || []).not.toContain('Units accuracy');
      expect((refined.profile as any).pastedReferenceMaterial || '').toContain('Cybertruck in 2023');

      const promptBlock = MarkingPromptService.formatStudentInstruction(teslaPrompt, {
        profile: refined.profile,
      });
      expect(promptBlock).toContain('Extract H');
      expect(promptBlock).toContain('Cybertruck in 2023');
      expect(promptBlock).not.toContain('Units accuracy');
    });

    it('Test 11C: parses Helium Classification "m" worldwide max marks and supports "20 marker" fallback', () => {
      const parsed: any[] = (ClassificationService as any).parseQuestionsFromResponse(
        {
          questions: [
            { qn: '1', t: '实践题（20分）', m: 20, w: [['答案', 10, 20, 80, 5]] },
          ],
        },
        0.9
      );
      expect(parsed).toHaveLength(1);
      expect(parsed[0].marks).toBe(20);

      expect(
        (MarkingSchemeOrchestrationService as any).smartEstimateMaxMarks(
          'Practice 20 marker: Evaluate market penetration versus product development.'
        )
      ).toBe(20);
    });

    it('Test 11D: uses full-paper soft-focus context in follow-up chat so stale ContextQ never hides Q5', () => {
      const storyWords = Array.from({ length: 45 }, (_, i) => `storyword${i + 1}`).join(' ');
      const prompt = ChatContextBuilder.formatContextAsPrompt(
        {
          sessionType: 'Marking',
          detectedSubject: 'ENGLISH_LANGUAGE',
          totalQuestionsMarked: 3,
          overallScore: { awarded: 35, total: 48, percentage: 73, scoreText: '35/48' },
          questionResults: [
            { number: '2', text: '(Received: 2 out of 2)', totalMarks: 2, earnedMarks: 2, hasScheme: false, parts: [] },
            { number: '3', text: 'Language analysis', totalMarks: 6, earnedMarks: 5, hasScheme: false, parts: [], studentWork: 'Clear quote analysis.' },
            { number: '5', text: 'Section B: Imaginative Writing', totalMarks: 40, earnedMarks: 28, hasScheme: false, parts: [], studentWork: storyWords },
          ],
          followUpHistory: [],
        } as any,
        '2'
      );

      expect(prompt).toContain('## Deep Focus: Question 2');
      expect(prompt).toContain('## Other Questions on This Paper');
      expect(prompt).toContain('### Question 5:');
      expect(prompt).toContain('Exact word count: 45 words');
    });
  });

  // =========================================================================
  // 12. Pearson Edexcel 31463H (sub-1798582773901-2ut7ta) Regression Suite
  // =========================================================================
  describe('12. Born-Digital Multi-Question Truncation, Nested Sub-Question Rollup, Chunk LoR Sub-Question Tag & Generic LoR Batch Guard', () => {
    it('Test 12A: compacts digital PDF boilerplate and preserves Q2 beyond 900 chars in mapDigitalPdfPages', async () => {
      const compactFn = (TextNormalizationUtilsModule as any).compactDigitalPdfPageText;
      expect(typeof compactFn).toBe('function');

      const rawBloatedPage1 = [
        '1 Give two advantages for an individual of using cash as a method of payment. (2)',
        ...Array.from({ length: 10 }, () => 'DO NOT WRITE IN THIS AREA'),
        ...Array.from({ length: 12 }, () => '.'.repeat(90)),
        '2 Give two features of a student current account. (2)',
        ...Array.from({ length: 8 }, () => '.'.repeat(80)),
      ].join('\n');
      const rawPage2 = '3 Explain one advantage of investing in Premium Bonds. (2)\nDO NOT WRITE IN THIS AREA\n' + '.'.repeat(60);

      const compacted = compactFn(rawBloatedPage1);
      expect(compacted).not.toMatch(/DO NOT WRITE IN THIS AREA/i);
      expect(compacted).toContain('2 Give two features of a student current account.');
      expect(compacted.length).toBeLessThan(400);

      let capturedUserPrompt = '';
      jest.spyOn(ModelProvider, 'callGeminiChat').mockImplementation(async (_sys, user) => {
        capturedUserPrompt = String(user || '');
        return {
          content: JSON.stringify({ p: [['1', '2'], ['3']] }),
          usageTokens: 100,
          inputTokens: 80,
          outputTokens: 20,
        } as any;
      });

      const maps = await ClassificationMapper.mapDigitalPdfPages({
        pageTexts: [
          { pageIndex: 0, text: rawBloatedPage1 },
          { pageIndex: 1, text: rawPage2 },
        ],
        geometryResults: [
          { is_cover_page: false, is_reference_insert: false, has_handwriting: true, has_printed_questions: true },
          { is_cover_page: false, is_reference_insert: false, has_handwriting: true, has_printed_questions: true },
        ],
      });

      expect(maps).not.toBeNull();
      expect(capturedUserPrompt).toContain('2 Give two features of a student current account.');
      expect(capturedUserPrompt).not.toMatch(/DO NOT WRITE IN THIS AREA/i);
    });

    it('Test 12B: DigitalPaperStructureService compacts bloated Edexcel pages into <= 2 chunks instead of shattering into 4+', async () => {
      const bloatedPages = Array.from({ length: 14 }, (_, idx) => ({
        pageIndex: idx,
        text: [
          `Question ${idx + 1}: Explain one advantage of source ${idx + 1}. (2)`,
          ...Array.from({ length: 20 }, () => 'DO NOT WRITE IN THIS AREA'),
          ...Array.from({ length: 30 }, () => '.'.repeat(100)),
          `Total for Question ${idx + 1} = 2 marks`,
        ].join('\n'),
      }));

      let callCount = 0;
      jest.spyOn(ModelProvider, 'callGeminiChat').mockImplementation(async (_sys, _user) => {
        callCount += 1;
        return {
          content: JSON.stringify({
            questions: [
              { questionNumber: String(callCount), text: `Explain one advantage ${callCount}.`, marks: 2, pageIndices: [callCount - 1], subQuestions: [] },
            ],
          }),
          usageTokens: 200,
          inputTokens: 150,
          outputTokens: 50,
        } as any;
      });

      const extracted = await DigitalPaperStructureService.extractStructuredDigitalPaper({
        pageTexts: bloatedPages,
        label: 'Pearson Edexcel 31463H January 2026',
        model: 'lite',
      });

      expect(extracted.length).toBeGreaterThan(0);
      expect(callCount).toBeLessThanOrEqual(2);
    });

    it('Test 12C: prevents nested parent+leaf double-counting (11a=5 + 11ai..11av=1 => 30m, not 35/40m) while preserving Roman siblings', () => {
      // 1. flattenBlankPageQuestionsResponse drops marks on intermediate container nodes when descendants carry marks
      const flattened = flattenBlankPageQuestionsResponse([
        {
          questionNumber: '11',
          text: 'Gabriella Garden Services.',
          marks: null,
          subQuestions: [
            {
              part: 'a',
              text: 'Complete the statement of financial position:',
              marks: 5,
              subQuestions: [
                { part: 'i', text: 'Vehicles NBV', marks: 1 },
                { part: 'ii', text: 'Current assets', marks: 1 },
                { part: 'iii', text: 'Net current assets', marks: 1 },
                { part: 'iv', text: 'Long-term borrowing', marks: 1 },
                { part: 'v', text: 'Retained profit', marks: 1 },
              ],
            },
            { part: 'b', text: 'Liquid capital ratio.', marks: 3 },
            { part: 'c', text: 'Trade payable days.', marks: 2 },
            { part: 'd', text: 'Analyse statement of financial position.', marks: 8 },
            { part: 'e', text: 'Evaluate crowdfunding vs venture capital.', marks: 12 },
          ],
        },
      ]);

      const entry11a = flattened.find((q) => q.questionNumber === '11a');
      expect(entry11a).toBeDefined();
      expect(entry11a?.marks).toBeUndefined();
      const flatMarkSum = flattened.reduce((acc, q) => acc + (q.marks || 0), 0);
      expect(flatMarkSum).toBe(30);

      // 2. pruneAncestorSubQuestionKeys prunes 11a when 11ai..11av exist, but keeps Roman siblings i, ii, iii
      const pruneFn = (QuestionBudgetResolverModule as any).pruneAncestorSubQuestionKeys;
      expect(typeof pruneFn).toBe('function');

      const q11Pruned = pruneFn('11', {
        '11a': 5,
        '11ai': 1,
        '11aii': 1,
        '11aiii': 1,
        '11aiv': 1,
        '11av': 1,
        '11b': 3,
        '11c': 2,
        '11d': 8,
        '11e': 12,
      });
      expect(q11Pruned['11a']).toBeUndefined();
      expect(Object.values(q11Pruned).reduce((a: number, b: any) => a + Number(b), 0)).toBe(30);

      const romanSiblingsPruned = pruneFn('11', {
        '11i': 1,
        '11ii': 1,
        '11iii': 1,
      });
      expect(romanSiblingsPruned).toEqual({
        '11i': 1,
        '11ii': 1,
        '11iii': 1,
      });

      // 3. buildStructureMapsFromQuestions sums Q11 to 30
      const maps = buildStructureMapsFromQuestions([
        { questionNumber: '11a', text: 'Container', marks: 5 },
        { questionNumber: '11ai', text: 'i', marks: 1 },
        { questionNumber: '11aii', text: 'ii', marks: 1 },
        { questionNumber: '11aiii', text: 'iii', marks: 1 },
        { questionNumber: '11aiv', text: 'iv', marks: 1 },
        { questionNumber: '11av', text: 'v', marks: 1 },
        { questionNumber: '11b', text: 'b', marks: 3 },
        { questionNumber: '11c', text: 'c', marks: 2 },
        { questionNumber: '11d', text: 'd', marks: 8 },
        { questionNumber: '11e', text: 'e', marks: 12 },
      ]);
      expect(maps.questionTotalsByBase['11']).toBe(30);
      expect(maps.extractedTotalMarks).toBe(30);

      // 4. resolveGenericGroupBudget & reconcileAndValidatePaperBudgets resolve Q11 to 30
      const groupBudget = resolveGenericGroupBudget({
        baseQuestionNumber: '11',
        groupItems: [
          { rawQNum: '11a', estimatedTextMarks: 5 },
          { rawQNum: '11ai', estimatedTextMarks: 1 },
          { rawQNum: '11aii', estimatedTextMarks: 1 },
          { rawQNum: '11aiii', estimatedTextMarks: 1 },
          { rawQNum: '11aiv', estimatedTextMarks: 1 },
          { rawQNum: '11av', estimatedTextMarks: 1 },
          { rawQNum: '11b', estimatedTextMarks: 3 },
          { rawQNum: '11c', estimatedTextMarks: 2 },
          { rawQNum: '11d', estimatedTextMarks: 8 },
          { rawQNum: '11e', estimatedTextMarks: 12 },
        ],
      });
      expect(groupBudget.totalMarks).toBe(30);
      expect(groupBudget.subQuestionMaxScores['11a']).toBeUndefined();

      const tasks: any[] = [
        {
          questionNumber: '11',
          sourcePages: [15],
          mathBlocks: [],
          markingScheme: {
            isGeneric: true,
            totalMarks: 35,
            subQuestionMaxScores: {
              '11a': 5,
              '11ai': 1,
              '11aii': 1,
              '11aiii': 1,
              '11aiv': 1,
              '11av': 1,
              '11b': 3,
              '11c': 2,
              '11d': 8,
              '11e': 12,
            },
          },
        },
      ];
      reconcileAndValidatePaperBudgets({ markingTasks: tasks, coverTotalMarks: 30 });
      expect(tasks[0].markingScheme.totalMarks).toBe(30);
      expect(tasks[0].markingScheme.subQuestionMaxScores['11a']).toBeUndefined();
    });

    it('Test 12D: preserves subQuestion "10d" on chunked holistic LoR results while still sanitizing standalone English Q4', () => {
      const sanitizeFn = (MarkingInstructionServiceModule as any).hasRealSubQuestionsForSanitizer;
      expect(typeof sanitizeFn).toBe('function');

      // Chunked LoR sub-question 10d MUST be considered as having real sub-questions
      expect(
        sanitizeFn({
          baseQNum: '10',
          subQuestionMaxScores: { '10d': 6 },
          subQuestionPageMap: { '10d': [13] },
          subQuestionMetadata: { hasSubQuestions: true, subQuestions: [{ part: '10d' }] },
        })
      ).toBe(true);

      // Standalone English Q4 (no real sub-questions) MUST return false so hallucinated "4.4" is cleared
      expect(
        sanitizeFn({
          baseQNum: '4',
          subQuestionMaxScores: { '4': 20 },
          subQuestionPageMap: { '4': [5] },
          subQuestionMetadata: { hasSubQuestions: false, subQuestions: [] },
        })
      ).toBe(false);

      // reassembleChunkedQuestionResults backfills empty subQuestion on a 1-sub-question chunk (10d) and preserves existing "10d"
      const parentTask: any = {
        questionNumber: '10',
        sourcePages: [11, 12, 13],
        questionText: 'Quality Threads Ltd.',
        markingScheme: { totalMarks: 16, isGeneric: true },
      };
      const merged = reassembleChunkedQuestionResults(
        [
          {
            questionNumber: '10',
            _parentQuestionNumber: '10',
            _chunkIndex: 0,
            _chunkCount: 2,
            _chunkSubQuestions: ['10a', '10b', '10c'],
            score: { awardedMarks: 4, totalMarks: 10, scoreText: '4/10' },
            annotations: [
              { subQuestion: '10a', action: 'tick', text: '+1', pageIndex: 11, line_id: 'p11_l1' },
            ],
          } as any,
          {
            questionNumber: '10',
            _parentQuestionNumber: '10',
            _chunkIndex: 1,
            _chunkCount: 2,
            _chunkSubQuestions: ['10d'],
            score: { awardedMarks: 2, totalMarks: 6, scoreText: '2/6' },
            rubricEvaluation: { scoringType: 'SINGLE_AO_LOR', awardedMarks: 2, maxMarks: 6, rubricStamp: '2/6 · L1' },
            annotations: [
              { subQuestion: '', action: 'circle', text: '[Flaw]', pageIndex: 13, line_id: 'p13_l1' },
              { subQuestion: '10d', action: 'partial', text: '2/6 · L1', pageIndex: 13, line_id: 'p13_l2' },
            ],
          } as any,
        ],
        new Map([['10', parentTask]])
      );

      expect(merged).toHaveLength(1);
      const q10 = merged[0] as any;
      const dAnnos = q10.annotations.filter((a: any) => a.pageIndex === 13);
      expect(dAnnos).toHaveLength(2);
      expect(dAnnos.every((a: any) => a.subQuestion === '10d')).toBe(true);
    });

    it('Test 12E: excludes Generic-Mode discursive Business/Humanities essays (>=6m) from POINT-BATCH while keeping short/Maths tasks', () => {
      const makeTask = (qn: string, subject: string, text: string, totalMarks: number, subScores: Record<string, number> = {}): any => ({
        questionNumber: qn,
        questionText: text,
        sourcePages: [0],
        imageData: 'base64data',
        images: ['base64data'],
        classificationStudentWork: 'Student answer prose.',
        subject,
        markingScheme: {
          isGeneric: true,
          subject,
          questionMarks: { marks: [] },
          totalMarks,
          subQuestionMaxScores: subScores,
        },
      });

      const bizQ6Evaluate = makeTask(
        '6',
        'Business Studies',
        'Evaluate which saving/investment option would be most suitable for Zayan. (12)',
        12
      );
      const bizQ5Discuss = makeTask(
        '5',
        'Business Studies',
        'Discuss the advantages and disadvantages for Sonia of using a store card. (6)',
        6
      );
      const bizQ1Short = makeTask(
        '1',
        'Business Studies',
        'Give two advantages for an individual of using cash. (2)',
        2
      );
      const mathsCalc6m = makeTask(
        '4',
        'Mathematics',
        'Calculate the total surface area of the prism. (6)',
        6
      );

      expect(MarkingExecutorModule.isEligiblePointBasedBatchTask(bizQ6Evaluate)).toBe(false);
      expect(MarkingExecutorModule.isEligiblePointBasedBatchTask(bizQ5Discuss)).toBe(false);
      expect(MarkingExecutorModule.isEligiblePointBasedBatchTask(bizQ1Short)).toBe(true);
      expect(MarkingExecutorModule.isEligiblePointBasedBatchTask(mathsCalc6m)).toBe(true);
    });

    it('Test 12F: isolates orphan table/stimulus lines (p16) to owner chunk so blank Q11d gets empty work and only page [19]', () => {
      const q11Task: any = {
        questionNumber: '11',
        questionText: 'Gabriella Garden Services',
        sourcePages: [15, 16, 17, 18, 19, 22],
        images: ['img_15', 'img_16', 'img_17', 'img_18', 'img_19', 'img_22'],
        imageData: 'img_15',
        mathBlocks: [],
        aiSegmentationResults: [
          { pageIndex: 16, content: '(i) 48,600' },
          { pageIndex: 22, content: 'Venture capital gives funding certainty.' },
        ],
        subQuestionMetadata: {
          hasSubQuestions: true,
          subQuestions: [
            { part: '11ai', text: 'Vehicles NBV (1)' },
            { part: '11aii', text: 'Current assets (1)' },
            { part: '11aiii', text: 'Net current assets (1)' },
            { part: '11aiv', text: 'Long-term borrowing (1)' },
            { part: '11av', text: 'Retained profit (1)' },
            { part: '11b', text: 'Liquid capital ratio (3)' },
            { part: '11c', text: 'Trade payable days (2)' },
            { part: '11d', text: 'Analyse how a statement of financial position may be used (8)' },
            { part: '11e', text: 'Evaluate crowdfunding vs venture capital (12)' },
          ],
        },
        subQuestionPageMap: {
          '11ai': [15],
          '11aii': [15],
          '11aiii': [15],
          '11aiv': [15],
          '11av': [15],
          '11b': [17],
          '11c': [18],
          '11d': [19],
          '11e': [22],
        },
        classificationStudentWork: [
          '[ID: p16_q11_line_1] (i) 48,600',
          '[ID: p16_q11_line_2] (ii) 700',
          '[ID: p16_q11_line_3] (iii) 8,800',
          '[ID: p16_q11_line_4] (iv) 14,800',
          '[ID: p16_q11_line_5] (v) 3,500',
          '',
          '[SUB-QUESTION 11e]',
          '[ID: p22_q11_line_6] Venture capital gives funding certainty.',
        ].join('\n'),
        markingScheme: {
          isGeneric: true,
          totalMarks: 30,
          subQuestionMaxScores: {
            '11ai': 1,
            '11aii': 1,
            '11aiii': 1,
            '11aiv': 1,
            '11av': 1,
            '11b': 3,
            '11c': 2,
            '11d': 8,
            '11e': 12,
          },
          subQuestionTexts: {
            '11d': 'Analyse how a statement of financial position may be used (8)',
            '11e': 'Evaluate crowdfunding vs venture capital (12)',
          },
        },
      };

      const chunks = planMarkingChunksForTask(q11Task);
      expect(chunks).toHaveLength(3);

      const chunk1 = chunks[0]; // 11ai..11c
      const chunk2 = chunks[1]; // 11d (blank)
      const chunk3 = chunks[2]; // 11e

      // Chunk 1 keeps orphan p16 lines and includes page 16
      expect(chunk1.classificationStudentWork).toContain('p16_q11_line_1');
      expect(chunk1.sourcePages).toContain(16);

      // Chunk 2 (blank 11d) gets empty student work, only page [19], and empty aiSegmentationResults
      expect(chunk2.classificationStudentWork).toBe('');
      expect(chunk2.sourcePages).toEqual([19]);
      expect(chunk2.aiSegmentationResults).toEqual([]);

      // Chunk 3 (11e) gets only [SUB-QUESTION 11e], never leaks 48,600, and only page [22]
      expect(chunk3.classificationStudentWork).toContain('[SUB-QUESTION 11e]');
      expect(chunk3.classificationStudentWork).toContain('p22_q11_line_6');
      expect(chunk3.classificationStudentWork).not.toContain('48,600');
      expect(chunk3.sourcePages).toEqual([22]);

      // !hasSubHeaders branch: when student work only has p15 line IDs (no [SUB-QUESTION] headers),
      // blank chunk 2 ([19]) must get '' rather than falling back to raw
      const noHeaderTask: any = {
        ...q11Task,
        classificationStudentWork: '[ID: p15_q11_line_1] answer only on page 15',
      };
      const noHeaderChunks = planMarkingChunksForTask(noHeaderTask);
      expect(noHeaderChunks).toHaveLength(3);
      expect(noHeaderChunks[0].classificationStudentWork).toContain('p15_q11_line_1');
      expect(noHeaderChunks[1].classificationStudentWork).toBe('');
      expect(noHeaderChunks[1].sourcePages).toEqual([19]);
      expect(noHeaderChunks[2].classificationStudentWork).toBe('');
      expect(noHeaderChunks[2].sourcePages).toEqual([22]);
    });
  });

  // =========================================================================
  // 13. Worldwide Pipeline Redesign (Multi-Doc, Partial MS, Surgical Remark,
  //     Visual MCQ, Optional-Choice Math, Mixed LoR, Economics Pack)
  // =========================================================================
  describe('13. Worldwide Pipeline Redesign (sub-1798599724720-v3hjea Root Causes)', () => {
    it('Test 13A: merges uncoded continuation student PDF into primary coded PDF & drops redundant partial MS screenshots when full MS PDF is present; still rejects conflicting multi-paper codes', () => {
      const makePage = (pageIndex: number, fileName: string, sourceIndex: number) => ({
        pageIndex,
        originalPageIndex: pageIndex,
        originalFileName: fileName,
        imageData: `data:image/jpeg;base64,page${pageIndex}`,
        width: 1000,
        height: 1400,
        _sourceIndex: sourceIndex,
        _fileIndex: sourceIndex,
        _isFromPdf: true,
      });

      const qpPages = [
        makePage(0, 'October 2024 (IAL) QP.pdf', 0),
        makePage(1, 'October 2024 (IAL) QP.pdf', 0),
      ];
      const contPages = [
        makePage(2, 'Untitled document-6.pdf', 1),
        makePage(3, 'Untitled document-6.pdf', 1),
      ];
      const allPages = [...qpPages, ...contPages];
      const geo: any[] = [
        { pageIndex: 0, is_cover_page: true, has_handwriting: false, has_printed_questions: false, paper_code_hint: 'WEC13/01', detected_subject: 'Economics', exam_series: 'October 2024' },
        { pageIndex: 1, is_cover_page: false, has_handwriting: true, has_printed_questions: true, paper_code_hint: 'WEC13/01', detected_subject: 'Economics', exam_series: 'October 2024' },
        { pageIndex: 2, is_cover_page: false, has_handwriting: true, has_printed_questions: true, detected_subject: 'Business Studies' },
        { pageIndex: 3, is_cover_page: false, has_handwriting: true, has_printed_questions: false, detected_subject: 'Business Studies' },
      ];
      const fullMsFile: any = {
        originalname: 'October 2024 (IAL) MS.pdf',
        mimetype: 'application/pdf',
        buffer: Buffer.from('%PDF-1.4 WEC13/01 Mark Scheme'),
        _pdfHeaderText: 'Pearson Edexcel International Advanced Level Economics WEC13/01 October 2024 Mark Scheme',
      };
      const files: any[] = [
        { originalname: 'October 2024 (IAL) QP.pdf', mimetype: 'application/pdf', buffer: Buffer.from('%PDF-1.4 qp') },
        { originalname: 'Untitled document-6.pdf', mimetype: 'application/pdf', buffer: Buffer.from('%PDF-1.4 cont') },
        fullMsFile,
      ];

      const buckets = PaperSplitterService.splitIntoPaperBuckets({
        standardizedPages: allPages as any,
        lightweightPages: allPages as any,
        geometryResults: geo,
        interceptedSchemeImages: [{ imageData: 'data:image/jpeg;base64,partialms', originalFileName: 'Untitled document-6.pdf', sourceIndex: 1 }] as any,
        deferredSchemePdfFiles: [fullMsFile],
        files,
      });

      expect(buckets).toHaveLength(1);
      expect(buckets[0].standardizedPages).toHaveLength(4);
      expect(buckets[0].deferredSchemePdfFiles).toHaveLength(1);
      // Full MS PDF takes precedence over redundant partial MS screenshot from the continuation PDF
      expect(buckets[0].interceptedSchemeImages).toHaveLength(0);

      // Negative guard: 2 genuinely conflicting explicit paper codes + 1 uncoded MS MUST still throw
      const conflictGeo: any[] = [
        { pageIndex: 0, is_cover_page: true, has_handwriting: true, has_printed_questions: true, paper_code_hint: 'WEC13/01', detected_subject: 'Economics', exam_series: 'October 2024' },
        { pageIndex: 1, is_cover_page: true, has_handwriting: true, has_printed_questions: true, paper_code_hint: 'WEC14/01', detected_subject: 'Economics', exam_series: 'October 2024' },
      ];
      const uncodedMsFile: any = {
        originalname: 'markscheme.pdf',
        mimetype: 'application/pdf',
        buffer: Buffer.from('%PDF-1.4 ms'),
      };
      expect(() =>
        PaperSplitterService.splitIntoPaperBuckets({
          standardizedPages: [makePage(0, 'p1.pdf', 0), makePage(1, 'p2.pdf', 1)] as any,
          lightweightPages: [makePage(0, 'p1.pdf', 0), makePage(1, 'p2.pdf', 1)] as any,
          geometryResults: conflictGeo,
          interceptedSchemeImages: [],
          deferredSchemePdfFiles: [uncodedMsFile],
          files: [
            { originalname: 'p1.pdf', mimetype: 'application/pdf', buffer: Buffer.from('%PDF-1.4 1') },
            { originalname: 'p2.pdf', mimetype: 'application/pdf', buffer: Buffer.from('%PDF-1.4 2') },
            uncodedMsFile,
          ],
        })
      ).toThrow(/mark scheme/i);
    });

    it('Test 13B: strictly binds single numbered MS question (Q9) to Q9 only, keeps unnumbered holistic rubric paper-wide, and protects smo=true from re-clamping', async () => {
      const individualQuestions: any[] = [
        { questionNumber: '1', text: 'A pineapple producer... (Total for Question 1 = 1 mark)', marks: 1, pageIndex: 0 },
        { questionNumber: '2', text: 'In 2023 Cineworld... (Total for Question 2 = 1 mark)', marks: 1, pageIndex: 0 },
        { questionNumber: '7', text: 'With reference to Extract A... (Total for Question 7 = 34 marks)', marks: 34, pageIndex: 4 },
        { questionNumber: '9', text: 'Evaluate the economic benefits of government intervention... (Total for Question 9 = 20 marks)', marks: 20, pageIndex: 15 },
      ];

      const partialNumberedMs = {
        examDetails: { board: 'Pearson Edexcel', qualification: 'IAL', subject: 'Economics', paperCode: 'WEC13/01' },
        questions: {
          '9': {
            questionNumber: '9',
            paradigm: 'LEVEL_OF_RESPONSE',
            totalMarks: 20,
            levels: [
              { level: 1, markRange: '1-3', descriptor: 'Basic knowledge' },
              { level: 4, markRange: '10-12', descriptor: 'Accurate analysis' },
            ],
          },
        },
        subQuestionMaxScores: { '9': 20 },
      };

      const res = await MarkingSchemeOrchestrationService.orchestrateMarkingSchemeLookup(
        individualQuestions,
        { questions: individualQuestions } as any,
        null,
        partialNumberedMs,
        true,
        { key: 'UNIVERSAL_BYOMS', displayName: 'Economics', paradigm: 'POINT_BASED', ocrStrategy: 'VISION_VERBATIM', assessmentObjectives: ['AO1'], radarAxes: [], overflowBoilerplatePatterns: [] }
      );

      const findScheme = (map: Map<string, any>, qNum: string) =>
        Array.from(map.values()).find((v) => String(v?.questionNumber) === qNum);

      expect(findScheme(res.markingSchemesMap, '9')).toBeDefined();
      expect(findScheme(res.markingSchemesMap, '9')?.isGeneric).toBe(false);
      expect(findScheme(res.markingSchemesMap, '9')?.totalMarks).toBe(20);
      expect(findScheme(res.markingSchemesMap, '1')?.isGeneric).toBe(true);
      expect(findScheme(res.markingSchemesMap, '1')?.totalMarks).toBe(1);
      expect(findScheme(res.markingSchemesMap, '2')?.isGeneric).toBe(true);
      expect(findScheme(res.markingSchemesMap, '2')?.totalMarks).toBe(1);
      expect(findScheme(res.markingSchemesMap, '7')?.isGeneric).toBe(true);
      expect(findScheme(res.markingSchemesMap, '7')?.totalMarks).toBe(34);

      // Unnumbered holistic rubric (isHolisticRubric: true, non-numeric key) MUST still broadcast
      const holisticRubric = {
        isHolisticRubric: true,
        examDetails: { board: 'IB', qualification: 'DP', subject: 'History' },
        questions: {
          essay: {
            paradigm: 'LEVEL_OF_RESPONSE',
            totalMarks: 15,
            levels: [{ level: 3, markRange: '11-15', descriptor: 'Balanced analysis' }],
          },
        },
        subQuestionMaxScores: { essay: 15 },
      };
      const holisticRes = await MarkingSchemeOrchestrationService.orchestrateMarkingSchemeLookup(
        [
          { questionNumber: '1', text: 'Discuss causes of WWI.', marks: 15, sourceImageIndex: 0 },
          { questionNumber: '2', text: 'Evaluate Versailles.', marks: 15, sourceImageIndex: 2 },
        ],
        { questions: [] } as any,
        null,
        holisticRubric,
        true
      );
      expect(findScheme(holisticRes.markingSchemesMap, '1')?.isGeneric).toBe(false);
      expect(findScheme(holisticRes.markingSchemesMap, '2')?.isGeneric).toBe(false);

      // smo=true preserves raw AI total (1/1) even when parser initially saw a mismatched 20-mark scheme
      const rawWire = MarkingResultParser.normalizeWireResponse({
        qn: '1',
        mode: 'ADDITIVE',
        smo: true,
        s: [1, 1],
        an: [{ a: 'tick', t: '+1', q: '1', r: 'Correct B' }],
        fb: 'Correct.',
      });
      const parsed = MarkingResultParser.postProcessMarkingResponse(
        rawWire,
        { isGeneric: false, totalMarks: 20, marks: [], questionNumber: '1' } as any,
        {},
        '1'
      );
      expect((parsed as any)._rawAiStatedTotalMarks).toBe(1);
      const smoDecision = MarkingExecutorModule.resolveSchemeMismatchOverride({
        isLockedUserUploadedScheme: true,
        rawSmo: true,
        printedMarksTotal: 1,
        parsedTotalMarks: (parsed as any)._rawAiStatedTotalMarks,
        schemeTotalMarks: 20,
      });
      expect(smoDecision.isSchemeMismatchOverride).toBe(true);
      expect(smoDecision.hasVerifiedPrintedMismatch).toBe(true);
    });

    it('Test 13C: surgical PATCH_QUESTION remark preserves all other questions in multi-question sessions', () => {
      const planFn = (RemarkPipelineServiceModule as any).planRemarkTargetAction;
      const mergeFn = (RemarkPipelineServiceModule as any).mergePatchedQuestionResults;
      expect(typeof planFn).toBe('function');
      expect(typeof mergeFn).toBe('function');

      const multiQs = [
        { questionNumber: '1' },
        { questionNumber: '2' },
        { questionNumber: '4' },
        { questionNumber: '5' },
        { questionNumber: '6' },
        { questionNumber: '7' },
        { questionNumber: '8' },
        { questionNumber: '9' },
      ];
      expect(planFn({ targetQNum: null, existingQuestions: multiQs })).toBe('FULL_PAPER_REMARK');
      expect(planFn({ targetQNum: '6', existingQuestions: multiQs })).toBe('PATCH_QUESTION');
      expect(planFn({ targetQNum: '6', existingQuestions: [{ questionNumber: '1' }], paperTitle: 'WEC13/01' })).toBe('RELABEL_SINGLE_QUESTION');

      const existingResults = [
        { questionNumber: '1', score: { awardedMarks: 1, totalMarks: 1, scoreText: '1/1' } },
        { questionNumber: '6', score: { awardedMarks: 0, totalMarks: 20, scoreText: '0/20' } },
        { questionNumber: '9', score: { awardedMarks: 17, totalMarks: 20, scoreText: '17/20' } },
      ];
      const patchedResults = [
        { questionNumber: '6', score: { awardedMarks: 0, totalMarks: 1, scoreText: '0/1' } },
      ];
      const merged = mergeFn(existingResults, patchedResults);
      expect(merged).toHaveLength(3);
      expect(merged.map((q: any) => q.questionNumber)).toEqual(['1', '6', '9']);
      expect(merged[0].score.scoreText).toBe('1/1');
      expect(merged[1].score.scoreText).toBe('0/1');
      expect(merged[2].score.scoreText).toBe('17/20');
    });

    it('Test 13D: never text-short-circuits visual MCQs or targeted user remarks, and blocks cross-scope SUBQ-RECOVERY onto 1m MCQs', () => {
      const bypassFn = (MarkingExecutorModule as any).shouldBypassUnattemptedShortCircuitForVisualTask;
      expect(typeof bypassFn).toBe('function');

      expect(
        bypassFn({
          questionNumber: '6',
          questionText: 'Which one of the following diagrams would illustrate Apple total revenue curve? (1)',
          markingScheme: { totalMarks: 1, isGeneric: true },
          isTargetedUserRemark: false,
        })
      ).toBe(true);

      expect(
        bypassFn({
          questionNumber: '11d',
          questionText: 'Analyse how a statement of financial position may be used. (8)',
          markingScheme: { totalMarks: 8, isGeneric: true },
          isTargetedUserRemark: false,
        })
      ).toBe(false);

      expect(
        bypassFn({
          questionNumber: '6',
          questionText: 'Explain one factor. (4)',
          markingScheme: { totalMarks: 4, isGeneric: true },
          isTargetedUserRemark: true,
        })
      ).toBe(true);

      // SUBQ-RECOVERY must NEVER graft 14m "1e" onto a 1-mark MCQ Q1
      const tasks: any[] = [
        {
          questionNumber: '1',
          questionText: 'A pineapple producer in Costa Rica... (Total for Question 1 = 1 mark)',
          sourcePages: [1, 11],
          mathBlocks: [{ pageIndex: 11, text: '(e) With reference to the information provided and your own knowledge, discuss the likely barriers' }],
          markingScheme: { isGeneric: true, totalMarks: 1, subQuestionMaxScores: {} },
          subQuestionPageMap: { '1': [1] },
          classificationStudentWork: '',
        },
        {
          questionNumber: 'S4-1',
          questionText: '(e) Discuss barriers to entry. (14)',
          sourcePages: [11],
          mathBlocks: [{ pageIndex: 11, text: '(e) Discuss barriers to entry.' }],
          markingScheme: { isGeneric: true, totalMarks: 14, subQuestionMaxScores: {} },
          subQuestionPageMap: { 'S4-1e': [11] },
          classificationStudentWork: 'Some work',
        },
      ];
      reconcileAndValidatePaperBudgets({
        markingTasks: tasks,
        coverTotalMarks: 80,
        digitalPaperStructure: {
          source: 'llm_lite',
          questions: [
            { questionNumber: '1', text: 'A pineapple producer...', marks: 1 },
            { questionNumber: '1e', text: 'With reference to the information provided and your own knowledge, discuss the likely barriers', marks: 14 },
          ],
          subQuestionMaxScoresByBase: { '1': { '1e': 14 } },
          questionTotalsByBase: { '1': 15 },
          extractedTotalMarks: 15,
          expectedTotalMarks: 80,
          checksumMatched: false,
        },
      });
      expect(tasks[0].markingScheme.totalMarks).toBe(1);
      expect(tasks[0].markingScheme.subQuestionMaxScores['1e']).toBeUndefined();
      expect(tasks[1].markingScheme.subQuestionMaxScores['1e']).toBeUndefined();
    });

    it('Test 13E: validates exact optionalGroups arithmetic (choose 2 of [8,9,10]), blocks poisoned DB QPs, and preserves mixed-mode composite LoR sub-parts (7e)', () => {
      const validWec13 = [
        { questionNumber: '1', text: 'Q1 stem', marks: 1 },
        { questionNumber: '2', text: 'Q2 stem', marks: 1 },
        { questionNumber: '3', text: 'Q3 stem', marks: 1 },
        { questionNumber: '4', text: 'Q4 stem', marks: 1 },
        { questionNumber: '5', text: 'Q5 stem', marks: 1 },
        { questionNumber: '6', text: 'Q6 stem', marks: 1 },
        { questionNumber: '7a', text: 'Calculate change in total costs', marks: 2 },
        { questionNumber: '7b', text: 'Explain dynamic efficiency', marks: 4 },
        { questionNumber: '7c', text: 'Analyse external economies of scale', marks: 6 },
        { questionNumber: '7d', text: 'Examine impact of fixed costs', marks: 8 },
        { questionNumber: '7e', text: 'Discuss barriers to entry', marks: 14 },
        { questionNumber: '8', text: 'Evaluate the benefits of organic growth to Lidl.', marks: 20 },
        { questionNumber: '9', text: 'Evaluate the economic benefits of government intervention in labour markets.', marks: 20 },
        { questionNumber: '10', text: 'Evaluate the benefits of collusion in a market of your choice.', marks: 20 },
      ];

      const validReport = (CatalogCompletenessValidator as any).assessStandaloneQuestionPaperCompleteness({
        extractedQuestions: validWec13,
        paperStatedTotal: 80,
        subject: 'Economics',
        paperCode: 'WEC13/01',
        optionalGroups: [{ questions: ['8', '9', '10'], choose: 2 }],
      });
      expect(validReport.isComplete).toBe(true);

      // Poisoned extraction with boilerplate choice-box stems MUST be rejected
      const poisonedWec13 = validWec13.map((q) =>
        ['8', '9', '10'].includes(q.questionNumber)
          ? { ...q, text: 'Write the answer to your SECOND chosen question here. Indicate which question you are answering.' }
          : q
      );
      const poisonedReport = (CatalogCompletenessValidator as any).assessStandaloneQuestionPaperCompleteness({
        extractedQuestions: poisonedWec13,
        paperStatedTotal: 80,
        subject: 'Economics',
        paperCode: 'WEC13/01',
        optionalGroups: [{ questions: ['8', '9', '10'], choose: 2 }],
      });
      expect(poisonedReport.isComplete).toBe(false);

      // DB validity guard rejects poisoned legacy Firestore QP docs
      const isDbValidFn = (DigitalPaperStructureService as any).isDbPaperStructureValid;
      expect(typeof isDbValidFn).toBe('function');
      expect(
        isDbValidFn({
          questions: [
            { question_number: '4', question_text: '' },
            { question_number: '8', question_text: 'Write the answer to your SECOND chosen question here.' },
          ],
        })
      ).toBe(false);
      expect(
        isDbValidFn({
          questions: [
            { question_number: '1', question_text: 'A pineapple producer in Costa Rica...', marks: 1 },
            { question_number: '2', question_text: 'In 2023 Cineworld sold tickets...', marks: 1 },
            { question_number: '8', question_text: 'Evaluate the benefits of organic growth to Lidl.', marks: 20 },
          ],
        })
      ).toBe(true);

      // Mixed-mode composite Q7: additive 7a-7d (2+3+5+6=16) + qualitative LoR 7e (no subRubrics, raw s=[25,34])
      const mixedWire = MarkingResultParser.normalizeWireResponse({
        qn: '7',
        mode: 'ADDITIVE',
        s: [25, 34],
        an: [
          { a: 'tick', t: '+1', q: '7a', r: '2021/2022 costs' },
          { a: 'tick', t: '+1', q: '7a', r: 'Change 3756m' },
          { a: 'tick', t: '+1', q: '7b', r: 'Innovation' },
          { a: 'tick', t: '+1', q: '7b', r: 'Supernormal profit' },
          { a: 'tick', t: '+1', q: '7b', r: 'R&D context' },
          { a: 'tick', t: '+1', q: '7c', r: 'Transport' },
          { a: 'tick', t: '+1', q: '7c', r: '35bn context' },
          { a: 'tick', t: '+1', q: '7c', r: 'Distribution' },
          { a: 'tick', t: '+1', q: '7c', r: 'Skilled labour' },
          { a: 'tick', t: '+1', q: '7c', r: '30k workers' },
          { a: 'tick', t: '+1', q: '7d', r: 'AC shifts up' },
          { a: 'tick', t: '+1', q: '7d', r: 'Profit falls' },
          { a: 'tick', t: '+1', q: '7d', r: 'Fixed cost rise' },
          { a: 'tick', t: '+1', q: '7d', r: 'Dynamic efficiency' },
          { a: 'tick', t: '+1', q: '7d', r: 'Eval price rise' },
          { a: 'tick', t: '+1', q: '7d', r: 'Margin protected' },
          { a: 'tick', t: 'L3 Argument', q: '7e', r: 'Regulatory barriers' },
          { a: 'tick', t: 'L3 Evidence', q: '7e', r: 'Roche $14.8bn' },
          { a: 'tick', t: 'L2 Eval', q: '7e', r: 'Collaboration' },
        ],
      });
      const mixedOut = MarkingResultParser.postProcessMarkingResponse(
        mixedWire,
        {
          isGeneric: true,
          totalMarks: 34,
          marks: [],
          subQuestionMaxScores: { '7a': 2, '7b': 4, '7c': 6, '7d': 8, '7e': 14 },
        } as any,
        {},
        '7'
      );
      expect(mixedOut.studentScore.awardedMarks).toBe(25);
      expect(mixedOut.studentScore.totalMarks).toBe(34);
      expect(mixedOut.subQuestionRubrics?.['7e']?.awardedMarks).toBe(9);
      expect(mixedOut.subQuestionRubrics?.['7e']?.maxMarks).toBe(14);
    });

    it('Test 13F: attaches curriculum-adaptive Economics Calibration Pack without "rubric" user copy', () => {
      const resolvePack = (SubjectProfilesModule as any).resolveSubjectCalibrationPack;
      expect(typeof resolvePack).toBe('function');

      const econPack = resolvePack('Economics', 'IAL', 'Pearson Edexcel');
      expect(econPack).not.toBeNull();
      expect(econPack.subjectKey).toBe('ECONOMICS');
      expect(econPack.radarAxes).toContain('Diagrams & Quantitative Skills');
      expect(econPack.promptAddendum).toMatch(/monopsony/i);
      expect(econPack.promptAddendum).toMatch(/payoff|game[- ]theory/i);
      expect(econPack.promptAddendum).toMatch(/AP|IB|point-based/i);
      expect(econPack.promptAddendum).not.toMatch(/\brubric\b/i);

      const sysPrompt = UNIVERSAL_BYOMS_MARKING_SYSTEM_PROMPT('Economics', {
        examBoard: 'Pearson Edexcel',
        qualification: 'IAL',
        subjectFamily: 'HUMANITIES_ESSAY',
      });
      expect(sysPrompt).toContain(econPack.promptAddendum);

      // Non-Economics subject must not receive Economics addendum
      expect(resolvePack('Biology', 'GCSE', 'AQA')).toBeNull();
    });

    it('Test 13G: computes fullExamPapers totalMarks consistently from questions array (including nested sub-questions)', () => {
      const computeFn = (AdminRoutesModule as any).computeFullExamPaperTotalMarks;
      expect(typeof computeFn).toBe('function');

      const wec11MissingQ1 = [
        { question_number: '2', marks: 1, sub_questions: [] },
        { question_number: '3', marks: 1, sub_questions: [] },
        { question_number: '4', marks: 1, sub_questions: [] },
        { question_number: '5', marks: 1, sub_questions: [] },
        { question_number: '6', marks: 1, sub_questions: [] },
        { question_number: '7', marks: 4, sub_questions: [] },
        { question_number: '8', marks: 4, sub_questions: [] },
        { question_number: '9', marks: 4, sub_questions: [] },
        { question_number: '10', marks: 4, sub_questions: [] },
        { question_number: '11', marks: 4, sub_questions: [] },
        {
          question_number: '12',
          marks: 34,
          sub_questions: [
            { question_part: 'a', marks: 2 },
            { question_part: 'b', marks: 4 },
            { question_part: 'c', marks: 6 },
            { question_part: 'd', marks: 8 },
            { question_part: 'e', marks: 14 },
          ],
        },
        { question_number: '13', marks: 20, sub_questions: [] },
        { question_number: '14', marks: 20, sub_questions: [] },
      ];
      expect(computeFn(wec11MissingQ1)).toBe(99);

      const wec11Complete = [{ question_number: '1', marks: 1, sub_questions: [] }, ...wec11MissingQ1];
      expect(computeFn(wec11Complete)).toBe(100);

      // Uses Math.max(parentMark, subSum) when parent mark is stale/smaller
      expect(
        computeFn([
          {
            question_number: '1',
            marks: 5,
            sub_questions: [
              { question_part: 'a', marks: 3 },
              { question_part: 'b', marks: 4 },
            ],
          },
        ])
      ).toBe(7);
      expect(computeFn([])).toBe(0);

      // buildAdminCollectionPatchPayload: strips client-only keys, syncs flat totals, and preserves nested data wrappers
      const buildPatch = (AdminRoutesModule as any).buildAdminCollectionPatchPayload;
      expect(typeof buildPatch).toBe('function');

      const flatPatch = buildPatch(
        'fullExamPapers',
        {
          id: 'wrong_id',
          _isNormalized: true,
          isFullyLoaded: true,
          isLoadingDetails: false,
          metadata: { exam_code: 'WEC11/01', total_marks: 99, total_questions: 13 },
          questions: wec11Complete,
        },
        {}
      );
      expect(flatPatch.id).toBeUndefined();
      expect(flatPatch._isNormalized).toBeUndefined();
      expect(flatPatch.isFullyLoaded).toBeUndefined();
      expect(flatPatch.isLoadingDetails).toBeUndefined();
      expect(flatPatch.totalMarks).toBe(100);
      expect(flatPatch.totalQuestions).toBe(14);
      expect(flatPatch.metadata.total_marks).toBe(100);
      expect(flatPatch.metadata.total_questions).toBe(14);

      const nestedPatch = buildPatch(
        'fullExamPapers',
        {
          _isNormalized: true,
          metadata: { exam_code: 'WEC11/01', total_marks: 99, total_questions: 13 },
          questions: wec11Complete,
        },
        {
          data: {
            metadata: { exam_code: 'WEC11/01', total_marks: 99, total_questions: 13 },
            questions: wec11MissingQ1,
          },
        }
      );
      expect(nestedPatch.totalMarks).toBe(100);
      expect(nestedPatch.totalQuestions).toBe(14);
      expect(nestedPatch.data.questions).toHaveLength(14);
      expect(nestedPatch.data.totalMarks).toBe(100);
      expect(nestedPatch.data.totalQuestions).toBe(14);
      expect(nestedPatch.data.metadata.total_marks).toBe(100);
    });

    it('Test 13H: fixes sub-1798628106840-w410v8 root causes (single-bucket reorder sync, nested MCQ bypass, prefix-safe unattempted labels, blank-page remark guard, and pipelineCache sibling recovery)', () => {
      // 1. Visual MCQ bypass must inspect nested questionMarks.answer / questionMarks.marks even with empty questionText
      expect(
        MarkingExecutorModule.shouldBypassUnattemptedShortCircuitForVisualTask({
          questionNumber: '6',
          questionText: '',
          markingScheme: {
            totalMarks: 1,
            isGeneric: false,
            questionMarks: {
              answer: 'D',
              marks: [{ mark: '1 mark', answer: 'The only correct answer is **D**' }],
            },
          },
          isTargetedUserRemark: false,
        })
      ).toBe(true);

      // 2. buildUnattemptedQuestionResult must never treat Q10 (20m) as a sub-question of Q1 (1m)
      const q1Unattempted = MarkingExecutorModule.buildUnattemptedQuestionResult(
        {
          questionNumber: '1',
          questionText: '',
          sourcePages: [1],
          mathBlocks: [],
          markingScheme: {
            isGeneric: false,
            totalMarks: 1,
            subQuestionMaxScores: { '1': 1, '10': 20 },
          },
          subQuestionPageMap: { '1': [1] },
          classificationStudentWork: '',
        } as any,
        {},
        1
      );
      expect(q1Unattempted.annotations.map((a: any) => a.subQuestion)).toEqual(['1']);

      // 3. Single-bucket sync must ALWAYS adopt reordered standardizedPages and filtered interceptedSchemeImages even when page count matches
      const syncFn = (SubjectGateAndSplittingRunnerModule as any).syncSinglePaperBucketState;
      expect(typeof syncFn).toBe('function');
      const synced = syncFn({
        standardizedPages: [{ pageIndex: 0, originalFileName: 'cont.pdf' }, { pageIndex: 1, originalFileName: 'qp.pdf' }],
        lightweightPages: [{ pageIndex: 0 }, { pageIndex: 1 }],
        geometryResults: [{ is_cover_page: false }, { is_cover_page: true }],
        interceptedSchemeImages: ['ms-1', 'ms-2', 'ms-3'],
        paperBuckets: [
          {
            standardizedPages: [{ pageIndex: 0, originalFileName: 'qp.pdf' }, { pageIndex: 1, originalFileName: 'cont.pdf' }],
            lightweightPages: [{ pageIndex: 0, tag: 'qp' }, { pageIndex: 1, tag: 'cont' }],
            geometryResults: [{ is_cover_page: true }, { is_cover_page: false }],
            interceptedSchemeImages: [],
          },
        ],
      });
      expect(synced.standardizedPages[0].originalFileName).toBe('qp.pdf');
      expect(synced.interceptedSchemeImages).toEqual([]);

      // 4. Remark blank-page guard must re-target Q6 away from "BLANK PAGE" to page index 3 containing Q6
      const repairFn = (RemarkPipelineServiceModule as any).resolveRemarkTaskPagesForTargetQuestion;
      expect(typeof repairFn).toBe('function');
      const remarkTask: any = {
        questionNumber: '6',
        sourcePages: [4],
        pageIndex: 4,
        images: ['blank-img'],
        imageData: 'blank-img',
        mathBlocks: [{ text: 'BLANK PAGE' }],
        subQuestionPageMap: { '6': [4] },
      };
      const repaired = repairFn({
        task: remarkTask,
        targetQNum: '6',
        allPagesOcrData: [
          { pageIndex: 0, ocrData: { text: 'Cover WEC13/01', mathBlocks: [] } },
          { pageIndex: 1, ocrData: { text: 'Question 1 ... Total for Question 1 = 1 mark', mathBlocks: [] } },
          { pageIndex: 2, ocrData: { text: 'Question 4 ... Total for Question 4 = 1 mark', mathBlocks: [] } },
          { pageIndex: 3, ocrData: { text: '6 In October 2023 Apple... (Total for Question 6 = 1 mark)', mathBlocks: [{ text: 'Q6 block' }] } },
          { pageIndex: 4, ocrData: { text: 'BLANK PAGE\nSECTION B STARTS ON THE NEXT PAGE', mathBlocks: [] } },
        ],
        standardizedPages: [
          { pageIndex: 0, imageData: 'p0' },
          { pageIndex: 1, imageData: 'p1' },
          { pageIndex: 2, imageData: 'p2' },
          { pageIndex: 3, imageData: 'p3-q6' },
          { pageIndex: 4, imageData: 'p4-blank' },
        ],
      });
      expect(repaired).toBe(true);
      expect(remarkTask.sourcePages).toEqual([3]);
      expect(remarkTask.pageIndex).toBe(3);
      expect(remarkTask.images).toEqual(['p3-q6']);

      // 5. Remark patch must recover prior sibling results from cacheData.allQuestionResults when assistant message lacks questionResponses
      const extractPriorFn = (RemarkPipelineServiceModule as any).extractPriorResultsForRemarkPatch;
      expect(typeof extractPriorFn).toBe('function');
      const recovered = extractPriorFn({
        cacheData: {
          allQuestionResults: [
            { questionNumber: '1', score: { awardedMarks: 0, totalMarks: 1, scoreText: '0/1' } },
            { questionNumber: '6', score: { awardedMarks: 0, totalMarks: 1, scoreText: '0/1' } },
            { questionNumber: '7', score: { awardedMarks: 26, totalMarks: 34, scoreText: '26/34' } },
          ],
        },
        sessionMessages: [{ role: 'assistant', content: 'Marking completed' }],
      });
      expect(recovered).toHaveLength(3);
      expect(recovered.map((q: any) => q.questionNumber)).toEqual(['1', '6', '7']);
    });

    it('Test 13I: fixes sub-1798634713229-d1dj9l root causes (Firestore RegExp sanitization, object-shaped aoBreakdown, PATCH_QUESTION missing-task synthesis, and attempted_only Not-Attempted denominator exclusion)', () => {
      // 1. sanitizeForFirestore: strips RegExp, undefined, subjectProfile, and converts Set/Map to plain Firestore-safe values
      const sanitizeFn = (RemarkPipelineServiceModule as any).sanitizeForFirestore;
      expect(typeof sanitizeFn).toBe('function');

      const dirtyPayload = {
        questionNumber: '6',
        markingScheme: {
          totalMarks: 1,
          questionMarks: {
            answer: 'D',
            subjectProfile: {
              key: 'ECONOMICS',
              overflowBoilerplatePatterns: [/do not write/i, /turn over/i],
            },
          },
          subjectProfile: {
            key: 'ECONOMICS',
            overflowBoilerplatePatterns: [/blank page/i],
          },
        },
        extraRegex: /foo\d+/gi,
        undefField: undefined,
        tagSet: new Set(['a', 'b']),
        score: { awardedMarks: 1, totalMarks: 1, scoreText: '1/1' },
        annotations: [{ action: 'tick', text: '1' }],
      };

      const cleaned = sanitizeFn(dirtyPayload);
      const assertFirestoreSafe = (val: any, keyPath = 'root') => {
        if (val === null || typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') return;
        expect(val).not.toBeUndefined();
        expect(val instanceof RegExp).toBe(false);
        expect(val instanceof Set).toBe(false);
        expect(val instanceof Map).toBe(false);
        if (Array.isArray(val)) {
          val.forEach((item, idx) => assertFirestoreSafe(item, `${keyPath}[${idx}]`));
          return;
        }
        if (typeof val === 'object') {
          expect(Object.getPrototypeOf(val)).toBe(Object.prototype);
          for (const [k, v] of Object.entries(val)) {
            expect(v).not.toBeUndefined();
            assertFirestoreSafe(v, `${keyPath}.${k}`);
          }
        }
      };
      assertFirestoreSafe(cleaned);
      expect(cleaned.markingScheme.totalMarks).toBe(1);
      expect(cleaned.markingScheme.questionMarks.answer).toBe('D');
      expect(cleaned.markingScheme.subjectProfile).toBeUndefined();
      expect(cleaned.markingScheme.questionMarks.subjectProfile).toBeUndefined();
      expect(cleaned.undefField).toBeUndefined();
      expect('undefField' in cleaned).toBe(false);
      expect(cleaned.tagSet).toEqual(['a', 'b']);
      expect(cleaned.score).toEqual({ awardedMarks: 1, totalMarks: 1, scoreText: '1/1' });
      expect(cleaned.annotations).toEqual([{ action: 'tick', text: '1' }]);

      // 2. ChatContextBuilder handles object-shaped aoBreakdown alongside array-shaped aoBreakdown
      const ctxWithObjectAo: any = {
        examInfo: { board: 'Pearson Edexcel', subject: 'Economics', examCode: 'WEC13/01' },
        detectedSubject: 'Economics',
        overallScore: { awardedMarks: 55, totalMarks: 74, percentage: 74, scoreText: '55/74 (Attempted questions only)' },
        totalQuestionsMarked: 2,
        questionResults: [
          {
            number: '9',
            questionNumber: '9',
            text: 'Evaluate pricing strategies',
            earnedMarks: 16,
            awardedMarks: 16,
            totalMarks: 20,
            parts: [],
            score: { awardedMarks: 16, totalMarks: 20, scoreText: '16/20' },
            rubricEvaluation: {
              rubricStamp: 'Level 3',
              aoBreakdown: [
                { ao: 'AO1', level: 3, levelLabel: 'Level 3', awardedMarks: 10, maxMarks: 12 },
                { ao: 'AO4', level: 3, levelLabel: 'Level 3', awardedMarks: 6, maxMarks: 8 },
              ],
            },
          },
          {
            number: '10',
            questionNumber: '10',
            text: 'Evaluate collusion',
            earnedMarks: 0,
            awardedMarks: 0,
            totalMarks: 20,
            parts: [],
            score: { awardedMarks: 0, totalMarks: 20, scoreText: '0/20' },
            rubricEvaluation: {
              rubricStamp: 'Not attempted',
              aoBreakdown: {
                KAA: { awarded: 0, max: 12, level: 0, levelLabel: 'Not attempted' },
                Evaluation: { awarded: 0, max: 8, level: 0, levelLabel: 'Not attempted' },
              },
            },
          },
        ],
      };
      const resolvedProfile = ChatContextBuilder.resolveSubjectProfile(ctxWithObjectAo);
      expect(resolvedProfile.key).toBe('UNIVERSAL_BYOMS');
      expect(resolvedProfile.displayName).toMatch(/economics/i);
      const renderedPrompt = ChatContextBuilder.formatContextAsPrompt(ctxWithObjectAo);
      expect(renderedPrompt).toContain('KAA');
      expect(renderedPrompt).toContain('0/12');
      expect(renderedPrompt).toContain('Evaluation');
      expect(renderedPrompt).toContain('0/8');
      expect(renderedPrompt).toContain('AO1');
      expect(renderedPrompt).toContain('10/12');
      expect(renderedPrompt).not.toMatch(/\brubric\b/i);

      // 3. synthesizeMissingRemarkTaskForTarget builds a single Q6 task when Q6 was omitted from initial attempted_only tasks
      const synthFn = (RemarkPipelineServiceModule as any).synthesizeMissingRemarkTaskForTarget;
      expect(typeof synthFn).toBe('function');

      const ocrPages = [
        { pageIndex: 0, ocrData: { text: 'Cover WEC13/01', mathBlocks: [] } },
        { pageIndex: 1, ocrData: { text: 'Question 1 ... Total for Question 1 = 1 mark', mathBlocks: [] } },
        { pageIndex: 2, ocrData: { text: 'Question 4 ... Total for Question 4 = 1 mark', mathBlocks: [] } },
        {
          pageIndex: 3,
          ocrData: {
            text: '6 In October 2023 Apple... (Total for Question 6 = 1 mark)',
            mathBlocks: [{ id: 'b6', text: '6 In October 2023 Apple...' }],
          },
        },
        { pageIndex: 4, ocrData: { text: 'BLANK PAGE\nSECTION B STARTS ON THE NEXT PAGE', mathBlocks: [] } },
      ];
      const stdPages = [
        { pageIndex: 0, imageData: 'p0', width: 800, height: 1100 },
        { pageIndex: 1, imageData: 'p1', width: 800, height: 1100 },
        { pageIndex: 2, imageData: 'p2', width: 800, height: 1100 },
        { pageIndex: 3, imageData: 'p3-q6', width: 800, height: 1100 },
        { pageIndex: 4, imageData: 'p4-blank', width: 800, height: 1100 },
      ];
      const customScheme = {
        examDetails: { board: 'Pearson Edexcel', subject: 'Economics', paperCode: 'WEC13/01' },
        subQuestionMaxScores: { '6': 1 },
        questions: {
          '6': {
            totalMarks: 1,
            answer: 'D',
            marks: [{ mark: '1 mark', answer: 'The only correct answer is D' }],
          },
        },
      };

      const econProfile = SubjectProfilesModule.resolveSubjectProfile({
        subject: 'Economics',
        paperCode: 'WEC13/01',
      });
      const synthesizedTask = synthFn({
        targetQNum: '6',
        allPagesOcrData: ocrPages,
        standardizedPages: stdPages,
        markingSchemesMap: new Map(),
        effectiveCustomScheme: customScheme,
        officialPaperDoc: null,
        subjectProfile: econProfile,
        pageDimensionsMap: new Map([[3, { width: 800, height: 1100 }]]),
      });
      expect(synthesizedTask).not.toBeNull();
      expect(synthesizedTask.questionNumber).toBe('6');
      expect(synthesizedTask.sourcePages).toEqual([3]);
      expect(synthesizedTask.pageIndex).toBe(3);
      expect(synthesizedTask.images).toEqual(['p3-q6']);
      expect(synthesizedTask.isTargetedUserRemark).toBe(true);
      expect(synthesizedTask.markingScheme?.isGeneric).toBe(false);
      expect(synthesizedTask.markingScheme?.questionMarks?.answer).toBe('D');

      const missingTask = synthFn({
        targetQNum: '99',
        allPagesOcrData: ocrPages,
        standardizedPages: stdPages,
        markingSchemesMap: new Map(),
        effectiveCustomScheme: customScheme,
        officialPaperDoc: null,
        subjectProfile: econProfile,
        pageDimensionsMap: new Map(),
      });
      expect(missingTask).toBeNull();

      // 4. calculateOverallScore under attempted_only excludes unattempted 0/20 Q10 (55/74, NOT 55/94)
      const qResultsAttemptedOnly: any[] = [
        {
          questionNumber: '7',
          score: { awardedMarks: 26, totalMarks: 34, scoreText: '26/34' },
          annotations: [{ action: 'tick', subQuestion: '7a', text: '2/2' }],
        },
        {
          questionNumber: '9',
          score: { awardedMarks: 16, totalMarks: 20, scoreText: '16/20' },
          annotations: [{ action: 'tick', subQuestion: '9', text: 'L3' }],
        },
        {
          questionNumber: '10',
          score: { awardedMarks: 0, totalMarks: 20, scoreText: '0/20' },
          annotations: [{ action: 'not_attempted', subQuestion: '10', text: '0/20 Not attempted' }],
          rubricEvaluation: { levelLabel: 'Not attempted' },
        },
        {
          questionNumber: '35',
          score: { awardedMarks: 13, totalMarks: 20, scoreText: '13/20' },
          annotations: [{ action: 'tick', subQuestion: '35', text: 'L3' }],
        },
      ];
      const attemptedOnlyScore = calculateOverallScore(qResultsAttemptedOnly, 'Attempted questions only', 80, []);
      expect(attemptedOnlyScore.overallScore).toBe(55);
      expect(attemptedOnlyScore.totalPossibleScore).toBe(74);
      expect(attemptedOnlyScore.overallScoreText).toContain('55/74');

      // Genuinely attempted 0/20 MUST stay in denominator
      const qResultsWithGenuinelyAttemptedZero: any[] = [
        ...qResultsAttemptedOnly.filter(q => q.questionNumber !== '10'),
        {
          questionNumber: '10',
          score: { awardedMarks: 0, totalMarks: 20, scoreText: '0/20' },
          studentWork: 'I think collusion reduces competition...',
          annotations: [{ action: 'cross', subQuestion: '10', text: '0' }],
          rubricEvaluation: { levelLabel: 'Level 0' },
        },
      ];
      const genuinelyAttemptedZeroScore = calculateOverallScore(
        qResultsWithGenuinelyAttemptedZero,
        'Attempted questions only',
        80,
        []
      );
      expect(genuinelyAttemptedZeroScore.overallScore).toBe(55);
      expect(genuinelyAttemptedZeroScore.totalPossibleScore).toBe(94);

      // Without attempted_only scope, unattempted 0/20 stays in denominator (full paper behavior preserved)
      const unscopedScore = calculateOverallScore(qResultsAttemptedOnly, undefined, null, []);
      expect(unscopedScore.overallScore).toBe(55);
      expect(unscopedScore.totalPossibleScore).toBe(94);
    });

    it('Test 13J: allows merged primary QP PDF + continuation answer PDF and checksum-verified Section C overview/booklet pages in assertSinglePaperClassification while still rejecting genuine combined multi-paper PDFs', () => {
      // Case A: Cross-file merged primary QP (blank Q8/Q9/Q10) + separate continuation answer PDF (typed Q8/Q9 essays)
      const mergedResults: any[] = [
        {
          pageIndex: 19,
          result: {
            category: 'questionOnly',
            questions: [
              {
                questionNumber: '8',
                text: 'In 2023 Lidl opened forty new stores across Europe using retained profits. Evaluate organic growth as a strategy.',
                studentWorkLines: [],
              },
              {
                questionNumber: '9',
                text: 'Evaluate the effectiveness of government intervention to reduce market failure in energy markets.',
                studentWorkLines: [],
              },
              {
                questionNumber: '10',
                text: 'Evaluate the impact of tacit collusion among airline carriers on consumer welfare and allocative efficiency.',
                studentWorkLines: [],
              },
            ],
          },
        },
        {
          pageIndex: 24,
          result: {
            category: 'questionOnly',
            questions: [
              {
                questionNumber: '8',
                text: 'SECTION C Answer TWO questions from this section. Indicate which question you are answering in the box. Lidl expansion extract reference.',
                studentWorkLines: [],
              },
              {
                questionNumber: '9',
                text: 'SECTION C Answer TWO questions from this section. Put a cross in the box. Energy market intervention.',
                studentWorkLines: [],
              },
              {
                questionNumber: '10',
                text: 'SECTION C Answer TWO questions from this section. If you change your mind put a line through the box. Airline collusion.',
                studentWorkLines: [],
              },
            ],
          },
        },
        {
          pageIndex: 32,
          result: {
            category: 'questionAnswer',
            questions: [
              {
                questionNumber: '9',
                text: 'Question 9 Government intervention is when governments take actions to influence the allocation of scarce resources.',
                studentWorkLines: [{ text: 'Subsidies can correct positive externalities by shifting supply right...' }],
              },
            ],
          },
        },
        {
          pageIndex: 34,
          result: {
            category: 'questionAnswer',
            questions: [
              {
                questionNumber: '8',
                text: 'In 2020 three pharmaceutical firms Lexon, MedCore and BioNova agreed to restrict supply of generic medicines.',
                studentWorkLines: [{ text: 'Collusion allows oligopolists to restrict output and raise prices above marginal cost...' }],
              },
            ],
          },
        },
      ];
      const mergedSourceMap = new Map<number, string>([
        [19, 'October 2024 (IAL) QP.pdf'],
        [24, 'October 2024 (IAL) QP.pdf'],
        [32, 'Untitled document-6.pdf'],
        [34, 'Untitled document-6.pdf'],
      ]);
      expect(() =>
        PaperSplitterService.assertSinglePaperClassification(mergedResults, {
          isPdf: true,
          pageCount: 37,
          fileName: 'October 2024 (IAL) QP.pdf',
          hasUploadedMarkingScheme: true,
          sourceFileByPageIndex: mergedSourceMap,
          isVerifiedSingleExamPaper: true,
        } as any)
      ).not.toThrow();

      // Case B: Same-file checksum-verified single official paper with blank Section C overview + blank lined answer booklet pages
      const sameFileResults: any[] = [
        mergedResults[0],
        mergedResults[1],
      ];
      const sameFileSourceMap = new Map<number, string>([
        [19, 'October 2024 (IAL) QP.pdf'],
        [24, 'October 2024 (IAL) QP.pdf'],
      ]);
      expect(() =>
        PaperSplitterService.assertSinglePaperClassification(sameFileResults, {
          isPdf: true,
          pageCount: 32,
          fileName: 'October 2024 (IAL) QP.pdf',
          hasUploadedMarkingScheme: true,
          sourceFileByPageIndex: sameFileSourceMap,
          isVerifiedSingleExamPaper: true,
        } as any)
      ).not.toThrow();

      // Case C: Genuine combined multi-paper PDF (unverified single file, conflicting real stems with student work) MUST still reject
      const genuineCombined: any[] = [
        {
          pageIndex: 0,
          result: {
            category: 'questionAnswer',
            questions: [
              {
                questionNumber: '1',
                text: 'Solve the simultaneous equations for x and y showing all algebraic steps clearly.',
                studentWorkLines: [{ text: 'x = 3, y = 4' }],
              },
              {
                questionNumber: '2',
                text: 'Calculate the gradient of the tangent to the parabola y = x^2 at point P.',
                studentWorkLines: [{ text: 'dy/dx = 2x' }],
              },
            ],
          },
        },
        {
          pageIndex: 5,
          result: {
            category: 'questionAnswer',
            questions: [
              {
                questionNumber: '1',
                text: 'Describe the process of mitosis in eukaryotic plant cells during anaphase and telophase.',
                studentWorkLines: [{ text: 'Sister chromatids separate to opposite poles' }],
              },
              {
                questionNumber: '2',
                text: 'Explain why enzymes denature at extreme temperatures using kinetic molecular theory.',
                studentWorkLines: [{ text: 'Hydrogen bonds break changing active site shape' }],
              },
            ],
          },
        },
      ];
      const combinedSourceMap = new Map<number, string>([
        [0, 'combined-2-papers.pdf'],
        [5, 'combined-2-papers.pdf'],
      ]);
      expect(() =>
        PaperSplitterService.assertSinglePaperClassification(genuineCombined, {
          isPdf: true,
          pageCount: 10,
          fileName: 'combined-2-papers.pdf',
          hasUploadedMarkingScheme: false,
          sourceFileByPageIndex: combinedSourceMap,
          isVerifiedSingleExamPaper: false,
        } as any)
      ).toThrow(/COMBINED_MULTI_PAPER_PDF_NOT_SUPPORTED|duplicate-question/i);
    });

    it('Test 13K: protects duplicate-question UX (prefix scoping S2-*, override, tie-breaker metadata, genuine reject) and fixes Economics Q1-to-Q2 Iron Dome fence truncation', async () => {
      // Part A1: Legitimate multi-section exam gets S2-* prefixes and passes assertSinglePaperClassification
      const rawMultiSectionMaps: any[] = [
        {
          pageIndex: 0,
          category: 'questionAnswer',
          questions: [
            { questionNumber: '1', subQuestions: ['a'] },
            { questionNumber: '2', subQuestions: ['a'] },
          ],
          flatQuestions: ['1a', '2a'],
        },
        {
          pageIndex: 1,
          category: 'questionAnswer',
          questions: [
            { questionNumber: '3', subQuestions: [] },
          ],
          flatQuestions: ['3'],
        },
        {
          pageIndex: 2,
          category: 'questionAnswer',
          questions: [
            { questionNumber: '1', subQuestions: ['a'] },
            { questionNumber: '2', subQuestions: ['a'] },
          ],
          flatQuestions: ['1a', '2a'],
        },
        {
          pageIndex: 3,
          category: 'questionAnswer',
          questions: [
            { questionNumber: '3', subQuestions: [] },
          ],
          flatQuestions: ['3'],
        },
      ];
      const scoped = scopeDuplicateMapperPages(rawMultiSectionMaps);
      expect(scoped.didScope).toBe(true);
      const sectionBLabels = scoped.pageMaps
        .filter((pm: any) => pm.pageIndex >= 2)
        .flatMap((pm: any) => pm.questions.map((q: any) => q.questionNumber));
      expect(sectionBLabels).toEqual(['S2-1', 'S2-2', 'S2-3']);

      const sectionResults: any[] = [
        {
          pageIndex: 0,
          result: {
            category: 'questionAnswer',
            questions: [
              { questionNumber: '1', text: 'Define gross domestic product and explain its limitations.', studentWorkLines: [{ text: 'GDP measures output...' }] },
              { questionNumber: '2', text: 'Calculate the price elasticity of demand from the table.', studentWorkLines: [{ text: 'PED = -0.5' }] },
            ],
          },
        },
        {
          pageIndex: 1,
          result: {
            category: 'questionAnswer',
            questions: [
              { questionNumber: '3', text: 'Explain how fiscal policy reduces inflation in the short run.', studentWorkLines: [{ text: 'Lower spending shifts AD left' }] },
            ],
          },
        },
        {
          pageIndex: 2,
          result: {
            category: 'questionAnswer',
            questions: [
              { questionNumber: 'S2-1', text: 'Evaluate the role of central banks in maintaining financial stability.', studentWorkLines: [{ text: 'Interest rate rises curb credit' }] },
              { questionNumber: 'S2-2', text: 'Analyse two causes of structural unemployment in developing economies.', studentWorkLines: [{ text: 'Skills mismatch reduces mobility' }] },
            ],
          },
        },
        {
          pageIndex: 3,
          result: {
            category: 'questionAnswer',
            questions: [
              { questionNumber: 'S2-3', text: 'Discuss whether tariffs improve domestic producer welfare.', studentWorkLines: [{ text: 'Tariffs protect infant industries' }] },
            ],
          },
        },
      ];
      expect(() =>
        PaperSplitterService.assertSinglePaperClassification(sectionResults, {
          isPdf: true,
          pageCount: 4,
          fileName: 'two-section-exam.pdf',
        })
      ).not.toThrow();

      // Part A2: User override ("Mark Paper Anyway") always succeeds even on genuine conflicting stems
      const genuineCombined: any[] = [
        {
          pageIndex: 0,
          result: {
            category: 'questionAnswer',
            questions: [
              { questionNumber: '1', text: 'Solve the simultaneous equations for x and y showing steps.', studentWorkLines: [{ text: 'x = 2' }] },
              { questionNumber: '2', text: 'Calculate the gradient of the curve at the stationary point showing all derivatives.', studentWorkLines: [{ text: '3x^2 + 4' }] },
            ],
          },
        },
        {
          pageIndex: 4,
          result: {
            category: 'questionAnswer',
            questions: [
              { questionNumber: '1', text: 'Describe the structure and function of mitochondria in cells.', studentWorkLines: [{ text: 'ATP synthesis' }] },
              { questionNumber: '2', text: 'Explain how osmosis affects turgor pressure in plant tissues.', studentWorkLines: [{ text: 'Water enters vacuole' }] },
            ],
          },
        },
      ];
      expect(() =>
        PaperSplitterService.assertSinglePaperClassification(genuineCombined, {
          isPdf: true,
          pageCount: 8,
          fileName: 'combined.pdf',
          bypassDuplicateQuestionGuard: true,
        })
      ).not.toThrow();

      // Part A3: verifySinglePaperClassification tie-breaker sends file/work/checksum metadata and clears borderline conflict
      const textSpy = jest.spyOn(ModelProvider, 'callGeminiText').mockResolvedValueOnce({
        content: JSON.stringify({ isDuplicatePackOrMultiPaper: false, reason: 'Single exam with merged continuation' }),
      } as any);
      const borderlineMerged: any[] = [
        {
          pageIndex: 0,
          result: {
            category: 'questionAnswer',
            questions: [
              { questionNumber: '8', text: 'Evaluate the benefits of organic growth to a supermarket like Lidl.', studentWorkLines: [{ text: 'Short draft note' }] },
              { questionNumber: '9', text: 'Evaluate government intervention in Mexican labour markets.', studentWorkLines: [{ text: 'Draft plan' }] },
            ],
          },
        },
        {
          pageIndex: 5,
          result: {
            category: 'questionAnswer',
            questions: [
              { questionNumber: '8', text: 'In 2020 three pharmaceutical firms illegally shared pricing data.', studentWorkLines: [{ text: 'Collusion raises prices' }] },
              { questionNumber: '9', text: 'Labour market minimum wage increases disposable income globally.', studentWorkLines: [{ text: 'Workers gain income' }] },
            ],
          },
        },
      ];
      await expect(
        PaperSplitterService.verifySinglePaperClassification(borderlineMerged, {
          isPdf: true,
          pageCount: 6,
          fileName: 'QP.pdf',
          hasUploadedMarkingScheme: true,
          sourceFileByPageIndex: new Map([
            [0, 'QP.pdf'],
            [5, 'Continuation.pdf'],
          ]),
          isVerifiedSingleExamPaper: true,
        })
      ).resolves.toBeUndefined();
      expect(textSpy).toHaveBeenCalledTimes(1);
      const tieBreakerUserPrompt = String(textSpy.mock.calls[0][1] || '');
      expect(tieBreakerUserPrompt).toContain('[file=QP.pdf]');
      expect(tieBreakerUserPrompt).toContain('[file=Continuation.pdf]');
      expect(tieBreakerUserPrompt).toContain('[has-work]');
      expect(tieBreakerUserPrompt).toContain('Primary PDF passed single-paper checksum verification.');
      textSpy.mockRestore();

      // Part A4: Genuine unverified combined PDF still rejects cleanly without override
      expect(() =>
        PaperSplitterService.assertSinglePaperClassification(genuineCombined, {
          isPdf: true,
          pageCount: 8,
          fileName: 'combined.pdf',
          hasUploadedMarkingScheme: false,
          sourceFileByPageIndex: new Map([
            [0, 'combined.pdf'],
            [4, 'combined.pdf'],
          ]),
          isVerifiedSingleExamPaper: false,
        })
      ).toThrow(/COMBINED_MULTI_PAPER_PDF_NOT_SUPPORTED|duplicate-question/i);

      // Part B: Economics "Q1 -> Q2" / "Q1 to Q2" quantity labels must NEVER slam the Iron Dome fence shut on Q9
      const q9Blocks: any[] = [
        { id: 'p2_ocr_0', pageIndex: 2, y: 100, coordinates: { x: 100, y: 100 }, text: 'Question 9' },
        { id: 'p2_ocr_1', pageIndex: 2, y: 200, coordinates: { x: 100, y: 200 }, text: 'This graph shows minimum wage rising from W1 to W2' },
        { id: 'p2_ocr_2', pageIndex: 2, y: 300, coordinates: { x: 100, y: 300 }, text: 'Q1 -> Q2 to a bigger increase from Q3 -> Q4' },
        { id: 'p2_ocr_3', pageIndex: 2, y: 400, coordinates: { x: 100, y: 400 }, text: 'One economic benefit of government intervention is the NMW.' },
        { id: 'p2_ocr_4', pageIndex: 2, y: 600, coordinates: { x: 100, y: 600 }, text: 'Q10. Evaluate collusion' },
        { id: 'p2_ocr_5', pageIndex: 2, y: 700, coordinates: { x: 100, y: 700 }, text: 'Student work for Q10' },
        { id: 'p3_ocr_0', pageIndex: 3, y: 100, coordinates: { x: 100, y: 100 }, text: 'Q1 to Q2 to an increase of Q3 to Q4 as there is more labour available' },
        { id: 'p3_ocr_1', pageIndex: 3, y: 200, coordinates: { x: 100, y: 200 }, text: 'Another economic benefit is the 48-hour maximum working week.' },
        { id: 'p3_ocr_2', pageIndex: 3, y: 300, coordinates: { x: 100, y: 300 }, text: 'In conclusion, government intervention improves worker welfare.' },
      ];
      const sanitizedQ9 = MarkingInstructionServiceModule.MarkingInstructionService.sanitizeOcrBlocks(
        q9Blocks,
        'Evaluate government intervention',
        '9'
      );
      const keptIds = sanitizedQ9.map((b: any) => b.id);
      expect(keptIds).toEqual(
        expect.arrayContaining(['p2_ocr_1', 'p2_ocr_2', 'p2_ocr_3', 'p3_ocr_0', 'p3_ocr_1', 'p3_ocr_2'])
      );
      expect(keptIds).not.toContain('p2_ocr_4');
      expect(keptIds).not.toContain('p2_ocr_5');
    });

    it('13L. RECITATION prevention (scanned+MS slim mode), automatic recovery chain, and Pre-Flight/health safety net (sub-1798652657481-guizvo)', async () => {
      const capturedSystemPrompts: string[] = [];
      let callCount = 0;

      // Part A1: Scanned/non-digital QP + uploaded MS enables slim anti-recitation mode on ALL tasks (Task 0 AND Task 1)
      let geminiSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockImplementation(
        async (systemPrompt: string) => {
          callCount++;
          capturedSystemPrompts.push(systemPrompt);
          return {
            content: JSON.stringify({
              pages: [
                {
                  c: 'qa',
                  qs: [
                    {
                      qn: callCount === 1 ? '3' : '4',
                      t: 'Calculate textile waste (1)',
                      w: [{ t: '4.2 x 10^7', p: [50, 70, 20, 5] }],
                    },
                  ],
                },
              ],
            }),
            usageTokens: 100,
            inputTokens: 60,
            outputTokens: 40,
          } as any;
        }
      );

      try {
        const scannedImages = [
          { imageData: 'data:image/jpeg;base64,test13L_scanned_p0', pageIndex: 0 },
          { imageData: 'data:image/jpeg;base64,test13L_scanned_p1', pageIndex: 1 },
        ];
        const twoPageMaps: any[] = [
          { pageIndex: 0, questions: ['3'], category: 'questionAnswer' },
          { pageIndex: 1, questions: ['4'], category: 'questionAnswer' },
        ];
        await ClassificationService.classifyMultipleImages(
          scannedImages,
          'fast' as any,
          false,
          undefined,
          twoPageMaps,
          false,
          null,
          false,
          undefined,
          { hasUploadedMarkScheme: true, isDigitalQp: false }
        );
        expect(capturedSystemPrompts.length).toBeGreaterThanOrEqual(2);
        for (const sp of capturedSystemPrompts) {
          expect(sp).toContain(SLIM_SCANNED_UPLOADED_MS_SYSTEM_RULE);
        }

        // Part A2: Born-digital QP + uploaded MS does NOT enable slim mode (preserves Auto-Catalog fidelity)
        capturedSystemPrompts.length = 0;
        callCount = 0;
        const digitalImages = [
          { imageData: 'data:image/jpeg;base64,test13L_digital_p0', pageIndex: 0 },
          { imageData: 'data:image/jpeg;base64,test13L_digital_p1', pageIndex: 1 },
        ];
        await ClassificationService.classifyMultipleImages(
          digitalImages,
          'fast' as any,
          false,
          undefined,
          twoPageMaps,
          false,
          null,
          false,
          undefined,
          { hasUploadedMarkScheme: true, isDigitalQp: true }
        );
        expect(capturedSystemPrompts.length).toBeGreaterThanOrEqual(2);
        for (const sp of capturedSystemPrompts) {
          expect(sp).not.toContain(SLIM_SCANNED_UPLOADED_MS_SYSTEM_RULE);
          expect(sp).not.toContain(SLIM_NON_DB_QUESTION_TEXT_SYSTEM_RULE);
        }
      } finally {
        geminiSpy.mockRestore();
      }

      // Part B1: Anti-recitation retry rescues a chunk after finishReason=RECITATION
      const retryPrompts: string[] = [];
      let b1Calls = 0;
      geminiSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockImplementation(
        async (systemPrompt: string) => {
          b1Calls++;
          retryPrompts.push(systemPrompt);
          if (b1Calls === 1) {
            throw new Error('Gemini API error: No content in response (finishReason=RECITATION)');
          }
          return {
            content: JSON.stringify({
              pages: [
                {
                  c: 'qa',
                  qs: [
                    {
                      qn: '3',
                      t: '(1)',
                      w: [{ t: '4.2 x 10^7', p: [50, 70, 20, 5] }],
                    },
                  ],
                },
              ],
            }),
            usageTokens: 120,
            inputTokens: 70,
            outputTokens: 50,
          } as any;
        }
      );

      try {
        const b1Res = await ClassificationService.classifyMultipleImages(
          [{ imageData: 'data:image/jpeg;base64,test13L_b1_p0', pageIndex: 0 }],
          'fast' as any,
          false,
          undefined,
          [{ pageIndex: 0, questions: ['3'], category: 'questionAnswer' }] as any,
          false,
          null,
          false,
          undefined,
          { hasUploadedMarkScheme: true, isDigitalQp: false }
        );
        expect(b1Calls).toBe(2);
        expect(retryPrompts[1]).toContain(ANTI_RECITATION_RETRY_SYSTEM_RULE);
        expect(b1Res.length).toBe(1);
        expect((b1Res[0].result as any).classificationFailed).toBeFalsy();
        const recoveredWork = (b1Res[0].result.questions?.[0]?.studentWorkLines || [])
          .map((l: any) => l.text)
          .join(' ');
        expect(recoveredWork).toContain('4.2 x 10^7');
      } finally {
        geminiSpy.mockRestore();
      }

      // Part B2: When all RECITATION retries are exhausted, page is NOT silently dropped — returns classificationFailed + Q5 stub
      const aiModelsModule = await import('../config/aiModels.js');
      const openAiCfgSpy = jest.spyOn(aiModelsModule, 'isOpenAIConfigured').mockReturnValue(false);
      geminiSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockRejectedValue(
        new Error('Gemini API error: No content in response (finishReason=RECITATION)')
      );
      try {
        const b2Res = await ClassificationService.classifyMultipleImages(
          [{ imageData: 'data:image/jpeg;base64,test13L_b2_p0', pageIndex: 0 }],
          'fast' as any,
          false,
          undefined,
          [{ pageIndex: 0, questions: ['5'], category: 'questionAnswer' }] as any,
          false,
          null,
          false,
          undefined,
          { hasUploadedMarkScheme: true, isDigitalQp: false }
        );
        expect(b2Res.length).toBe(1);
        expect(b2Res[0].pageIndex).toBe(0);
        expect((b2Res[0].result as any).classificationFailed).toBe(true);
        expect((b2Res[0].result as any).classificationError).toBe('RECITATION');
        expect((b2Res[0].result.questions || []).some((q: any) => String(q.questionNumber) === '5')).toBe(true);
      } finally {
        geminiSpy.mockRestore();
        openAiCfgSpy.mockRestore();
      }

      // Part C: UNATTEMPTED-SHORTCIRCUIT guard + PIPELINE-HEALTH telemetry
      expect(
        MarkingExecutorModule.shouldBypassUnattemptedShortCircuitForVisualTask({
          questionNumber: '3',
          hasClassificationFailure: true,
          markingScheme: { totalMarks: 9 },
        })
      ).toBe(true);
      expect(
        MarkingExecutorModule.shouldBypassUnattemptedShortCircuitForVisualTask({
          questionNumber: '5',
          hasUnexplainedPreFlightHandwriting: true,
          markingScheme: { totalMarks: 12 },
        })
      ).toBe(true);
      expect(
        MarkingExecutorModule.shouldBypassUnattemptedShortCircuitForVisualTask({
          questionNumber: '7',
          markingScheme: { totalMarks: 12 },
        })
      ).toBe(false);

      const health = evaluatePipelineHealth({
        questionResults: [],
        classificationFailedPages: [8, 11, 15],
        usageSnapshot: { totalCostUsd: 0.1 },
      } as any);
      expect(health.healthy).toBe(false);
      expect(health.flags).toContain('CLASSIFICATION_FAILED');
      expect((health.metrics as any).classificationFailedPageCount).toBe(3);
      expect(health.summaryLine).toContain('CLASSIFICATION_FAILED');
      expect(health.summaryLine).toContain('clsFailedPages=3');
    });

    it('13M. Margin reasoning formatting preserves merged-badge budget and never leaves dangling semicolon fragments', () => {
      // 1. Merged `Flaw L1 2/6` badge (73-char merged reason from Q8c) fits inside 14-word / 85-char merged budget
      expect(
        formatMarginReasoningText(
          'Selection does not form new alleles; Level 1: simple points, lacks detail',
          { cleanCodeText: 'Flaw L1 2/6', isEnglishAoBadge: true }
        )
      ).toBe('Selection does not form new alleles; Level 1: simple points, lacks detail');

      // 2. Over-budget merged reason (> 85 chars) drops the incomplete trailing ;-clause cleanly
      expect(
        formatMarginReasoningText(
          'Selection does not form new alleles; Level 1: simple points mentioned briefly without biological detail or Saluan isolation',
          { cleanCodeText: 'Flaw L1 2/6', isEnglishAoBadge: true }
        )
      ).toBe('Selection does not form new alleles');

      // 3. Single non-merged English AO badge keeps tight 7-word / 62-char cap
      const singleAo = formatMarginReasoningText(
        'Clear language analysis of the ominous atmosphere created throughout the opening paragraph',
        { cleanCodeText: 'AO2 L3', isEnglishAoBadge: true }
      );
      expect(singleAo.split(/\s+/).length).toBeLessThanOrEqual(7);
      expect(singleAo.length).toBeLessThanOrEqual(62);

      // 4. Trailing `; Ans: C` preservation remains intact
      const mcq = formatMarginReasoningText(
        'Wrong multiple choice option selected by the candidate in the response table; Ans: C',
        { cleanCodeText: '0', isEnglishAoBadge: false }
      );
      expect(mcq.endsWith('; Ans: C')).toBe(true);
      expect(mcq.length).toBeLessThanOrEqual(72);
    });

    it('13N. Preserves HOLISTIC scoringMode, rubric.type, Dual-AO stamps, and aoBreakdown.code across transit (sub-1798709601365-q600uw Q14/Q12e)', () => {
      const q14Annotations = [
        { a: 'tick', t: 'KAA L3 Definition', l: 'p0_q14_line_4', o: 'p0_ocr_25', q: '14', r: 'Clear definition of division of labour' },
        { a: 'tick', t: 'KAA L3 Analysis', l: 'p0_q14_line_13', o: 'p0_ocr_77', q: '14', r: 'Efficiency and fewer mistakes raise output' },
        { a: 'circle', t: '[Flaw]', l: 'p0_q14_line_20', o: 'p0_ocr_106', q: '14', r: 'Surplus area BE to EFG is imprecise' },
        { a: 'tick', t: 'KAA L3 Point', l: 'p1_q14_line_29', o: 'p1_ocr_23', q: '14', r: 'Lower training time and cost explained' },
        { a: 'tick', t: 'EV L2 Point', l: 'p1_q14_line_34', o: 'p1_ocr_44', q: '14', r: 'Boredom lowers motivation and productivity' },
        { a: 'tick', t: 'EV L2 Context', l: 'p1_q14_line_40', o: 'p1_ocr_76', q: '14', r: 'Structural unemployment applied to textiles' },
        { a: 'partial', t: 'EV L2 Conclusion', l: 'p2_q14_line_49', o: 'p2_ocr_13', q: '14', r: 'Simple judgement; lacks deeper comparison' },
        { a: 'partial', t: '11/20 · KAA L3 (7/12) + EV L2 (4/8)', l: 'p2_q14_line_51', o: 'p2_ocr_20', q: '14', r: 'Holistic essay band award' },
      ];

      // 1. rubricEvaluation.type === 'DUAL_AO_LOR' resolves to HOLISTIC via rubric_eval even without wireMode
      expect(
        resolveQuestionScoringMode({
          wireMode: undefined,
          rubricEvaluation: {
            type: 'DUAL_AO_LOR',
            awardedMarks: 11,
            maxMarks: 20,
            aoBreakdown: [
              { ao: 'KAA', level: 'L3', awarded: 7, max: 12 },
              { ao: 'EV', level: 'L2', awarded: 4, max: 8 },
            ],
          },
          annotations: q14Annotations,
          studentScore: { awardedMarks: 11, totalMarks: 20 },
        })
      ).toEqual({ mode: 'HOLISTIC', reason: 'rubric_eval' });

      // 2. Dual-AO holistic stamp resolves to HOLISTIC via annotation_signature even without wireMode or rubricEvaluation
      expect(
        resolveQuestionScoringMode({
          wireMode: undefined,
          rubricEvaluation: undefined,
          annotations: q14Annotations,
          studentScore: { awardedMarks: 11, totalMarks: 20 },
        })
      ).toEqual({ mode: 'HOLISTIC', reason: 'annotation_signature' });

      // 3. MarkingResultParser.normalizeWireResponse + postProcessMarkingResponse preserves Q14 11/20 (never 16/20)
      const q14Compact = {
        qn: '14',
        mode: 'HOLISTIC',
        s: [11, 20],
        an: q14Annotations,
        fb: 'Good definition, clear examples, and balanced points.',
        rubric: {
          type: 'DUAL_AO_LOR',
          awardedLevel: 'L3',
          levelLabel: 'KAA L3 / EV L2',
          awardedMarks: 11,
          maxMarks: 20,
          rubricStamp: '11/20 · KAA L3 (7/12) + EV L2 (4/8)',
          aoBreakdown: [
            { ao: 'KAA', level: 'L3', awarded: 7, max: 12 },
            { ao: 'EV', level: 'L2', awarded: 4, max: 8 },
          ],
        },
      };
      const normalized = MarkingResultParser.normalizeWireResponse(JSON.parse(JSON.stringify(q14Compact)));
      const processed = MarkingResultParser.postProcessMarkingResponse(
        normalized,
        { totalMarks: 20, questions: {} } as any,
        {},
        '14'
      );
      expect(processed.scoringMode).toBe('HOLISTIC');
      expect(processed.rubricEvaluation.scoringType).toBe('DUAL_AO_LOR');
      expect(processed.rubricEvaluation.aoBreakdown[0].awardedMarks).toBe(7);
      expect(processed.rubricEvaluation.aoBreakdown[0].maxMarks).toBe(12);
      expect(processed.rubricEvaluation.aoBreakdown[1].awardedMarks).toBe(4);
      expect(processed.rubricEvaluation.aoBreakdown[1].maxMarks).toBe(8);
      expect(processed.studentScore.awardedMarks).toBe(11);
      expect(processed.studentScore.totalMarks).toBe(20);

      // 4. ScoreAuditor normalizes Q12e `code` labels (`KAA`/`EV`) and avoids `(LL3)` on Q14 `level: 'L3'`
      const logs: string[] = [];
      const logSpy = jest.spyOn(console, 'log').mockImplementation((...args: any[]) => {
        logs.push(args.map((a) => String(a)).join(' '));
      });
      try {
        const q12eRes = ScoreAuditor.reconcileLevelOfResponseScore(
          {
            type: 'DUAL_AO_LOR',
            awardedLevel: 2,
            levelLabel: 'Level 2',
            awardedMarks: 8,
            maxMarks: 14,
            rubricStamp: '8/14 · L2 (KAA 5/8, EV 3/6)',
            aoBreakdown: [
              { code: 'KAA', label: 'Knowledge, Application & Analysis', awardedLevel: 2, awardedMarks: 5, maxMarks: 8 },
              { code: 'EV', label: 'Evaluation', awardedLevel: 2, awardedMarks: 3, maxMarks: 6 },
            ],
          },
          { awardedMarks: 8, totalMarks: 14 },
          { totalMarks: 14 },
          [],
          '12e'
        );
        expect(q12eRes.rubricEvaluation.scoringType).toBe('DUAL_AO_LOR');
        expect(q12eRes.rubricEvaluation.aoBreakdown[0].ao).toBe('KAA');
        expect(q12eRes.rubricEvaluation.aoBreakdown[1].ao).toBe('EV');
        expect(logs.some((l) => l.includes('[RUBRIC-AUDIT] Q12e') && l.includes('KAA=5/8 + EV=3/6'))).toBe(true);

        const q14Res = ScoreAuditor.reconcileLevelOfResponseScore(
          {
            type: 'DUAL_AO_LOR',
            awardedLevel: 'L3',
            levelLabel: 'KAA L3 / EV L2',
            awardedMarks: 11,
            maxMarks: 20,
            aoBreakdown: [
              { ao: 'KAA', level: 'L3', awarded: 7, max: 12 },
              { ao: 'EV', level: 'L2', awarded: 4, max: 8 },
            ],
          },
          { awardedMarks: 11, totalMarks: 20 },
          { totalMarks: 20 },
          q14Annotations,
          '14'
        );
        expect(q14Res.rubricEvaluation.rubricStamp).toContain('(L3)');
        expect(q14Res.rubricEvaluation.rubricStamp).not.toContain('(LL3)');
        expect(logs.some((l) => l.includes('[RUBRIC-AUDIT] Q14') && l.includes('(L3)') && !l.includes('(LL3)'))).toBe(true);
      } finally {
        logSpy.mockRestore();
      }

      // 5. MarkingInstructionService propagates scoringMode in BOTH return paths
      const misSource = fs.readFileSync(
        path.resolve(process.cwd(), 'services/marking/MarkingInstructionService.ts'),
        'utf8'
      );
      const returnMatches = misSource.match(/scoringMode:\s*\(annotationData as any\)\.scoringMode/g) || [];
      expect(returnMatches.length).toBeGreaterThanOrEqual(2);
    });

    it('Test 13O: separate-answer full-paper upload synthesizes omitted compulsory Q13/Q14 (26/68 -> 26/80) while keeping Page 0 circle at 14/21 and respecting attempted-only & optionalGroups', () => {
      const synthesizeFn = (QuestionBudgetResolverModule as any).synthesizeOmittedSeparateAnswerQuestions;
      expect(typeof synthesizeFn).toBe('function');

      // Reproduce WPH11/01 January 2020 (sub-1798721730809-tnmyke):
      // 17 answered/attempted questions totaling 68 marks (missing compulsory Q13=6m and Q14=6m -> 80m total).
      const existingResults = [
        { questionNumber: '1', pageIndex: 0, sourceImageIndices: [0], score: { awardedMarks: 0, totalMarks: 1, scoreText: '0/1' }, annotations: [{ action: 'cross', text: '0', pageIndex: 0 }] },
        { questionNumber: '2', pageIndex: 0, sourceImageIndices: [0], score: { awardedMarks: 1, totalMarks: 1, scoreText: '1/1' }, annotations: [{ action: 'tick', text: '+1', pageIndex: 0 }] },
        { questionNumber: '3', pageIndex: 0, sourceImageIndices: [0], score: { awardedMarks: 0, totalMarks: 1, scoreText: '0/1' }, annotations: [{ action: 'cross', text: '0', pageIndex: 0 }] },
        { questionNumber: '4', pageIndex: 0, sourceImageIndices: [0], score: { awardedMarks: 1, totalMarks: 1, scoreText: '1/1' }, annotations: [{ action: 'tick', text: '+1', pageIndex: 0 }] },
        { questionNumber: '5', pageIndex: 0, sourceImageIndices: [0], score: { awardedMarks: 1, totalMarks: 1, scoreText: '1/1' }, annotations: [{ action: 'tick', text: '+1', pageIndex: 0 }] },
        { questionNumber: '6', pageIndex: 0, sourceImageIndices: [0], score: { awardedMarks: 1, totalMarks: 1, scoreText: '1/1' }, annotations: [{ action: 'tick', text: '+1', pageIndex: 0 }] },
        { questionNumber: '7', pageIndex: 0, sourceImageIndices: [0], score: { awardedMarks: 0, totalMarks: 1, scoreText: '0/1' }, annotations: [{ action: 'cross', text: '0', pageIndex: 0 }] },
        { questionNumber: '8', pageIndex: 0, sourceImageIndices: [0], score: { awardedMarks: 1, totalMarks: 1, scoreText: '1/1' }, annotations: [{ action: 'tick', text: '+1', pageIndex: 0 }] },
        { questionNumber: '9', pageIndex: 0, sourceImageIndices: [0], score: { awardedMarks: 1, totalMarks: 1, scoreText: '1/1' }, annotations: [{ action: 'tick', text: '+1', pageIndex: 0 }] },
        { questionNumber: '10', pageIndex: 0, sourceImageIndices: [0], score: { awardedMarks: 1, totalMarks: 1, scoreText: '1/1' }, annotations: [{ action: 'tick', text: '+1', pageIndex: 0 }] },
        { questionNumber: '11', pageIndex: 0, sourceImageIndices: [0], score: { awardedMarks: 1, totalMarks: 5, scoreText: '1/5' }, annotations: [{ action: 'tick', text: '+1', pageIndex: 0 }] },
        { questionNumber: '12', pageIndex: 0, sourceImageIndices: [0], score: { awardedMarks: 6, totalMarks: 6, scoreText: '6/6' }, annotations: [{ action: 'tick', text: '+1', pageIndex: 0 }] },
        { questionNumber: '15', pageIndex: 1, sourceImageIndices: [1], score: { awardedMarks: 2, totalMarks: 8, scoreText: '2/8' }, annotations: [{ action: 'tick', text: 'B1', pageIndex: 1 }] },
        { questionNumber: '16', pageIndex: 1, sourceImageIndices: [1, 2], score: { awardedMarks: 6, totalMarks: 9, scoreText: '6/9' }, annotations: [{ action: 'tick', text: 'M1', pageIndex: 1 }] },
        { questionNumber: '17', pageIndex: 2, sourceImageIndices: [2], score: { awardedMarks: 2, totalMarks: 9, scoreText: '2/9' }, annotations: [{ action: 'tick', text: 'M1', pageIndex: 2 }] },
        { questionNumber: '18', pageIndex: 2, sourceImageIndices: [2, 3], score: { awardedMarks: 2, totalMarks: 9, scoreText: '2/9' }, annotations: [{ action: 'tick', text: '+1', pageIndex: 2 }] },
        { questionNumber: '19', pageIndex: 3, sourceImageIndices: [3], score: { awardedMarks: 0, totalMarks: 12, scoreText: '0/12' }, annotations: [{ action: 'cross', text: '0', pageIndex: 3 }] },
      ];

      const questionsByBase = new Map<string, any>([
        ['13', { baseQNum: '13', text: 'A book of length l and weight W is positioned on a shelf. (Total for Question 13 = 6 marks)', subQuestionsMap: new Map(), printedMarks: 6 }],
        ['14', { baseQNum: '14', text: 'When concrete is placed under stress, cracks may form. (Total for Question 14 = 6 marks)', subQuestionsMap: new Map(), printedMarks: 6 }],
      ]);

      const inputMarkingScheme = {
        examDetails: { paperTotalMarks: 80 },
        subQuestionMaxScores: {
          '13': 6,
          '13a': 1,
          '13b': 3,
          '13c': 2,
          '14': 6,
        },
        questions: {
          '13': { totalMarks: 6, questionText: 'Book on shelf' },
          '14': { totalMarks: 6, questionText: 'Concrete glue capsules' },
        },
      };

      const synth = synthesizeFn({
        existingResults,
        ejectedReferencePaperMeta: {
          coverTotalMarks: 80,
          questionsByBase,
          optionalGroups: [],
        },
        inputMarkingScheme,
        digitalPaperStructure: null,
        isScopedMarking: false,
      });

      expect(synth.addedMarks).toBe(12);
      expect(synth.targetPaperTotal).toBe(80);
      expect(synth.synthesizedResults.map((r: any) => r.questionNumber)).toEqual(['13', '14']);
      expect(synth.synthesizedResults[0].score).toEqual({ awardedMarks: 0, totalMarks: 6, scoreText: '0/6' });
      expect(synth.synthesizedResults[1].score).toEqual({ awardedMarks: 0, totalMarks: 6, scoreText: '0/6' });
      expect(synth.synthesizedResults[0].pageIndex).toBe(-1);
      expect(synth.synthesizedResults[0].isOmittedFromSeparateAnswer).toBe(true);

      const combined = [...existingResults, ...synth.synthesizedResults].sort(
        (a: any, b: any) => getQuestionSortValue(a.questionNumber) - getQuestionSortValue(b.questionNumber)
      );
      const overall = calculateOverallScore(combined as any);
      expect(overall.overallScore).toBe(26);
      expect(overall.totalPossibleScore).toBe(80);
      expect(overall.overallScoreText).toBe('26/80');

      // Off-page omitted Q13/Q14 must NEVER pollute Page 0's top-right circle (stays 14/21)
      const firstPageScores = calculateQuestionFirstPageScores(combined as any, { questions: [] });
      expect(firstPageScores.get(0)?.[0]?.awarded).toBe(14);
      expect(firstPageScores.get(0)?.[0]?.total).toBe(21);
      const perPageScores = calculatePerPageScores(combined as any, { questions: [] });
      expect(perPageScores[0]?.awarded).toBe(14);
      expect(perPageScores[0]?.total).toBe(21);

      // Scoped / attempted-only MUST skip synthesizing omitted compulsory questions
      const scopedSynth = synthesizeFn({
        existingResults,
        ejectedReferencePaperMeta: { coverTotalMarks: 80, questionsByBase, optionalGroups: [] },
        inputMarkingScheme,
        digitalPaperStructure: null,
        isScopedMarking: true,
      });
      expect(scopedSynth.synthesizedResults).toHaveLength(0);

      // Partial practice upload (only 2 questions attempted) MUST NOT inject the rest of the paper
      const partialSynth = synthesizeFn({
        existingResults: existingResults.slice(0, 2),
        ejectedReferencePaperMeta: { coverTotalMarks: 80, questionsByBase, optionalGroups: [] },
        inputMarkingScheme,
        digitalPaperStructure: null,
        isScopedMarking: false,
      });
      expect(partialSynth.synthesizedResults).toHaveLength(0);

      // Optional-choice group (choose 1 of [Q13, Q14]) must NOT inject unchosen Q14
      const optionalSynth = synthesizeFn({
        existingResults: [
          ...existingResults,
          { questionNumber: '13', pageIndex: 1, sourceImageIndices: [1], score: { awardedMarks: 4, totalMarks: 6, scoreText: '4/6' }, annotations: [] },
        ],
        ejectedReferencePaperMeta: {
          coverTotalMarks: 74,
          questionsByBase,
          optionalGroups: [{ choose: 1, questions: ['13', '14'] }],
        },
        inputMarkingScheme: { ...inputMarkingScheme, examDetails: { paperTotalMarks: 74 } },
        digitalPaperStructure: null,
        isScopedMarking: false,
      });
      expect(optionalSynth.synthesizedResults).toHaveLength(0);
    });

    it('Test 13P: loose handwritten script anchoring blocks formula-line [QT Q6] hijack, preserves horizontal MCQ rows, and prevents HEADER-DETACH on handwritten answers', () => {
      // 1. Formula line `6 nurv, 6 × ...` must NOT be matched as Q6 header
      const isFormulaFn = (MarkingZoneService as any).isMathematicalFormulaLine;
      expect(typeof isFormulaFn).toBe('function');
      expect(isFormulaFn('6 nurv, \\( 6 \\times (8.9 \\times 10^{-4}) \\times \\pi = 2.52 \\times 10^{-5} \\mathrm{N} \\)')).toBe(true);
      expect(isFormulaFn('6 A ball is travelling horizontally at a speed of 7.0 m/s.')).toBe(false);
      expect(isFormulaFn('(6) A')).toBe(false);

      const pageDims = new Map<number, { width: number; height: number }>([[0, { width: 1654, height: 2339 }]]);
      const blocks: any[] = [
        { id: 'p0_ocr_4', pageIndex: 0, text: '(3) A', coordinates: { x: 250, y: 260, width: 100, height: 40 } },
        { id: 'p0_ocr_6', pageIndex: 0, text: '(4) D (5) D', coordinates: { x: 450, y: 260, width: 200, height: 40 } },
        { id: 'p0_ocr_7', pageIndex: 0, text: '(6) A', coordinates: { x: 920, y: 260, width: 90, height: 40 } },
        { id: 'p0_ocr_26', pageIndex: 0, text: '6 nurv, \\( 6 \\times (8.9 \\times 10^{-4}) \\times \\pi \\times (0.5) \\times (3 \\times 10^{-3}) = 2.52 \\times 10^{-5} \\mathrm{N} \\)', coordinates: { x: 120, y: 1735, width: 1100, height: 55 } },
      ];
      const detectedZones = MarkingZoneService.detectSemanticZones(
        blocks,
        pageDims,
        [{ label: '6', text: 'Which expression gives the time of contact t?', targetPages: [0] }]
      );
      expect(detectedZones['6']).toBeDefined();
      expect(blocks.find((b) => b.id === 'p0_ocr_26')?._isInstruction).not.toBe(true);
      expect(blocks.find((b) => b.id === 'p0_ocr_7')?._isInstruction).toBe(true);

      // 2. Horizontal MCQ rows (Q3 y=258, Q4 y=255) must NOT trigger vertical ZONE-TIGHTEN collapse
      const rowZones = MarkingZoneService.refineZones({
        '3': [{ label: '3', pageIndex: 0, startY: 250, endY: 348, origH: 2339 }],
        '4': [{ label: '4', pageIndex: 0, startY: 255, endY: 348, origH: 2339 }],
      });
      expect(rowZones['3'][0].endY).toBe(348);

      const archZones = ZoneArchitect.detectAndRefineZones(
        {
          questionNumber: '3',
          sourcePages: [0],
          mathBlocks: [],
          semanticZones: {
            '3': [{ label: '3', pageIndex: 0, startY: 250, endY: 348, origH: 2339 }],
            '4': [{ label: '4', pageIndex: 0, startY: 255, endY: 348, origH: 2339 }],
          },
        } as any,
        pageDims
      );
      expect(archZones['3'][0].endY).toBe(348);

      // 3. HEADER-DETACH must NOT sever handwritten student answers like "(12) Laminar flow"
      const hwAnswerBlock = {
        id: 'p0_ocr_21',
        pageIndex: 0,
        text: '(12) Laminar flow',
        _isInstruction: true,
        coordinates: { x: 100, y: 1300, width: 320, height: 50 },
      };
      const printedHeaderBlock = {
        id: 'p0_ocr_99',
        pageIndex: 0,
        text: '[PRINTED_INSTRUCTION [Q12a]] State one other condition for Stokes law.',
        _isInstruction: true,
        coordinates: { x: 100, y: 1200, width: 800, height: 50 },
      };
      const linked = AnnotationLinker.resolveLinksWithZones(
        [
          {
            action: 'tick',
            text: '+1',
            subQuestion: '12a',
            line_id: 'p0_q12_line_1',
            linked_ocr_id: 'p0_ocr_21',
            ocr_match_status: 'MATCHED',
            pageIndex: 0,
          },
          {
            action: 'tick',
            text: '+1',
            subQuestion: '12b',
            line_id: 'p0_q12_line_2',
            linked_ocr_id: 'p0_ocr_99',
            ocr_match_status: 'MATCHED',
            pageIndex: 0,
          },
        ],
        {
          '12a': [{ label: '12a', pageIndex: 0, startY: 1250, endY: 1400, headerBlockId: 'p0_ocr_21' }],
          '12b': [{ label: '12b', pageIndex: 0, startY: 1180, endY: 1600, headerBlockId: 'p0_ocr_99' }],
        },
        [hwAnswerBlock, printedHeaderBlock],
        [],
        '12',
        [
          { line_id: 'p0_q12_line_1', text: 'Laminar flow', pageIndex: 0 },
          { line_id: 'p0_q12_line_2', text: 'W = mg', pageIndex: 0 },
        ],
        pageDims
      );
      expect(linked[0].linked_ocr_id).toBe('p0_ocr_21');
      expect(linked[0].ocr_match_status).toBe('MATCHED');
      expect(linked[1].linked_ocr_id).not.toBe('p0_ocr_99');
    });

    it('Test 13Q: page-level coordinate scale normalization prevents top-margin continuation lines from teleporting to 45%/85%', () => {
      // Reproduce sub-1798717678816-xp2rnc continuation page (0-1000 scale):
      // Top 2 lines have y=45, h=25 (sum=70 <= 105) and y=85, h=20 (sum=105 <= 105),
      // while later lines on the same page have y=120..830 (>100).
      const parsed = (ClassificationService as any).parseQuestionsFromResponse({
        pages: [
          {
            questions: [
              {
                qn: '4',
                pageIndex: 1,
                w: [
                  { t: 'reasoning for the hunt as the adjective essential', p: [80, 45, 700, 25] },
                  { t: 'the reader that the narwhals are not being hunted for', p: [80, 85, 700, 20] },
                  { t: 'sport or for fun but as a means of survival', p: [80, 125, 700, 25] },
                  { t: 'which creates tension and worry in', p: [80, 830, 700, 25] },
                ],
              },
            ],
          },
        ],
      });
      const lines = parsed[0].studentWorkLines;
      expect(lines).toHaveLength(4);
      // Every line on the page MUST be uniformly normalized to 0-100%
      expect(lines[0].position.y).toBeCloseTo(4.5, 2);
      expect(lines[1].position.y).toBeCloseTo(8.5, 2);
      expect(lines[2].position.y).toBeCloseTo(12.5, 2);
      expect(lines[3].position.y).toBeCloseTo(83.0, 2);
      // Monotonic top-to-bottom order preserved
      expect(lines[0].position.y).toBeLessThan(lines[1].position.y);
      expect(lines[1].position.y).toBeLessThan(lines[2].position.y);
      expect(lines[2].position.y).toBeLessThan(lines[3].position.y);
      // Multi-page separation: a second page that legitimately uses 0-100% MUST NOT be divided by 10
      const multiPage = (ClassificationService as any).parseQuestionsFromResponse({
        pages: [
          {
            questions: [
              { qn: '4', pageIndex: 1, w: [{ t: 'top line', p: [80, 45, 700, 25] }, { t: 'bottom', p: [80, 830, 700, 25] }] },
            ],
          },
          {
            questions: [
              { qn: '4', pageIndex: 2, w: [{ t: 'pct top', p: [8, 12, 70, 3] }, { t: 'pct mid', p: [8, 45, 70, 3] }] },
            ],
          },
        ],
      });
      expect(multiPage[0].studentWorkLines[0].position.y).toBeCloseTo(4.5, 2);
      expect(multiPage[1].studentWorkLines[0].position.y).toBeCloseTo(12, 2);
      expect(multiPage[1].studentWorkLines[1].position.y).toBeCloseTo(45, 2);
    });

    it('Test 13R: rejects out-of-scope linked_ocr_id in AnnotationLinker and tightens same-row zones to next row below', () => {
      const pageDims = new Map<number, { width: number; height: number }>([[0, { width: 1814, height: 2500 }]]);

      // (a) AnnotationLinker rejects out-of-scope linked_ocr_id ('p0_ocr_26') not present in allowed blocks on page 0
      // while preserving visual_drawing_1 IDs and not_attempted annotations.
      const linked = AnnotationLinker.resolveLinksWithZones(
        [
          {
            action: 'tick',
            text: '+1',
            subQuestion: '6',
            line_id: 'p0_q6_line_1',
            linked_ocr_id: 'p0_ocr_26',
            ocr_match_status: 'MATCHED',
            pageIndex: 0,
          },
          {
            action: 'tick',
            text: '+1',
            subQuestion: '6',
            line_id: 'p0_q6_line_1',
            linked_ocr_id: 'visual_drawing_1',
            ocr_match_status: 'MATCHED',
            pageIndex: 0,
          },
          {
            action: 'not_attempted',
            text: '0/1',
            subQuestion: '6',
            line_id: 'p0_q6_line_1',
            linked_ocr_id: 'p0_ocr_99',
            ocr_match_status: 'MATCHED',
            pageIndex: 0,
          },
        ],
        {
          '6': [{ label: '6', pageIndex: 0, startY: 200, endY: 365 }],
        },
        [
          {
            id: 'p0_ocr_7',
            text: '(6) A [QT Q6]',
            pageIndex: 0,
            isHandwritten: true,
            coordinates: { x: 800, y: 260, width: 120, height: 40 },
          },
        ],
        [],
        '6',
        [{ line_id: 'p0_q6_line_1', text: 'A', pageIndex: 0 }],
        pageDims
      );
      expect(linked[0].ocr_match_status).toBe('UNMATCHED');
      expect(linked[0].linked_ocr_id).toBeNull();
      expect(linked[1].ocr_match_status).toBe('MATCHED');
      expect(linked[1].linked_ocr_id).toBe('visual_drawing_1');
      expect(linked[2].ocr_match_status).toBe('MATCHED');
      expect(linked[2].linked_ocr_id).toBe('p0_ocr_99');

      // (b) MarkingZoneService.refineZones tightens horizontal same-row zones (Q5, Q6, Q7)
      // to the first subsequent zone strictly below (Q10 at y=365), not just immediate neighbor.
      const refined = MarkingZoneService.refineZones({
        '5': [{ label: '5', pageIndex: 0, startY: 260, endY: 2350, origH: 2500 }],
        '6': [{ label: '6', pageIndex: 0, startY: 265, endY: 2350, origH: 2500 }],
        '7': [{ label: '7', pageIndex: 0, startY: 260, endY: 2350, origH: 2500 }],
        '10': [{ label: '10', pageIndex: 0, startY: 365, endY: 450, origH: 2500 }],
      });
      expect(refined['5'][0].endY).toBe(365);
      expect(refined['6'][0].endY).toBe(365);
      expect(refined['7'][0].endY).toBe(365);
      expect(refined['10'][0].endY).toBe(450);
    });

    it('Test 13S: resolvePreInspectCachedGeometryForPage uses PDF-local _localPdfPageIndex without stealing wrong pages via global index', () => {
      const reusedByFileAndPage = new Map<string, any>([
        ['0:0', { is_acceptable_quality: true, has_handwriting: true, is_cover_page: false }],
        ['4:0', { is_acceptable_quality: true, has_handwriting: false, is_cover_page: true }],
        ['4:2', { is_acceptable_quality: true, has_handwriting: false, has_printed_questions: true, is_cover_page: false, is_marking_scheme: false }],
        ['4:12', { is_acceptable_quality: true, has_handwriting: true, is_cover_page: false }],
      ]);

      // 1. Global idx=4 (_localPdfPageIndex=0) hits '4:0' (cover)
      expect(
        resolvePreInspectCachedGeometryForPage({
          reusedByFileAndPage,
          fileIdx: 4,
          idx: 4,
          isPdfSource: true,
          stdPage: { pageIndex: 4, _rawPageIndex: 4, _localPdfPageIndex: 0 },
        })?.is_cover_page
      ).toBe(true);

      // 2. Global idx=6 (_localPdfPageIndex=2) returns undefined because 96-DPI interior printed-question PDF
      // pages with has_handwriting=false must be re-verified at 220 DPI (prevents dropping small MCQ ticks).
      expect(
        resolvePreInspectCachedGeometryForPage({
          reusedByFileAndPage,
          fileIdx: 4,
          idx: 6,
          isPdfSource: true,
          stdPage: { pageIndex: 6, _rawPageIndex: 6, _localPdfPageIndex: 2 },
        })
      ).toBeUndefined();

      // 3. Global idx=12 (_localPdfPageIndex=8) MUST return undefined (never steal '4:12'!)
      expect(
        resolvePreInspectCachedGeometryForPage({
          reusedByFileAndPage,
          fileIdx: 4,
          idx: 12,
          isPdfSource: true,
          stdPage: { pageIndex: 12, _rawPageIndex: 12, _localPdfPageIndex: 8 },
        })
      ).toBeUndefined();

      // 4. Global idx=16 (_localPdfPageIndex=12) hits '4:12' (has_handwriting: true)
      expect(
        resolvePreInspectCachedGeometryForPage({
          reusedByFileAndPage,
          fileIdx: 4,
          idx: 16,
          isPdfSource: true,
          stdPage: { pageIndex: 16, _rawPageIndex: 16, _localPdfPageIndex: 12 },
        })?.has_handwriting
      ).toBe(true);

      // 5. Loose image (isPdfSource=false, fileIdx=0, idx=0) still hits '0:0'
      expect(
        resolvePreInspectCachedGeometryForPage({
          reusedByFileAndPage,
          fileIdx: 0,
          idx: 0,
          isPdfSource: false,
          stdPage: { pageIndex: 0 },
        })?.has_handwriting
      ).toBe(true);
    });

    it('Test 13T: Generic visual-diagram MCQs are isolated from POINT-BATCH and verified blindly via ULTRA_HIGH 2nd-pass', async () => {
      const q10Text = 'Two forces F_1 and F_2 act on an object, as shown. Which of the following is a correctly drawn scaled vector diagram for the resultant R of the forces F_1 and F_2? (Total for Question 10 = 1 mark)';
      const q10OcrBlocks = [
        { id: 'p0_ocr_0', text: '[QT Q10]' },
        { id: 'p0_ocr_2', text: 'A' },
        { id: 'p0_ocr_4', text: 'B' },
        { id: 'p0_ocr_6', text: 'C' },
        { id: 'p0_ocr_8', text: 'D' },
        { id: 'p0_ocr_9', text: 'TOTAL FOR SECTION A = 10 MARKS' },
      ];
      const q1Text = 'Which of the following is a scalar quantity? (Total for Question 1 = 1 mark)';
      const q1OcrBlocks = [
        { id: 'p0_ocr_5', text: '[QT Q1]' },
        { id: 'p0_ocr_7', text: 'A weight' },
        { id: 'p0_ocr_9', text: 'B momentum' },
        { id: 'p0_ocr_11', text: 'C terminal velocity' },
        { id: 'p0_ocr_13', text: 'D kinetic energy' },
      ];

      // Detection matrix
      expect(
        isGenericVisualDiagramMcq({
          isGeneric: true,
          totalMarks: 1,
          subQuestionCount: 0,
          questionText: q10Text,
          studentWorkText: '[ID: p0_q10_line_1] [selected] C',
          rawOcrBlocks: q10OcrBlocks,
        })
      ).toBe(true);
      expect(
        isGenericVisualDiagramMcq({
          isGeneric: false,
          totalMarks: 1,
          subQuestionCount: 0,
          questionText: q10Text,
          studentWorkText: '[ID: p0_q10_line_1] [selected] C',
          rawOcrBlocks: q10OcrBlocks,
        })
      ).toBe(false);
      expect(
        isGenericVisualDiagramMcq({
          isGeneric: true,
          totalMarks: 1,
          subQuestionCount: 0,
          questionText: q1Text,
          studentWorkText: '[ID: p0_q1_line_1] [selected] D: kinetic energy',
          rawOcrBlocks: q1OcrBlocks,
        })
      ).toBe(false);
      expect(
        isGenericVisualDiagramMcq({
          isGeneric: true,
          totalMarks: 6,
          subQuestionCount: 3,
          questionText: 'A diagram is shown.',
          studentWorkText: 'working',
        })
      ).toBe(false);

      // Selected letter extraction (ignores crossed out, rejects multi-select)
      expect(extractStudentSelectedMcqLetter('[ID: p0_q10_line_1] [selected] C')).toBe('C');
      expect(extractStudentSelectedMcqLetter('[crossed out] A: 1\n[selected] B: 2')).toBe('B');
      expect(extractStudentSelectedMcqLetter('[selected] A\n[selected] C')).toBeNull();
      expect(extractStudentSelectedMcqLetter('no option chosen')).toBeNull();

      // POINT-BATCH isolation: Q10 excluded, Q1 stays eligible
      const makeTask = (qNum: string, qText: string, work: string, blocks: any[]) => ({
        questionNumber: qNum,
        questionText: qText,
        sourcePages: [0],
        imageData: 'data:image/jpeg;base64,fake',
        images: ['data:image/jpeg;base64,fake'],
        classificationStudentWork: work,
        mathBlocks: blocks,
        markingScheme: {
          questionNumber: qNum,
          totalMarks: 1,
          isGeneric: true,
          subject: 'Physics',
          marks: [{ mark: 'B1', answer: 'generic' }],
        },
      });
      expect(
        MarkingExecutorModule.isEligiblePointBasedBatchTask(
          makeTask('10', q10Text, '[ID: p0_q10_line_1] [selected] C', q10OcrBlocks) as any
        )
      ).toBe(false);
      expect(
        MarkingExecutorModule.isEligiblePointBasedBatchTask(
          makeTask('1', q1Text, '[ID: p0_q1_line_1] [selected] D: kinetic energy', q1OcrBlocks) as any
        )
      ).toBe(true);

      // SecondPassVerifier trigger logic
      expect(
        SecondPassVerifier.shouldTrigger({
          questionId: '10',
          isLoRQuestion: false,
          totalMarks: 1,
          firstPassAwardedMarks: 0,
          isGenericVisualDiagramMcq: true,
          studentSelectedOption: 'C',
          forceEnableInTest: true,
        })
      ).toEqual({ trigger: true, reason: 'generic_visual_mcq_disagreement' });

      expect(
        SecondPassVerifier.shouldTrigger({
          questionId: '10',
          isLoRQuestion: false,
          totalMarks: 1,
          firstPassAwardedMarks: 1,
          isGenericVisualDiagramMcq: true,
          studentSelectedOption: 'C',
          forceEnableInTest: true,
        })
      ).toEqual({ trigger: false });

      expect(
        SecondPassVerifier.shouldTrigger({
          questionId: '1',
          isLoRQuestion: false,
          totalMarks: 1,
          firstPassAwardedMarks: 0,
          isGenericVisualDiagramMcq: false,
          studentSelectedOption: 'C',
          forceEnableInTest: true,
        })
      ).toEqual({ trigger: false });

      // Blind 2nd-pass overturn (Pass 1 wrong 0/1 -> blind solve confirms C -> 1/1)
      const chatSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValueOnce({
        content: JSON.stringify({
          correctOption: 'C',
          confidence: 'high',
          stemSummary: 'F1 right, F2 down-left',
          optionCheck: { A: 'closed loop', B: 'wrong length', C: 'tip-to-tail R down-right', D: 'wrong tail' },
          shortReason: 'Tip-to-tail resultant R points down-right',
        }),
        usageTokens: 1200,
      });

      const overturn = await SecondPassVerifier.verifyIfEligible({
        questionId: '10',
        isLoRQuestion: false,
        totalMarks: 1,
        firstPassAwardedMarks: 0,
        isGenericVisualDiagramMcq: true,
        studentSelectedOption: 'C',
        zoomedDiagramImage: 'data:image/webp;base64,zoomedcrop',
        pageImages: ['data:image/webp;base64,fullpage'],
        questionText: q10Text,
        studentWorkText: '[selected] C',
        firstPassFeedback: 'Resultant arrow reversed; correct diagram is A',
        forceEnableInTest: true,
      });

      expect(chatSpy).toHaveBeenCalledTimes(1);
      const [, userPromptArg, imagesArg, , , , , thinkingArg, callOptsArg] = chatSpy.mock.calls[0];
      expect(userPromptArg).not.toContain('[selected]');
      expect(userPromptArg).not.toContain('Resultant arrow reversed');
      expect(userPromptArg).not.toContain('Option C');
      expect(imagesArg).toEqual(['data:image/webp;base64,zoomedcrop', 'data:image/webp;base64,fullpage']);
      expect(thinkingArg).toBe('HIGH');
      expect(callOptsArg?.imageMediaResolutions).toEqual(['ULTRA_HIGH', 'ULTRA_HIGH']);
      expect(overturn.adjusted).toBe(true);
      expect(overturn.awardedMarks).toBe(1);
      expect(overturn.scoreText).toBe('1/1');
      expect(overturn.verifiedCorrectOption).toBe('C');

      // Blind 2nd-pass confirms student wrong (returns A != C -> stays 0/1)
      chatSpy.mockResolvedValueOnce({
        content: JSON.stringify({
          correctOption: 'A',
          confidence: 'high',
          stemSummary: 'F1 right, F2 down-left',
          optionCheck: { A: 'tip-to-tail correct', C: 'reversed arrow' },
          shortReason: 'Option A shows the correct resultant',
        }),
        usageTokens: 1100,
      });
      const confirmedWrong = await SecondPassVerifier.verifyIfEligible({
        questionId: '10',
        isLoRQuestion: false,
        totalMarks: 1,
        firstPassAwardedMarks: 0,
        isGenericVisualDiagramMcq: true,
        studentSelectedOption: 'C',
        pageImages: ['data:image/webp;base64,fullpage'],
        questionText: q10Text,
        studentWorkText: '[selected] C',
        forceEnableInTest: true,
      });
      expect(confirmedWrong.adjusted).toBe(false);
      expect(confirmedWrong.awardedMarks).toBe(0);
      expect(confirmedWrong.scoreText).toBe('0/1');
      chatSpy.mockRestore();

      // Physics calibration pack registered
      const physicsPack = SubjectProfilesModule.resolveSubjectCalibrationPack('Physics');
      expect(physicsPack).not.toBeNull();
      expect(physicsPack!.subjectKey).toBe('PHYSICS');
      expect(physicsPack!.promptAddendum).toMatch(/vector/i);
    });

    it('Test 13U: ImageGeometryService compact key iq preserves pq and PhotoQualityService rates camera photos vs digital PDFs', () => {
      const expanded = ImageGeometryService.expandCompactGeometryItem({
        ok: true,
        s: 'US',
        sn: 'Physics',
        hw: true,
        pq: true,
        iq: ['angled', 'dim_lighting', 'invalid_tag_should_strip'],
      });
      expect(expanded.has_printed_questions).toBe(true);
      expect(expanded.photo_quality_issues).toEqual(['angled', 'dim_lighting']);

      const emptyExpanded = ImageGeometryService.expandCompactGeometryItem({
        ok: true,
        s: 'US',
        pq: true,
      });
      expect(emptyExpanded.has_printed_questions).toBe(true);
      expect(emptyExpanded.photo_quality_issues).toEqual([]);

      // Digital PDF must always return isDigitalPdf=true, rating='good', issues=[]
      const digitalPdfRes = PhotoQualityService.analyze({
        isDigitalPdf: true,
        geometryResults: [{ is_acceptable_quality: true, photo_quality_issues: ['angled'] }],
        standardizedPages: [{ pageIndex: 0, width: 700, height: 900, captureMetrics: { width: 700, height: 900, meanLuminance: 100, contrastStdDev: 20 } }],
        allQuestionResults: [{ questionNumber: '10', pageIndex: 0 }],
      });
      expect(digitalPdfRes.isDigitalPdf).toBe(true);
      expect(digitalPdfRes.rating).toBe('good');
      expect(digitalPdfRes.issues).toEqual([]);

      // Angled / dim smartphone photo flagged as 'fair' with Page 7 · Q10
      const cameraRes = PhotoQualityService.analyze({
        isDigitalPdf: false,
        geometryResults: [
          { is_acceptable_quality: true, photo_quality_issues: [] },
          { is_acceptable_quality: true, photo_quality_issues: ['angled'] },
        ],
        standardizedPages: [
          { pageIndex: 0, width: 1500, height: 2000, captureMetrics: { width: 1500, height: 2000, meanLuminance: 220, contrastStdDev: 35 } },
          { pageIndex: 6, width: 1500, height: 2000, captureMetrics: { width: 1500, height: 2000, meanLuminance: 130, contrastStdDev: 32 } },
        ],
        allQuestionResults: [
          { questionNumber: '1', pageIndex: 0 },
          { questionNumber: '10', pageIndex: 6 },
        ],
      });
      expect(cameraRes.isDigitalPdf).toBe(false);
      expect(cameraRes.rating).toBe('fair');
      expect(cameraRes.affectedPageCount).toBe(1);
      expect(cameraRes.issues[0].pageNumber).toBe(7);
      expect(cameraRes.issues[0].questions).toEqual(['10']);
      expect(cameraRes.issues[0].reasons).toEqual(expect.arrayContaining(['angled', 'dim_lighting']));
      expect(cameraRes.tip).not.toMatch(/\brubric\b/i);

      // Clean bright flat photos -> 'good'
      const cleanCameraRes = PhotoQualityService.analyze({
        isDigitalPdf: false,
        geometryResults: [{ is_acceptable_quality: true, photo_quality_issues: [] }],
        standardizedPages: [{ pageIndex: 0, width: 1500, height: 2000, captureMetrics: { width: 1500, height: 2000, meanLuminance: 230, contrastStdDev: 30 } }],
        allQuestionResults: [{ questionNumber: '1', pageIndex: 0 }],
      });
      expect(cleanCameraRes.rating).toBe('good');
      expect(cleanCameraRes.affectedPageCount).toBe(0);
    });

    it('Test 13V: deducts unattempted sub-question printed marks in Generic Mode and clears stale coverMeta on scheme mismatch', () => {
      // 1. Bug 1 (Q10b under "Only mark attempted questions" with incomplete Generic subQuestionMaxScores)
      const excluded: Array<{ subQuestion: string; reason: string; maxMarks?: number }> = [];
      const seen = new Set<string>();
      const q10Task = {
        isScopedMarking: true,
        markingScheme: {
          isGeneric: true,
          totalMarks: 5,
          subQuestionMaxScores: {},
          subQuestionTexts: {
            '10ai': 'Use the information in the table to complete the box plot.',
            '10aii': 'Use the information in the box plot to complete the table. (3)',
            '10b': 'Work out an estimate for the number of days Bernie saw more than 300 people. (2)',
          },
        },
      };
      const res = MarkingExecutorModule.applyScopedSubQuestionDenominatorReduction({
        task: q10Task,
        questionId: '10',
        parsedScore: { awardedMarks: 2, totalMarks: 5, scoreText: '2/5' },
        finalAnnotations: [
          { subQuestion: '10aii', action: 'tick', text: 'B1' },
          { subQuestion: '10ai', action: 'tick', text: 'B1' },
          { subQuestion: '10ai', action: 'cross', text: 'A0' },
        ],
        skippedSubQuestionsInScopedMode: new Set(['10b']),
        excludedSubQuestionsInScopedMode: excluded,
        seenExcludedKeys: seen,
      });
      expect(res.parsedScore.totalMarks).toBe(3);
      expect(res.parsedScore.scoreText).toBe('2/3');
      expect(excluded).toEqual(
        expect.arrayContaining([expect.objectContaining({ subQuestion: '10b', maxMarks: 2 })])
      );

      // Safety guard: never deduct a printed mark >= totalMarks (would drop denominator <= 0)
      const guardedTask = {
        isScopedMarking: true,
        markingScheme: {
          isGeneric: true,
          totalMarks: 2,
          subQuestionMaxScores: {},
          subQuestionTexts: { '10b': 'Estimate (2)' },
        },
      };
      const guardedRes = MarkingExecutorModule.applyScopedSubQuestionDenominatorReduction({
        task: guardedTask,
        questionId: '10',
        parsedScore: { awardedMarks: 0, totalMarks: 2, scoreText: '0/2' },
        finalAnnotations: [],
        skippedSubQuestionsInScopedMode: new Set(['10b']),
        excludedSubQuestionsInScopedMode: [],
        seenExcludedKeys: new Set(),
      });
      expect(guardedRes.parsedScore.totalMarks).toBe(2);

      // 2. Bug 2B: clear stale Pre-Inspect coverMeta when SCHEME-VERIFY-GUARD rejects paper without physical cover
      expect(
        SchemeAndReindexRunnerModule.shouldClearCoverMetaAfterSchemeMismatch({
          schemeRejectedByAlignmentGuard: true,
          geometryResults: [{ is_cover_page: false }, { is_cover_page: false }],
        })
      ).toBe(true);
      expect(
        SchemeAndReindexRunnerModule.shouldClearCoverMetaAfterSchemeMismatch({
          schemeRejectedByAlignmentGuard: true,
          geometryResults: [{ is_cover_page: true }, { is_cover_page: false }],
        })
      ).toBe(false);
      expect(
        SchemeAndReindexRunnerModule.shouldClearCoverMetaAfterSchemeMismatch({
          schemeRejectedByAlignmentGuard: false,
          geometryResults: [{ is_cover_page: false }],
        })
      ).toBe(false);
    });

    it('Test 13W: enforces 4-pillar holistic small uploads, bidirectional orphan sub-question merging, footer-total anti-leak, and Economics subject authority', () => {
      // Pillar 1: shouldUseDirectSmallBatchClassification
      const shouldDirectFn = (ClassificationServiceModule as any).shouldUseDirectSmallBatchClassification;
      expect(typeof shouldDirectFn).toBe('function');
      expect(
        shouldDirectFn({
          imageCount: 3,
          isMapperMocked: false,
          isVerbatimProse: false,
          env: { NODE_ENV: 'production' },
        })
      ).toBe(true);
      expect(
        shouldDirectFn({
          imageCount: 3,
          isMapperMocked: false,
          isVerbatimProse: false,
          env: { NODE_ENV: 'test', FORCE_SMALL_UPLOAD_DIRECT_BATCH: 'true' },
        })
      ).toBe(true);
      // Safety guards
      expect(
        shouldDirectFn({
          imageCount: 6,
          isMapperMocked: false,
          isVerbatimProse: false,
          env: { NODE_ENV: 'production' },
        })
      ).toBe(false);
      expect(
        shouldDirectFn({
          imageCount: 3,
          isMapperMocked: false,
          isVerbatimProse: true,
          env: { NODE_ENV: 'production' },
        })
      ).toBe(false);
      expect(
        shouldDirectFn({
          imageCount: 3,
          isMapperMocked: true,
          isVerbatimProse: false,
          env: { NODE_ENV: 'production' },
        })
      ).toBe(false);
      expect(
        shouldDirectFn({
          imageCount: 3,
          isMapperMocked: false,
          isVerbatimProse: false,
          env: { NODE_ENV: 'production', DISABLE_SMALL_UPLOAD_MAPPER_SKIP: 'true' },
        })
      ).toBe(false);
      expect(
        shouldDirectFn({
          imageCount: 3,
          isMapperMocked: false,
          isVerbatimProse: false,
          env: { NODE_ENV: 'test' },
        })
      ).toBe(false);

      // Pillar 2A: ClassificationMapper.resolveBareSubQuestionInheritance
      const resolveBareFn = (ClassificationMapper as any).resolveBareSubQuestionInheritance;
      expect(typeof resolveBareFn).toBe('function');
      const forwardMapped = resolveBareFn([
        { pageIndex: 0, category: 'questionAnswer', questions: [{ questionNumber: 'e' }], flatQuestions: ['e'] },
        { pageIndex: 1, category: 'questionAnswer', questions: [{ questionNumber: 'e' }], flatQuestions: ['e'] },
        { pageIndex: 2, category: 'questionAnswer', questions: [{ questionNumber: '7', subQuestions: ['e'] }], flatQuestions: ['7e'] },
      ]);
      expect(forwardMapped.map((p: any) => p.flatQuestions)).toEqual([['7e'], ['7e'], ['7e']]);
      expect(forwardMapped.map((p: any) => p.questions[0])).toEqual([
        { questionNumber: '7', subQuestions: ['e'] },
        { questionNumber: '7', subQuestions: ['e'] },
        { questionNumber: '7', subQuestions: ['e'] },
      ]);

      const backwardMapped = resolveBareFn([
        { pageIndex: 0, category: 'questionAnswer', questions: [{ questionNumber: '7', subQuestions: ['d'] }], flatQuestions: ['7d'] },
        { pageIndex: 1, category: 'questionAnswer', questions: [{ questionNumber: 'e' }], flatQuestions: ['e'] },
        { pageIndex: 2, category: 'questionAnswer', questions: [{ questionNumber: 'e' }], flatQuestions: ['e'] },
      ]);
      expect(backwardMapped.map((p: any) => p.flatQuestions)).toEqual([['7d'], ['7e'], ['7e']]);

      // Safety guard: standalone new answer is NOT merged; distinct numbered questions untouched
      const guardedMapped = resolveBareFn([
        { pageIndex: 0, category: 'questionAnswer', isStandaloneNewAnswer: true, questions: [{ questionNumber: 'e' }], flatQuestions: ['e'] },
        { pageIndex: 1, category: 'questionAnswer', questions: [{ questionNumber: '7', subQuestions: ['e'] }], flatQuestions: ['7e'] },
      ]);
      expect(guardedMapped[0].flatQuestions).toEqual(['e']);
      const distinctMapped = resolveBareFn([
        { pageIndex: 0, category: 'questionAnswer', questions: [{ questionNumber: '1', subQuestions: ['a'] }], flatQuestions: ['1a'] },
        { pageIndex: 1, category: 'questionAnswer', questions: [{ questionNumber: '2', subQuestions: ['a'] }], flatQuestions: ['2a'] },
      ]);
      expect(distinctMapped.map((p: any) => p.flatQuestions)).toEqual([['1a'], ['2a']]);

      // Pillar 2B: reconcileOrphanSubQuestionSplits (Adjacent split merge)
      const reconcileFn = (ClassificationMappingStageModule as any).reconcileOrphanSubQuestionSplits;
      expect(typeof reconcileFn).toBe('function');
      const splitQuestions: any[] = [
        {
          questionNumber: '1',
          text: '(e) With reference to Extract C, discuss the policies that have been introduced. (14)',
          sourceImageIndex: 0,
          sourceImageIndices: [0, 1],
          subQuestions: [
            {
              part: 'e',
              text: '(e) With reference to Extract C, discuss the policies that have been introduced. (14)',
              pageIndex: 0,
              sourceImageIndices: [0, 1],
              studentWorkLines: [
                { text: 'The immobility of labour is a type of market failure.', pageIndex: 0 },
                { text: 'There', pageIndex: 1 },
              ],
            },
          ],
        },
        {
          questionNumber: '7',
          text: '(Total for Question 7 = 34 marks)',
          sourceImageIndex: 2,
          sourceImageIndices: [2],
          subQuestions: [
            {
              part: 'e',
              text: '(continued)',
              pageIndex: 2,
              sourceImageIndices: [2],
              studentWorkLines: [
                { text: 'may be a large number of unskilled workers.', pageIndex: 2 },
              ],
            },
          ],
        },
      ];
      const mergeOutcome = reconcileFn(splitQuestions);
      expect(mergeOutcome.mergedCount).toBe(1);
      expect(splitQuestions).toHaveLength(1);
      expect(splitQuestions[0].questionNumber).toBe('7');
      expect(splitQuestions[0].sourceImageIndices).toEqual([0, 1, 2]);
      expect(splitQuestions[0].sourceImageIndex).toBe(0);
      expect(splitQuestions[0].subQuestions).toHaveLength(1);
      expect(splitQuestions[0].subQuestions[0].part).toBe('e');
      expect(splitQuestions[0].subQuestions[0].text).toContain('With reference to Extract C');
      expect(splitQuestions[0].subQuestions[0].studentWorkLines.map((l: any) => l.text)).toEqual([
        'The immobility of labour is a type of market failure.',
        'There',
        'may be a large number of unskilled workers.',
      ]);

      // Pillar 2B: Uploaded MS orphan rebinding
      const orphanMsQuestions: any[] = [
        {
          questionNumber: '1',
          text: '(e) Discuss policies to reduce labour immobility. (14)',
          sourceImageIndex: 0,
          sourceImageIndices: [0, 1],
          subQuestions: [
            {
              part: 'e',
              text: '(e) Discuss policies to reduce labour immobility. (14)',
              pageIndex: 0,
              studentWorkLines: [{ text: 'Occupational immobility...', pageIndex: 0 }],
            },
          ],
        },
      ];
      const rebindOutcome = reconcileFn(orphanMsQuestions, {
        uploadedSchemeQuestions: {
          '7e': { totalMarks: 14 },
        },
      });
      expect(rebindOutcome.reboundCount).toBe(1);
      expect(orphanMsQuestions[0].questionNumber).toBe('7');
      expect(orphanMsQuestions[0].subQuestions[0].part).toBe('e');

      // Pillar 2B: Zero-false-positive guard on genuine Q1(1a,1b) + Q7(7e)
      const genuineDistinct: any[] = [
        {
          questionNumber: '1',
          text: 'Question 1',
          sourceImageIndex: 0,
          sourceImageIndices: [0],
          subQuestions: [
            { part: 'a', text: 'Define X. (2)', pageIndex: 0 },
            { part: 'b', text: 'Explain Y. (4)', pageIndex: 0 },
          ],
        },
        {
          questionNumber: '7',
          text: 'Question 7',
          sourceImageIndex: 1,
          sourceImageIndices: [1],
          subQuestions: [
            { part: 'e', text: '(e) Evaluate government intervention. (14)', pageIndex: 1 },
          ],
        },
      ];
      const distinctOutcome = reconcileFn(genuineDistinct);
      expect(distinctOutcome.mergedCount).toBe(0);
      expect(genuineDistinct).toHaveLength(2);

      // Pillar 3A: resolveGenericGroupBudget must NOT leak "(Total for Question 7 = 34 marks)" onto lone 7e
      const lone7eBudget = resolveGenericGroupBudget({
        baseQuestionNumber: '7',
        groupItems: [
          {
            rawQNum: '7',
            questionText: '(Total for Question 7 = 34 marks)',
            estimatedTextMarks: 34,
            itemMatch: { marks: 34, parentQuestionMarks: 34, isGeneric: true },
          },
          {
            rawQNum: '7e',
            questionText: '(continued)',
            estimatedTextMarks: 0,
            itemMatch: { marks: 34, parentQuestionMarks: 34, isGeneric: true },
          },
        ],
        masterMatch: { marks: 34, parentQuestionMarks: 34, isGeneric: true },
      });
      expect(lone7eBudget.subQuestionMaxScores['7e']).toBeUndefined();
      expect(lone7eBudget.totalMarks).toBe(0);
      expect(lone7eBudget.hasIncompleteSubQuestionBudgets).toBe(true);

      // Pillar 3B: MarkingTaskFactory Pass C must NOT equal-split 34 marks onto lone 7e continuation
      const q7SchemeMap = new Map<string, any>([
        [
          '7_Pearson Edexcel_Generic Question',
          {
            isGeneric: true,
            totalMarks: 34,
            parentQuestionMarks: 34,
            subQuestionMaxScores: {},
            subQuestionNumbers: ['7e'],
          },
        ],
      ]);
      const q7Tasks = MarkingTaskFactory.createTasksFromClassification(
        {
          questions: [
            {
              questionNumber: '7',
              text: '(Total for Question 7 = 34 marks)',
              sourceImageIndex: 0,
              sourceImageIndices: [0],
              subQuestions: [
                {
                  part: 'e',
                  text: '(continued)',
                  pageIndex: 0,
                  studentWorkLines: [{ text: 'Evaluation...', pageIndex: 0, position: { x: 10, y: 10, width: 80, height: 5 } }],
                },
              ],
            },
          ],
        },
        [
          {
            pageIndex: 0,
            ocrData: {
              text: '(Total for Question 7 = 34 marks)',
              mathBlocks: [
                { text: '(Total for Question 7 = 34 marks)', coordinates: { x: 10, y: 900, width: 300, height: 20 } },
              ],
            },
          },
        ],
        q7SchemeMap,
        new Map([[0, { width: 1000, height: 1000 }]]),
        [{ pageIndex: 0, imageData: 'img0' }]
      );
      expect(q7Tasks).toHaveLength(1);
      expect(q7Tasks[0].markingScheme.subQuestionMaxScores?.['7e']).toBeUndefined();
      expect(q7Tasks[0].markingScheme.totalMarks).toBe(0);

      // Pillar 3C: Genuine equal-split preserved for AQA Q1 [4 marks] across 1.1..1.4
      const aqaQ1SchemeMap = new Map<string, any>([
        [
          '1_AQA_Generic Question',
          {
            isGeneric: true,
            totalMarks: 4,
            parentQuestionMarks: 4,
            subQuestionMaxScores: {},
            subQuestionNumbers: ['1.1', '1.2', '1.3', '1.4'],
          },
        ],
      ]);
      const aqaTasks = MarkingTaskFactory.createTasksFromClassification(
        {
          questions: [
            {
              questionNumber: '1',
              text: 'Answer all four parts [4 marks]',
              sourceImageIndex: 0,
              sourceImageIndices: [0],
              subQuestions: [
                { part: '1.1', text: 'Part 1', pageIndex: 0 },
                { part: '1.2', text: 'Part 2', pageIndex: 0 },
                { part: '1.3', text: 'Part 3', pageIndex: 0 },
                { part: '1.4', text: 'Part 4', pageIndex: 0 },
              ],
            },
          ],
        },
        [{ pageIndex: 0, ocrData: { text: 'Answer all four parts [4 marks]', mathBlocks: [] } }],
        aqaQ1SchemeMap,
        new Map([[0, { width: 1000, height: 1000 }]]),
        [{ pageIndex: 0, imageData: 'img0' }]
      );
      expect(aqaTasks[0].markingScheme.subQuestionMaxScores).toEqual({
        '1.1': 1,
        '1.2': 1,
        '1.3': 1,
        '1.4': 1,
      });
      expect(aqaTasks[0].markingScheme.totalMarks).toBe(4);

      // Pillar 4A: isEconomicsFalsePositiveBusinessStudies
      const isEconFpFn = (ImageGeometryServiceModule as any).isEconomicsFalsePositiveBusinessStudies;
      expect(typeof isEconFpFn).toBe('function');
      expect(
        isEconFpFn({
          detected_subject: 'UNSUPPORTED_SUBJECT',
          unsupported_subject_name: 'Business Studies',
          evidence_text_snippet: 'overcome the barrier of occupational immobility.',
          visual_observations: 'Student exam script discussing labour mobility and market failure.',
        })
      ).toBe(true);
      expect(
        isEconFpFn({
          detected_subject: 'UNSUPPORTED_SUBJECT',
          unsupported_subject_name: 'Business Studies',
          evidence_text_snippet: 'Explain two advantages of a franchise using SWOT analysis and cash flow forecast.',
          visual_observations: 'Business studies paper.',
        })
      ).toBe(false);
      expect(
        isEconFpFn({
          detected_subject: 'UNSUPPORTED_SUBJECT',
          unsupported_subject_name: 'Business Studies',
          paper_code_hint: '1BS0/01',
          evidence_text_snippet: 'Discuss market failure and externalities.',
        })
      ).toBe(false);

      // Pillar 4B: refineSubjectContextFromUploadedScheme
      const refineSubjFn = (SchemeAndReindexRunnerModule as any).refineSubjectContextFromUploadedScheme;
      expect(typeof refineSubjFn).toBe('function');
      const refined = refineSubjFn({
        parsedCustomScheme: {
          examDetails: { subject: 'Economics', paperCode: 'P81794A' },
        },
        geometryResults: [
          { detected_subject: 'UNSUPPORTED_SUBJECT', unsupported_subject_name: 'Business Studies', is_cover_page: false },
          { detected_subject: 'UNSUPPORTED_SUBJECT', unsupported_subject_name: 'Business Studies', is_cover_page: false },
        ],
        geoSubjectVote: 'Business Studies',
        geoPaperCodeHint: 'P81794A',
        customText: '',
        uploadedFileNames: ['IMG_7165.jpeg'],
        subjectProfile: SubjectProfilesModule.resolveSubjectProfile({ subject: 'Business Studies', paperCode: 'P81794A' }),
        subjectGate: { key: 'BUSINESS', confident: true, explicitVotes: 3, topVotes: 3, reason: '3/3 explicit page votes (BUSINESS)' },
        coverMeta: { subject: 'Business Studies', paperCode: 'P81794A' },
      });
      expect(refined.subjectProfile.displayName).toBe('Economics');
      expect(refined.coverMeta.subject).toBe('Economics');
      expect(refined.subjectGate.confident).toBe(false);
    });

    it('Test 13X: enforces sliding-window Mapper parent authority, scheme-verified sub-question rehoming, and remark scope/instruction/page-rescue invariants', () => {
      // Pillar 1: ClassificationMapper.reconcileBucketOverlaps (7c/7d vs 6c/6d/6e/6e)
      const bucket1: any[] = [
        { pageIndex: 5, category: 'questionAnswer', questions: [{ questionNumber: '6' }], flatQuestions: ['6'] },
        { pageIndex: 6, category: 'questionOnly', questions: [{ questionNumber: '7', subQuestions: ['a', 'b', 'c', 'd', 'e'] }], flatQuestions: ['7a', '7b', '7c', '7d', '7e'] },
        { pageIndex: 7, category: 'questionAnswer', questions: [{ questionNumber: '7', subQuestions: ['a', 'b'] }], flatQuestions: ['7a', '7b'] },
        { pageIndex: 8, category: 'questionAnswer', questions: [{ questionNumber: '7', subQuestions: ['c'] }], flatQuestions: ['7c'] },
        { pageIndex: 9, category: 'questionAnswer', questions: [{ questionNumber: '7', subQuestions: ['d'] }], flatQuestions: ['7d'] },
      ];
      const bucket2: any[] = [
        { pageIndex: 8, category: 'questionAnswer', questions: [{ questionNumber: '6', subQuestions: ['c'] }], flatQuestions: ['6c'] },
        { pageIndex: 9, category: 'questionAnswer', questions: [{ questionNumber: '6', subQuestions: ['d'] }], flatQuestions: ['6d'] },
        { pageIndex: 10, category: 'questionAnswer', questions: [{ questionNumber: '6', subQuestions: ['e'] }], flatQuestions: ['6e'] },
        { pageIndex: 11, category: 'questionAnswer', questions: [{ questionNumber: '6', subQuestions: ['e'] }], flatQuestions: ['6e'] },
        { pageIndex: 12, category: 'questionOnly', questions: [{ questionNumber: '8' }, { questionNumber: '9' }, { questionNumber: '10' }], flatQuestions: ['8', '9', '10'] },
        { pageIndex: 13, category: 'questionAnswer', questions: [{ questionNumber: '8' }], flatQuestions: ['8'] },
      ];
      ClassificationMapper.reconcileBucketOverlaps([bucket1, bucket2]);
      expect(bucket2[0].flatQuestions).toEqual(['7c']);
      expect(bucket2[0].questions).toEqual([{ questionNumber: '7', subQuestions: ['c'] }]);
      expect(bucket2[1].flatQuestions).toEqual(['7d']);
      expect(bucket2[2].flatQuestions).toEqual(['7e']);
      expect(bucket2[3].flatQuestions).toEqual(['7e']);
      // Later Q8/Q9/Q10 untouched
      expect(bucket2[4].flatQuestions).toEqual(['8', '9', '10']);
      expect(bucket2[5].flatQuestions).toEqual(['8']);

      // Digit-drop regression check (12e vs 2e) still works
      const dd1: any[] = [
        { pageIndex: 32, category: 'questionAnswer', questions: [{ questionNumber: '12', subQuestions: ['e'] }], flatQuestions: ['12e'] },
        { pageIndex: 33, category: 'questionAnswer', questions: [{ questionNumber: '12', subQuestions: ['e'] }], flatQuestions: ['12e'] },
      ];
      const dd2: any[] = [
        { pageIndex: 32, category: 'questionAnswer', questions: [{ questionNumber: '2', subQuestions: ['e'] }], flatQuestions: ['2e'] },
        { pageIndex: 33, category: 'questionAnswer', questions: [{ questionNumber: '2', subQuestions: ['e'] }], flatQuestions: ['2e'] },
        { pageIndex: 34, category: 'questionAnswer', questions: [{ questionNumber: '2', subQuestions: ['e'] }], flatQuestions: ['2e'] },
      ];
      ClassificationMapper.reconcileBucketOverlaps([dd1, dd2]);
      expect(dd2.map((p) => p.flatQuestions)).toEqual([['12e'], ['12e'], ['12e']]);

      // Pillar 2: rehomeMisplacedSubQuestions
      const rehomeFn = (ClassificationMappingStageModule as any).rehomeMisplacedSubQuestions;
      expect(typeof rehomeFn).toBe('function');

      // Case A: With Official / Uploaded Marking Scheme (exact sub-1798806483575-bjjxt4 shape)
      const msQuestions: any[] = [
        {
          questionNumber: '6',
          text: 'Long-run equilibrium in perfectly competitive market (1 mark)',
          sourceImageIndex: 5,
          sourceImageIndices: [5, 8, 9, 10, 11],
          studentWorkLines: [{ text: '[selected] D: Yes, Normal', pageIndex: 5 }],
          subQuestions: [
            {
              part: '6c',
              text: 'Analyse two barriers Stellantis faces increasing China market share (6)',
              pageIndex: 8,
              sourceImageIndices: [8],
              studentWorkLines: [{ text: 'The two barriers that Stellantis may face...', pageIndex: 8 }],
            },
            {
              part: '6d',
              text: 'Examine impact of US car sales increase on Stellantis profits (8)',
              pageIndex: 9,
              sourceImageIndices: [9],
              hasStudentDrawing: true,
              studentWorkLines: [{ text: 'Supernormal profit increases from P2eFC2 to P1abC1', pageIndex: 9 }],
            },
            {
              part: '6e',
              text: 'Discuss impact of PSA-Fiat Chrysler merger on workers, consumers (14)',
              pageIndex: 10,
              sourceImageIndices: [10, 11],
              hasStudentDrawing: true,
              studentWorkLines: [
                { text: 'The merger impact on consumers may be negative', pageIndex: 10 },
                { text: '3000 Vauxhall employees may face occupational immobility', pageIndex: 11 },
              ],
            },
          ],
        },
        {
          questionNumber: '7',
          text: 'US car market concentration and integration',
          sourceImageIndex: 6,
          sourceImageIndices: [6, 7],
          subQuestions: [
            { part: '7a', text: 'Calculate four-firm concentration ratio (2)', pageIndex: 7, studentWorkLines: [{ text: '57.9%', pageIndex: 7 }] },
            { part: '7b', text: 'Explain horizontal integration (4)', pageIndex: 7, studentWorkLines: [{ text: 'Same stage of production', pageIndex: 7 }] },
            { part: '7c', text: 'Analyse two barriers Stellantis face in China (6)', pageIndex: 6, studentWorkLines: [] },
            { part: '7d', text: 'Examine impact of US car sales increase on profits (8)', pageIndex: 6, studentWorkLines: [] },
            { part: '7e', text: 'Discuss merger impact on workers and consumers (14)', pageIndex: 6, studentWorkLines: [] },
          ],
        },
      ];
      const schemeObj = {
        questions: {
          '6': { totalMarks: 1 },
          '7a': { totalMarks: 2 },
          '7b': { totalMarks: 4 },
          '7c': { totalMarks: 6 },
          '7d': { totalMarks: 8 },
          '7e': { totalMarks: 14 },
        },
      };
      const rehomeRes = rehomeFn({ questions: msQuestions, markingScheme: schemeObj });
      expect(rehomeRes.rehomedCount).toBe(3);
      expect(msQuestions[0].subQuestions).toHaveLength(0);
      expect(msQuestions[0].sourceImageIndices).toEqual([5]);
      expect(msQuestions[0].studentWorkLines[0].text).toContain('D: Yes, Normal');
      expect(msQuestions[1].sourceImageIndices).toEqual([6, 7, 8, 9, 10, 11]);
      const q7c = msQuestions[1].subQuestions.find((s: any) => s.part === '7c');
      const q7d = msQuestions[1].subQuestions.find((s: any) => s.part === '7d');
      const q7e = msQuestions[1].subQuestions.find((s: any) => s.part === '7e');
      expect(q7c.studentWorkLines.length).toBe(1);
      expect(q7d.hasStudentDrawing).toBe(true);
      expect(q7d.studentWorkLines.length).toBe(1);
      expect(q7e.hasStudentDrawing).toBe(true);
      expect(q7e.studentWorkLines.length).toBe(2);

      // Case B: Generic Mode / no MS (duplicate prompt overlap)
      const genericQuestions: any[] = [
        {
          questionNumber: '6',
          text: 'MCQ question (1 mark)',
          sourceImageIndex: 5,
          sourceImageIndices: [5, 8],
          subQuestions: [
            {
              part: '6c',
              text: 'Analyse two barriers Stellantis faces increasing China market share (6)',
              pageIndex: 8,
              sourceImageIndices: [8],
              studentWorkLines: [{ text: 'Barriers include R&D funds', pageIndex: 8 }],
            },
          ],
        },
        {
          questionNumber: '7',
          text: 'US car market',
          sourceImageIndex: 6,
          sourceImageIndices: [6],
          subQuestions: [
            { part: '7c', text: 'Analyse two barriers Stellantis face in China (6)', pageIndex: 6, studentWorkLines: [] },
          ],
        },
      ];
      const genericRehome = rehomeFn({ questions: genericQuestions });
      expect(genericRehome.rehomedCount).toBe(1);
      expect(genericQuestions[0].subQuestions).toHaveLength(0);
      expect(genericQuestions[1].subQuestions[0].studentWorkLines.length).toBe(1);

      // Case C: Zero-false-positive guard (genuine multi-part Q6 + Q7)
      const legitMultiPart: any[] = [
        {
          questionNumber: '6',
          text: 'Question 6',
          sourceImageIndex: 5,
          sourceImageIndices: [5],
          subQuestions: [
            { part: '6a', text: 'Define inflation (2)', pageIndex: 5, studentWorkLines: [{ text: 'Rise in prices', pageIndex: 5 }] },
            { part: '6b', text: 'Explain CPI (4)', pageIndex: 5, studentWorkLines: [{ text: 'Basket of goods', pageIndex: 5 }] },
            { part: '6c', text: 'Analyse monetary policy (6)', pageIndex: 5, studentWorkLines: [{ text: 'Interest rates', pageIndex: 5 }] },
          ],
        },
        {
          questionNumber: '7',
          text: 'Question 7',
          sourceImageIndex: 6,
          sourceImageIndices: [6],
          subQuestions: [
            { part: '7a', text: 'Define GDP (2)', pageIndex: 6, studentWorkLines: [] },
            { part: '7b', text: 'Explain multiplier (4)', pageIndex: 6, studentWorkLines: [] },
            { part: '7c', text: 'Analyse fiscal policy (6)', pageIndex: 6, studentWorkLines: [] },
          ],
        },
      ];
      const legitScheme = {
        questions: {
          '6a': { totalMarks: 2 }, '6b': { totalMarks: 4 }, '6c': { totalMarks: 6 },
          '7a': { totalMarks: 2 }, '7b': { totalMarks: 4 }, '7c': { totalMarks: 6 },
        },
      };
      expect(rehomeFn({ questions: legitMultiPart, markingScheme: legitScheme }).rehomedCount).toBe(0);

      // Pillar 3A: resolveRemarkEffectiveScope
      const resolveScopeFn = (RemarkPipelineServiceModule as any).resolveRemarkEffectiveScope;
      expect(typeof resolveScopeFn).toBe('function');
      const trickyIncomingScope = parseMarkingScope(
        'Re-check the entire uploaded PDF (including pages attached to Q6) to locate and mark 7(c), 7(d), and 7(e)'
      );
      expect(
        resolveScopeFn({
          remarkTargetAction: 'PATCH_QUESTION',
          incomingScope: trickyIncomingScope,
          cachedScope: null,
        })
      ).toBeNull();
      expect(
        resolveScopeFn({
          remarkTargetAction: 'PATCH_QUESTION',
          incomingScope: trickyIncomingScope,
          cachedScope: { type: 'attempted_only', label: 'Attempted only' },
        })
      ).toEqual({ type: 'attempted_only', label: 'Attempted only' });
      expect(
        resolveScopeFn({
          remarkTargetAction: 'PATCH_QUESTION',
          incomingScope: { type: 'attempted_only', label: 'Attempted only' },
          cachedScope: null,
        })
      ).toEqual({ type: 'attempted_only', label: 'Attempted only' });

      // Pillar 3B: compileMarkingPolicy instruction deduplication (no recursive nesting)
      const instr = 'Re-check the entire uploaded PDF (including pages attached to Q6) to locate and mark 7(c), 7(d), and 7(e).';
      const p1 = compileMarkingPolicy({ customText: instr });
      const p2 = compileMarkingPolicy({ customText: instr, priorCustomText: p1.sanitizedInstruction });
      const p3 = compileMarkingPolicy({ customText: instr, priorCustomText: p2.sanitizedInstruction });
      expect(p3.sanitizedInstruction).toBe(instr);
      expect(p3.sanitizedInstruction).not.toContain('Earlier session instruction');

      // Pillar 3C: resolveRemarkTaskPagesForTargetQuestion composite missing-sub-part page rescue
      const compositeTask: any = {
        questionNumber: '7',
        sourcePages: [6, 7],
        pageIndex: 6,
        images: ['img6', 'img7'],
        mathBlocks: [],
        classificationStudentWork: '[SUB-QUESTION 7a]\n57.9%\n[SUB-QUESTION 7b]\nHorizontal integration',
        aiSegmentationResults: [
          { subQuestionLabel: '7a', content: '57.9%', pageIndex: 7 },
          { subQuestionLabel: '7b', content: 'Horizontal integration', pageIndex: 7 },
        ],
        subQuestionPageMap: { '7a': [7], '7b': [7], '7c': [6], '7d': [6], '7e': [6] },
        markingScheme: {
          subQuestionMaxScores: { '7a': 2, '7b': 4, '7c': 6, '7d': 8, '7e': 14 },
        },
      };
      const allOcrPages: any[] = [
        { pageIndex: 6, ocrData: { text: 'Question 7 US car market concentration (a) (b) (c) (d) (e) total 34 marks', mathBlocks: [] } },
        { pageIndex: 7, ocrData: { text: '16.9% + 14.0% + 14.0% + 13% = 57.9% horizontal integration PSA Fiat Chrysler', mathBlocks: [] } },
        { pageIndex: 8, ocrData: { text: '(c) With reference to Extract A analyse two barriers Stellantis face in China (6) The two barriers that Stellantis may face is R&D costs.', mathBlocks: [{ text: 'barriers' }] } },
        { pageIndex: 9, ocrData: { text: '(d) Examine impact of US car sales increase on profits (8) Supernormal profit increases from P2eFC2 to P1abC1.', mathBlocks: [{ text: 'profits' }] } },
        { pageIndex: 10, ocrData: { text: '(e) Discuss possible impact of the merger on workers and consumers (14) The merger impact on consumers may be negative.', mathBlocks: [{ text: 'consumers' }] } },
        { pageIndex: 11, ocrData: { text: 'However Stellantis may cut costs so 3000 Vauxhall employees face occupational immobility of labour.', mathBlocks: [{ text: 'Vauxhall' }] } },
        { pageIndex: 12, ocrData: { text: 'Question 8 In 2020 three pharmaceutical firms Lexon King Pharmaceuticals colluded. Evaluate benefits of collusive behaviour (20)', mathBlocks: [] } },
      ];
      const stdPages = allOcrPages.map((p) => ({ pageIndex: p.pageIndex, imageData: `img${p.pageIndex}` }));
      const rescued = RemarkPipelineServiceModule.resolveRemarkTaskPagesForTargetQuestion({
        task: compositeTask,
        targetQNum: '7',
        allPagesOcrData: allOcrPages,
        standardizedPages: stdPages,
        customText: 'Re-check the entire uploaded PDF (including pages attached to Q6) for 7(c), 7(d), and 7(e).',
      } as any);
      expect(rescued).toBe(true);
      expect(compositeTask.sourcePages).toEqual([6, 7, 8, 9, 10, 11]);
      expect(compositeTask.subQuestionPageMap['7c']).toEqual([8]);
      expect(compositeTask.subQuestionPageMap['7d']).toEqual([9]);
      expect(compositeTask.subQuestionPageMap['7e']).toEqual(expect.arrayContaining([10, 11]));
      expect(compositeTask.sourcePages).not.toContain(12);
    });

    it('Test 13Y: Admin Re-mark extractOriginalUserPrompt ignores follow-up chat complaints', async () => {
      const { extractOriginalUserPrompt } = await import('../routes/admin.js');

      // Case A: reproduces sub-1798806483575-bjjxt4 where upload had default label and user later complained in chat
      const caseAMessages = [
        {
          role: 'user',
          content: 'Uploaded document for analysis',
          pdfContexts: [
            { url: 'https://storage.example/student.pdf', originalFileName: 'student.pdf' },
            { url: 'https://storage.example/ms.pdf', originalFileName: 'MS.pdf' },
          ],
        },
        { role: 'assistant', content: 'Marking completed' },
        { role: 'user', content: "u didn't mark c and d the 8 marker and 14" },
        { role: 'user', content: "bro what ru doing , u didn't mark my 6 marker, 8 marker or my 14 marker please MARK IT" },
      ];
      expect(extractOriginalUserPrompt(caseAMessages)).toBe('Uploaded document for analysis');

      // Case B: preserves real user instruction attached to the upload message, ignoring later follow-up chat
      const caseBMessages = [
        {
          role: 'user',
          content: 'Only mark attempted questions',
          pdfContexts: [{ url: 'https://storage.example/student.pdf', originalFileName: 'student.pdf' }],
        },
        { role: 'user', content: 'why did I lose marks on Q3?' },
      ];
      expect(extractOriginalUserPrompt(caseBMessages)).toBe('Only mark attempted questions');

      // Case C: handles imageDataArray / imageLink uploads with custom text, and ignores boilerplate on upload followed by text-only chat
      const caseCImageCustom = [
        {
          role: 'user',
          content: 'Mark strictly using Edexcel scheme',
          imageDataArray: [{ url: 'https://storage.example/page1.jpg', originalFileName: 'page1.jpg' }],
        },
        { role: 'user', content: 'please recheck q2' },
      ];
      expect(extractOriginalUserPrompt(caseCImageCustom)).toBe('Mark strictly using Edexcel scheme');

      const caseCImageLinkCustom = [
        {
          role: 'user',
          content: 'Ignore teacher red ink',
          imageLink: 'https://storage.example/page1.jpg',
        },
        { role: 'user', content: 'why is my score so low?' },
      ];
      expect(extractOriginalUserPrompt(caseCImageLinkCustom)).toBe('Ignore teacher red ink');

      const caseCBoilerplateUpload = [
        {
          role: 'user',
          content: 'I have uploaded 2 file(s) for analysis.',
          pdfContexts: [{ url: 'https://storage.example/a.pdf', originalFileName: 'a.pdf' }],
        },
        { role: 'user', content: 'you missed page 4!' },
      ];
      expect(extractOriginalUserPrompt(caseCBoilerplateUpload)).toBe('Uploaded document for analysis');
    });

    it('Test 13Z: Admin Recovery bypasses user credit gate without mutating planId', async () => {
      const preFlightRules: any = await import('../services/marking/PreFlightRules.js');
      expect(typeof preFlightRules.shouldRunUserCreditGate).toBe('function');

      expect(preFlightRules.shouldRunUserCreditGate({ user: { uid: 'u1', role: 'admin_recovery' } }, 'u1')).toBe(false);
      expect(preFlightRules.shouldRunUserCreditGate({ skipCreditCheck: true, user: { uid: 'u1' } }, 'u1')).toBe(false);
      expect(preFlightRules.shouldRunUserCreditGate({ user: { uid: 'anonymous' } }, 'anonymous')).toBe(false);
      expect(preFlightRules.shouldRunUserCreditGate({}, 'guest:abc')).toBe(false);
      expect(preFlightRules.shouldRunUserCreditGate({}, undefined)).toBe(false);
      expect(preFlightRules.shouldRunUserCreditGate({ user: { uid: 'u1', role: 'user' } }, 'u1')).toBe(true);
      expect(preFlightRules.shouldRunUserCreditGate({}, 'u1')).toBe(true);

      const intakeSrc = fs.readFileSync(
        path.resolve(__dirname, '../services/marking/stages/IntakeRasterizationRunner.ts'),
        'utf8'
      );
      const subjectGateSrc = fs.readFileSync(
        path.resolve(__dirname, '../services/marking/stages/SubjectGateAndSplittingRunner.ts'),
        'utf8'
      );
      const adminSrc = fs.readFileSync(
        path.resolve(__dirname, '../routes/admin.ts'),
        'utf8'
      );
      expect(intakeSrc).toContain('shouldRunUserCreditGate(');
      expect(subjectGateSrc).toContain('shouldRunUserCreditGate(');
      expect(adminSrc).toContain('skipCreditCheck: true');
    });

    it('Test 14A: Holistic Mapper BUCKET_SIZE=32, interleaved [IMAGE i] anchors, and sequential carry-forward for >32p uploads', async () => {
      const modelProviderModule: any = await import('../utils/ModelProvider.js');
      const mapperModule: any = await import('../services/marking/ClassificationMapper.js');
      const { ModelProvider, buildOrderedGeminiChatContents } = modelProviderModule;
      const { resolveMapperBucketConfig, buildCarryForwardContext, ClassificationMapper } = mapperModule;

      expect(typeof buildOrderedGeminiChatContents).toBe('function');
      expect(typeof resolveMapperBucketConfig).toBe('function');
      expect(typeof buildCarryForwardContext).toBe('function');

      // 1. Bucket config resolution & clamping
      expect(resolveMapperBucketConfig({ NODE_ENV: 'production' })).toEqual({
        bucketSize: 32,
        overlap: 3,
        sequentialCarryForward: true,
        interleaveImageLabels: true,
        respectDocumentBoundaries: true,
      });
      expect(resolveMapperBucketConfig({ NODE_ENV: 'test' })).toEqual({
        bucketSize: 10,
        overlap: 2,
        sequentialCarryForward: false,
        interleaveImageLabels: false,
        respectDocumentBoundaries: false,
      });
      expect(resolveMapperBucketConfig({ NODE_ENV: 'test', FORCE_MAPPER_HOLISTIC_BUCKET: 'true' })).toEqual({
        bucketSize: 32,
        overlap: 3,
        sequentialCarryForward: true,
        interleaveImageLabels: true,
        respectDocumentBoundaries: true,
      });
      expect(resolveMapperBucketConfig({ NODE_ENV: 'production', MAPPER_BUCKET_SIZE: '24', MAPPER_BUCKET_OVERLAP: '4' })).toEqual({
        bucketSize: 24,
        overlap: 4,
        sequentialCarryForward: true,
        interleaveImageLabels: true,
        respectDocumentBoundaries: true,
      });
      expect(resolveMapperBucketConfig({ NODE_ENV: 'production', MAPPER_BUCKET_SIZE: '999' }).bucketSize).toBe(64);
      expect(resolveMapperBucketConfig({ NODE_ENV: 'production', MAPPER_BUCKET_SIZE: '3' }).bucketSize).toBe(10);

      // 2. Interleaved [IMAGE i] content ordering
      const img0 = { inlineData: { mimeType: 'image/webp', data: 'a' } };
      const img1 = { inlineData: { mimeType: 'image/webp', data: 'b' } };
      const img2 = { inlineData: { mimeType: 'image/webp', data: 'c' } };
      expect(buildOrderedGeminiChatContents('Prompt', [img0, img1, img2], true)).toEqual([
        { text: 'Prompt' },
        { text: '[IMAGE 0]' },
        img0,
        { text: '[IMAGE 1]' },
        img1,
        { text: '[IMAGE 2]' },
        img2,
      ]);
      expect(buildOrderedGeminiChatContents('Prompt', [img0, img1, img2], false)).toEqual([
        { text: 'Prompt' },
        img0,
        img1,
        img2,
      ]);
      expect(buildOrderedGeminiChatContents('Prompt', [img0], true)).toEqual([
        { text: 'Prompt' },
        img0,
      ]);

      // 3. Carry-forward context builder
      const tailContext = buildCarryForwardContext([
        { pageIndex: 29, category: 'questionAnswer', questions: [{ questionNumber: '7', subQuestions: ['c'] }], flatQuestions: ['7c'] },
        { pageIndex: 30, category: 'questionAnswer', questions: [{ questionNumber: '7', subQuestions: ['d'] }], flatQuestions: ['7d'] },
        { pageIndex: 31, category: 'questionAnswer', questions: [{ questionNumber: '7', subQuestions: ['e'] }], flatQuestions: ['7e'] },
      ]);
      expect(tailContext).toContain('PREVIOUS CHUNK CONTEXT');
      expect(tailContext).toContain('Page 29');
      expect(tailContext).toContain('Page 30');
      expect(tailContext).toContain('Page 31');
      expect(tailContext).toContain('Active parent question entering this chunk: Q7');
      expect(buildCarryForwardContext([])).toBe('');
      expect(buildCarryForwardContext([{ pageIndex: 0, category: 'metadata', questions: [], flatQuestions: [] }])).toBe('');

      // 4. End-to-end mapQuestionsToPages with holistic bucket enabled
      const prevFlag = process.env.FORCE_MAPPER_HOLISTIC_BUCKET;
      const calls: Array<{ userPrompt: string; imgCount: number; callOptions: any }> = [];
      const chatSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockImplementation(
        async (_sys: any, userPrompt: any, imgs: any, _model: any, _json: any, _tracker: any, _phase: any, _think: any, callOptions: any) => {
          const count = Array.isArray(imgs) ? imgs.length : 0;
          calls.push({ userPrompt: String(userPrompt), imgCount: count, callOptions });
          const pages = Array.from({ length: count }, (_, idx) => {
            if (calls.length === 1 && idx >= 29) {
              return { c: 'qa', q: [['7', [idx === 29 ? 'c' : idx === 30 ? 'd' : 'e']]] };
            }
            return { c: 'qa', q: ['1'] };
          });
          return { content: JSON.stringify({ p: pages }), usageTokens: 100 };
        }
      );

      try {
        process.env.FORCE_MAPPER_HOLISTIC_BUCKET = 'true';

        // 18-page paper -> single holistic call
        const pages18 = Array.from({ length: 18 }, (_, i) => ({ pageIndex: i, imageData: `img${i}` }));
        const res18 = await ClassificationMapper.mapQuestionsToPages(pages18, undefined, 'fast', false);
        expect(res18).toHaveLength(18);
        expect(calls).toHaveLength(1);
        expect(calls[0].imgCount).toBe(18);
        expect(calls[0].callOptions?.interleaveImageLabels).toBe(true);
        expect(calls[0].userPrompt).toContain('[IMAGE 0]');
        expect(calls[0].userPrompt).toContain('[IMAGE 17]');

        // 36-page mega-upload -> 2 sequential calls (0..31 and 29..35) with carry-forward context
        calls.length = 0;
        const pages36 = Array.from({ length: 36 }, (_, i) => ({ pageIndex: i, imageData: `img${i}` }));
        const res36 = await ClassificationMapper.mapQuestionsToPages(pages36, undefined, 'fast', false);
        expect(res36).toHaveLength(36);
        expect(calls).toHaveLength(2);
        expect(calls[0].imgCount).toBe(32);
        expect(calls[1].imgCount).toBe(7);
        expect(calls[1].userPrompt).toContain('PREVIOUS CHUNK CONTEXT');
        expect(calls[1].userPrompt).toContain('Active parent question entering this chunk: Q7');
      } finally {
        chatSpy.mockRestore();
        if (prevFlag === undefined) {
          delete process.env.FORCE_MAPPER_HOLISTIC_BUCKET;
        } else {
          process.env.FORCE_MAPPER_HOLISTIC_BUCKET = prevFlag;
        }
      }
    });

    it('Test 14B: Preserves tier3_vision cropped LoR schemes (single & multi-question), keeps [QT Q#]-page OCR blocks across choice-box headers, and enforces same-page + multi-token LINKER-RESCUE', async () => {
      const orchModule: any = await import('../services/marking/MarkingSchemeOrchestrationService.js');
      const promptModule: any = await import('../services/marking/MarkingPromptService.js');
      const instrModule: any = await import('../services/marking/MarkingInstructionService.js');
      const linkerModule: any = await import('../services/marking/core/AnnotationLinker.js');

      const { MarkingSchemeOrchestrationService: OrchSvc } = orchModule;
      const { MarkingPromptService: PromptSvc } = promptModule;
      const { MarkingInstructionService: InstrSvc, normalizeMarkingScheme } = instrModule;
      const { AnnotationLinker: Linker } = linkerModule;

      const econProfile: any = {
        key: 'UNIVERSAL_BYOMS',
        displayName: 'Economics',
        paradigm: 'POINT_BASED',
        ocrStrategy: 'VISION_VERBATIM',
        assessmentObjectives: ['AO1'],
        radarAxes: [],
        overflowBoilerplatePatterns: [],
      };

      // --- Sub-test 1A: Single-question cropped MS stored under key "1" for student Q9 (sub-1798826746760-uagsww) ---
      const studentQ9: any[] = [
        {
          questionNumber: '9',
          text: 'Second chosen question answer (selected Question 9)',
          studentWork: 'Price discrimination occurs when consumers pay different prices. In 2025, a maximum fare of 20 baht for Thai citizens vs non-Thai citizens.',
          marks: 20,
          sourceImageIndex: 0,
        },
      ];
      const croppedSingleMs = {
        isHolisticRubric: true,
        examDetails: { board: 'Pearson Edexcel', qualification: 'IAL', subject: 'Economics', paperCode: 'P81794A' },
        questions: {
          '1': {
            paradigm: 'LEVEL_OF_RESPONSE',
            totalMarks: 20,
            levels: [
              { level: 1, markRange: '1-3', descriptor: 'KAA L1 isolated knowledge' },
              { level: 4, markRange: '10-12', descriptor: 'KAA L4 accurate analysis' },
              { level: 3, markRange: '7-8', descriptor: 'Eval L3 informed judgement' },
            ],
            indicativeContent: [
              'Price discrimination occurs when a business charges different prices to different groups of consumers',
              'Thai citizens vs non-Thai citizens',
              'NB: maximum of level 3 if no relevant diagram',
            ],
          },
        },
        subQuestionMaxScores: { '1': 20 },
      };
      const res1A = await OrchSvc.orchestrateMarkingSchemeLookup(
        studentQ9,
        { questions: studentQ9 } as any,
        null,
        croppedSingleMs,
        true,
        econProfile
      );
      const q9Scheme1A = Array.from(res1A.markingSchemesMap.values()).find((v: any) => String(v?.questionNumber) === '9');
      expect(q9Scheme1A).toBeDefined();
      const norm1A = normalizeMarkingScheme(q9Scheme1A);
      const formatted1A = PromptSvc.formatMarkingSchemeForPrompt(norm1A);
      expect(formatted1A).toContain('[9] [MAX SCORE: 20]');
      expect(formatted1A).toContain('[PARADIGM: LEVEL_OF_RESPONSE]');
      expect(formatted1A).toContain('[LEVEL DESCRIPTORS]');
      expect(formatted1A).toContain('Level 4 (10-12 marks)');
      expect(formatted1A).toContain('[INDICATIVE CONTENT]');
      expect(formatted1A).toContain('Thai citizens vs non-Thai citizens');

      // --- Sub-test 1B: Multi-question cropped MS without matching numbers (content-overlap binding) ---
      expect(typeof orchModule.matchUnnumberedUploadedSchemeKeyByContent).toBe('function');
      const multiCroppedMs = {
        examDetails: { board: 'Pearson Edexcel', qualification: 'IAL', subject: 'Economics', paperCode: 'WEC13' },
        questions: {
          '1': {
            paradigm: 'LEVEL_OF_RESPONSE',
            totalMarks: 20,
            levels: [{ level: 3, markRange: '7-9', descriptor: 'Collusion game theory analysis' }],
            indicativeContent: [
              'Collusive behaviour between Lexon and King Pharmaceuticals',
              'Game theory payoff matrix showing Nash equilibrium',
            ],
          },
          '2': {
            paradigm: 'LEVEL_OF_RESPONSE',
            totalMarks: 20,
            levels: [{ level: 4, markRange: '10-12', descriptor: 'Price discrimination analysis' }],
            indicativeContent: [
              'Third-degree price discrimination for Thai citizens and tourists on BTS MRT',
              'Supernormal profit and consumer surplus in elastic and inelastic sub-markets',
            ],
          },
        },
        subQuestionMaxScores: { '1': 20, '2': 20 },
      };
      const studentQ9Rich: any[] = [
        {
          questionNumber: '9',
          text: 'Evaluate the benefits of price discrimination on Bangkok BTS MRT',
          studentWork: 'Price discrimination for Thai citizens vs tourists on BTS and MRT raises supernormal profit and consumer surplus in inelastic and elastic markets.',
          marks: 20,
          sourceImageIndex: 0,
        },
      ];
      const res1B = await OrchSvc.orchestrateMarkingSchemeLookup(
        studentQ9Rich,
        { questions: studentQ9Rich } as any,
        null,
        multiCroppedMs,
        true,
        econProfile
      );
      const q9Scheme1B = Array.from(res1B.markingSchemesMap.values()).find((v: any) => String(v?.questionNumber) === '9');
      expect(q9Scheme1B).toBeDefined();
      const norm1B = normalizeMarkingScheme(q9Scheme1B);
      const formatted1B = PromptSvc.formatMarkingSchemeForPrompt(norm1B);
      expect(formatted1B).toContain('[LEVEL DESCRIPTORS]');
      expect(formatted1B).toContain('Price discrimination analysis');
      expect(formatted1B).not.toContain('Collusion game theory analysis');
      expect(formatted1B).toContain('Thai citizens and tourists');

      // --- Sub-test 1C: [MS-FORMAT-EMPTY] warning guard ---
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        PromptSvc.formatMarkingSchemeForPrompt({
          isGeneric: false,
          questionNumber: '9',
          totalMarks: 20,
          marks: [],
          subQuestionMarks: { '9': [] },
          subQuestionMaxScores: { '9': 20 },
        } as any);
        expect(warnSpy.mock.calls.some((args) => String(args[0] || '').includes('[MS-FORMAT-EMPTY]'))).toBe(true);
      } finally {
        warnSpy.mockRestore();
      }

      // --- Sub-test 2: Page 0 choice-box header wipeout in sanitizeOcrBlocks ---
      const choiceBoxOcrBlocks: any[] = [
        { id: 'p0_ocr_0', pageIndex: 0, text: 'Question 8', coordinates: { x: 100, y: 348 }, isHandwritten: false },
        { id: 'p0_ocr_1', pageIndex: 0, text: 'Question 9', coordinates: { x: 300, y: 350 }, _isInstruction: true, _associatedQuestion: '9', isHandwritten: false },
        { id: 'p0_ocr_2', pageIndex: 0, text: 'Question 10', coordinates: { x: 500, y: 352 }, isHandwritten: false },
        { id: 'p0_ocr_3', pageIndex: 0, text: 'Price discrimination occurs when consumers pay different prices', coordinates: { x: 100, y: 420 }, isHandwritten: true },
        { id: 'p0_ocr_4', pageIndex: 0, text: 'In 2025, a maximum fare of 20 baht for Thai citizens', coordinates: { x: 100, y: 480 }, isHandwritten: true },
        { id: 'p1_ocr_0', pageIndex: 1, text: 'Producers gain overall higher revenue and profit', coordinates: { x: 100, y: 200 }, isHandwritten: true },
      ];
      const sanitizedChoice = InstrSvc.sanitizeOcrBlocks(
        choiceBoxOcrBlocks,
        'Second chosen question answer (selected Question 9)',
        '9'
      );
      const choiceTexts = sanitizedChoice.map((b: any) => String(b.text));
      expect(choiceTexts.some((t: string) => t.includes('Price discrimination occurs when consumers pay different prices'))).toBe(true);
      expect(choiceTexts.some((t: string) => t.includes('In 2025, a maximum fare of 20 baht for Thai citizens'))).toBe(true);
      expect(choiceTexts.some((t: string) => t.includes('Producers gain overall higher revenue and profit'))).toBe(true);
      expect(choiceTexts.some((t: string) => /^Question\s+(?:8|10)\b/i.test(t))).toBe(false);

      // Normal multi-question page still excludes Q4 blocks when grading Q3
      const multiQOcrBlocks: any[] = [
        { id: 'p0_ocr_0', pageIndex: 0, text: 'Question 3', coordinates: { x: 100, y: 200 }, _isInstruction: true, _associatedQuestion: '3' },
        { id: 'p0_ocr_1', pageIndex: 0, text: 'Answer for Q3', coordinates: { x: 100, y: 320 }, isHandwritten: true },
        { id: 'p0_ocr_2', pageIndex: 0, text: 'Question 4', coordinates: { x: 100, y: 900 }, _isInstruction: true, _associatedQuestion: '4' },
        { id: 'p0_ocr_3', pageIndex: 0, text: 'Answer for Q4', coordinates: { x: 100, y: 1020 }, isHandwritten: true },
      ];
      const sanitizedMulti = InstrSvc.sanitizeOcrBlocks(multiQOcrBlocks, 'Question 3', '3');
      const multiTexts = sanitizedMulti.map((b: any) => String(b.text));
      expect(multiTexts.some((t: string) => t.includes('Answer for Q3'))).toBe(true);
      expect(multiTexts.some((t: string) => t.includes('Answer for Q4'))).toBe(false);

      // --- Sub-test 3: Cross-page & single-word LINKER-RESCUE guard ---
      const zones = {
        '9': [
          { pageIndex: 0, startY: 0, endY: 3000 },
          { pageIndex: 3, startY: 0, endY: 3000 },
        ],
      };
      const badCandidateBlocks = [
        { id: 'p3_ocr_9', pageIndex: 3, text: 'prices', coordinates: { x: 200, y: 254 }, isHandwritten: true },
        { id: 'p0_ocr_9', pageIndex: 0, text: 'prices', coordinates: { x: 200, y: 254 }, isHandwritten: true },
      ];
      const unmatchedAnnos = [
        {
          subQuestion: '9',
          line_id: 'p0_q9_line_2',
          pageIndex: 0,
          ocr_match_status: 'UNMATCHED',
          linked_ocr_id: null,
          student_text: 'Price discrimination occurs when consumers pay different prices',
          action: 'tick',
          text: 'L3 Knowledge',
        },
      ];
      const rescueRejected = Linker.resolveLinksWithZones(
        JSON.parse(JSON.stringify(unmatchedAnnos)),
        zones,
        badCandidateBlocks,
        [],
        '9',
        [{ id: 'p0_q9_line_2', pageIndex: 0, text: 'Price discrimination occurs when consumers pay different prices' }]
      );
      expect(rescueRejected[0].pageIndex).toBe(0);
      expect(rescueRejected[0].linked_ocr_id).toBeFalsy();
      expect(rescueRejected[0].ocr_match_status).toBe('UNMATCHED');

      const goodCandidateBlocks = [
        ...badCandidateBlocks,
        { id: 'p0_ocr_2', pageIndex: 0, text: 'Price discrimination occurs when consumers pay', coordinates: { x: 100, y: 420 }, isHandwritten: true },
      ];
      const rescueAccepted = Linker.resolveLinksWithZones(
        JSON.parse(JSON.stringify(unmatchedAnnos)),
        zones,
        goodCandidateBlocks,
        [],
        '9',
        [{ id: 'p0_q9_line_2', pageIndex: 0, text: 'Price discrimination occurs when consumers pay different prices' }]
      );
      expect(rescueAccepted[0].pageIndex).toBe(0);
      expect(rescueAccepted[0].linked_ocr_id).toBe('p0_ocr_2');
      expect(rescueAccepted[0].ocr_match_status).toBe('MATCHED');
    });

    it('Test 14C: narrows Pre-Flight authority, enforces Helium Mapper 7-role & PDF-boundary isolation, straightens reverse-scanned student scripts pre-classification, and reconciles noisy blank QP pages (sub-1798839983725-edwwjh)', async () => {
      const MapperMod = await import('../services/marking/ClassificationMapper.js');
      const DupMod = await import('../services/marking/DuplicateQuestionScopeService.js');
      const RunnerMod = await import('../services/marking/stages/ClassificationAndOcrRunner.js');
      const SplitRunnerMod = await import('../services/marking/stages/SubjectGateAndSplittingRunner.js');

      // --- Sub-test 1: Narrowed Pre-Flight Guards ---
      const shouldSkipOcr = (SplitRunnerMod as any).shouldSkipOcrVariantPreprocessing;
      expect(typeof shouldSkipOcr).toBe('function');
      // Born-digital PDF non-handwritten page skips OCR variant
      expect(
        shouldSkipOcr({
          hasAnyHandwritingInDoc: true,
          geo: { has_handwriting: false, is_marking_scheme: false, is_two_page_spread: false },
          isBornDigitalPdfPage: true,
        })
      ).toBe(true);
      // Camera photo / scanned PDF NEVER skips OCR variant even if flash-lite guesses has_handwriting=false
      expect(
        shouldSkipOcr({
          hasAnyHandwritingInDoc: true,
          geo: { has_handwriting: false, is_marking_scheme: false, is_two_page_spread: false },
          isBornDigitalPdfPage: false,
        })
      ).toBe(false);

      // computeSubjectGate must NOT lock on uncoded handwritten-only essays (e.g. yphxnk)
      const uncodedHwGate = SubjectProfilesModule.computeSubjectGate({
        geometryResults: [
          { detected_subject: 'BUSINESS', has_printed_questions: false, has_handwriting: true, is_cover_page: false } as any,
          { detected_subject: 'BUSINESS', has_printed_questions: false, has_handwriting: true, is_cover_page: false } as any,
        ],
        resolvedProfileKey: 'UNIVERSAL_BYOMS',
        paperCodeHint: '',
      });
      expect(uncodedHwGate.confident).toBe(false);

      // Printed exam paper STILL locks subject gate
      const printedExamGate = SubjectProfilesModule.computeSubjectGate({
        geometryResults: [
          { detected_subject: 'ECONOMICS', has_printed_questions: true, has_handwriting: false, is_cover_page: false } as any,
          { detected_subject: 'ECONOMICS', has_printed_questions: true, has_handwriting: true, is_cover_page: false } as any,
        ],
        resolvedProfileKey: 'UNIVERSAL_BYOMS',
        paperCodeHint: '',
      });
      expect(printedExamGate.confident).toBe(true);

      // --- Sub-test 2: Helium Mapper 7-role enum & PDF-boundary isolation ---
      const partitionFn = (MapperMod as any).partitionImagesByDocumentBoundary;
      expect(typeof partitionFn).toBe('function');

      const looseImages = [0, 1, 2, 3].map((i) => ({
        pageIndex: i,
        fileName: `IMG_${7072 + i}.jpg`,
        _sourceIndex: i,
        imageData: `data:image/jpeg;base64,loose${i}`,
      }));
      const looseSegs = partitionFn(looseImages);
      expect(looseSegs).toHaveLength(1);
      expect(looseSegs[0].segmentKey).toBe('loose_images');
      expect(looseSegs[0].isMultiPagePdf).toBe(false);

      const multiPdfImages = [
        ...Array.from({ length: 32 }, (_, i) => ({
          pageIndex: i,
          fileName: 'June 2020 QP.pdf',
          _sourceIndex: 0,
          imageData: `data:image/jpeg;base64,qp${i}`,
        })),
        ...Array.from({ length: 17 }, (_, i) => ({
          pageIndex: 32 + i,
          fileName: 'Economics paper 1 2020.pdf.pdf',
          _sourceIndex: 1,
          imageData: `data:image/jpeg;base64,ss${i}`,
        })),
      ];
      const pdfSegs = partitionFn(multiPdfImages);
      expect(pdfSegs).toHaveLength(2);
      expect(pdfSegs[0].startPos).toBe(0);
      expect(pdfSegs[0].endPos).toBe(31);
      expect(pdfSegs[0].isMultiPagePdf).toBe(true);
      expect(pdfSegs[1].startPos).toBe(32);
      expect(pdfSegs[1].endPos).toBe(48);
      expect(pdfSegs[1].isMultiPagePdf).toBe(true);

      const prevForceBucket = process.env.FORCE_MAPPER_HOLISTIC_BUCKET;
      process.env.FORCE_MAPPER_HOLISTIC_BUCKET = 'true';
      const geminiSpy = jest.spyOn(ModelProvider, 'callGeminiChat');
      const capturedMapperCalls: Array<{ imgCount: number; userPrompt: string }> = [];
      try {
        geminiSpy.mockImplementation(async (_sys, userPrompt, imgs) => {
          const imgList = Array.isArray(imgs) ? imgs : [];
          capturedMapperCalls.push({ imgCount: imgList.length, userPrompt: String(userPrompt) });
          if (imgList.length === 32) {
            const p = imgList.map((_, i) => {
              if (i === 0) return { c: 'fp', q: [] };
              if (i === 7) return { c: 'st', q: [] };
              if (i === 25) return { c: 'qo', q: ['7', '8'] };
              return { c: 'qo', q: ['6'] };
            });
            return { content: JSON.stringify({ p }), usage: { inputTokens: 1, outputTokens: 1 } } as any;
          }
          const p = imgList.map((_, i) => {
            if (i === 0) return { c: 'ss', q: ['1'] };
            if (i === 1) return { c: 'qw', q: ['2'] };
            if (i === 2) return { c: 'qa', q: ['3'] };
            if (i === 3) return { c: 'm', q: [] };
            if (i === 4) return { c: 'ms', q: [] };
            return { c: 'ss', q: ['4'] };
          });
          return { content: JSON.stringify({ p }), usage: { inputTokens: 1, outputTokens: 1 } } as any;
        });

        const mapped = await ClassificationMapper.mapQuestionsToPages(
          multiPdfImages as any,
          undefined,
          'fast',
          false
        );

        expect(capturedMapperCalls).toHaveLength(2);
        expect(capturedMapperCalls[0].imgCount).toBe(32);
        expect(capturedMapperCalls[1].imgCount).toBe(17);
        expect(capturedMapperCalls[1].userPrompt).not.toContain('[PREVIOUS CHUNK CONTEXT');
        expect(capturedMapperCalls[1].userPrompt).not.toContain('Q8');

        expect(mapped[0].category).toBe('frontPage');
        expect((mapped[0] as any).pageRole).toBe('front_page');
        expect(mapped[7].category).toBe('metadata');
        expect((mapped[7] as any).pageRole).toBe('stimulus');
        expect(mapped[25].category).toBe('questionOnly');
        expect((mapped[25] as any).pageRole).toBe('blank_qp');
        expect(mapped[32].category).toBe('questionAnswer');
        expect((mapped[32] as any).pageRole).toBe('student_script');
        expect(mapped[33].category).toBe('questionAnswer');
        expect((mapped[33] as any).pageRole).toBe('qp_with_work');
        expect(mapped[34].category).toBe('questionAnswer');
        expect((mapped[34] as any).pageRole).toBeUndefined();
        expect(mapped[35].category).toBe('metadata');
        expect((mapped[35] as any).pageRole).toBe('meta');
        expect(mapped[36].category).toBe('markScheme');
        expect((mapped[36] as any).pageRole).toBe('mark_scheme');
      } finally {
        if (prevForceBucket === undefined) delete process.env.FORCE_MAPPER_HOLISTIC_BUCKET;
        else process.env.FORCE_MAPPER_HOLISTIC_BUCKET = prevForceBucket;
        geminiSpy.mockRestore();
      }

      // applyContinuationInheritance must NEVER cross sourceDocumentKey or inherit blank_qp -> student_script
      const guardedCont = ClassificationMapper.applyContinuationInheritance([
        {
          pageIndex: 31,
          category: 'questionOnly',
          pageRole: 'blank_qp',
          sourceDocumentKey: 'pdf:0',
          questions: [{ questionNumber: '8' }],
          flatQuestions: ['8'],
        } as any,
        {
          pageIndex: 32,
          category: 'questionAnswer',
          pageRole: 'student_script',
          sourceDocumentKey: 'pdf:1',
          questions: [],
          flatQuestions: [],
        } as any,
      ]);
      expect(guardedCont[1].questions).toHaveLength(0);

      // --- Sub-test 3: Reverse-scanned PDF detection & early reversal hook ---
      const detectReversedFn = (MapperMod as any).detectReversedDocumentSegment;
      expect(typeof detectReversedFn).toBe('function');

      const reverse17Maps: any[] = [
        ['7'], ['7'], ['7'], ['7'],
        ['6e'], ['6d'], ['6d'], ['6c', '6d'], ['6c'], ['6b'],
        ['5a', '5b', '5c', '6a'],
        ['2b', '3a', '3b', '4a', '4b', '4c'],
        ['1a', '1b', '2'],
      ].map((flatQuestions, idx) => ({
        pageIndex: 32 + idx,
        category: 'questionAnswer',
        pageRole: 'student_script',
        questions: flatQuestions.map((q) => ({ questionNumber: q })),
        flatQuestions,
      }));
      const revRes = detectReversedFn(reverse17Maps, { isBornDigital: false });
      expect(revRes.isReversed).toBe(true);
      expect(revRes.descendingTransitions).toBeGreaterThanOrEqual(6);
      expect(revRes.ascendingTransitions).toBe(0);

      // Born-digital PDFs, forward exams, and topic packs must NOT trigger reversal
      expect(detectReversedFn(reverse17Maps, { isBornDigital: true }).isReversed).toBe(false);
      const forwardMaps: any[] = ['1', '2', '3', '4', '5', '6', '7', '8'].map((q, i) => ({
        pageIndex: i,
        category: 'questionAnswer',
        questions: [{ questionNumber: q }],
        flatQuestions: [q],
      }));
      expect(detectReversedFn(forwardMaps, { isBornDigital: false }).isReversed).toBe(false);
      const topicPackMaps: any[] = ['1', '4', '1', '9', '1', '3'].map((q, i) => ({
        pageIndex: i,
        category: 'questionOnly',
        questions: [{ questionNumber: q }],
        flatQuestions: [q],
      }));
      expect(detectReversedFn(topicPackMaps, { isBornDigital: false }).isReversed).toBe(false);

      // Early reversal hook in ClassificationService.classifyMultipleImages
      const onReverseSpy = jest.fn();
      const mapperSpy = jest.spyOn(ClassificationMapper, 'mapQuestionsToPages');
      const clsImages = [
        ...Array.from({ length: 32 }, (_, i) => ({
          pageIndex: i,
          fileName: 'June 2020 QP.pdf',
          _sourceIndex: 0,
          imageData: `data:image/jpeg;base64,cls_qp_${i}`,
        })),
        ...Array.from({ length: 13 }, (_, i) => ({
          pageIndex: 32 + i,
          fileName: 'Economics paper 1 2020.pdf.pdf',
          _sourceIndex: 1,
          imageData: `data:image/jpeg;base64,cls_ss_${i}`,
        })),
      ];
      const geminiClsSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockImplementation(async () => ({
        content: JSON.stringify({ p: [] }),
        usage: { inputTokens: 1, outputTokens: 1 },
      } as any));
      try {
        mapperSpy
          .mockResolvedValueOnce([
            ...Array.from({ length: 32 }, (_, i) => ({
              pageIndex: i,
              category: i === 0 ? 'frontPage' : 'questionOnly',
              sourceDocumentKey: 'pdf:0',
              questions: i === 0 ? [] : [{ questionNumber: String((i % 7) + 1) }],
              flatQuestions: i === 0 ? [] : [String((i % 7) + 1)],
            })),
            ...reverse17Maps.map((m) => ({ ...m, sourceDocumentKey: 'pdf:1' })),
          ] as any)
          .mockResolvedValueOnce(
            [...reverse17Maps].reverse().map((m, idx) => ({
              ...m,
              pageIndex: 32 + idx,
              sourceDocumentKey: 'pdf:1',
            })) as any
          );

        const isBornDigitalByPageIndex = new Map<number, boolean>();
        for (let i = 0; i < 32; i++) isBornDigitalByPageIndex.set(i, true);
        for (let i = 32; i < 45; i++) isBornDigitalByPageIndex.set(i, false);

        await ClassificationService.classifyMultipleImages(
          clsImages as any,
          'fast',
          false,
          undefined,
          false,
          undefined,
          null,
          true,
          undefined,
          {
            isBornDigitalByPageIndex,
            onReversePageSegment: onReverseSpy,
          } as any
        );

        expect(onReverseSpy).toHaveBeenCalledTimes(1);
        expect(onReverseSpy).toHaveBeenCalledWith(32, 44);
        expect(mapperSpy).toHaveBeenCalledTimes(2);
        expect(mapperSpy.mock.calls[1][0]).toHaveLength(13);
      } finally {
        mapperSpy.mockRestore();
        geminiClsSpy.mockRestore();
      }

      // --- Sub-test 4: Role-aware scoping, blank QP reconciliation, and zero-work downgrade ---
      // Hybrid qp_with_work + student_script stays under Q6 (didScope === false)
      const hybridScoped = scopeDuplicateMapperPages([
        {
          pageIndex: 0,
          category: 'questionAnswer',
          pageRole: 'qp_with_work',
          questions: [{ questionNumber: '6', subQuestions: ['a', 'b'] }],
          flatQuestions: ['6a', '6b'],
        } as any,
        {
          pageIndex: 1,
          category: 'questionAnswer',
          pageRole: 'student_script',
          questions: [{ questionNumber: '6', subQuestions: ['c', 'd', 'e'] }],
          flatQuestions: ['6c', '6d', '6e'],
        } as any,
      ]);
      expect(hybridScoped.didScope).toBe(false);

      // Two separate qp_with_work papers repeating Q1..Q3 STILL scope to S2-
      const trueDupScoped = scopeDuplicateMapperPages([
        {
          pageIndex: 0,
          category: 'questionAnswer',
          pageRole: 'qp_with_work',
          questions: [{ questionNumber: '1' }, { questionNumber: '2' }],
          flatQuestions: ['1', '2'],
        } as any,
        {
          pageIndex: 1,
          category: 'questionAnswer',
          pageRole: 'qp_with_work',
          questions: [{ questionNumber: '1' }, { questionNumber: '2' }],
          flatQuestions: ['1', '2'],
        } as any,
      ]);
      expect(trueDupScoped.didScope).toBe(true);
      expect(trueDupScoped.pageMaps[1].questions[0].questionNumber).toBe('S2-1');

      // reconcileBlankReferenceQpPageMaps downgrades 1 noisy Page 10 (1/32 = 3%) on blank digital QP
      const reconcileFn = (DupMod as any).reconcileBlankReferenceQpPageMaps;
      expect(typeof reconcileFn).toBe('function');

      const noisyQpAndForwardScript: any[] = [
        ...Array.from({ length: 32 }, (_, i) => {
          const qNum =
            i === 0
              ? ''
              : i === 10
                ? '6'
                : i < 10
                  ? String(Math.min(5, Math.max(1, Math.ceil(i / 2))))
                  : i <= 23
                    ? '6'
                    : '7';
          return {
            pageIndex: i,
            sourceDocumentKey: 'pdf:0',
            category: i === 0 ? 'frontPage' : i === 10 ? 'questionAnswer' : 'questionOnly',
            questions:
              i === 0
                ? []
                : i === 10
                  ? [{ questionNumber: '6', subQuestions: ['a', 'b', 'c', 'd', 'e'] }]
                  : [{ questionNumber: qNum }],
            flatQuestions:
              i === 0
                ? []
                : i === 10
                  ? ['6a', '6b', '6c', '6d', '6e']
                  : [qNum],
          };
        }),
        ...['1', '2', '3', '4', '5', '6', '7'].map((q, i) => ({
          pageIndex: 32 + i,
          sourceDocumentKey: 'pdf:1',
          category: 'questionAnswer',
          pageRole: 'student_script',
          questions: q === '6' ? [{ questionNumber: '6', subQuestions: ['a', 'b', 'c', 'd', 'e'] }] : [{ questionNumber: q }],
          flatQuestions: q === '6' ? ['6a', '6b', '6c', '6d', '6e'] : [q],
        })),
      ];
      const noisyMeta = noisyQpAndForwardScript.map((pm) => ({
        pageIndex: pm.pageIndex,
        sourceDocumentKey: pm.sourceDocumentKey,
        isBornDigital: pm.sourceDocumentKey === 'pdf:0',
        hasPrintedQuestions: pm.sourceDocumentKey === 'pdf:0' && pm.pageIndex > 0,
        hasHandwriting: pm.sourceDocumentKey === 'pdf:1' || pm.pageIndex === 10,
      }));
      const recRes = reconcileFn(noisyQpAndForwardScript, noisyMeta);
      expect(recRes.reconciledCount).toBe(1);
      expect(recRes.downgradedPageIndices).toEqual([10]);
      expect(noisyQpAndForwardScript[10].category).toBe('questionOnly');
      expect(noisyQpAndForwardScript[10].pageRole).toBe('blank_qp');
      expect(scopeDuplicateMapperPages(noisyQpAndForwardScript).didScope).toBe(false);

      // Safety: do NOT downgrade if noisy page contains Q9 not answered in pdf:1
      const unansweredQ9Maps: any[] = noisyQpAndForwardScript.map((pm) =>
        pm.pageIndex === 10
          ? { ...pm, category: 'questionAnswer', pageRole: 'qp_with_work', questions: [{ questionNumber: '9' }], flatQuestions: ['9'] }
          : { ...pm }
      );
      expect(reconcileFn(unansweredQ9Maps, noisyMeta).reconciledCount).toBe(0);

      // downgradeZeroStudentWorkPagesToQuestionOnly
      const downgradeZeroWorkFn = (RunnerMod as any).downgradeZeroStudentWorkPagesToQuestionOnly;
      expect(typeof downgradeZeroWorkFn).toBe('function');

      const clsResultsForDowngrade: any[] = [
        {
          pageIndex: 10,
          result: {
            category: 'questionAnswer',
            questions: [
              {
                questionNumber: '6',
                text: 'Refer to Figure 1. Explain the likely effect of subsidy changes on rail fares.',
                studentWorkLines: [],
                hasStudentDrawing: false,
              },
            ],
          },
        },
        {
          pageIndex: 32,
          result: {
            category: 'questionAnswer',
            questions: [
              {
                questionNumber: '1',
                text: 'Define price elasticity of demand.',
                studentWorkLines: [{ text: 'PED measures responsiveness of quantity demanded' }],
                hasStudentDrawing: false,
              },
            ],
          },
        },
        {
          pageIndex: 33,
          result: {
            category: 'questionAnswer',
            questions: [
              {
                questionNumber: '2',
                text: 'Draw a supply and demand diagram.',
                studentWorkLines: [],
                hasStudentDrawing: true,
              },
            ],
          },
        },
      ];
      const downgraded = downgradeZeroWorkFn(clsResultsForDowngrade);
      expect(downgraded).toEqual([10]);
      expect(clsResultsForDowngrade[0].result.category).toBe('questionOnly');
      expect(clsResultsForDowngrade[1].result.category).toBe('questionAnswer');
      expect(clsResultsForDowngrade[2].result.category).toBe('questionAnswer');
    });

    it('Test 14D: Post-deploy blank_qp Stage-2 lock, blank lined QP skip, stimulus filtering, Q1a OCR fence, and JSON coord repair', async () => {
      const DupMod = await import('../services/marking/DuplicateQuestionScopeService.js');
      const RunnerMod = await import('../services/marking/stages/ClassificationAndOcrRunner.js');
      const ChunkPlannerMod = await import('../domain/marking/MarkingChunkPlanner.js');

      // 1. isBlankLinedReferenceQpPage: skips dotted/lined continuation pages, keeps question-stem pages
      const isBlankLinedFn = (ClassificationServiceModule as any).isBlankLinedReferenceQpPage;
      expect(typeof isBlankLinedFn).toBe('function');
      expect(
        isBlankLinedFn(
          'PMT ............................... . . . . . . . . . . . . . . . . . . . . . . . . Continuation space for Question 6(b) 14 *P62360A01432* Turn over'
        )
      ).toBe(true);
      expect(
        isBlankLinedFn(
          'PMT 6 (a) Refer to Figure 1. Explain the likely effect of the change in subsidy levels between 2017 and 2018 on rail fares. (5) ................'
        )
      ).toBe(false);
      expect(isBlankLinedFn('')).toBe(false);

      const realQpPdfPath = path.resolve(
        process.cwd(),
        'tests/fixtures/golden/edexcel-9ec0-econ-reverse-separate-pdf/pdf-1798840027131-yxwtk8xzd.pdf'
      );
      if (fs.existsSync(realQpPdfPath)) {
        const { PdfProcessingService } = await import('../services/pdf/PdfProcessingService.js');
        const extracted = await PdfProcessingService.extractPdfPagesText(fs.readFileSync(realQpPdfPath));
        const pageTexts: string[] = (extracted?.pages || []).map((p: any) =>
          typeof p === 'string' ? p : String(p?.text || '')
        );
        for (const skipIdx of [13, 15, 16, 18, 19, 21, 22, 23, 26, 27, 28, 29, 30, 31]) {
          expect(isBlankLinedFn(pageTexts[skipIdx])).toBe(true);
        }
        for (const keepIdx of [1, 2, 3, 4, 5, 6, 10, 25]) {
          expect(isBlankLinedFn(pageTexts[keepIdx])).toBe(false);
        }
      }

      // 2. reconcileBlankReferenceQpPageMaps returns confirmedBlankReferenceDocKeys for 32p born-digital QP + 17p script,
      //    and empty set for single-PDF exams
      const reconcileFn = (DupMod as any).reconcileBlankReferenceQpPageMaps;
      const qpAndScriptMaps: any[] = [
        ...Array.from({ length: 32 }, (_, i) => ({
          pageIndex: i,
          sourceDocumentKey: 'pdf:0',
          category: i === 0 ? 'frontPage' : i === 10 ? 'questionAnswer' : 'questionOnly',
          questions: i === 0 ? [] : [{ questionNumber: i === 10 ? '6' : i < 10 ? '1' : '6' }],
          flatQuestions: i === 0 ? [] : [i === 10 ? '6' : i < 10 ? '1' : '6'],
        })),
        ...['1', '2', '3', '4', '5', '6', '7'].map((q, i) => ({
          pageIndex: 32 + i,
          sourceDocumentKey: 'pdf:1',
          category: 'questionAnswer',
          pageRole: 'student_script',
          questions: [{ questionNumber: q }],
          flatQuestions: [q],
        })),
      ];
      const qpAndScriptMeta = qpAndScriptMaps.map((pm) => ({
        pageIndex: pm.pageIndex,
        sourceDocumentKey: pm.sourceDocumentKey,
        isBornDigital: pm.sourceDocumentKey === 'pdf:0',
        hasPrintedQuestions: pm.sourceDocumentKey === 'pdf:0' && pm.pageIndex > 0,
        hasHandwriting: pm.sourceDocumentKey === 'pdf:1' || pm.pageIndex === 10,
      }));
      const recMulti = reconcileFn(qpAndScriptMaps, qpAndScriptMeta);
      expect(recMulti.confirmedBlankReferenceDocKeys).toEqual(['pdf:0']);

      const singlePdfMaps: any[] = Array.from({ length: 6 }, (_, i) => ({
        pageIndex: i,
        sourceDocumentKey: 'pdf:0',
        category: i === 0 ? 'frontPage' : i === 1 ? 'questionOnly' : 'questionAnswer',
        questions: i === 0 ? [] : [{ questionNumber: String(i) }],
        flatQuestions: i === 0 ? [] : [String(i)],
      }));
      const singlePdfMeta = singlePdfMaps.map((pm) => ({
        pageIndex: pm.pageIndex,
        sourceDocumentKey: 'pdf:0',
        isBornDigital: true,
        hasPrintedQuestions: pm.pageIndex > 0,
        hasHandwriting: pm.pageIndex >= 2,
      }));
      const recSingle = reconcileFn(singlePdfMaps, singlePdfMeta);
      expect(recSingle.confirmedBlankReferenceDocKeys).toEqual([]);

      // 3. repairMalformedCoordinateTuples fixes Gemini stray-quote coordinate glitches
      const repairCoordsFn = (ClassificationServiceModule as any).repairMalformedCoordinateTuples;
      expect(typeof repairCoordsFn).toBe('function');
      const brokenJson =
        '{"w":[["kg, has been ... more than 20% ...","21,42,65,3],["External benefit is that ...","35",24,49,3],["ok",19,48,59,4]]}';
      const repairedJson = repairCoordsFn(brokenJson);
      expect(() => JSON.parse(repairedJson)).not.toThrow();
      const parsedRepaired = JSON.parse(repairedJson);
      expect(parsedRepaired.w[0]).toEqual(['kg, has been ... more than 20% ...', 21, 42, 65, 3]);
      expect(parsedRepaired.w[1]).toEqual(['External benefit is that ...', 35, 24, 49, 3]);
      expect(parsedRepaired.w[2]).toEqual(['ok', 19, 48, 59, 4]);

      // 4. attachStimulusAndReferencePages & planAdaptiveMarkingChunks
      const attachStimulusFn = (ChunkPlannerMod as any).attachStimulusAndReferencePages;
      expect(typeof attachStimulusFn).toBe('function');
      const q6Task: any = {
        questionNumber: '6',
        questionText:
          '(a) Refer to Figure 1. (5) (b) With reference to Figure 2. (8) (c) Assess nationalisation. (10) (d) With reference to Extract A, paragraph 3. (12) (e) Price discrimination (Figure 3). (15)',
        sourcePages: [0, 1, 2, 3, 4],
        images: ['s0', 's1', 's2', 's3', 's4'],
        imageData: 's0',
        markingScheme: {
          isGeneric: false,
          totalMarks: 50,
          subQuestionMaxScores: { '6a': 5, '6b': 8, '6c': 10, '6d': 12, '6e': 15 },
          subQuestionTexts: {
            '6a': 'Refer to Figure 1. Explain subsidy effect on rail fares. (5)',
            '6b': 'With reference to Figure 2, examine two factors. (8)',
            '6c': 'Assess whether complete nationalisation protects employees. (10)',
            '6d': 'With reference to Extract A, paragraph 3, discuss natural monopoly. (12)',
            '6e': 'Discuss price discrimination benefits using Figure 3. (15)',
          },
          subQuestionMarks: {
            '6a': 'Figure 1 subsidy',
            '6b': 'Figure 2 passenger km',
            '6c': 'Employees pay',
            '6d': 'Natural monopoly',
            '6e': 'Price discrimination',
          },
        },
        subQuestionPageMap: {
          '6a': [0],
          '6b': [1],
          '6c': [2],
          '6d': [3],
          '6e': [4],
        },
        subQuestionMetadata: {
          hasSubQuestions: true,
          subQuestions: [
            { part: 'a', text: 'Refer to Figure 1. (5)' },
            { part: 'b', text: 'With reference to Figure 2. (8)' },
            { part: 'c', text: 'Assess whether complete nationalisation protects employees. (10)' },
            { part: 'd', text: 'With reference to Extract A, paragraph 3. (12)' },
            { part: 'e', text: 'Discuss price discrimination benefits using Figure 3. (15)' },
          ],
        },
      };
      const q7Task: any = {
        questionNumber: '7',
        questionText:
          'The International Energy Agency has predicted oil use will peak. (Source adapted from: https://www.thetimes.co.uk) Evaluate EV consequences. (25)',
        sourcePages: [5, 6, 7],
        images: ['s5', 's6', 's7'],
        markingScheme: { isGeneric: false, totalMarks: 25, subQuestionTexts: {} },
      };
      const ejectedStimuli = [
        {
          pageIndex: 7,
          text: 'SECTION B Read Figures 1, 2 and 3 and the following extracts (A and B) before answering Question 6. Figure 1: UK government subsidy. Figure 2: Rail passenger km. (Source adapted from: https://www.theyworkforyou.com)',
          imageData: 'ref-p7-img',
          isInsert: false,
        },
        {
          pageIndex: 8,
          text: 'Figure 3: Price of a single off-peak train journey. Extract A The case for nationalisation. (Source adapted from: https://www.ft.com)',
          imageData: 'ref-p8-img',
          isInsert: false,
        },
        {
          pageIndex: 9,
          text: 'Extract B Southern Rail boss paid £495 000. (Source adapted from: https://www.theguardian.com)',
          imageData: 'ref-p9-img',
          isInsert: false,
        },
      ];
      // Note: standardizedPages only contains compacted student pages (0..7) — extraStimulusPages must NOT be skipped by taskPages collision!
      attachStimulusFn({
        tasks: [q6Task, q7Task],
        standardizedPages: Array.from({ length: 8 }, (_, i) => ({ pageIndex: i, imageData: `s${i}` })),
        extraStimulusPages: ejectedStimuli,
      });
      // Q7 MUST NOT match Rail extracts via "(Source adapted from: ...)"
      expect(q7Task.markingScheme.sourceExtracts || []).toHaveLength(0);
      expect(q7Task.referenceStimulusImages || []).toHaveLength(0);
      // Q6 MUST receive all 3 ejected RefPages including companion Extract B despite pageIndex 7 colliding with student pages
      const q6ExtractIds = (q6Task.markingScheme.sourceExtracts || []).map((e: any) => e.id);
      expect(q6ExtractIds).toEqual(expect.arrayContaining(['RefPage_8', 'RefPage_9', 'RefPage_10']));
      expect(q6Task.referenceStimulusImages).toEqual(expect.arrayContaining(['ref-p7-img', 'ref-p8-img']));

      // Chunk planner keeps figure images on Figure-referencing chunks (6a, 6b, 6e) and drops redundant figure images on pure-text chunks (6c, 6d)
      const q6Chunks = planMarkingChunksForTask(q6Task);
      expect(q6Chunks.length).toBeGreaterThanOrEqual(3);
      for (const ch of q6Chunks) {
        const subKeys: string[] = (ch as any)._chunkSubQuestions || [];
        const hasFigurePart = subKeys.some((k) => ['6a', '6b', '6e'].includes(k.toLowerCase()));
        const isOnlyTextPart = subKeys.length > 0 && subKeys.every((k) => ['6c', '6d'].includes(k.toLowerCase()));
        if (hasFigurePart) {
          expect(((ch as any).referenceStimulusImages || []).length).toBeGreaterThan(0);
        } else if (isOnlyTextPart) {
          expect(((ch as any).referenceStimulusImages || []).length).toBe(0);
          expect((ch.markingScheme?.sourceExtracts || []).length).toBeGreaterThanOrEqual(3);
        }
      }

      // 5. sanitizeOcrBlocks preserves Q1a diagram blocks above non-first sub-question landmark [QT Q1b]
      const q1Blocks = [
        { id: 'p0_ocr_0', pageIndex: 0, text: 'Price', boundingBox: { y: 100 } },
        { id: 'p0_ocr_1', pageIndex: 0, text: 'S+tax', boundingBox: { y: 200 } },
        { id: 'p0_ocr_2', pageIndex: 0, text: 'P2', boundingBox: { y: 300 } },
        { id: 'p0_ocr_3', pageIndex: 0, text: 'D', boundingBox: { y: 400 } },
        { id: 'p0_ocr_4', pageIndex: 0, text: 'Quantity', boundingBox: { y: 550 } },
        {
          id: 'p0_ocr_10',
          pageIndex: 0,
          text: 'b)',
          _isInstruction: true,
          _associatedQuestion: '1b',
          boundingBox: { y: 1200 },
        },
        { id: 'p0_ocr_11', pageIndex: 0, text: 'A', boundingBox: { y: 1300 } },
      ];
      const fencedQ1 = MarkingInstructionServiceModule.MarkingInstructionService.sanitizeOcrBlocks(
        q1Blocks,
        '1 (a) Draw a supply and demand diagram. (b) Which one of the following...',
        '1'
      );
      const fencedIds = fencedQ1.map((b: any) => b.id);
      expect(fencedIds).toEqual(expect.arrayContaining(['p0_ocr_0', 'p0_ocr_1', 'p0_ocr_2', 'p0_ocr_3', 'p0_ocr_4', 'p0_ocr_11']));

      // 6. compactPipelineArraysAfterReferenceEjection compacts all arrays atomically while preserving cover total
      const compactFn = (RunnerMod as any).compactPipelineArraysAfterReferenceEjection;
      expect(typeof compactFn).toBe('function');
      const ejectedSet = new Set<number>(Array.from({ length: 32 }, (_, i) => i));
      const dimsMap = new Map<number, { width: number; height: number }>();
      for (let i = 0; i < 49; i++) dimsMap.set(i, { width: 1000 + i, height: 2000 + i });
      const compacted = compactFn({
        ejectedRefPageIndices: ejectedSet,
        standardizedPages: Array.from({ length: 49 }, (_, i) => ({ pageIndex: i, originalFileName: i < 32 ? 'qp.pdf' : 'script.pdf' })),
        lightweightPages: Array.from({ length: 49 }, (_, i) => ({ pageIndex: i, tag: i < 32 ? 'qp' : 'script' })),
        geometryResults: Array.from({ length: 49 }, (_, i) => ({
          is_cover_page: i === 0,
          paper_total_marks_hint: i === 0 ? 100 : undefined,
        })),
        allClassificationResults: Array.from({ length: 49 }, (_, i) => ({
          pageIndex: i,
          result: {
            category: i < 32 ? 'questionOnly' : 'questionAnswer',
            questions: i < 32 ? [] : [{ questionNumber: '1', pageIndex: i, studentWorkLines: [{ text: 'ans', pageIndex: i }] }],
          },
        })),
        pageDimensionsMap: dimsMap,
      });
      expect(compacted.standardizedPages).toHaveLength(17);
      expect(compacted.lightweightPages).toHaveLength(17);
      expect(compacted.geometryResults).toHaveLength(17);
      expect(compacted.allClassificationResults).toHaveLength(17);
      expect(compacted.pageDimensionsMap.size).toBe(17);
      expect(compacted.geometryResults[0].is_cover_page).toBe(false);
      expect(compacted.pageDimensionsMap.get(0)).toEqual({ width: 1032, height: 2032 });
      expect(compacted.ejectedGeometryResults).toHaveLength(32);
      expect(compacted.ejectedGeometryResults[0].paper_total_marks_hint).toBe(100);
      expect(compacted.allClassificationResults[0].pageIndex).toBe(0);
      expect(compacted.allClassificationResults[0].result.questions[0].pageIndex).toBe(0);
      expect(compacted.allClassificationResults[0].result.questions[0].studentWorkLines[0].pageIndex).toBe(0);
    });

    it('Test 14E: Flat sub-question multi-page merge, bloated chunk narrowing, dotted prompt stimulus block, and duplicate dotted QP skip', async () => {
      const RunnerMod = await import('../services/marking/stages/ClassificationAndOcrRunner.js');

      // 1. extractFlatSubQuestionPart: handles {questionNumber:'6', part:'e'} and {questionNumber:'6d'}
      //    while ignoring structured subQuestions arrays and standalone base/scoped questions.
      const extractFlatFn = (RunnerMod as any).extractFlatSubQuestionPart;
      expect(typeof extractFlatFn).toBe('function');
      expect(extractFlatFn({ questionNumber: '6', part: 'e' }, '6')).toBe('e');
      expect(extractFlatFn({ questionNumber: '6d' }, '6')).toBe('d');
      expect(extractFlatFn({ questionNumber: '6', subQuestions: [{ part: 'a' }] }, '6')).toBeNull();
      expect(extractFlatFn({ questionNumber: '7' }, '7')).toBeNull();

      // 2. isEligibleEjectedStimulusText: keeps Figures 1-3 & Extracts A-B, rejects dotted prompt pages like RefPage_18
      const isStimulusFn = (RunnerMod as any).isEligibleEjectedStimulusText;
      expect(typeof isStimulusFn).toBe('function');
      expect(
        isStimulusFn(
          'SECTION B Read Figures 1, 2 and 3 and the following extracts (A and B) before answering Question 6. Figure 1: UK government subsidy. Figure 2: Rail passenger km.'
        )
      ).toBe(true);
      expect(
        isStimulusFn(
          'Figure 3: Price of a single off-peak train journey. Extract A The case for nationalisation.'
        )
      ).toBe(true);
      expect(
        isStimulusFn(
          'Extract B Southern Rail boss paid £495 000. The Chief Executive of Southern Rail spoke to reporters.'
        )
      ).toBe(true);
      expect(
        isStimulusFn(
          `PMT (d) With reference to Extract A, paragraph 3, discuss whether the rail network can be considered to be a natural monopoly. (12) ${'. '.repeat(350)}`
        )
      ).toBe(false);

      const realQpPdfPath = path.resolve(
        process.cwd(),
        'tests/fixtures/golden/edexcel-9ec0-econ-reverse-separate-pdf/pdf-1798840027131-yxwtk8xzd.pdf'
      );
      if (fs.existsSync(realQpPdfPath)) {
        const { PdfProcessingService } = await import('../services/pdf/PdfProcessingService.js');
        const extracted = await PdfProcessingService.extractPdfPagesText(fs.readFileSync(realQpPdfPath));
        const pageTexts: string[] = (extracted?.pages || []).map((p: any) =>
          typeof p === 'string' ? p : String(p?.text || '')
        );
        for (const stimIdx of [7, 8, 9]) {
          expect(isStimulusFn(pageTexts[stimIdx])).toBe(true);
        }
        for (const nonStimIdx of [10, 11, 12, 14, 17, 20]) {
          expect(isStimulusFn(pageTexts[nonStimIdx])).toBe(false);
        }
      }

      // 3. isDuplicateDottedSubQuestionRefPage: skips dotted repeat prompt pages covered by non-dotted P10
      const isDupDottedFn = (ClassificationServiceModule as any).isDuplicateDottedSubQuestionRefPage;
      expect(typeof isDupDottedFn).toBe('function');
      const covered = new Set<string>(['6', '6a', '6b', '6c', '6d', '6e']);
      expect(
        isDupDottedFn({
          digitalPageText: `PMT 6 (a) Refer to Figure 1. Explain the likely effect of the change in subsidy levels on rail fares. (5) ${'.'.repeat(600)}`,
          mappedLabels: ['6a'],
          coveredLabelsByNonDottedPages: covered,
        })
      ).toBe(true);
      expect(
        isDupDottedFn({
          digitalPageText:
            'PMT 6 (a) Refer to Figure 1. Explain the likely effect. (5) (b) Figure 2. (8) (c) Nationalisation. (10) (d) Extract A. (12) (e) Price discrimination. (15)',
          mappedLabels: ['6a', '6b', '6c', '6d', '6e'],
          coveredLabelsByNonDottedPages: covered,
        })
      ).toBe(false);
      expect(
        isDupDottedFn({
          digitalPageText: `PMT 9 (a) Unique new question not covered anywhere else. (12) ${'.'.repeat(600)}`,
          mappedLabels: ['9a'],
          coveredLabelsByNonDottedPages: covered,
        })
      ).toBe(false);

      // 4. planMarkingChunksForTask narrows bloated 6d fallback [2..12] using work-only [ID: p{N}_...] tags
      const bloatedQ6Task: any = {
        questionNumber: '6',
        questionText: '(a) Q6a (5) (b) Q6b (8) (c) Q6c (10) (d) Q6d (12) (e) Q6e (15)',
        sourcePages: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
        images: Array.from({ length: 11 }, (_, i) => `img-${2 + i}`),
        imageData: 'img-2',
        classificationStudentWork: [
          '[SUB-QUESTION 6a]',
          'Subsidy rose [ID: p2_ocr_1]',
          '[SUB-QUESTION 6b]',
          'Passenger demand [ID: p3_ocr_1]',
          '[SUB-QUESTION 6c]',
          'Nationalisation protects pay [ID: p4_ocr_1]',
          '[SUB-QUESTION 6d]',
          'Natural monopoly paragraph 1 [ID: p5_ocr_1]',
          'Fixed costs paragraph 2 [ID: p6_ocr_1]',
          'Economies of scale paragraph 3 [ID: p7_ocr_1]',
          'Evaluation paragraph 4 [ID: p8_ocr_1]',
          '[SUB-QUESTION 6e]',
          'Price discrimination [ID: p9_ocr_1]',
          'Continued diagram [ID: p10_ocr_1]',
          'Final eval [ID: p11_ocr_1]',
          'Conclusion [ID: p12_ocr_1]',
        ].join('\n'),
        markingScheme: {
          isGeneric: false,
          totalMarks: 50,
          subQuestionMaxScores: { '6a': 5, '6b': 8, '6c': 10, '6d': 12, '6e': 15 },
          subQuestionTexts: {
            '6a': 'Q6a (5)',
            '6b': 'Q6b (8)',
            '6c': 'Q6c (10)',
            '6d': 'Q6d (12)',
            '6e': 'Q6e (15)',
          },
          subQuestionMarks: {
            '6a': 'm',
            '6b': 'm',
            '6c': 'm',
            '6d': 'm',
            '6e': 'm',
          },
        },
        subQuestionPageMap: {
          '6a': [2],
          '6b': [3],
          '6c': [4],
          '6d': [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
          '6e': [9, 10, 11, 12],
        },
        subQuestionMetadata: {
          hasSubQuestions: true,
          subQuestions: [
            { part: 'a', text: 'Q6a (5)' },
            { part: 'b', text: 'Q6b (8)' },
            { part: 'c', text: 'Q6c (10)' },
            { part: 'd', text: 'Q6d (12)' },
            { part: 'e', text: 'Q6e (15)' },
          ],
        },
      };
      const chunks = planMarkingChunksForTask(bloatedQ6Task);
      const chunk6d = chunks.find((c: any) =>
        (c._chunkSubQuestions || []).some((k: string) => k.toLowerCase() === '6d')
      );
      expect(chunk6d).toBeDefined();
      expect(chunk6d!.sourcePages).toEqual([5, 6, 7, 8]);
    });
  });
});
