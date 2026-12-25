import { describe, it, expect, jest, afterEach } from '@jest/globals';
import {
  compileMarkingPolicy,
  refineMarkingPolicyWithIntent,
  isSystemGeneratedCustomText,
} from '../services/marking/stages/PolicyCompiler.js';
import {
  parseMarkingScope,
  isQuestionInScope,
  extractDeterministicInstructionProfile,
} from '../services/marking/MarkingScopeUtils.js';
import { MarkingPromptService } from '../services/marking/MarkingPromptService.js';
import { precomputeObjectiveMcqBatches } from '../services/marking/MarkingExecutor.js';
import {
  ingestUploadedDocuments,
  prependRecoveredDocuments,
  resolveArtifactForFile,
} from '../services/marking/stages/DocumentIngestor.js';
import { PaperSplitterService } from '../services/marking/PaperSplitterService.js';
import { emitEarlyExit } from '../services/marking/stages/PipelineExitService.js';
import PdfProcessingService from '../services/pdf/PdfProcessingService.js';
import { SessionManagementService } from '../services/sessionManagementService.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import UsageTracker from '../utils/UsageTracker.js';

describe('Phase 1: PolicyCompiler, DocumentIngestor, PaperBucket Isolation & PipelineExitService', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('Step 1: MarkingScopeUtils & PolicyCompiler', () => {
    it('incoming policy instructions override conflicting prior instructions', () => {
      const policy = compileMarkingPolicy({
        priorCustomText: 'mark strictly with detailed feedback and focus on units',
        customText: 'be lenient and keep it concise',
      });

      expect(policy.profile.strictness).toBe('lenient');
      expect(policy.profile.detailLevel).toBe('concise');
      expect(policy.profile.focusAreas).toContain('Units accuracy');
    });

    it('filters system-generated wrapper strings from prompts via isSystemGeneratedCustomText', () => {
      expect(isSystemGeneratedCustomText('Attached Marking Scheme: 9MA0_MS.pdf')).toBe(true);
      expect(isSystemGeneratedCustomText('Mark Paper Anyway')).toBe(true);
      expect(isSystemGeneratedCustomText('Start Marking')).toBe(true);
      expect(isSystemGeneratedCustomText('Uploaded document for marking')).toBe(true);
      expect(isSystemGeneratedCustomText('Mark strictly and focus on units')).toBe(false);

      expect(MarkingPromptService.formatStudentInstruction('Attached Marking Scheme: 9MA0_MS.pdf')).toBe('');
      expect(MarkingPromptService.formatStudentInstruction('Start Marking')).toBe('');
      expect(MarkingPromptService.formatStudentInstruction('Mark Paper Anyway')).toBe('');
    });

    it('parses non-contiguous page lists, compound exclusions, and sub-question scopes', () => {
      const listScope = parseMarkingScope('only mark pages 1, 3 and 5');
      expect(listScope).not.toBeNull();
      expect(listScope?.type).toBe('pages');
      expect(Array.from(listScope?.pageNumbers || [])).toEqual([1, 3, 5]);
      expect(listScope?.label).toBe('Pages 1, 3, 5');

      const compound = parseMarkingScope('mark pages 1-6, skip Q4');
      expect(compound).not.toBeNull();
      expect(compound?.type).toBe('pages');
      expect(compound?.minPage).toBe(1);
      expect(compound?.maxPage).toBe(6);
      expect(compound?.excludedQuestionNumbers?.has(4)).toBe(true);
      expect(compound?.label).toContain('excluding Q4');
      expect(isQuestionInScope('4', compound!)).toBe(false);
      expect(isQuestionInScope('3', compound!)).toBe(true);

      const subInclude = parseMarkingScope('only mark Q5a and Q5b');
      expect(subInclude).not.toBeNull();
      expect(subInclude?.subQuestionIds?.has('5a')).toBe(true);
      expect(subInclude?.subQuestionIds?.has('5b')).toBe(true);
      expect(isQuestionInScope('Q5(a)', subInclude!)).toBe(true);
      expect(isQuestionInScope('5c', subInclude!)).toBe(false);

      const subExclude = parseMarkingScope('skip Q5b');
      expect(subExclude?.excludedSubQuestionIds?.has('5b')).toBe(true);
      expect(isQuestionInScope('5b', subExclude!)).toBe(false);
      expect(isQuestionInScope('5a', subExclude!)).toBe(true);
    });

    it('detects direct non-English language requests without English prepositions', () => {
      expect(extractDeterministicInstructionProfile('Chinese please').responseLanguage).toBe('Chinese');
      expect(extractDeterministicInstructionProfile('中文批改').responseLanguage).toBe('Chinese');
      expect(extractDeterministicInstructionProfile('en español').responseLanguage).toBe('Spanish');
    });

    it('refineMarkingPolicyWithIntent preserves deterministic overrides over LLM defaults', () => {
      const base = compileMarkingPolicy({ customText: 'be lenient' });
      const refined = refineMarkingPolicyWithIntent(base, {
        profile: { strictness: 'strict', responseLanguage: 'French', focusAreas: ['Units accuracy'] },
      });
      expect(refined.profile.strictness).toBe('lenient');
      expect(refined.profile.responseLanguage).toBe('French');
      expect(refined.profile.focusAreas).toContain('Units accuracy');
    });

    it('precomputeObjectiveMcqBatches bypasses $0 shortcut for hints_only, strictness, or focusAreas', async () => {
      const chatSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
        content: JSON.stringify({ results: {} }),
        usageTokens: 50,
      } as any);

      const makeMcqTask = (qNum: string): any => ({
        questionNumber: qNum,
        questionText: 'What is 1+1? A) 1 B) 2 C) 3 D) 4',
        sourcePages: [0],
        mathBlocks: [],
        images: ['data:image/png;base64,iVBORw0KGgo='],
        classificationStudentWork: '[ticked] B',
        markingScheme: {
          isGeneric: false,
          totalMarks: 1,
          questionMarks: {
            questionLevelAnswer: 'B',
            totalMarks: 1,
            marks: [{ mark: 'B1', value: 1, answer: 'B' }],
          },
        },
      });

      // Positive control: without restricting instructions, deterministic shortcut returns both MCQs without LLM call
      const baseline = await precomputeObjectiveMcqBatches(
        [makeMcqTask('1'), makeMcqTask('2')],
        'fast' as any,
        new UsageTracker()
      );
      expect(baseline.size).toBe(2);
      expect(chatSpy).toHaveBeenCalledTimes(0);

      for (const profile of [
        { detailLevel: 'hints_only' as const, scope: null },
        { strictness: 'strict' as const, scope: null },
        { focusAreas: ['Units accuracy'], scope: null },
      ]) {
        chatSpy.mockClear();
        const res = await precomputeObjectiveMcqBatches(
          [makeMcqTask('1'), makeMcqTask('2')],
          'fast' as any,
          new UsageTracker(),
          'custom note',
          { profile }
        );
        // Bypassed deterministic shortcut => fell through to LLM batch call (and returned 0 deterministic entries)
        expect(res.size).toBe(0);
        expect(chatSpy).toHaveBeenCalledTimes(1);
      }
    });
  });

  describe('Step 2: DocumentIngestor immutable artifact store & session-merge shift', () => {
    it('pre-binds explicitUserRole before dedup, repairs MIME, and shifts artifacts cleanly on prependRecoveredDocuments', async () => {
      jest.spyOn(PdfProcessingService, 'extractPdfPagesText').mockImplementation(async (buf: Buffer) => {
        const txt = buf.toString('utf8');
        return {
          pages: [txt.includes('QP_CONTENT') ? 'Question Paper page 1 text with enough characters to count as digital.' : 'Mark Scheme page 1 text with enough characters to count as digital.'],
          totalChars: 65,
          hasCorruptedGlyphs: false,
        };
      });

      const msFile: any = {
        originalname: 'ms.pdf',
        mimetype: 'application/octet-stream', // repaired to application/pdf via %PDF- magic bytes
        buffer: Buffer.from('%PDF-1.4 MS_CONTENT'),
        size: 19,
      };
      const dupMsFile: any = {
        originalname: 'ms.pdf',
        mimetype: 'application/pdf',
        buffer: Buffer.from('%PDF-1.4 MS_CONTENT'),
        size: 19,
      };
      const files: Express.Multer.File[] = [msFile, dupMsFile];

      const docSet = await ingestUploadedDocuments(files, { '0': 'mark_scheme' });
      expect(files).toHaveLength(1);
      expect(files[0].mimetype).toBe('application/pdf');
      expect((files[0] as any)._explicitUserRole).toBe('mark_scheme');
      expect(docSet.intakePdfArtifacts.get(0)?.pageTexts[0]).toContain('Mark Scheme');

      const qpFile: any = {
        originalname: 'qp.pdf',
        mimetype: 'application/pdf',
        buffer: Buffer.from('%PDF-1.4 QP_CONTENT'),
        size: 19,
      };
      const updatedDocSet = await prependRecoveredDocuments(docSet, files, [qpFile]);
      expect(files).toHaveLength(2);
      expect(files[0].originalname).toBe('qp.pdf');
      expect(files[1].originalname).toBe('ms.pdf');

      const qpArt = resolveArtifactForFile(files[0], { files, intakePdfArtifacts: updatedDocSet.intakePdfArtifacts, documentSet: updatedDocSet });
      const msArt = resolveArtifactForFile(files[1], { files, intakePdfArtifacts: updatedDocSet.intakePdfArtifacts, documentSet: updatedDocSet });
      expect(qpArt?.pageTexts[0]).toContain('Question Paper');
      expect(msArt?.pageTexts[0]).toContain('Mark Scheme');
      expect(qpArt?.fileIndex).toBe(0);
      expect(msArt?.fileIndex).toBe(1);
    });
  });

  describe('Step 3: PaperSplitterService isolated bucketFiles & examiner report pairing', () => {
    it('isolates bucketFiles per paper, pairs examiner reports, and remaps _sourceIndex to 0', () => {
      const p1File: any = { originalname: '9MA0-01-student.pdf', mimetype: 'application/pdf', buffer: Buffer.from('%PDF-1') };
      const p2File: any = { originalname: '9MA0-02-student.pdf', mimetype: 'application/pdf', buffer: Buffer.from('%PDF-2') };
      const ms1File: any = { originalname: '9MA0-01-MS.pdf', mimetype: 'application/pdf', buffer: Buffer.from('%PDF-MS1') };
      const ms2File: any = { originalname: '9MA0-02-MS.pdf', mimetype: 'application/pdf', buffer: Buffer.from('%PDF-MS2') };
      const er2File: any = { originalname: '9MA0-02-ER.pdf', mimetype: 'application/pdf', buffer: Buffer.from('%PDF-ER2') };

      const makePage = (pageIndex: number, sourceIndex: number, name: string): any => ({
        pageIndex,
        originalPageIndex: 0,
        originalFileName: name,
        imageData: `img-${pageIndex}`,
        width: 800,
        height: 1100,
        _sourceIndex: sourceIndex,
        _fileIndex: sourceIndex,
      });
      const makeGeo = (code: string): any => ({
        is_acceptable_quality: true,
        needs_rotation: 0,
        is_two_page_spread: false,
        is_marking_scheme: false,
        is_supported_doc: true,
        paper_code_hint: code,
      });

      const buckets = PaperSplitterService.splitIntoPaperBuckets({
        standardizedPages: [makePage(0, 0, p1File.originalname), makePage(1, 1, p2File.originalname)],
        lightweightPages: [makePage(0, 0, p1File.originalname), makePage(1, 1, p2File.originalname)],
        geometryResults: [makeGeo('9MA0/01'), makeGeo('9MA0/02')],
        interceptedSchemeImages: [],
        deferredSchemePdfFiles: [ms1File, ms2File],
        deferredExaminerReportPdfFiles: [er2File],
        files: [p1File, p2File, ms1File, ms2File, er2File],
      });

      expect(buckets).toHaveLength(2);
      expect(buckets[0].bucketFiles).toEqual([p1File, ms1File]);
      expect(buckets[1].bucketFiles).toEqual([p2File, ms2File, er2File]);
      expect((buckets[0].standardizedPages[0] as any)._sourceIndex).toBe(0);
      expect((buckets[1].standardizedPages[0] as any)._sourceIndex).toBe(0);
      expect(buckets[0].deferredExaminerReportPdfFiles).toHaveLength(0);
      expect(buckets[1].deferredExaminerReportPdfFiles).toEqual([er2File]);
    });
  });

  describe('Step 4: PipelineExitService unified early-exit handler', () => {
    it('uploads files, persists session, attaches aiMessageFields, and emits SSE complete', async () => {
      jest.spyOn(SessionManagementService, 'uploadOriginalFiles').mockResolvedValue({ originalImageLinks: ['https://example.com/a.pdf'] } as any);
      jest.spyOn(SessionManagementService, 'createStructuredData').mockReturnValue({ structuredImageDataArray: [], structuredPdfContexts: [] } as any);
      jest.spyOn(SessionManagementService, 'createUserMessageForDatabase').mockReturnValue({ id: 'u1', role: 'user', content: 'hi' } as any);
      const persistSpy = jest.spyOn(SessionManagementService, 'persistMarkingSession').mockResolvedValue({
        sessionId: 'sess-exit-1',
        sessionTitle: 'Pause',
        unifiedSession: { sessionId: 'sess-exit-1' },
      } as any);

      const emitted: any[] = [];
      const ctx: any = {
        req: { body: { aiMessageId: 'ai-1' } },
        files: [{ originalname: 'a.pdf', mimetype: 'application/pdf', buffer: Buffer.from('%PDF-') }],
        submissionId: 'sub-exit-1',
        options: { sessionId: 'sess-exit-1' },
        progressCallback: (d: any) => emitted.push(d),
        usageTracker: new UsageTracker(),
        startTime: Date.now(),
        userId: 'user-1',
        actualModel: 'fast',
        isPdf: true,
        isMultiplePdfs: false,
        isMixedUpload: false,
        pdfContext: null,
      };

      const outcome = await emitEarlyExit({
        ctx,
        mode: 'Question',
        aiContent: 'Confirming scheme',
        warning: 'CONTENT_REJECTED',
        aiMessageFields: { isPreCheckPause: true, canConfirmUploadedScheme: true },
        extraOutputFields: { canConfirmUploadedScheme: true },
      });

      expect(persistSpy).toHaveBeenCalledTimes(1);
      expect(outcome.earlyReturn.sessionId).toBe('sess-exit-1');
      expect(outcome.earlyReturn.canConfirmUploadedScheme).toBe(true);
      expect(outcome.earlyReturn.aiMessage.isPreCheckPause).toBe(true);
      expect(emitted).toHaveLength(1);
      expect(emitted[0].type).toBe('complete');
    });
  });
});
