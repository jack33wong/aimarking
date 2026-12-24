import crypto from 'crypto';
import {
  normalizeFullPaperCode,
  extractPaperCodeFromText,
  pickBestPaperCode,
  parseExamPaperHintCanonical,
  buildCatalogDocId,
  resolvePaperIdentity,
} from '../domain/curriculum/index.js';
import {
  extractPaperCodeFromHint,
  extractCoverPaperMetadata,
} from '../services/marking/stages/IntakePreFlightStage.js';
import { parseExamPaperHint } from '../services/marking/MarkingSchemeOrchestrationService.js';
import { normalizeFullPaperCode as preFlightNormalizeFullPaperCode } from '../services/marking/PreFlightRules.js';
import { buildIntakePdfArtifact, isDigitalPdfForAutoCatalog } from '../services/marking/stages/PipelineTypes.js';
import { PreInspectService } from '../services/marking/PreInspectService.js';

describe('Phase 1 Foundation: PaperIdentity, IntakePdfArtifact & Pre-Inspect SHA-256 Reuse', () => {
  describe('PaperIdentity canonical paper-code parsing', () => {
    test('preserves 3-segment official codes including AQA Combined Science footer format', () => {
      expect(normalizeFullPaperCode('8464/B/1F')).toBe('8464/B/1F');
      expect(normalizeFullPaperCode('IB / M / Jun22 / 8464 / B / 1F')).toBe('8464/B/1F');
      expect(normalizeFullPaperCode('8464-C-2H')).toBe('8464/C/2H');
      expect(normalizeFullPaperCode('8464/P/1F')).toBe('8464/P/1F');
      expect(normalizeFullPaperCode('H432/01/02')).toBe('H432/01/02');
      // Must NOT regress back to 2-segment truncation via PreFlightRules wrapper
      expect(preFlightNormalizeFullPaperCode('8464/B/1F')).toBe('8464/B/1F');
    });

    test('supports 2-segment, WJEC/Eduqas, and SQA paper codes', () => {
      expect(normalizeFullPaperCode('1MA1/1H')).toBe('1MA1/1H');
      expect(normalizeFullPaperCode('WEC11/01')).toBe('WEC11/01');
      expect(normalizeFullPaperCode('WPS03/01')).toBe('WPS03/01');
      expect(normalizeFullPaperCode('9700/22')).toBe('9700/22');
      expect(normalizeFullPaperCode('C112U10-1')).toBe('C112U10-1');
      expect(normalizeFullPaperCode('X847/75')).toBe('X847/75');
    });

    test('rejects bare years, dates, artwork IDs, and scores', () => {
      expect(normalizeFullPaperCode('2022')).toBeUndefined();
      expect(normalizeFullPaperCode('12/05/2024')).toBeUndefined();
      expect(normalizeFullPaperCode('2024/05/12')).toBeUndefined();
      expect(normalizeFullPaperCode('P73482A')).toBeUndefined();
      expect(normalizeFullPaperCode('S57494A')).toBeUndefined();
      expect(normalizeFullPaperCode('4/55')).toBeUndefined();

      expect(extractPaperCodeFromText('2022')).toBeUndefined();
      expect(extractPaperCodeFromText('P73482A')).toBeUndefined();
      expect(extractPaperCodeFromText('S57494A')).toBeUndefined();
    });

    test('pickBestPaperCode ranks by specificity regardless of order', () => {
      expect(pickBestPaperCode(['8464/B', '8464/B/1F'])).toBe('8464/B/1F');
      expect(pickBestPaperCode(['8464/B/1F', '8464/B'])).toBe('8464/B/1F');
      expect(pickBestPaperCode(['1MA1', '1MA1/2H'])).toBe('1MA1/2H');
      expect(pickBestPaperCode(['IB / M / Jun22 / 8464 / B / 1F', '8464/B'])).toBe('8464/B/1F');
    });

    test('buildCatalogDocId prevents tier collisions between 1F and 1H', () => {
      const fId = buildCatalogDocId('AQA', '8464/B/1F', 'June 2022');
      const hId = buildCatalogDocId('AQA', '8464/B/1H', 'June 2022');
      expect(fId).toBe('official_aqa_8464_b_1f_summer_2022');
      expect(hId).toBe('official_aqa_8464_b_1h_summer_2022');
      expect(fId).not.toBe(hId);

      const qpId = buildCatalogDocId('AQA', '8464/B/1F', 'June 2022', 'official_paper');
      expect(qpId).toBe('official_paper_aqa_8464_b_1f_summer_2022');

      const erId = buildCatalogDocId('AQA', '8464/B/1F', 'June 2022', 'examiner_report');
      expect(erId).toBe('official_examiner_report_aqa_8464_b_1f_summer_2022');
    });

    test('resolvePaperIdentity returns unified board, code, tier, series and subject', () => {
      const id = resolvePaperIdentity({
        board: 'AQA',
        paperCodeHints: ['8464/B', 'IB / M / Jun22 / 8464 / B / 1F'],
        examSeries: 'June 2022',
        paperTotalMarks: 70,
        isOfficial: true,
      });
      expect(id.board).toBe('AQA');
      expect(id.fullPaperCode).toBe('8464/B/1F');
      expect(id.basePaperCode).toBe('8464');
      expect(id.componentOrTier).toBe('B/1F');
      expect(id.tier).toBe('Foundation');
      expect(id.canonicalSeries).toBe('summer-2022');
      expect(id.year).toBe('2022');
      expect(id.subject).toBe('Combined Science: Trilogy');
      expect(id.paperTotalMarks).toBe(70);
      expect(id.isOfficial).toBe(true);
    });
  });

  describe('Consistency across formerly fragmented pipeline callers', () => {
    test('extractPaperCodeFromHint preserves full 3-segment paper code', () => {
      expect(extractPaperCodeFromHint('AQA 8464/B/1F June 2022')).toBe('8464/B/1F');
      expect(extractPaperCodeFromHint('IB / M / Jun22 / 8464 / B / 1F')).toBe('8464/B/1F');
    });

    test('extractCoverPaperMetadata prefers 3-segment code over truncated 2-segment hint', () => {
      const meta = extractCoverPaperMetadata({
        geometryResults: [
          {
            is_marking_scheme: false,
            exam_board: 'AQA',
            paper_code_hint: '8464/B',
            exam_series: 'June 2022',
            evidence_text_snippet: 'Combined Science Trilogy',
          },
          {
            is_marking_scheme: false,
            exam_board: 'AQA',
            paper_code_hint: '8464/B/1F',
            exam_series: 'June 2022',
            evidence_text_snippet: 'IB / M / Jun22 / 8464 / B / 1F',
          },
        ],
        uploadedFileNames: ['Combined_Science_Biology_Paper_1_Foundation_QP.pdf'],
      });
      expect(meta.detectedPaperCode).toBe('8464/B/1F');
      expect(meta.detectedBoard).toBe('AQA');
      expect(meta.detectedExamSeries).toBe('June 2022');
      expect(meta.hasCoverVerifiedMetadata).toBe(true);
    });

    test('extractCoverPaperMetadata does NOT treat filename-only paper code as cover-verified', () => {
      const meta = extractCoverPaperMetadata({
        geometryResults: [
          {
            is_marking_scheme: false,
            exam_board: 'AQA',
            exam_series: 'June 2022',
            evidence_text_snippet: 'No code on page',
          },
        ],
        uploadedFileNames: ['8464_B_1F_June_2022.pdf'],
      });
      expect(meta.detectedPaperCode).toBe('8464/B/1F');
      expect(meta.hasCoverVerifiedMetadata).toBe(false);
    });

    test('parseExamPaperHint / parseExamPaperHintCanonical preserves 3-segment code + series', () => {
      expect(parseExamPaperHintCanonical('8464/B/1F June 2022')).toEqual({
        paperCode: '8464/B/1F',
        examSeries: 'June 2022',
      });
      expect(parseExamPaperHint('8464/B/1F June 2022')).toEqual({
        paperCode: '8464/B/1F',
        examSeries: 'June 2022',
      });
      expect(parseExamPaperHint('0580/23 May/June 2026')).toEqual({
        paperCode: '0580/23',
        examSeries: 'May/June 2026',
      });
      expect(parseExamPaperHint('C700U10-1 Summer 2025')).toEqual({
        paperCode: 'C700U10-1',
        examSeries: 'Summer 2025',
      });
      expect(parseExamPaperHint('8464 June 2022')).toEqual({
        paperCode: '8464',
        examSeries: 'June 2022',
      });
    });
  });

  describe('buildIntakePdfArtifact digital vs scanned detection', () => {
    test('classifies born-digital 32-page QP as isDigitalTextRich=true and hasDigitalTextLayer=true', () => {
      const samplePage = '01.1 Which part of the digestive system produces hydrochloric acid? Tick one box. [1 mark]';
      const pages = Array.from({ length: 32 }, (_, i) =>
        i === 0 ? 'AQA GCSE Combined Science: Trilogy 8464/B/1F Biology Paper 1F June 2022' : samplePage
      );
      const totalChars = pages.reduce((sum, p) => sum + p.replace(/\s+/g, '').length, 0);
      const art = buildIntakePdfArtifact({
        fileIndex: 0,
        originalName: '8464_B_1F_QP.pdf',
        sha256: 'abc123',
        extracted: { pages, totalChars, hasCorruptedGlyphs: false },
      });
      expect(art.isDigitalTextRich).toBe(true);
      expect(art.hasDigitalTextLayer).toBe(true);
      expect(art.pageCount).toBe(32);
      expect(art.nonEmptyPageCount).toBe(32);
      expect(art.hasCorruptedGlyphs).toBe(false);
    });

    test('classifies scanned image-only PDF as isDigitalTextRich=false and hasDigitalTextLayer=false', () => {
      const pages = Array.from({ length: 32 }, () => '');
      const art = buildIntakePdfArtifact({
        fileIndex: 0,
        originalName: 'scanned_booklet.pdf',
        sha256: 'def456',
        extracted: { pages, totalChars: 0, hasCorruptedGlyphs: false },
      });
      expect(art.isDigitalTextRich).toBe(false);
      expect(art.hasDigitalTextLayer).toBe(false);
      expect(art.nonEmptyPageCount).toBe(0);
    });

    test('classifies corrupted CMap glyph PDF as isDigitalTextRich=false but hasDigitalTextLayer=true', () => {
      const samplePage = '01.1 Which part of the digestive system produces \uFFFD? [1 mark]';
      const pages = Array.from({ length: 8 }, () => samplePage);
      const totalChars = pages.reduce((sum, p) => sum + p.replace(/\s+/g, '').length, 0);
      const art = buildIntakePdfArtifact({
        fileIndex: 0,
        originalName: 'bad_cmap.pdf',
        sha256: 'ghi789',
        extracted: { pages, totalChars, hasCorruptedGlyphs: true },
      });
      expect(art.isDigitalTextRich).toBe(false);
      expect(art.hasDigitalTextLayer).toBe(true);
      expect(art.hasCorruptedGlyphs).toBe(true);
    });

    test('handles null extraction gracefully', () => {
      const art = buildIntakePdfArtifact({
        fileIndex: 1,
        originalName: 'broken.pdf',
        sha256: 'jkl000',
        extracted: null,
      });
      expect(art.isDigitalTextRich).toBe(false);
      expect(art.hasDigitalTextLayer).toBe(false);
      expect(art.pageCount).toBe(0);
      expect(art.pageTexts).toEqual([]);
    });

    test('allows auto-catalog for born-digital Maths MS with math-symbol corrupted glyphs while rejecting scanned CamScanner PDF (sub-1798106623524-tw38xo)', () => {
      const msPage = 'Question 1 Scheme Marks AOs 1.1b \uFFFD\uFFFD dx = 17 ln 3 - 4 M1 A1 '.repeat(18);
      const msPages = Array.from({ length: 32 }, () => msPage);
      const msTotalChars = msPages.reduce((sum, p) => sum + p.replace(/\s+/g, '').length, 0);
      const msArt = buildIntakePdfArtifact({
        fileIndex: 1,
        originalName: 'IAL_MATHS_2025_MayJune_P4A_MS (1).pdf',
        sha256: 'ms-wma14',
        extracted: { pages: msPages, totalChars: msTotalChars, hasCorruptedGlyphs: true },
      });
      expect(msArt.isDigitalTextRich).toBe(false);
      expect(msArt.hasDigitalTextLayer).toBe(true);
      expect(isDigitalPdfForAutoCatalog(msArt)).toBe(true);

      const qpPages = Array.from({ length: 19 }, () => 'CamScanner');
      const qpArt = buildIntakePdfArtifact({
        fileIndex: 0,
        originalName: 'CamScanner 12-19-2026 08.44 (1).pdf',
        sha256: 'qp-camscanner',
        extracted: { pages: qpPages, totalChars: 190, hasCorruptedGlyphs: false },
      });
      expect(qpArt.isDigitalTextRich).toBe(false);
      expect(qpArt.hasDigitalTextLayer).toBe(false);
      expect(isDigitalPdfForAutoCatalog(qpArt)).toBe(false);
    });
  });

  describe('PreInspectService.consumeCachedGeometry SHA-256 fallback (Guest -> Sign-In)', () => {
    const cacheMap: Map<string, any> = (PreInspectService as any).cache;

    beforeEach(() => {
      cacheMap.clear();
    });

    test('reuses guest pre-inspect cache by exact SHA-256 when OAuth drops preInspectToken', () => {
      const pdfBuf = Buffer.from('%PDF-1.4 mock-guest-oauth-pdf-content-unique-001');
      const sha256 = crypto.createHash('sha256').update(pdfBuf).digest('hex');

      const geoMap = new Map<number, any>([
        [0, { is_acceptable_quality: true, paper_code_hint: '8464/B/1F', exam_board: 'AQA', exam_series: 'June 2022' }],
        [2, { is_acceptable_quality: true, paper_code_hint: '8464/B/1F', has_handwriting: true }],
      ]);

      cacheMap.set('pi-guest-token-1', {
        token: 'pi-guest-token-1',
        userId: 'guest:203.0.113.10',
        digestSessionId: 'pre-inspect-guest-1',
        createdAt: Date.now() - 5000,
        expiresAt: Date.now() + 60_000,
        files: [
          {
            sha256,
            originalName: 'Combined_Science_Biology_Paper_1_Foundation_QP.pdf',
            pageCount: 32,
            sampledPages: [0, 2],
            geometryByPageIndex: geoMap,
            expiresAt: Date.now() + 60_000,
          },
        ],
        usageSnapshot: {
          inputTokens: 13252,
          outputTokens: 901,
          thoughtTokens: 0,
          requestCount: 4,
          costUsd: 0.006228,
          modelsUsed: ['gemini-3.5-flash-lite'],
        },
        consumed: false,
        extractedMeta: {
          examBoard: 'AQA',
          paperCode: '8464/B/1F',
          examSeries: 'June 2022',
        },
      });

      const result = PreInspectService.consumeCachedGeometry({
        preInspectToken: undefined,
        userId: 'user-after-oauth',
        files: [
          {
            originalname: 'Combined_Science_Biology_Paper_1_Foundation_QP.pdf',
            mimetype: 'application/pdf',
            buffer: pdfBuf,
          } as Express.Multer.File,
        ],
      });

      expect(result.reusedPageCount).toBe(2);
      expect(result.extractedMeta?.paperCode).toBe('8464/B/1F');
      expect(result.reusedByFileAndPage.get('0:0')?.exam_board).toBe('AQA');
      expect(result.reusedByFileAndPage.get('0:2')?.has_handwriting).toBe(true);
    });

    test('does NOT reuse authenticated user A cache for authenticated user B without matching ownership', () => {
      const pdfBuf = Buffer.from('%PDF-1.4 mock-auth-user-a-pdf-content-unique-002');
      const sha256 = crypto.createHash('sha256').update(pdfBuf).digest('hex');

      cacheMap.set('pi-user-a-token', {
        token: 'pi-user-a-token',
        userId: 'auth-user-A',
        digestSessionId: 'pre-inspect-a',
        createdAt: Date.now() - 2000,
        expiresAt: Date.now() + 60_000,
        files: [
          {
            sha256,
            originalName: 'userA.pdf',
            pageCount: 10,
            sampledPages: [0],
            geometryByPageIndex: new Map([[0, { is_acceptable_quality: true, paper_code_hint: '1MA1/1H' }]]),
            expiresAt: Date.now() + 60_000,
          },
        ],
        usageSnapshot: {
          inputTokens: 4000,
          outputTokens: 200,
          thoughtTokens: 0,
          requestCount: 1,
          costUsd: 0.002,
          modelsUsed: ['gemini-3.5-flash-lite'],
        },
        consumed: false,
      });

      const result = PreInspectService.consumeCachedGeometry({
        preInspectToken: undefined,
        userId: 'auth-user-B',
        files: [
          {
            originalname: 'userA.pdf',
            mimetype: 'application/pdf',
            buffer: pdfBuf,
          } as Express.Multer.File,
        ],
      });

      expect(result.reusedPageCount).toBe(0);
      expect(result.reusedByFileAndPage.size).toBe(0);
    });
  });
});
