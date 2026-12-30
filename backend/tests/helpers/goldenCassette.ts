import fs from 'node:fs';
import path from 'node:path';
import { jest } from '@jest/globals';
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
                for (const idx of matchingIndices) {
                  reusedByFileAndPage.set(`${idx}:${pagePart}`, JSON.parse(JSON.stringify(geoVal)));
                }
              }
            }
            if (reusedByFileAndPage.size === 0 && cg.reusedByFileAndPage) {
              const plainReused = JSON.parse(JSON.stringify(cg.reusedByFileAndPage));
              for (const [k, v] of Object.entries(plainReused)) {
                reusedByFileAndPage.set(k, v);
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
    cassetteData.entries.forEach((entry, idx) => {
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
    });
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
    fallbackHints?: { imageCount?: number; bufferLength?: number }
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

    // Cross-OS LLM fallback: ignore only exact imageHashes while matching service/phase/model/forceJson/imageCount/anchors
    if (!matched && fallbackHints?.imageCount !== undefined) {
      const osKey = buildOsAgnosticLlmKey(service, structuralKey, fallbackHints.imageCount);
      if (osKey) {
        matched = takeUnused(osAgnosticLlmIndex.get(osKey));
      }
    }

    // Cross-OS binary OCR fallback: match same service + optionsTag within +/-3% buffer length
    if (
      !matched &&
      (service === 'GoogleVisionService.detectText' ||
        service === 'GoogleVisionService.performRobustRecognition' ||
        service === 'MathpixService.processImage') &&
      typeof fallbackHints?.bufferLength === 'number' &&
      fallbackHints.bufferLength > 0
    ) {
      const optionsTag = structParts[1] || '';
      let bestIdx = -1;
      let bestDiff = Infinity;
      cassetteData.entries.forEach((entry, idx) => {
        if (usedIndices.has(idx)) return;
        if (entry.service !== service) return;
        if ((String(entry.structuralKey || '').split('|')[1] || '') !== optionsTag) return;
        if (typeof entry.bufferLength !== 'number' || entry.bufferLength <= 0) return;
        const diff = Math.abs(entry.bufferLength - fallbackHints.bufferLength!) / entry.bufferLength;
        if (diff <= 0.03 && diff < bestDiff) {
          bestDiff = diff;
          bestIdx = idx;
        }
      });
      if (bestIdx >= 0) {
        usedIndices.add(bestIdx);
        matched = cassetteData.entries[bestIdx];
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
            { imageCount: imageHashes.length }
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
            { imageCount: imageHashes.length }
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
          const entry = lookupReplayEntry(
            'GoogleVisionService.detectText',
            exactKey,
            structuralKey,
            `feature=${featureType}, bytes=${imageBuffer.length}`,
            { bufferLength: imageBuffer.length }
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
          const entry = lookupReplayEntry(
            'GoogleVisionService.performRobustRecognition',
            exactKey,
            structuralKey,
            `bytes=${imageBuffer.length}, ${optionsTag}`,
            { bufferLength: imageBuffer.length }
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
          const entry = lookupReplayEntry(
            'MathpixService.processImage',
            exactKey,
            structuralKey,
            `bytes=${imageBuffer.length}`,
            { bufferLength: imageBuffer.length }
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
