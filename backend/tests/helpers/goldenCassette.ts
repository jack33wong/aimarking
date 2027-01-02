import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { jest } from '@jest/globals';

async function readBufferDimensionsSafe(buf: Buffer): Promise<{ width?: number; height?: number }> {
  try {
    const meta = await sharp(buf).metadata();
    if (meta.width && meta.height) return { width: meta.width, height: meta.height };
  } catch {
    // Non-image buffers in synthetic unit tests fall back cleanly
  }
  return {};
}

function getRecordedVisionDimensions(entry: CassetteEntry): { width?: number; height?: number } {
  const p0 =
    entry?.response?.fullTextAnnotation?.pages?.[0] ||
    (Array.isArray(entry?.response) ? entry.response[0]?.fullTextAnnotation?.pages?.[0] : undefined);
  const w = Number(p0?.width ?? entry?.response?.image_width);
  const h = Number(p0?.height ?? entry?.response?.image_height);
  return Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0 ? { width: w, height: h } : {};
}
import dotenv from 'dotenv';
import { ModelProvider, type ModelPhase } from '../../utils/ModelProvider.js';
import {
  type CassetteEntry,
  type CassetteServiceName,
  type GoldenCassetteFile,
  buildBinaryKeys,
  buildDbKeys,
  buildLlmKeys,
  normalizeImageFingerprint,
  normalizeVolatileText,
  sha256Hex,
  toJsonSafe,
} from '../../utils/CassetteCodec.js';
import {
  getEvalSpendUsd,
  resetEvalSpend,
} from '../../utils/EvalEnvironment.js';
import { GoogleVisionService } from '../../services/ocr/GoogleVisionService.js';
import { MathpixService } from '../../services/ocr/MathpixService.js';
import { PdfProcessingService } from '../../services/pdf/PdfProcessingService.js';
import { GradeBoundaryService } from '../../services/marking/GradeBoundaryService.js';
import { QuestionDetectionService } from '../../services/marking/questionDetectionService.js';
import { DigitalPaperStructureService } from '../../services/marking/DigitalPaperStructureService.js';
import { ImageGeometryService } from '../../services/marking/ImageGeometryService.js';
import { PreInspectService } from '../../services/marking/PreInspectService.js';
import { SessionManagementService } from '../../services/sessionManagementService.js';
import { MarkingPersistenceService } from '../../services/marking/MarkingPersistenceService.js';
import { AdminAlertService } from '../../services/AdminAlertService.js';
import { ImageStorageService } from '../../services/imageStorageService.js';
import * as creditService from '../../services/creditService.js';
import * as firebaseConfig from '../../config/firebase.js';

export type { CassetteEntry, CassetteServiceName, GoldenCassetteFile };
export { normalizeVolatileText };

export interface GoldenCassetteOptions {
  goldenId: string;
  cassettePath: string;
  mode: 'replay' | 'record';
  budgetUsd?: number;
  maxCalls?: number;
}

export interface GoldenCassetteStats {
  mode: 'replay' | 'record';
  recordedCount: number;
  replayedCount: number;
  costUsd: number;
  cassettePath: string;
  serviceCounts: Record<string, number>;
}

export interface GoldenCassetteHandle {
  getStats(): GoldenCassetteStats;
  restore(): void;
}

export interface CapturedPipelinePersistence {
  standardizedPages: any[];
  allQuestionResults: any[];
  overallScore: number;
  totalPossibleScore: number;
  overallScoreText: string;
  resolvedMarkingSource?: {
    type: 'official' | 'user_uploaded' | 'modified' | 'general';
    label?: string;
    fileName?: string;
    uncoveredQuestions?: string[];
  };
  markingSchemesMap?: Map<string, any>;
  finalAnnotatedOutput: string[];
  submissionId?: string;
}

function writeCassetteAtomically(cassettePath: string, data: GoldenCassetteFile): void {
  const dir = path.dirname(cassettePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${cassettePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data), 'utf8');
  fs.renameSync(tmpPath, cassettePath);
}

function recordReplayTokensOnTracker(
  tracker: any,
  phase: ModelPhase,
  response: any
): void {
  if (!tracker) return;
  const inputTokens = Number(response?.inputTokens || 0);
  const outputTokens = Number(response?.outputTokens || 0);
  if (inputTokens === 0 && outputTokens === 0) return;

  if (typeof tracker.recordPhaseUsage === 'function') {
    tracker.recordPhaseUsage(phase, inputTokens, outputTokens, 0, 'cassette-replay', 0, 1, 0);
    return;
  }

  switch (phase) {
    case 'preInspect': tracker.recordPreInspect?.(inputTokens, outputTokens); break;
    case 'preFlight': tracker.recordPreFlight?.(inputTokens, outputTokens); break;
    case 'mapper': tracker.recordMapper?.(inputTokens, outputTokens); break;
    case 'classification': tracker.recordClassification?.(inputTokens, outputTokens); break;
    case 'marking': tracker.recordMarking?.(inputTokens, outputTokens); break;
    case 'questionMode': tracker.recordQuestionMode?.(inputTokens, outputTokens); break;
    case 'contextChat': tracker.recordContextChat?.(inputTokens, outputTokens); break;
    case 'modelAnswer': tracker.recordModelAnswer?.(inputTokens, outputTokens); break;
    case 'markingScheme': tracker.recordMarkingScheme?.(inputTokens, outputTokens); break;
    case 'sampleQuestion': tracker.recordSampleQuestion?.(inputTokens, outputTokens); break;
    case 'analysis': tracker.recordAnalysis?.(inputTokens, outputTokens); break;
    case 'performanceSummary': tracker.recordPerformanceSummary?.(inputTokens, outputTokens); break;
    default: tracker.recordOther?.(inputTokens, outputTokens);
  }
}

export function stubPipelineSideEffects(): {
  captured: CapturedPipelinePersistence;
  restore(): void;
} {
  const captured: CapturedPipelinePersistence = {
    standardizedPages: [],
    allQuestionResults: [],
    overallScore: 0,
    totalPossibleScore: 0,
    overallScoreText: '0/0',
    finalAnnotatedOutput: [],
  };

  const spies = [
    jest.spyOn(creditService, 'checkCredits').mockResolvedValue({
      canProceed: true,
      remaining: 999,
    } as any),
    jest.spyOn(SessionManagementService, 'uploadOriginalFiles').mockResolvedValue({
      originalImageLinks: [],
      pdfLinks: [],
    } as any),
    jest.spyOn(SessionManagementService, 'persistMarkingSession').mockImplementation(
      async (markingContext: any) =>
        ({
          sessionId: markingContext.submissionId,
          sessionTitle: 'Golden Cassette Session',
          unifiedSession: {
            id: markingContext.submissionId,
            sessionId: markingContext.submissionId,
            messages: [markingContext.userMessage, markingContext.aiMessage].filter(Boolean),
            markingResults: markingContext.allQuestionResults || [],
          },
        }) as any
    ),
    jest.spyOn(MarkingPersistenceService, 'persistSession').mockImplementation(
      async (
        _files: any,
        _options: any,
        submissionId: string,
        _startTime: number,
        standardizedPages: any[],
        allQuestionResults: any[],
        _classificationResult: any,
        _allClassificationResults: any[],
        markingSchemesMap: Map<string, any>,
        _detectionResults: any[],
        _globalQuestionText: string,
        finalAnnotatedOutput: string[],
        overallScore: number,
        totalPossibleScore: number,
        overallScoreText: string,
        _isPdf: boolean,
        _isMultiplePdfs: boolean,
        _pdfContext: any,
        _isMixedContent: boolean,
        _stepTimings: any,
        _totalLLMTokens: number,
        _questionOnlyClassificationResult: any,
        _usageTracker: any,
        _mathpixCallCount: number,
        _allPagesOcrData?: any[],
        _preUploadedOriginalFilesPromise?: any,
        _precomputedPerformanceSummaryPromise?: any,
        _freeTierPartialMarkingInfo?: any,
        resolvedMarkingSource?: any
      ) => {
        captured.submissionId = submissionId;
        captured.standardizedPages = standardizedPages || [];
        captured.allQuestionResults = allQuestionResults || [];
        captured.overallScore = overallScore;
        captured.totalPossibleScore = totalPossibleScore;
        captured.overallScoreText = overallScoreText;
        captured.resolvedMarkingSource = resolvedMarkingSource;
        captured.markingSchemesMap = markingSchemesMap;
        captured.finalAnnotatedOutput = finalAnnotatedOutput || [];

        return {
          unifiedSession: {
            id: submissionId,
            sessionId: submissionId,
            messages: [],
            markingResults: allQuestionResults || [],
            resolvedMarkingSource,
          },
        };
      }
    ),
    jest.spyOn(AdminAlertService, 'notifyCrash').mockImplementation(() => {}),
    jest.spyOn(AdminAlertService, 'notifyMarkingLog').mockResolvedValue(undefined as any),
    jest.spyOn(AdminAlertService, 'uploadFilesForLog').mockResolvedValue([] as any),
    jest.spyOn(AdminAlertService, 'uploadBase64ImageForLog').mockResolvedValue(null as any),
    jest.spyOn(ImageStorageService, 'uploadImage').mockResolvedValue('https://cassette.local/mock-image.jpg' as any),
    jest.spyOn(ImageStorageService, 'uploadJson').mockResolvedValue('https://cassette.local/mock-data.json' as any),
    jest.spyOn(ImageStorageService, 'uploadPdf').mockResolvedValue('https://cassette.local/mock-file.pdf' as any),
  ];

  return {
    captured,
    restore() {
      for (const spy of spies) {
        spy.mockRestore();
      }
    },
  };
}

function wrapMethod<T extends object, K extends keyof T>(
  target: T,
  key: K,
  impl: T[K]
): { mockRestore(): void } {
  const prevDescriptor = Object.getOwnPropertyDescriptor(target, key);
  const hadOwn = Object.prototype.hasOwnProperty.call(target, key);
  const wrapped = jest.fn(impl as any) as unknown as T[K];
  Object.defineProperty(target, key, {
    configurable: true,
    writable: true,
    enumerable: prevDescriptor?.enumerable ?? true,
    value: wrapped,
  });
  return {
    mockRestore() {
      if (hadOwn && prevDescriptor) {
        Object.defineProperty(target, key, prevDescriptor);
      } else {
        delete (target as any)[key];
      }
    },
  };
}

export function buildGoldenPdfCacheKey(pdfBuffer: Buffer, options: any = {}): string {
  const pdfSha = sha256Hex(pdfBuffer);
  const normOpts = {
    density: options?.density ?? null,
    maxPages: options?.maxPages ?? null,
    selectedPageIndices: Array.isArray(options?.selectedPageIndices)
      ? options.selectedPageIndices.map((n: any) => Number(n))
      : null,
    format: options?.format ?? null,
    width: options?.width ?? null,
    height: options?.height ?? null,
  };
  const optsHash = sha256Hex(JSON.stringify(normOpts)).slice(0, 16);
  return `v1-${pdfSha.slice(0, 24)}-${optsHash}`;
}

export function installGoldenCassette(options: GoldenCassetteOptions): GoldenCassetteHandle {
  const { goldenId, cassettePath, mode } = options;
  const maxCalls = options.maxCalls ?? 200;
  const budgetUsd = options.budgetUsd ?? 0.25;

  const savedEnv = {
    EVAL_COLD_CACHE: process.env.EVAL_COLD_CACHE,
    GOLDEN_CASSETTE_REPLAY_CACHE: process.env.GOLDEN_CASSETTE_REPLAY_CACHE,
    FORCE_CLASSIFICATION_PACKING: process.env.FORCE_CLASSIFICATION_PACKING,
    FORCE_POINT_BASED_BATCH_MARKING: process.env.FORCE_POINT_BASED_BATCH_MARKING,
    EVAL_READONLY_CATALOG: process.env.EVAL_READONLY_CATALOG,
    CACHE_NAMESPACE: process.env.CACHE_NAMESPACE,
    EVAL_BUDGET_USD: process.env.EVAL_BUDGET_USD,
  };

  // Capture original bound methods BEFORE spying
  const origGeminiChat = ModelProvider.callGeminiChat.bind(ModelProvider);
  const origGeminiText = ModelProvider.callGeminiText.bind(ModelProvider);
  const origOpenAIChat = ModelProvider.callOpenAIChat.bind(ModelProvider);
  const origOpenAIText = ModelProvider.callOpenAIText.bind(ModelProvider);
  const origOpenAIMulti = ModelProvider.callOpenAIChatWithMultipleImages.bind(ModelProvider);
  const origVisionDetectText = GoogleVisionService.detectText.bind(GoogleVisionService);
  const origVisionRobust = GoogleVisionService.performRobustRecognition.bind(GoogleVisionService);
  const origMathpixProcess = MathpixService.processImage.bind(MathpixService);
  const origGradeBoundary = GradeBoundaryService.findMatchingGradeBoundary.bind(GradeBoundaryService);
  const origDetectQuestion = QuestionDetectionService.prototype.detectQuestion;
  const origFindScheme = QuestionDetectionService.prototype.findCorrespondingMarkingScheme;
  const origResolveDigitalStructure = DigitalPaperStructureService.resolveDigitalPaperStructure.bind(
    DigitalPaperStructureService
  );

  const spies: Array<{ mockRestore(): void }> = [];

  let recordedCount = 0;
  let replayedCount = 0;
  let activeRecordCalls = 0;
  const serviceCounts: Record<string, number> = {};

  let cassetteData: GoldenCassetteFile;
  const usedIndices = new Set<number>();
  const exactIndex = new Map<string, number[]>();
  const structuralIndex = new Map<string, number[]>();
  const osAgnosticLlmIndex = new Map<string, number[]>();
  const anchorOnlyLlmIndex = new Map<string, number[]>();
  const markingQuestionPromptIndex = new Map<string, number[]>();
  const serviceEntryOrdinal = new Map<number, number>();
  const usedPreFlightPoolIds = new Set<string>();
  let preFlightPoolState: {
    items: Array<{
      poolId: string;
      pageObj: any;
      evTokens: Set<string>;
      normEv: string;
      imageHash?: string;
      isDefault: boolean;
    }>;
    dominantS: string;
    dominantSn: string;
  } | null = null;

  const buildAnchorOnlyLlmKey = (
    service: CassetteServiceName,
    structuralKey: string,
    imageCount?: number
  ): string | null => {
    const parts = String(structuralKey || '').split('|');
    if (parts.length < 7) return null;
    const phase = parts[1];
    const qAnchors = parts[5] || '';
    const isEligibleMarking =
      service === 'ModelProvider.callGeminiChat' && phase === 'marking' && qAnchors.length > 0;
    const isEligibleSummary =
      service === 'ModelProvider.callGeminiText' && phase === 'performanceSummary';
    if (!isEligibleMarking && !isEligibleSummary) return null;
    return [
      parts[0],
      parts[1],
      parts[2],
      parts[3],
      `imgs=${Number(imageCount || 0)}`,
      qAnchors,
      parts[6] || '',
    ].join('|');
  };

  const buildMarkingQuestionPromptKey = (
    service: CassetteServiceName,
    structuralKey: string,
    imageCount?: number
  ): string | null => {
    if (service !== 'ModelProvider.callGeminiChat') return null;
    const parts = String(structuralKey || '').split('|');
    if (parts.length < 8 || parts[1] !== 'marking') return null;
    const qAnchors = parts[5] || '';
    const promptHash = parts[parts.length - 1] || '';
    if (!qAnchors || !promptHash) return null;
    const hasImages = Number(imageCount || 0) > 0 ? 'img' : 'text';
    return [parts[0], parts[1], parts[2], parts[3], hasImages, qAnchors, promptHash].join('|');
  };

  const buildOsAgnosticLlmKey = (
    service: CassetteServiceName,
    structuralKey: string,
    imageCount?: number
  ): string | null => {
    if (
      service !== 'ModelProvider.callGeminiChat' &&
      service !== 'ModelProvider.callOpenAIChat' &&
      service !== 'ModelProvider.callOpenAIChatWithMultipleImages'
    ) {
      return null;
    }
    const parts = String(structuralKey || '').split('|');
    if (parts.length < 6) return null;
    return [
      parts[0],
      parts[1],
      parts[2],
      parts[3],
      `imgs=${Number(imageCount || 0)}`,
      parts.slice(5).join('|'),
    ].join('|');
  };

  const digitalMapperFallbackIndex = new Map<string, number[]>();
  const getDigitalMapperFallbackKey = (entry: {
    service?: string;
    phase?: string;
    model?: string;
    forceJson?: boolean;
    imageHashes?: string[];
    structuralKey?: string;
  }): string | null => {
    if (entry.service !== 'ModelProvider.callGeminiChat') return null;
    if (entry.phase !== 'mapper') return null;
    if (Array.isArray(entry.imageHashes) && entry.imageHashes.length > 0) return null;
    const parts = String(entry.structuralKey || '').split('|');
    const headerHash = parts[parts.length - 1] || '';
    if (!headerHash) return null;
    return `${entry.service}|${entry.phase}|${entry.model || ''}|${String(Boolean(entry.forceJson))}|${headerHash}`;
  };

  if (mode === 'record') {
    const backendRoot = process.cwd();
    dotenv.config({ path: path.join(backendRoot, '.env.local') });
    dotenv.config({ path: path.join(backendRoot, '.env') });

    resetEvalSpend();
    process.env.EVAL_COLD_CACHE = 'true';
    process.env.EVAL_READONLY_CATALOG = 'true';
    process.env.CACHE_NAMESPACE = 'golden_cassette_record';
    process.env.EVAL_BUDGET_USD = String(budgetUsd);

    const nowIso = new Date().toISOString();
    cassetteData = {
      version: 1,
      goldenId,
      createdAt: nowIso,
      updatedAt: nowIso,
      recordedCostUsd: 0,
      callCount: 0,
      serviceCounts: {},
      entries: [],
    };
  } else {
    process.env.EVAL_READONLY_CATALOG = 'true';
    spies.push(
      wrapMethod(QuestionDetectionService.prototype, 'getExamPapersList', async () => [])
    );
    spies.push(
      wrapMethod(QuestionDetectionService.prototype, 'getMarkingSchemesList', async () => [])
    );
    spies.push(
      wrapMethod(QuestionDetectionService.prototype, 'getExaminerReportsList', async () => [])
    );

    if (!fs.existsSync(cassettePath)) {
      throw new Error(`CASSETTE_NOT_FOUND: ${cassettePath}`);
    }
    cassetteData = JSON.parse(fs.readFileSync(cassettePath, 'utf8')) as GoldenCassetteFile;

    const cacheHits = cassetteData.firestoreCacheHits;
    const hasCacheHits = Boolean(cacheHits && typeof cacheHits === 'object' && Object.keys(cacheHits).length > 0);
    process.env.EVAL_COLD_CACHE = hasCacheHits ? 'false' : 'true';
    process.env.GOLDEN_CASSETTE_REPLAY_CACHE = hasCacheHits ? 'true' : 'false';
    if (hasCacheHits) {
      delete process.env.CACHE_NAMESPACE;
    }

    const hasPackedClassification =
      Boolean(cassetteData.preInspectCache) ||
      cassetteData.entries.some(
        (e) =>
          e.service === 'ModelProvider.callGeminiChat' &&
          e.phase === 'classification' &&
          Number(e.imageCount || 0) > 2
      );
    if (hasPackedClassification) {
      process.env.FORCE_CLASSIFICATION_PACKING = 'true';
    }
    const hasPointBasedBatchMarking = cassetteData.entries.some(
      (e) =>
        e.service === 'ModelProvider.callGeminiChat' &&
        e.phase === 'marking' &&
        /^Grade all \d+ questions below/i.test(String(e.promptPreview || ''))
    );
    if (hasPointBasedBatchMarking) {
      process.env.FORCE_POINT_BASED_BATCH_MARKING = 'true';
    }

    const preInspectCache = cassetteData.preInspectCache;
    if (preInspectCache && typeof preInspectCache === 'object') {
      if (preInspectCache.pdfRolesBySha256 && Object.keys(preInspectCache.pdfRolesBySha256).length > 0) {
        const origClassifyRole = ImageGeometryService.classifyPdfDocumentRole.bind(ImageGeometryService);
        const rolesMap = preInspectCache.pdfRolesBySha256;
        spies.push(
          wrapMethod(ImageGeometryService, 'classifyPdfDocumentRole', async (params: any) => {
            if (params?.pdfBuffer && params.pdfBuffer.length > 0) {
              const hash = sha256Hex(params.pdfBuffer, 64);
              if (Object.prototype.hasOwnProperty.call(rolesMap, hash)) {
                return JSON.parse(JSON.stringify(rolesMap[hash]));
              }
            }
            return origClassifyRole(params);
          })
        );
      }
      if (preInspectCache.fileGeosBySha256 && Object.keys(preInspectCache.fileGeosBySha256).length > 0) {
        const origGetGeos = PreInspectService.getCachedFileGeometriesByHash.bind(PreInspectService);
        const geosMap = preInspectCache.fileGeosBySha256;
        spies.push(
          wrapMethod(PreInspectService, 'getCachedFileGeometriesByHash', (sha256: string, userId?: string) => {
            if (sha256 && Object.prototype.hasOwnProperty.call(geosMap, sha256)) {
              return JSON.parse(JSON.stringify(geosMap[sha256]));
            }
            return origGetGeos(sha256, userId);
          })
        );
      }
      if (preInspectCache.consumedGeometry) {
        const cg = preInspectCache.consumedGeometry;
        spies.push(
          wrapMethod(PreInspectService, 'consumeCachedGeometry', (params: any) => {
            const files: Array<{ buffer?: Buffer }> = Array.isArray(params?.files) ? params.files : [];
            const shaMap = cg.reusedByFileSha256AndPage;
            const reusedByFileAndPage = new Map<string, any>();
            const shaMatchedFileIndices = new Set<number>();
            const shaMatchedSignatures = new Set<string>();
            if (files.length > 0 && shaMap && Object.keys(shaMap).length > 0) {
              const shaToIndices = new Map<string, number[]>();
              files.forEach((f, idx) => {
                if (f?.buffer && f.buffer.length > 0) {
                  const h = sha256Hex(f.buffer, 64);
                  const arr = shaToIndices.get(h) || [];
                  arr.push(idx);
                  shaToIndices.set(h, arr);
                }
              });
              for (const [shaKey, geoVal] of Object.entries(shaMap)) {
                const sepIdx = shaKey.indexOf(':');
                if (sepIdx <= 0) continue;
                const sha = shaKey.slice(0, sepIdx);
                const pagePart = shaKey.slice(sepIdx + 1);
                const matchingIndices = shaToIndices.get(sha);
                if (!matchingIndices) continue;
                const geoJson = JSON.stringify(geoVal);
                shaMatchedSignatures.add(`${pagePart}|${geoJson}`);
                for (const idx of matchingIndices) {
                  shaMatchedFileIndices.add(idx);
                  reusedByFileAndPage.set(`${idx}:${pagePart}`, JSON.parse(geoJson));
                }
              }
            }
            if (cg.reusedByFileAndPage) {
              const plainReused = JSON.parse(JSON.stringify(cg.reusedByFileAndPage));
              for (const [k, v] of Object.entries(plainReused)) {
                const sepIdx = k.indexOf(':');
                const fileIdx = parseInt(String(k).split(':')[0], 10);
                const pagePart = sepIdx >= 0 ? k.slice(sepIdx + 1) : '';
                const isValidIdx =
                  Number.isInteger(fileIdx) &&
                  fileIdx >= 0 &&
                  (files.length === 0 || fileIdx < files.length);
                const alreadyMatchedByShaSignature =
                  shaMatchedSignatures.has(`${pagePart}|${JSON.stringify(v)}`);
                if (
                  isValidIdx &&
                  !shaMatchedFileIndices.has(fileIdx) &&
                  !alreadyMatchedByShaSignature &&
                  !reusedByFileAndPage.has(k)
                ) {
                  reusedByFileAndPage.set(k, v);
                }
              }
            }
            return {
              reusedByFileAndPage,
              reusedPageCount: reusedByFileAndPage.size,
              ...(cg.matchedPaper !== undefined ? { matchedPaper: JSON.parse(JSON.stringify(cg.matchedPaper)) } : {}),
              ...(cg.catalogedScheme !== undefined ? { catalogedScheme: JSON.parse(JSON.stringify(cg.catalogedScheme)) } : {}),
              ...(cg.extractedMeta !== undefined ? { extractedMeta: JSON.parse(JSON.stringify(cg.extractedMeta)) } : {}),
            };
          })
        );
      }
    }

    if (hasCacheHits) {
      const getByFieldPath = (obj: any, fieldPath: string): any => {
        return fieldPath.split('.').reduce((acc, part) => (acc && typeof acc === 'object' ? acc[part] : undefined), obj);
      };
      const fakeDb = {
        collection: (colName: string) => ({
          doc: (docId: string) => ({
            get: async () => {
              const key = `${colName}/${docId}`;
              if (cacheHits && Object.prototype.hasOwnProperty.call(cacheHits, key)) {
                const payload = cacheHits[key];
                return { exists: true, id: docId, data: () => JSON.parse(JSON.stringify(payload)) };
              }
              return { exists: false, id: docId, data: () => undefined };
            },
            set: async () => undefined,
          }),
          where: (fieldPath: string, op: string, value: any) => {
            const buildQuery = (maxResults?: number) => ({
              limit: (n: number) => buildQuery(n),
              get: async () => {
                const prefix = `${colName}/`;
                const matchedDocs: Array<{ id: string; data: () => any }> = [];
                if (op === '==' && cacheHits) {
                  for (const [key, payload] of Object.entries(cacheHits)) {
                    if (!key.startsWith(prefix)) continue;
                    if (getByFieldPath(payload, fieldPath) === value) {
                      const docId = key.slice(prefix.length);
                      matchedDocs.push({
                        id: docId,
                        data: () => JSON.parse(JSON.stringify(payload)),
                      });
                      if (maxResults !== undefined && matchedDocs.length >= maxResults) break;
                    }
                  }
                }
                return { empty: matchedDocs.length === 0, docs: matchedDocs };
              },
            });
            return buildQuery();
          },
        }),
      };
      spies.push(wrapMethod(firebaseConfig, 'getFirestore', (() => fakeDb) as any));
    } else {
      spies.push(wrapMethod(firebaseConfig, 'getFirestore', (() => null) as any));
    }
    const serviceEntryCounters: Record<string, number> = {};
    cassetteData.entries.forEach((entry, idx) => {
      const ordinal = serviceEntryCounters[entry.service] || 0;
      serviceEntryOrdinal.set(idx, ordinal);
      serviceEntryCounters[entry.service] = ordinal + 1;

      const exactArr = exactIndex.get(entry.exactKey) || [];
      exactArr.push(idx);
      exactIndex.set(entry.exactKey, exactArr);

      const structArr = structuralIndex.get(entry.structuralKey) || [];
      structArr.push(idx);
      structuralIndex.set(entry.structuralKey, structArr);

      const mapperFallbackKey = getDigitalMapperFallbackKey(entry);
      if (mapperFallbackKey) {
        const fbArr = digitalMapperFallbackIndex.get(mapperFallbackKey) || [];
        fbArr.push(idx);
        digitalMapperFallbackIndex.set(mapperFallbackKey, fbArr);
      }

      const osKey = buildOsAgnosticLlmKey(entry.service, entry.structuralKey, entry.imageCount);
      if (osKey) {
        const osArr = osAgnosticLlmIndex.get(osKey) || [];
        osArr.push(idx);
        osAgnosticLlmIndex.set(osKey, osArr);
      }

      const anchorKey = buildAnchorOnlyLlmKey(entry.service, entry.structuralKey, entry.imageCount);
      if (anchorKey) {
        const anchorArr = anchorOnlyLlmIndex.get(anchorKey) || [];
        anchorArr.push(idx);
        anchorOnlyLlmIndex.set(anchorKey, anchorArr);
      }

      const mqpKey = buildMarkingQuestionPromptKey(entry.service, entry.structuralKey, entry.imageCount);
      if (mqpKey) {
        const mqpArr = markingQuestionPromptIndex.get(mqpKey) || [];
        mqpArr.push(idx);
        markingQuestionPromptIndex.set(mqpKey, mqpArr);
      }
    });

    // Topologically order mapper buckets in osAgnosticLlmIndex via their recorded 2-image-hash overlap chain
    // so Promise.all completion-order inversions (e.g. Bucket 1 finishing before Bucket 0) still replay in order.
    const mapperIndices: number[] = [];
    const firstTwoMap = new Map<string, number[]>();
    cassetteData.entries.forEach((entry, idx) => {
      if (
        entry.service === 'ModelProvider.callGeminiChat' &&
        entry.phase === 'mapper' &&
        Array.isArray(entry.imageHashes) &&
        entry.imageHashes.length >= 2
      ) {
        mapperIndices.push(idx);
        const firstTwoKey = entry.imageHashes.slice(0, 2).join(',');
        const arr = firstTwoMap.get(firstTwoKey) || [];
        arr.push(idx);
        firstTwoMap.set(firstTwoKey, arr);
      }
    });
    if (mapperIndices.length > 1) {
      const nextMap = new Map<number, number>();
      const inDegree = new Map<number, number>();
      mapperIndices.forEach((idx) => inDegree.set(idx, 0));
      const seqOf = (idx: number) => Number(cassetteData.entries[idx]?.seq ?? idx);
      for (const a of mapperIndices) {
        const hashes = cassetteData.entries[a].imageHashes!;
        const lastTwoKey = hashes.slice(-2).join(',');
        const candidates = (firstTwoMap.get(lastTwoKey) || [])
          .filter((b) => b !== a)
          .sort((x, y) => seqOf(x) - seqOf(y) || x - y);
        if (candidates.length > 0) {
          const b = candidates[0];
          nextMap.set(a, b);
          inDegree.set(b, (inDegree.get(b) || 0) + 1);
        }
      }
      const mapperChainRank = new Map<number, number>();
      const visited = new Set<number>();
      let rank = 0;
      const orderedHeads = mapperIndices
        .filter((idx) => (inDegree.get(idx) || 0) === 0)
        .sort((x, y) => seqOf(x) - seqOf(y) || x - y);
      const walkFrom = (start: number) => {
        let curr: number | undefined = start;
        while (curr !== undefined && !visited.has(curr)) {
          visited.add(curr);
          mapperChainRank.set(curr, rank++);
          curr = nextMap.get(curr);
        }
      };
      for (const head of orderedHeads) walkFrom(head);
      for (const idx of mapperIndices.sort((x, y) => seqOf(x) - seqOf(y) || x - y)) {
        walkFrom(idx);
      }
      for (const [key, arr] of osAgnosticLlmIndex.entries()) {
        if (arr.length > 1 && key.startsWith('ModelProvider.callGeminiChat|mapper|')) {
          arr.sort(
            (a, b) =>
              (mapperChainRank.get(a) ?? Number.MAX_SAFE_INTEGER) -
                (mapperChainRank.get(b) ?? Number.MAX_SAFE_INTEGER) || a - b
          );
        }
      }
    }
  }

  function guardMaxCalls(service: CassetteServiceName): void {
    activeRecordCalls += 1;
    if (activeRecordCalls > maxCalls) {
      throw new Error(
        `CASSETTE_MAX_CALLS_EXCEEDED: Aborting record for "${goldenId}" before ${service} (call #${activeRecordCalls} > maxCalls=${maxCalls}).`
      );
    }
  }

  function recordEntry(entry: Omit<CassetteEntry, 'seq' | 'recordedAt'>): any {
    const safeResponse = toJsonSafe(entry.response);
    const seq = cassetteData.entries.length;
    cassetteData.entries.push({
      seq,
      ...entry,
      response: safeResponse,
      recordedAt: new Date().toISOString(),
    });
    recordedCount += 1;
    cassetteData.callCount = cassetteData.entries.length;
    cassetteData.recordedCostUsd = Number(getEvalSpendUsd().toFixed(6));
    cassetteData.updatedAt = new Date().toISOString();
    serviceCounts[entry.service] = (serviceCounts[entry.service] || 0) + 1;
    cassetteData.serviceCounts = { ...serviceCounts };
    writeCassetteAtomically(cassettePath, cassetteData);
    return safeResponse;
  }

  function lookupReplayEntry(
    service: CassetteServiceName,
    exactKey: string,
    structuralKey: string,
    meta: string,
    fallbackHints?: {
      imageCount?: number;
      bufferLength?: number;
      width?: number;
      height?: number;
      userPrompt?: string;
      imageHashes?: string[];
    }
  ): CassetteEntry {
    const takeUnused = (indices?: number[]): CassetteEntry | null => {
      if (!indices) return null;
      for (const idx of indices) {
        if (!usedIndices.has(idx)) {
          usedIndices.add(idx);
          return cassetteData.entries[idx];
        }
      }
      return null;
    };

    const structParts = structuralKey.split('|');
    const isDigitalMapperFallbackEligible =
      service === 'ModelProvider.callGeminiChat' &&
      structParts[1] === 'mapper' &&
      (structParts[4] || '') === '';
    const digitalMapperKey = isDigitalMapperFallbackEligible
      ? `${structParts[0]}|${structParts[1]}|${structParts[2]}|${structParts[3]}|${structParts[structParts.length - 1] || ''}`
      : null;

    let matched =
      takeUnused(exactIndex.get(exactKey)) ||
      takeUnused(structuralIndex.get(structuralKey)) ||
      (digitalMapperKey ? takeUnused(digitalMapperFallbackIndex.get(digitalMapperKey)) : null);

    // Cross-OS preFlight batch evidence-overlap fallback (runs BEFORE osAgnosticLlmIndex so noisy
    // question anchors never steal a multi-image preFlight batch before checking positional OCR evidence).
    if (
      !matched &&
      service === 'ModelProvider.callGeminiChat' &&
      structParts[1] === 'preFlight' &&
      typeof fallbackHints?.imageCount === 'number' &&
      fallbackHints.imageCount > 0 &&
      typeof fallbackHints.userPrompt === 'string' &&
      fallbackHints.userPrompt.length > 0
    ) {
      const targetModel = structParts[2];
      const targetForceJson = structParts[3];
      const targetPromptHash = structParts[structParts.length - 1] || '';
      const stopWords = new Set([
        'the', 'of', 'and', 'to', 'in', 'is', 'on', 'for', 'an', 'with', 'by', 'that', 'this',
        'not', 'are', 'be', 'as', 'it', 'from', 'do', 'write', 'area', 'show', 'below', 'total',
        'mark', 'marks', 'question', 'page', 'answer', 'all', 'one', 'which',
      ]);
      const tokenize = (s: string): Set<string> =>
        new Set(
          String(s || '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, ' ')
            .split(/\s+/)
            .filter((t) => t.length >= 2 && !stopWords.has(t))
        );
      // Extract per-image OCR excerpts when present ("Image N OCR excerpt ...") so matching is positional
      // and never lets generic `.obs` words ("clear physics exam page") steal another batch in Promise.all.
      const imageExcerptByPos = new Map<number, string>();
      const excerptRe = /Image\s+(\d+)\s+OCR\s+excerpt[^\n]*:\s*([\s\S]*?)(?=(?:\r?\n\s*Image\s+\d+\s+OCR\s+excerpt)|$)/gi;
      let m: RegExpExecArray | null;
      while ((m = excerptRe.exec(fallbackHints.userPrompt)) !== null) {
        imageExcerptByPos.set(parseInt(m[1], 10) - 1, m[2]);
      }
      const promptTokens = tokenize(fallbackHints.userPrompt);
      const hasPreInspectConsumedGeometry = Boolean(cassetteData.preInspectCache?.consumedGeometry);
      const hasAnyRecordedPreFlight = cassetteData.entries.some(
        (entry) =>
          entry.service === service &&
          String(entry.structuralKey || '').split('|')[1] === 'preFlight'
      );

      if (hasPreInspectConsumedGeometry && imageExcerptByPos.size > 0 && hasAnyRecordedPreFlight) {
        const normalizeAlnumSpace = (s: string): string =>
          String(s || '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, ' ')
            .trim();
        // Unified per-page preFlight replay pool (never mixes usedIndices with usedPreFlightPoolIds,
        // so shifted batches after PDF-local Pre-Inspect cache hits can never double-assign ms=true or hw=true).
        if (!preFlightPoolState) {
          const items: Array<{
            poolId: string;
            pageObj: any;
            evTokens: Set<string>;
            normEv: string;
            imageHash?: string;
            isDefault: boolean;
          }> = [];
          const sCounts = new Map<string, number>();
          const snCounts = new Map<string, number>();
          cassetteData.entries.forEach((entry, eIdx) => {
            if (entry.service !== service) return;
            const ep = String(entry.structuralKey || '').split('|');
            if (ep[1] !== 'preFlight') return;
            try {
              const parsed = JSON.parse(String(entry.response?.content || '{}'));
              if (!Array.isArray(parsed?.pages)) return;
              parsed.pages.forEach((pg: any, pos: number) => {
                const pageObj = pg && typeof pg === 'object' ? JSON.parse(JSON.stringify(pg)) : {};
                const sVal = String(pageObj.s || '').trim();
                if (sVal) sCounts.set(sVal, (sCounts.get(sVal) || 0) + 1);
                const snVal = String(pageObj.sn || '').trim();
                if (snVal) snCounts.set(snVal, (snCounts.get(snVal) || 0) + 1);
                const ev = String(pageObj.ev || '');
                items.push({
                  poolId: `${eIdx}:${pos}`,
                  pageObj,
                  evTokens: tokenize(ev),
                  normEv: normalizeAlnumSpace(ev),
                  imageHash: Array.isArray(entry.imageHashes) ? entry.imageHashes[pos] : undefined,
                  isDefault: !pageObj.hw && !pageObj.ms && !pageObj.cov && !pageObj.sp,
                });
              });
            } catch {
              // ignore unparseable entry
            }
          });
          let dominantS = 'US';
          let maxS = 0;
          for (const [k, v] of sCounts.entries()) {
            if (v > maxS) {
              maxS = v;
              dominantS = k;
            }
          }
          let dominantSn = '';
          let maxSn = 0;
          for (const [k, v] of snCounts.entries()) {
            if (v > maxSn) {
              maxSn = v;
              dominantSn = k;
            }
          }
          preFlightPoolState = { items, dominantS, dominantSn };
        }

        const queryHashes = Array.isArray(fallbackHints.imageHashes) ? fallbackHints.imageHashes : [];
        const candidates: Array<{ pos: number; itemIdx: number; score: number; ratio: number }> = [];
        for (let pos = 0; pos < fallbackHints.imageCount; pos++) {
          const qHash = queryHashes[pos];
          const rawExcerpt = imageExcerptByPos.get(pos) || '';
          const normExcerpt = normalizeAlnumSpace(rawExcerpt);
          const exTokens = tokenize(rawExcerpt);
          preFlightPoolState.items.forEach((item, itemIdx) => {
            if (usedPreFlightPoolIds.has(item.poolId)) return;
            if (qHash && item.imageHash === qHash) {
              candidates.push({ pos, itemIdx, score: 10000, ratio: 1 });
              return;
            }
            if (item.normEv.length >= 10 && normExcerpt.includes(item.normEv)) {
              candidates.push({ pos, itemIdx, score: 1000 + item.normEv.length, ratio: 1 });
              return;
            }
            if (exTokens.size > 0 && item.evTokens.size > 0) {
              let ov = 0;
              for (const t of item.evTokens) {
                if (exTokens.has(t)) ov += 1;
              }
              if (ov >= 1) {
                const ratio = ov / Math.max(1, item.evTokens.size);
                candidates.push({
                  pos,
                  itemIdx,
                  score: ratio === 1 && ov >= 2 ? ov + 5 : ov,
                  ratio,
                });
              }
            }
          });
        }

        candidates.sort(
          (a, b) =>
            b.score - a.score ||
            b.ratio - a.ratio ||
            a.pos - b.pos ||
            a.itemIdx - b.itemIdx
        );

        const assignedByPos = new Map<number, (typeof preFlightPoolState.items)[number]>();
        for (const cand of candidates) {
          if (assignedByPos.has(cand.pos)) continue;
          const item = preFlightPoolState.items[cand.itemIdx];
          if (usedPreFlightPoolIds.has(item.poolId)) continue;
          assignedByPos.set(cand.pos, item);
          usedPreFlightPoolIds.add(item.poolId);
        }

        const assembledPages: any[] = [];
        for (let pos = 0; pos < fallbackHints.imageCount; pos++) {
          let chosen = assignedByPos.get(pos);
          if (!chosen) {
            chosen = preFlightPoolState.items.find(
              (item) => !usedPreFlightPoolIds.has(item.poolId) && item.isDefault
            );
            if (chosen) {
              usedPreFlightPoolIds.add(chosen.poolId);
            }
          }
          if (chosen) {
            assembledPages.push(JSON.parse(JSON.stringify(chosen.pageObj)));
          } else {
            assembledPages.push({
              ok: true,
              s: preFlightPoolState.dominantS,
              ...(preFlightPoolState.dominantSn ? { sn: preFlightPoolState.dominantSn } : {}),
              pq: true,
            });
          }
        }

        matched = {
          seq: -1,
          service,
          exactKey,
          structuralKey,
          phase: 'preFlight',
          model: targetModel,
          forceJson: targetForceJson === 'true',
          imageCount: fallbackHints.imageCount,
          response: {
            content: JSON.stringify({ pages: assembledPages }),
            inputTokens: 0,
            outputTokens: 0,
            usageTokens: 0,
            finishReason: 'STOP',
          },
          recordedAt: new Date().toISOString(),
        };
      } else {
        let bestIdx = -1;
        let bestScore = -1;
        let bestSeq = Infinity;
        cassetteData.entries.forEach((entry, idx) => {
          if (usedIndices.has(idx)) return;
          if (entry.service !== service) return;
          const ep = String(entry.structuralKey || '').split('|');
          if (ep[1] !== 'preFlight') return;
          if (ep[2] !== targetModel || ep[3] !== targetForceJson) return;
          if (Number(entry.imageCount || 0) !== fallbackHints.imageCount) return;
          if ((ep[ep.length - 1] || '') !== targetPromptHash) return;
          let overlap = 0;
          try {
            const parsed = JSON.parse(String(entry.response?.content || '{}'));
            if (Array.isArray(parsed?.pages)) {
              if (imageExcerptByPos.size > 0) {
                parsed.pages.forEach((p: any, pos: number) => {
                  const ev = String(p?.ev || '');
                  const excerpt = imageExcerptByPos.get(pos) || '';
                  if (!ev || !excerpt) return;
                  const exTokens = tokenize(excerpt);
                  for (const t of tokenize(ev)) {
                    if (exTokens.has(t)) overlap += 1;
                  }
                });
              } else {
                const evTokens = tokenize(parsed.pages.map((p: any) => String(p?.ev || '')).join(' '));
                for (const t of evTokens) {
                  if (promptTokens.has(t)) overlap += 1;
                }
              }
            }
          } catch {
            overlap = 0;
          }
          const seq = Number(entry.seq ?? idx);
          if (overlap >= 1 && (overlap > bestScore || (overlap === bestScore && seq < bestSeq))) {
            bestScore = overlap;
            bestSeq = seq;
            bestIdx = idx;
          }
        });
        if (bestIdx >= 0 && bestScore >= 1) {
          usedIndices.add(bestIdx);
          matched = cassetteData.entries[bestIdx];
        }
      }
    }

    // Cross-OS LLM fallback: ignore only exact imageHashes while matching service/phase/model/forceJson/imageCount/anchors
    if (!matched && fallbackHints?.imageCount !== undefined) {
      const osKey = buildOsAgnosticLlmKey(service, structuralKey, fallbackHints.imageCount);
      if (osKey) {
        matched = takeUnused(osAgnosticLlmIndex.get(osKey));
      }
    }

    // Post-fix anchor-only LLM fallback (marking w/ question anchors & performanceSummary only):
    // tolerates prompt-text hash drift from deterministic fixes while preserving exact question/page anchors.
    if (!matched) {
      const anchorKey = buildAnchorOnlyLlmKey(service, structuralKey, fallbackHints?.imageCount);
      if (anchorKey) {
        matched = takeUnused(anchorOnlyLlmIndex.get(anchorKey));
      }
    }

    // Marking question+prompt fallback (tolerates redundant blank page drops / shifted page tags
    // when model, forceJson, hasImages, non-empty qAnchors, and exact promptHash all match).
    if (!matched) {
      const mqpKey = buildMarkingQuestionPromptKey(service, structuralKey, fallbackHints?.imageCount);
      if (mqpKey) {
        matched = takeUnused(markingQuestionPromptIndex.get(mqpKey));
        // If a deterministic fix shrunk a bloated multi-page task (e.g. Q6d 12p -> 4p/5p),
        // rebase relative `p{N}_` prefixes in recorded annotations onto the shrunk image range.
        const reqImageCount = Number(fallbackHints?.imageCount || 0);
        if (
          matched &&
          reqImageCount > 0 &&
          Number(matched.imageCount || 0) > reqImageCount &&
          matched.response?.content
        ) {
          try {
            const parsed = JSON.parse(String(matched.response.content));
            const annoList: any[] = Array.isArray(parsed?.an)
              ? parsed.an
              : Array.isArray(parsed?.annotations)
                ? parsed.annotations
                : [];
            const idFields = ['l', 'o', 'line_id', 'linked_ocr_id', 'step_id'];
            const relIndices: number[] = [];
            for (const a of annoList) {
              if (!a || typeof a !== 'object') continue;
              for (const f of idFields) {
                const v = a[f];
                if (typeof v !== 'string') continue;
                const m = v.match(/^p(\d+)_/);
                if (m) relIndices.push(parseInt(m[1], 10));
              }
            }
            if (relIndices.length > 0) {
              const minRel = Math.min(...relIndices);
              const maxRel = Math.max(...relIndices);
              if (minRel > 0 && maxRel >= reqImageCount && (maxRel - minRel) < reqImageCount) {
                const rebasedAnnos = annoList.map((a) => {
                  if (!a || typeof a !== 'object') return a;
                  const next: any = { ...a };
                  for (const f of idFields) {
                    const v = next[f];
                    if (typeof v !== 'string') continue;
                    next[f] = v.replace(/^p(\d+)_/, (_all, nStr) => `p${parseInt(nStr, 10) - minRel}_`);
                  }
                  return next;
                });
                const nextParsed = Array.isArray(parsed?.an)
                  ? { ...parsed, an: rebasedAnnos }
                  : { ...parsed, annotations: rebasedAnnos };
                matched = {
                  ...matched,
                  response: {
                    ...matched.response,
                    content: JSON.stringify(nextParsed),
                  },
                };
              }
            }
          } catch {
            // Leave matched response untouched if non-JSON
          }
        }
      }
    }

    // Subset-page classification replay fallback: when a deterministic fix drops a false-positive
    // blank page from a packed classification request (e.g. p16,p17 instead of pre-fix p16,p17,p22),
    // slice the requested pages out of the matching recorded classification response.
    if (!matched && service === 'ModelProvider.callGeminiChat' && structParts[1] === 'classification') {
      const reqPages = (structParts[6] || '').split(',').filter(Boolean);
      if (reqPages.length > 0 && reqPages.length === Number(fallbackHints?.imageCount || 0)) {
        for (let idx = 0; idx < cassetteData.entries.length; idx++) {
          if (usedIndices.has(idx)) continue;
          const entry = cassetteData.entries[idx];
          if (entry.service !== service) continue;
          const ep = String(entry.structuralKey || '').split('|');
          if (ep[1] !== 'classification' || ep[2] !== structParts[2] || ep[3] !== structParts[3]) continue;
          const recPages = (ep[6] || '').split(',').filter(Boolean);
          if (recPages.length <= reqPages.length) continue;
          if (!reqPages.every((p) => recPages.includes(p))) continue;
          try {
            const parsed = JSON.parse(String(entry.response?.content || '{}'));
            if (!Array.isArray(parsed?.pages) || parsed.pages.length !== recPages.length) continue;
            const slicedPages = reqPages.map((p) => parsed.pages[recPages.indexOf(p)]);
            usedIndices.add(idx);
            matched = {
              ...entry,
              response: {
                ...entry.response,
                content: JSON.stringify({ ...parsed, pages: slicedPages }),
              },
            };
            break;
          } catch {
            // skip unparseable entry
          }
        }
      }
      // Stitched multi-entry classification replay fallback: when DOTTED-QP-SKIP removes repeat pages,
      // previously separate classification calls (e.g. p7, p11+p12, p26) can re-pack into a single call
      // (p7,p11,p26). Stitch exact matching recorded page slices when every requested page is present.
      if (!matched && reqPages.length > 0 && reqPages.length === Number(fallbackHints?.imageCount || 0)) {
        const pageSliceMap = new Map<string, { pageObj: any; entryIdx: number; entry: CassetteEntry }>();
        for (let idx = 0; idx < cassetteData.entries.length; idx++) {
          if (usedIndices.has(idx)) continue;
          const entry = cassetteData.entries[idx];
          if (entry.service !== service) continue;
          const ep = String(entry.structuralKey || '').split('|');
          if (ep[1] !== 'classification' || ep[2] !== structParts[2] || ep[3] !== structParts[3]) continue;
          const recPages = (ep[6] || '').split(',').filter(Boolean);
          if (recPages.length === 0) continue;
          try {
            const parsed = JSON.parse(String(entry.response?.content || '{}'));
            if (!Array.isArray(parsed?.pages) || parsed.pages.length !== recPages.length) continue;
            for (let ri = 0; ri < recPages.length; ri++) {
              const rp = recPages[ri];
              if (reqPages.includes(rp) && !pageSliceMap.has(rp)) {
                pageSliceMap.set(rp, { pageObj: parsed.pages[ri], entryIdx: idx, entry });
              }
            }
          } catch {
            // skip unparseable entry
          }
        }
        if (reqPages.every((p) => pageSliceMap.has(p))) {
          const picked = reqPages.map((p) => pageSliceMap.get(p)!);
          for (const item of picked) {
            usedIndices.add(item.entryIdx);
          }
          const baseEntry = picked[0].entry;
          matched = {
            ...baseEntry,
            imageCount: reqPages.length,
            response: {
              ...baseEntry.response,
              content: JSON.stringify({ pages: picked.map((item) => item.pageObj) }),
            },
          };
        }
      }
    }

    // Cross-OS binary OCR fallback: prefer exact (width, height) matches and local sequence window (+/-8)
    // so Linux-vs-macOS sharp JPEG encoding drift never swaps smartphone JPGs or PDF pages across batches.
    if (
      !matched &&
      (service === 'GoogleVisionService.detectText' ||
        service === 'GoogleVisionService.performRobustRecognition' ||
        service === 'MathpixService.processImage') &&
      typeof fallbackHints?.bufferLength === 'number' &&
      fallbackHints.bufferLength > 0
    ) {
      const optionsTag = structParts[1] || '';
      const hasQueryDims =
        typeof fallbackHints.width === 'number' &&
        fallbackHints.width > 0 &&
        typeof fallbackHints.height === 'number' &&
        fallbackHints.height > 0;
      const eligibleIndices: number[] = [];
      let anyHasRecordedDims = false;
      cassetteData.entries.forEach((entry, idx) => {
        if (usedIndices.has(idx)) return;
        if (entry.service !== service) return;
        if ((String(entry.structuralKey || '').split('|')[1] || '') !== optionsTag) return;
        eligibleIndices.push(idx);
        const dims = getRecordedVisionDimensions(entry);
        if (dims.width && dims.height) anyHasRecordedDims = true;
      });

      const findNearestInList = (indices: number[], maxDiff: number): number => {
        let bestIdx = -1;
        let bestDiff = Infinity;
        for (const idx of indices) {
          const entry = cassetteData.entries[idx];
          if (typeof entry.bufferLength !== 'number' || entry.bufferLength <= 0) continue;
          const diff = Math.abs(entry.bufferLength - fallbackHints.bufferLength!) / entry.bufferLength;
          if (diff <= maxDiff && diff < bestDiff) {
            bestDiff = diff;
            bestIdx = idx;
          }
        }
        return bestIdx;
      };

      const selectByBuffer = (candidates: number[]): number => {
        if (candidates.length === 0) return -1;
        const t1a = findNearestInList(candidates, 0.03);
        const t1b = t1a >= 0 ? t1a : findNearestInList(candidates, 0.12);
        return t1b >= 0 ? t1b : (candidates.length === 1 ? candidates[0] : -1);
      };

      const currentCallOrdinal = serviceCounts[service] || 0;
      let matchedIdx = -1;
      if (hasQueryDims && anyHasRecordedDims) {
        const dimMatchedIndices = eligibleIndices.filter((idx) => {
          const dims = getRecordedVisionDimensions(cassetteData.entries[idx]);
          return dims.width === fallbackHints.width && dims.height === fallbackHints.height;
        });
        if (dimMatchedIndices.length > 0) {
          const localDimMatched = dimMatchedIndices.filter(
            (idx) => Math.abs((serviceEntryOrdinal.get(idx) ?? 0) - currentCallOrdinal) <= 8
          );
          matchedIdx = localDimMatched.length > 0 ? selectByBuffer(localDimMatched) : -1;
          if (matchedIdx < 0) {
            matchedIdx = selectByBuffer(dimMatchedIndices);
          }
        }
      } else {
        const localEligible = eligibleIndices.filter(
          (idx) => Math.abs((serviceEntryOrdinal.get(idx) ?? 0) - currentCallOrdinal) <= 8
        );
        const localHit =
          localEligible.length > 0
            ? (findNearestInList(localEligible, 0.03) >= 0
                ? findNearestInList(localEligible, 0.03)
                : findNearestInList(localEligible, 0.12))
            : -1;
        if (localHit >= 0) {
          matchedIdx = localHit;
        } else {
          const t1 = findNearestInList(eligibleIndices, 0.03);
          matchedIdx = t1 >= 0 ? t1 : findNearestInList(eligibleIndices, 0.12);
        }
      }

      if (matchedIdx >= 0) {
        usedIndices.add(matchedIdx);
        matched = cassetteData.entries[matchedIdx];
      }
    }

    if (!matched) {
      throw new Error(
        `CASSETTE_MISS_EXTERNAL_API_BLOCKED: No recorded entry for ${service} (${meta}) exactKey=${exactKey} structuralKey=${structuralKey}`
      );
    }
    replayedCount += 1;
    serviceCounts[service] = (serviceCounts[service] || 0) + 1;
    return matched;
  }

  // 1. ModelProvider.callGeminiChat
  spies.push(
    wrapMethod(ModelProvider, 'callGeminiChat',
      async (
        systemPrompt,
        userPrompt,
        imageData,
        model = 'auto',
        forceJsonResponse = true,
        tracker,
        phase = 'other',
        thinkingLevelOverride,
        callOptions
      ) => {
        const images = (Array.isArray(imageData) ? imageData : imageData ? [imageData] : []).filter(
          (img): img is string => typeof img === 'string' && img.length > 0
        );
        const imageHashes = images.map(normalizeImageFingerprint);
        const { exactKey, structuralKey } = buildLlmKeys({
          service: 'ModelProvider.callGeminiChat',
          phase,
          model: String(model || 'auto'),
          forceJson: forceJsonResponse,
          userPrompt,
          imageHashes,
        });
        if (mode === 'replay') {
          const entry = lookupReplayEntry(
            'ModelProvider.callGeminiChat',
            exactKey,
            structuralKey,
            `phase=${phase}, model=${model}, imgs=${images.length}`,
            { imageCount: imageHashes.length, userPrompt, imageHashes }
          );
          recordReplayTokensOnTracker(tracker, phase, entry.response);
          return toJsonSafe(entry.response);
        }
        guardMaxCalls('ModelProvider.callGeminiChat');
        const res = await origGeminiChat(
          systemPrompt,
          userPrompt,
          imageData,
          model,
          forceJsonResponse,
          tracker,
          phase,
          thinkingLevelOverride,
          callOptions
        );
        return recordEntry({
          service: 'ModelProvider.callGeminiChat',
          exactKey,
          structuralKey,
          phase,
          model: String(model || 'auto'),
          forceJson: Boolean(forceJsonResponse),
          imageCount: images.length,
          imageHashes,
          promptPreview: normalizeVolatileText(userPrompt).slice(0, 160),
          response: res,
        });
      })
  );

  // 2. ModelProvider.callGeminiText
  spies.push(
    wrapMethod(ModelProvider, 'callGeminiText',
      async (
        systemPrompt,
        userPrompt,
        model = 'auto',
        forceJsonResponse = false,
        tracker,
        phase = 'other',
        thinkingLevelOverride,
        callOptions
      ) => {
        const { exactKey, structuralKey } = buildLlmKeys({
          service: 'ModelProvider.callGeminiText',
          phase,
          model: String(model || 'auto'),
          forceJson: forceJsonResponse,
          userPrompt,
          imageHashes: [],
        });
        if (mode === 'replay') {
          const entry = lookupReplayEntry(
            'ModelProvider.callGeminiText',
            exactKey,
            structuralKey,
            `phase=${phase}, model=${model}`
          );
          recordReplayTokensOnTracker(tracker, phase, entry.response);
          return toJsonSafe(entry.response);
        }
        guardMaxCalls('ModelProvider.callGeminiText');
        const res = await origGeminiText(
          systemPrompt,
          userPrompt,
          model,
          forceJsonResponse,
          tracker,
          phase,
          thinkingLevelOverride,
          callOptions
        );
        return recordEntry({
          service: 'ModelProvider.callGeminiText',
          exactKey,
          structuralKey,
          phase,
          model: String(model || 'auto'),
          forceJson: Boolean(forceJsonResponse),
          imageCount: 0,
          imageHashes: [],
          promptPreview: normalizeVolatileText(userPrompt).slice(0, 160),
          response: res,
        });
      })
  );

  // 3. ModelProvider.callOpenAIChat
  spies.push(
    wrapMethod(ModelProvider, 'callOpenAIChat',
      async (
        systemPrompt,
        userPrompt,
        imageData,
        modelName,
        forceJsonResponse = true,
        tracker,
        phase = 'other'
      ) => {
        const images = (Array.isArray(imageData) ? imageData : imageData ? [imageData] : []).filter(
          (img): img is string => typeof img === 'string' && img.length > 0
        );
        const imageHashes = images.map(normalizeImageFingerprint);
        const { exactKey, structuralKey } = buildLlmKeys({
          service: 'ModelProvider.callOpenAIChat',
          phase,
          model: String(modelName || 'openai-default'),
          forceJson: forceJsonResponse,
          userPrompt,
          imageHashes,
        });
        if (mode === 'replay') {
          const entry = lookupReplayEntry(
            'ModelProvider.callOpenAIChat',
            exactKey,
            structuralKey,
            `phase=${phase}, imgs=${images.length}`,
            { imageCount: imageHashes.length, userPrompt }
          );
          recordReplayTokensOnTracker(tracker, phase, entry.response);
          return toJsonSafe(entry.response);
        }
        guardMaxCalls('ModelProvider.callOpenAIChat');
        const res = await origOpenAIChat(
          systemPrompt,
          userPrompt,
          imageData,
          modelName,
          forceJsonResponse,
          tracker,
          phase
        );
        return recordEntry({
          service: 'ModelProvider.callOpenAIChat',
          exactKey,
          structuralKey,
          phase,
          model: String(modelName || 'openai-default'),
          forceJson: Boolean(forceJsonResponse),
          imageCount: images.length,
          imageHashes,
          promptPreview: normalizeVolatileText(userPrompt).slice(0, 160),
          response: res,
        });
      })
  );

  // 4. ModelProvider.callOpenAIText
  spies.push(
    wrapMethod(ModelProvider, 'callOpenAIText',
      async (
        systemPrompt,
        userPrompt,
        modelName = 'gpt-4o-mini',
        forceJsonResponse = false,
        tracker,
        phase = 'other'
      ) => {
        const { exactKey, structuralKey } = buildLlmKeys({
          service: 'ModelProvider.callOpenAIText',
          phase,
          model: modelName,
          forceJson: forceJsonResponse,
          userPrompt,
          imageHashes: [],
        });
        if (mode === 'replay') {
          const entry = lookupReplayEntry(
            'ModelProvider.callOpenAIText',
            exactKey,
            structuralKey,
            `phase=${phase}, model=${modelName}`
          );
          recordReplayTokensOnTracker(tracker, phase, entry.response);
          return toJsonSafe(entry.response);
        }
        guardMaxCalls('ModelProvider.callOpenAIText');
        const res = await origOpenAIText(
          systemPrompt,
          userPrompt,
          modelName,
          forceJsonResponse,
          tracker,
          phase
        );
        return recordEntry({
          service: 'ModelProvider.callOpenAIText',
          exactKey,
          structuralKey,
          phase,
          model: modelName,
          forceJson: Boolean(forceJsonResponse),
          imageCount: 0,
          imageHashes: [],
          promptPreview: normalizeVolatileText(userPrompt).slice(0, 160),
          response: res,
        });
      })
  );

  // 5. ModelProvider.callOpenAIChatWithMultipleImages
  spies.push(
    wrapMethod(ModelProvider, 'callOpenAIChatWithMultipleImages',
      async (systemPrompt, userContent, modelName) => {
        const textParts = userContent
          .filter((p) => p.type === 'text' && p.text)
          .map((p) => p.text!)
          .join('\n');
        const imageHashes = userContent
          .filter((p) => p.image_url?.url)
          .map((p) => normalizeImageFingerprint(p.image_url!.url));
        const { exactKey, structuralKey } = buildLlmKeys({
          service: 'ModelProvider.callOpenAIChatWithMultipleImages',
          phase: 'other',
          model: String(modelName || 'openai-default'),
          forceJson: true,
          userPrompt: textParts,
          imageHashes,
        });
        if (mode === 'replay') {
          const entry = lookupReplayEntry(
            'ModelProvider.callOpenAIChatWithMultipleImages',
            exactKey,
            structuralKey,
            `imgs=${imageHashes.length}`,
            { imageCount: imageHashes.length }
          );
          return toJsonSafe(entry.response);
        }
        guardMaxCalls('ModelProvider.callOpenAIChatWithMultipleImages');
        const res = await origOpenAIMulti(systemPrompt, userContent, modelName);
        return recordEntry({
          service: 'ModelProvider.callOpenAIChatWithMultipleImages',
          exactKey,
          structuralKey,
          phase: 'other',
          model: String(modelName || 'openai-default'),
          forceJson: true,
          imageCount: imageHashes.length,
          imageHashes,
          promptPreview: normalizeVolatileText(textParts).slice(0, 160),
          response: res,
        });
      })
  );

  // 6. GoogleVisionService.detectText
  spies.push(
    wrapMethod(GoogleVisionService, 'detectText',
      async (imageBuffer, featureType = 'DOCUMENT_TEXT_DETECTION', imageContext = {}) => {
        const optionsTag = `${featureType}:${sha256Hex(JSON.stringify(imageContext || {}), 8)}`;
        const { exactKey, structuralKey } = buildBinaryKeys({
          service: 'GoogleVisionService.detectText',
          imageBuffer,
          optionsTag,
        });
        if (mode === 'replay') {
          const dims = await readBufferDimensionsSafe(imageBuffer);
          const entry = lookupReplayEntry(
            'GoogleVisionService.detectText',
            exactKey,
            structuralKey,
            `feature=${featureType}, bytes=${imageBuffer.length}`,
            { bufferLength: imageBuffer.length, ...dims }
          );
          return toJsonSafe(entry.response);
        }
        guardMaxCalls('GoogleVisionService.detectText');
        const res = await origVisionDetectText(imageBuffer, featureType, imageContext);
        return recordEntry({
          service: 'GoogleVisionService.detectText',
          exactKey,
          structuralKey,
          bufferLength: imageBuffer.length,
          response: res,
        });
      })
  );

  // 7. GoogleVisionService.performRobustRecognition
  spies.push(
    wrapMethod(GoogleVisionService, 'performRobustRecognition',
      async (imageBuffer, dbscanEpsPx, dbscanMinPts) => {
        const optionsTag = `eps=${dbscanEpsPx},min=${dbscanMinPts}`;
        const { exactKey, structuralKey } = buildBinaryKeys({
          service: 'GoogleVisionService.performRobustRecognition',
          imageBuffer,
          optionsTag,
        });
        if (mode === 'replay') {
          const dims = await readBufferDimensionsSafe(imageBuffer);
          const entry = lookupReplayEntry(
            'GoogleVisionService.performRobustRecognition',
            exactKey,
            structuralKey,
            `bytes=${imageBuffer.length}, ${optionsTag}`,
            { bufferLength: imageBuffer.length, ...dims }
          );
          return toJsonSafe(entry.response);
        }
        guardMaxCalls('GoogleVisionService.performRobustRecognition');
        const res = await origVisionRobust(imageBuffer, dbscanEpsPx, dbscanMinPts);
        return recordEntry({
          service: 'GoogleVisionService.performRobustRecognition',
          exactKey,
          structuralKey,
          bufferLength: imageBuffer.length,
          response: res,
        });
      })
  );

  // 8. MathpixService.processImage
  spies.push(
    wrapMethod(MathpixService, 'processImage',
      async (imageBuffer, opts = {}, tracker) => {
        const optionsTag = sha256Hex(JSON.stringify(opts || {}), 10);
        const { exactKey, structuralKey } = buildBinaryKeys({
          service: 'MathpixService.processImage',
          imageBuffer,
          optionsTag,
        });
        if (mode === 'replay') {
          const dims = await readBufferDimensionsSafe(imageBuffer);
          const entry = lookupReplayEntry(
            'MathpixService.processImage',
            exactKey,
            structuralKey,
            `bytes=${imageBuffer.length}`,
            { bufferLength: imageBuffer.length, ...dims }
          );
          if (tracker && typeof tracker.recordMathpixPage === 'function') {
            tracker.recordMathpixPage(1);
          }
          return toJsonSafe(entry.response);
        }
        guardMaxCalls('MathpixService.processImage');
        const res = await origMathpixProcess(imageBuffer, opts, tracker);
        return recordEntry({
          service: 'MathpixService.processImage',
          exactKey,
          structuralKey,
          bufferLength: imageBuffer.length,
          response: res,
        });
      })
  );

  // 9. GradeBoundaryService.findMatchingGradeBoundary
  spies.push(
    wrapMethod(GradeBoundaryService, 'findMatchingGradeBoundary',
      async (...args) => {
        const { exactKey, structuralKey } = buildDbKeys(
          'GradeBoundaryService.findMatchingGradeBoundary',
          args
        );
        if (mode === 'replay') {
          const entry = lookupReplayEntry(
            'GradeBoundaryService.findMatchingGradeBoundary',
            exactKey,
            structuralKey,
            `args=${JSON.stringify(args).slice(0, 80)}`
          );
          return toJsonSafe(entry.response);
        }
        guardMaxCalls('GradeBoundaryService.findMatchingGradeBoundary');
        const res = await origGradeBoundary(...args);
        return recordEntry({
          service: 'GradeBoundaryService.findMatchingGradeBoundary',
          exactKey,
          structuralKey,
          response: res,
        });
      })
  );

  // 10. QuestionDetectionService.prototype.detectQuestion
  spies.push(
    wrapMethod(QuestionDetectionService.prototype, 'detectQuestion',
      async function (this: QuestionDetectionService, ...args: any[]) {
        const { exactKey, structuralKey } = buildDbKeys(
          'QuestionDetectionService.detectQuestion',
          args
        );
        if (mode === 'replay') {
          const entry = lookupReplayEntry(
            'QuestionDetectionService.detectQuestion',
            exactKey,
            structuralKey,
            `qHint=${String(args[1] ?? '')}`
          );
          return toJsonSafe(entry.response);
        }
        guardMaxCalls('QuestionDetectionService.detectQuestion');
        const res = await origDetectQuestion.apply(this, args as any);
        return recordEntry({
          service: 'QuestionDetectionService.detectQuestion',
          exactKey,
          structuralKey,
          promptPreview: normalizeVolatileText(String(args[0] || '')).slice(0, 160),
          response: res,
        });
      })
  );

  // 11. QuestionDetectionService.prototype.findCorrespondingMarkingScheme
  spies.push(
    wrapMethod(
      QuestionDetectionService.prototype,
      'findCorrespondingMarkingScheme',
      async function (this: QuestionDetectionService, examPaperMatch: any) {
        const { exactKey, structuralKey } = buildDbKeys(
          'QuestionDetectionService.findCorrespondingMarkingScheme',
          [
            examPaperMatch?.paperCode || examPaperMatch?.id || '',
            examPaperMatch?.examBoard || examPaperMatch?.board || '',
            examPaperMatch?.examSeries || '',
          ]
        );
        if (mode === 'replay') {
          const entry = lookupReplayEntry(
            'QuestionDetectionService.findCorrespondingMarkingScheme',
            exactKey,
            structuralKey,
            `paper=${String(examPaperMatch?.paperCode || examPaperMatch?.id || '')}`
          );
          return toJsonSafe(entry.response);
        }
        guardMaxCalls('QuestionDetectionService.findCorrespondingMarkingScheme');
        const res = await origFindScheme.call(this, examPaperMatch);
        return recordEntry({
          service: 'QuestionDetectionService.findCorrespondingMarkingScheme',
          exactKey,
          structuralKey,
          response: res,
        });
      })
  );

  // 12. DigitalPaperStructureService.resolveDigitalPaperStructure
  spies.push(
    wrapMethod(
      DigitalPaperStructureService,
      'resolveDigitalPaperStructure',
      async (params: any) => {
        const keyPayload = {
          board: params?.board || '',
          paperCode: params?.paperCode || '',
          examSeries: params?.examSeries || '',
          coverTotalMarks: params?.coverTotalMarks ?? null,
          pageCount: Array.isArray(params?.pageTexts) ? params.pageTexts.length : 0,
        };
        const { exactKey, structuralKey } = buildDbKeys(
          'DigitalPaperStructureService.resolveDigitalPaperStructure',
          [keyPayload]
        );
        if (mode === 'replay') {
          const entry = lookupReplayEntry(
            'DigitalPaperStructureService.resolveDigitalPaperStructure',
            exactKey,
            structuralKey,
            `code=${keyPayload.paperCode}, series=${keyPayload.examSeries}, pages=${keyPayload.pageCount}`
          );
          return toJsonSafe(entry.response);
        }
        guardMaxCalls('DigitalPaperStructureService.resolveDigitalPaperStructure');
        const res = await origResolveDigitalStructure(params);
        return recordEntry({
          service: 'DigitalPaperStructureService.resolveDigitalPaperStructure',
          exactKey,
          structuralKey,
          response: res,
        });
      }
    )
  );

  // Replay-only disk cache for immutable PDF rasterization (never active in record mode).
  if (mode === 'replay' && process.env.GOLDEN_PDF_CACHE !== 'false') {
    const pdfCacheDir =
      process.env.GOLDEN_PDF_CACHE_DIR || path.join(os.tmpdir(), 'aimarking-golden-pdf-cache');
    const origConvertPdfToImages = PdfProcessingService.convertPdfToImages.bind(PdfProcessingService);
    spies.push(
      wrapMethod(
        PdfProcessingService,
        'convertPdfToImages',
        async (pdfBuffer: Buffer, convertOptions: any = {}) => {
          if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.length === 0) {
            return origConvertPdfToImages(pdfBuffer, convertOptions);
          }
          const cacheKey = buildGoldenPdfCacheKey(pdfBuffer, convertOptions);
          const cachePath = path.join(pdfCacheDir, `${cacheKey}.json`);
          if (fs.existsSync(cachePath)) {
            try {
              const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
              if (
                Array.isArray(parsed) &&
                parsed.every((p: any) => p && typeof p.imageData === 'string')
              ) {
                return parsed;
              }
            } catch {
              // Corrupt cache entry — fall through to real rasterization.
            }
          }
          const pages = await origConvertPdfToImages(pdfBuffer, convertOptions);
          if (Array.isArray(pages) && pages.length > 0) {
            try {
              fs.mkdirSync(pdfCacheDir, { recursive: true });
              const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
              fs.writeFileSync(tmpPath, JSON.stringify(pages), 'utf8');
              fs.renameSync(tmpPath, cachePath);
            } catch {
              // Non-fatal if cache write fails.
            }
          }
          return pages;
        }
      )
    );
  }

  return {
    getStats(): GoldenCassetteStats {
      return {
        mode,
        recordedCount,
        replayedCount,
        costUsd: mode === 'record' ? Number(getEvalSpendUsd().toFixed(6)) : 0,
        cassettePath,
        serviceCounts: { ...serviceCounts },
      };
    },
    restore() {
      if (mode === 'record') {
        cassetteData.recordedCostUsd = Number(getEvalSpendUsd().toFixed(6));
        cassetteData.callCount = cassetteData.entries.length;
        cassetteData.updatedAt = new Date().toISOString();
        if (cassetteData.entries.length > 0) {
          writeCassetteAtomically(cassettePath, cassetteData);
        }
      }
      for (const spy of spies) {
        spy.mockRestore();
      }
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    },
  };
}
