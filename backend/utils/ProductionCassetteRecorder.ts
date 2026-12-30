import { AsyncLocalStorage } from 'node:async_hooks';
import { ModelProvider } from './ModelProvider.js';
import { GoogleVisionService } from '../services/ocr/GoogleVisionService.js';
import { MathpixService } from '../services/ocr/MathpixService.js';
import { GradeBoundaryService } from '../services/marking/GradeBoundaryService.js';
import { QuestionDetectionService } from '../services/marking/questionDetectionService.js';
import { DigitalPaperStructureService } from '../services/marking/DigitalPaperStructureService.js';
import {
  type CassetteEntry,
  type CassettePreInspectCache,
  type CassetteServiceName,
  type GoldenCassetteFile,
  buildBinaryKeys,
  buildDbKeys,
  buildLlmKeys,
  normalizeImageFingerprint,
  normalizeVolatileText,
  sha256Hex,
  toJsonSafe,
} from './CassetteCodec.js';

const DEFAULT_MAX_ENTRIES = 400;
const DEFAULT_MAX_SERIALIZED_BYTES = 32 * 1024 * 1024; // 32 MB raw JSON (~2-3 MB gzipped)

interface PassiveCassetteStore {
  goldenId: string;
  createdAt: string;
  entries: CassetteEntry[];
  serviceCounts: Record<string, number>;
  estimatedBytes: number;
  maxEntries: number;
  maxBytes: number;
  truncated: boolean;
  firestoreCacheHits: Record<string, any>;
  preInspectCache: CassettePreInspectCache;
}

const cassetteStorage = new AsyncLocalStorage<PassiveCassetteStore>();
let activeHooksRestore: (() => void) | null = null;

export function isPassiveCassetteRecordingEnabled(forceEnable = false): boolean {
  const flag = String(process.env.PASSIVE_CASSETTE_RECORDING || '').trim().toLowerCase();
  if (flag === 'off' || flag === 'false') return false;
  if (!forceEnable && (process.env.NODE_ENV === 'test' || Boolean(process.env.JEST_WORKER_ID))) {
    return false;
  }
  return true;
}

function appendEntry(
  store: PassiveCassetteStore,
  entry: Omit<CassetteEntry, 'seq' | 'recordedAt'>
): void {
  try {
    if (store.truncated) return;
    if (store.entries.length >= store.maxEntries) {
      store.truncated = true;
      return;
    }
    const safeResponse = toJsonSafe(entry.response);
    const fullEntry: CassetteEntry = {
      seq: store.entries.length,
      ...entry,
      response: safeResponse,
      recordedAt: new Date().toISOString(),
    };
    const serialized = JSON.stringify(fullEntry);
    const byteLen = Buffer.byteLength(serialized, 'utf8');
    if (store.estimatedBytes + byteLen > store.maxBytes) {
      store.truncated = true;
      return;
    }
    // Never persist raw data:image/ base64 payloads in cassettes
    if (serialized.includes('data:image/')) {
      return;
    }
    store.entries.push(fullEntry);
    store.estimatedBytes += byteLen;
    store.serviceCounts[entry.service] = (store.serviceCounts[entry.service] || 0) + 1;
  } catch {
    // Passive recording must never interrupt or fail user requests
  }
}

/**
 * Records a Firestore cache-hit document (e.g. `classificationCache`, Tier-0 `markingSchemes`)
 * inside the active passive cassette so downloaded production cassettes can replay 100% offline.
 * Safe no-op outside `runWithCassetteRecording`, and never stores `data:image/` payloads.
 */
export function recordPassiveFirestoreCacheHit(
  collection: string,
  docId: string,
  data: any
): void {
  try {
    const store = cassetteStorage.getStore();
    if (!store || store.truncated) return;
    if (!collection || !docId || !data || typeof data !== 'object') return;
    const safeData = toJsonSafe(data);
    const serialized = JSON.stringify(safeData);
    if (!serialized || serialized.includes('data:image/')) return;
    const byteLen = Buffer.byteLength(serialized, 'utf8');
    if (store.estimatedBytes + byteLen > store.maxBytes) {
      store.truncated = true;
      return;
    }
    const key = `${collection}/${docId}`;
    if (!(key in store.firestoreCacheHits)) {
      store.firestoreCacheHits[key] = safeData;
      store.estimatedBytes += byteLen;
    }
  } catch {
    // Passive recording must never interrupt or fail user requests
  }
}

function safeStorePayload(
  store: PassiveCassetteStore | undefined,
  payload: any
): { safeData: any; byteLen: number } | null {
  if (!store || store.truncated) return null;
  const safeData = toJsonSafe(payload);
  const serialized = JSON.stringify(safeData);
  if (!serialized || serialized.includes('data:image/')) return null;
  const byteLen = Buffer.byteLength(serialized, 'utf8');
  if (store.estimatedBytes + byteLen > store.maxBytes) {
    store.truncated = true;
    return null;
  }
  return { safeData, byteLen };
}

export function recordPassivePdfRoleCacheHit(sha256: string, result: any): void {
  try {
    if (!sha256 || !result || typeof result !== 'object') return;
    const store = cassetteStorage.getStore();
    const prepared = safeStorePayload(store, result);
    if (!store || !prepared) return;
    if (!store.preInspectCache.pdfRolesBySha256) {
      store.preInspectCache.pdfRolesBySha256 = {};
    }
    if (!(sha256 in store.preInspectCache.pdfRolesBySha256)) {
      store.preInspectCache.pdfRolesBySha256[sha256] = prepared.safeData;
      store.estimatedBytes += prepared.byteLen;
    }
  } catch {
    // Passive recording must never interrupt or fail user requests
  }
}

export function recordPassivePreInspectFileGeos(sha256: string, geos: any[]): void {
  try {
    if (!sha256 || !Array.isArray(geos) || geos.length === 0) return;
    const store = cassetteStorage.getStore();
    const prepared = safeStorePayload(store, geos);
    if (!store || !prepared) return;
    if (!store.preInspectCache.fileGeosBySha256) {
      store.preInspectCache.fileGeosBySha256 = {};
    }
    if (!(sha256 in store.preInspectCache.fileGeosBySha256)) {
      store.preInspectCache.fileGeosBySha256[sha256] = prepared.safeData;
      store.estimatedBytes += prepared.byteLen;
    }
  } catch {
    // Passive recording must never interrupt or fail user requests
  }
}

export function recordPassivePreInspectConsumedGeometry(
  reuse: {
    reusedByFileAndPage?: Map<string, any>;
    reusedPageCount: number;
    matchedPaper?: any;
    catalogedScheme?: any;
    extractedMeta?: any;
  },
  files?: Array<{ buffer?: Buffer }>
): void {
  try {
    if (!reuse || typeof reuse !== 'object') return;
    const store = cassetteStorage.getStore();
    if (!store || store.truncated) return;
    const plainReused: Record<string, any> = {};
    const shaReused: Record<string, any> = {};
    if (reuse.reusedByFileAndPage instanceof Map) {
      for (const [k, v] of reuse.reusedByFileAndPage.entries()) {
        plainReused[k] = v;
        if (Array.isArray(files)) {
          const sepIdx = k.indexOf(':');
          if (sepIdx > 0) {
            const fileIdx = Number(k.slice(0, sepIdx));
            const pagePart = k.slice(sepIdx + 1);
            const buf = Number.isInteger(fileIdx) && fileIdx >= 0 ? files[fileIdx]?.buffer : undefined;
            if (buf && buf.length > 0) {
              const sha = sha256Hex(buf, 64);
              shaReused[`${sha}:${pagePart}`] = v;
            }
          }
        }
      }
    }
    const payload = {
      reusedByFileAndPage: plainReused,
      ...(Object.keys(shaReused).length > 0 ? { reusedByFileSha256AndPage: shaReused } : {}),
      reusedPageCount: Number(reuse.reusedPageCount || Object.keys(plainReused).length),
      ...(reuse.matchedPaper !== undefined ? { matchedPaper: reuse.matchedPaper } : {}),
      ...(reuse.catalogedScheme !== undefined ? { catalogedScheme: reuse.catalogedScheme } : {}),
      ...(reuse.extractedMeta !== undefined ? { extractedMeta: reuse.extractedMeta } : {}),
    };
    const prepared = safeStorePayload(store, payload);
    if (!prepared) return;
    store.preInspectCache.consumedGeometry = prepared.safeData;
    store.estimatedBytes += prepared.byteLen;
  } catch {
    // Passive recording must never interrupt or fail user requests
  }
}

/**
 * Installs lightweight pass-through hooks around the exact same 12 service methods
 * used by `goldenCassette.ts`. When called outside `runWithCassetteRecording`,
 * each hook immediately delegates to the original method with zero overhead.
 *
 * Returns a `restore()` function so tests can cleanly uninstall hooks.
 */
export function installPassiveCassetteHooks(): () => void {
  const restoreFns: Array<() => void> = [];

  const patchMethod = <T extends object, K extends keyof T>(
    target: T,
    methodName: K,
    buildWrapper: (orig: T[K]) => T[K]
  ) => {
    const orig = target[methodName];
    if (typeof orig !== 'function') return;
    const wrapped = buildWrapper(orig);
    target[methodName] = wrapped;
    restoreFns.push(() => {
      if (target[methodName] === wrapped) {
        target[methodName] = orig;
      }
    });
  };

  // 1. ModelProvider.callGeminiChat
  patchMethod(ModelProvider, 'callGeminiChat', (orig) => {
    return async function (
      this: unknown,
      systemPrompt,
      userPrompt,
      imageData,
      model = 'auto',
      forceJsonResponse = true,
      tracker,
      phase = 'other',
      thinkingLevelOverride,
      callOptions
    ) {
      const store = cassetteStorage.getStore();
      const res = await orig.call(
        this,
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
      if (store && !store.truncated) {
        try {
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
          appendEntry(store, {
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
        } catch {
          // ignore
        }
      }
      return res;
    };
  });

  // 2. ModelProvider.callGeminiText
  patchMethod(ModelProvider, 'callGeminiText', (orig) => {
    return async function (
      this: unknown,
      systemPrompt,
      userPrompt,
      model = 'auto',
      forceJsonResponse = false,
      tracker,
      phase = 'other',
      thinkingLevelOverride,
      callOptions
    ) {
      const store = cassetteStorage.getStore();
      const res = await orig.call(
        this,
        systemPrompt,
        userPrompt,
        model,
        forceJsonResponse,
        tracker,
        phase,
        thinkingLevelOverride,
        callOptions
      );
      if (store && !store.truncated) {
        try {
          const { exactKey, structuralKey } = buildLlmKeys({
            service: 'ModelProvider.callGeminiText',
            phase,
            model: String(model || 'auto'),
            forceJson: forceJsonResponse,
            userPrompt,
            imageHashes: [],
          });
          appendEntry(store, {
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
        } catch {
          // ignore
        }
      }
      return res;
    };
  });

  // 3. ModelProvider.callOpenAIChat
  patchMethod(ModelProvider, 'callOpenAIChat', (orig) => {
    return async function (
      this: unknown,
      systemPrompt,
      userPrompt,
      imageData,
      modelName,
      forceJsonResponse = true,
      tracker,
      phase = 'other'
    ) {
      const store = cassetteStorage.getStore();
      const res = await orig.call(
        this,
        systemPrompt,
        userPrompt,
        imageData,
        modelName,
        forceJsonResponse,
        tracker,
        phase
      );
      if (store && !store.truncated) {
        try {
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
          appendEntry(store, {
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
        } catch {
          // ignore
        }
      }
      return res;
    };
  });

  // 4. ModelProvider.callOpenAIText
  patchMethod(ModelProvider, 'callOpenAIText', (orig) => {
    return async function (
      this: unknown,
      systemPrompt,
      userPrompt,
      modelName = 'gpt-4o-mini',
      forceJsonResponse = false,
      tracker,
      phase = 'other'
    ) {
      const store = cassetteStorage.getStore();
      const res = await orig.call(
        this,
        systemPrompt,
        userPrompt,
        modelName,
        forceJsonResponse,
        tracker,
        phase
      );
      if (store && !store.truncated) {
        try {
          const { exactKey, structuralKey } = buildLlmKeys({
            service: 'ModelProvider.callOpenAIText',
            phase,
            model: modelName,
            forceJson: forceJsonResponse,
            userPrompt,
            imageHashes: [],
          });
          appendEntry(store, {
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
        } catch {
          // ignore
        }
      }
      return res;
    };
  });

  // 5. ModelProvider.callOpenAIChatWithMultipleImages
  patchMethod(ModelProvider, 'callOpenAIChatWithMultipleImages', (orig) => {
    return async function (this: unknown, systemPrompt, userContent, modelName) {
      const store = cassetteStorage.getStore();
      const res = await orig.call(this, systemPrompt, userContent, modelName);
      if (store && !store.truncated) {
        try {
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
          appendEntry(store, {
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
        } catch {
          // ignore
        }
      }
      return res;
    };
  });

  // 6. GoogleVisionService.detectText
  patchMethod(GoogleVisionService, 'detectText', (orig) => {
    return async function (this: unknown, imageBuffer, featureType = 'DOCUMENT_TEXT_DETECTION', imageContext = {}) {
      const store = cassetteStorage.getStore();
      const res = await orig.call(this, imageBuffer, featureType, imageContext);
      if (store && !store.truncated) {
        try {
          const optionsTag = `${featureType}:${sha256Hex(JSON.stringify(imageContext || {}), 8)}`;
          const { exactKey, structuralKey } = buildBinaryKeys({
            service: 'GoogleVisionService.detectText',
            imageBuffer,
            optionsTag,
          });
          appendEntry(store, {
            service: 'GoogleVisionService.detectText',
            exactKey,
            structuralKey,
            bufferLength: imageBuffer.length,
            response: res,
          });
        } catch {
          // ignore
        }
      }
      return res;
    };
  });

  // 7. GoogleVisionService.performRobustRecognition
  patchMethod(GoogleVisionService, 'performRobustRecognition', (orig) => {
    return async function (this: unknown, imageBuffer, dbscanEpsPx, dbscanMinPts) {
      const store = cassetteStorage.getStore();
      const res = await orig.call(this, imageBuffer, dbscanEpsPx, dbscanMinPts);
      if (store && !store.truncated) {
        try {
          const optionsTag = `eps=${dbscanEpsPx},min=${dbscanMinPts}`;
          const { exactKey, structuralKey } = buildBinaryKeys({
            service: 'GoogleVisionService.performRobustRecognition',
            imageBuffer,
            optionsTag,
          });
          appendEntry(store, {
            service: 'GoogleVisionService.performRobustRecognition',
            exactKey,
            structuralKey,
            bufferLength: imageBuffer.length,
            response: res,
          });
        } catch {
          // ignore
        }
      }
      return res;
    };
  });

  // 8. MathpixService.processImage
  patchMethod(MathpixService, 'processImage', (orig) => {
    return async function (this: unknown, imageBuffer, opts = {}, tracker) {
      const store = cassetteStorage.getStore();
      const res = await orig.call(this, imageBuffer, opts, tracker);
      if (store && !store.truncated) {
        try {
          const optionsTag = sha256Hex(JSON.stringify(opts || {}), 10);
          const { exactKey, structuralKey } = buildBinaryKeys({
            service: 'MathpixService.processImage',
            imageBuffer,
            optionsTag,
          });
          appendEntry(store, {
            service: 'MathpixService.processImage',
            exactKey,
            structuralKey,
            bufferLength: imageBuffer.length,
            response: res,
          });
        } catch {
          // ignore
        }
      }
      return res;
    };
  });

  // 9. GradeBoundaryService.findMatchingGradeBoundary
  patchMethod(GradeBoundaryService, 'findMatchingGradeBoundary', (orig) => {
    return async function (this: unknown, ...args: any[]) {
      const store = cassetteStorage.getStore();
      const res = await (orig as any).apply(this, args);
      if (store && !store.truncated) {
        try {
          const { exactKey, structuralKey } = buildDbKeys(
            'GradeBoundaryService.findMatchingGradeBoundary',
            args
          );
          appendEntry(store, {
            service: 'GradeBoundaryService.findMatchingGradeBoundary',
            exactKey,
            structuralKey,
            response: res,
          });
        } catch {
          // ignore
        }
      }
      return res;
    };
  });

  // 10. QuestionDetectionService.prototype.detectQuestion
  patchMethod(QuestionDetectionService.prototype, 'detectQuestion', (orig) => {
    return async function (this: QuestionDetectionService, ...args: any[]) {
      const store = cassetteStorage.getStore();
      const res = await (orig as any).apply(this, args);
      if (store && !store.truncated) {
        try {
          const { exactKey, structuralKey } = buildDbKeys(
            'QuestionDetectionService.detectQuestion',
            args
          );
          appendEntry(store, {
            service: 'QuestionDetectionService.detectQuestion',
            exactKey,
            structuralKey,
            promptPreview: normalizeVolatileText(String(args[0] || '')).slice(0, 160),
            response: res,
          });
        } catch {
          // ignore
        }
      }
      return res;
    };
  });

  // 11. QuestionDetectionService.prototype.findCorrespondingMarkingScheme
  patchMethod(QuestionDetectionService.prototype, 'findCorrespondingMarkingScheme', (orig) => {
    return async function (this: QuestionDetectionService, examPaperMatch: any) {
      const store = cassetteStorage.getStore();
      const res = await orig.call(this, examPaperMatch);
      if (store && !store.truncated) {
        try {
          const { exactKey, structuralKey } = buildDbKeys(
            'QuestionDetectionService.findCorrespondingMarkingScheme',
            [
              examPaperMatch?.paperCode || examPaperMatch?.id || '',
              examPaperMatch?.examBoard || examPaperMatch?.board || '',
              examPaperMatch?.examSeries || '',
            ]
          );
          appendEntry(store, {
            service: 'QuestionDetectionService.findCorrespondingMarkingScheme',
            exactKey,
            structuralKey,
            response: res,
          });
        } catch {
          // ignore
        }
      }
      return res;
    };
  });

  // 12. DigitalPaperStructureService.resolveDigitalPaperStructure
  patchMethod(DigitalPaperStructureService, 'resolveDigitalPaperStructure', (orig) => {
    return async function (this: unknown, params: any) {
      const store = cassetteStorage.getStore();
      const res = await orig.call(this, params);
      if (store && !store.truncated) {
        try {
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
          appendEntry(store, {
            service: 'DigitalPaperStructureService.resolveDigitalPaperStructure',
            exactKey,
            structuralKey,
            response: res,
          });
        } catch {
          // ignore
        }
      }
      return res;
    };
  });

  return () => {
    for (const restore of restoreFns) {
      restore();
    }
  };
}

export function ensurePassiveCassetteHooksInstalled(): void {
  if (activeHooksRestore) return;
  activeHooksRestore = installPassiveCassetteHooks();
}

export function resetPassiveCassetteHooksForTesting(): void {
  if (activeHooksRestore) {
    activeHooksRestore();
    activeHooksRestore = null;
  }
}

export interface RunWithCassetteRecordingOptions {
  forceEnable?: boolean;
  maxEntries?: number;
  maxBytes?: number;
  costResolver?: () => number;
}

export async function runWithCassetteRecording<T>(
  goldenId: string,
  fn: () => Promise<T>,
  onFinish?: (
    cassette: GoldenCassetteFile | null,
    meta: { truncated: boolean; entryCount: number }
  ) => void | Promise<void>,
  opts?: RunWithCassetteRecordingOptions
): Promise<T> {
  if (!isPassiveCassetteRecordingEnabled(opts?.forceEnable)) {
    try {
      return await fn();
    } finally {
      if (onFinish) {
        try {
          await onFinish(null, { truncated: false, entryCount: 0 });
        } catch {
          // ignore
        }
      }
    }
  }

  ensurePassiveCassetteHooksInstalled();

  const store: PassiveCassetteStore = {
    goldenId,
    createdAt: new Date().toISOString(),
    entries: [],
    serviceCounts: {},
    estimatedBytes: 0,
    maxEntries: opts?.maxEntries ?? DEFAULT_MAX_ENTRIES,
    maxBytes: opts?.maxBytes ?? DEFAULT_MAX_SERIALIZED_BYTES,
    truncated: false,
    firestoreCacheHits: {},
    preInspectCache: {},
  };

  return cassetteStorage.run(store, async () => {
    try {
      return await fn();
    } finally {
      if (onFinish) {
        try {
          let costUsd = 0;
          if (typeof opts?.costResolver === 'function') {
            try {
              const resolved = Number(opts.costResolver());
              if (Number.isFinite(resolved) && resolved >= 0) {
                costUsd = Number(resolved.toFixed(6));
              }
            } catch {
              costUsd = 0;
            }
          }
          const hasCacheHits = Object.keys(store.firestoreCacheHits).length > 0;
          const hasPreInspectCache = Boolean(
            store.preInspectCache.pdfRolesBySha256 ||
            store.preInspectCache.fileGeosBySha256 ||
            store.preInspectCache.consumedGeometry
          );
          const cassette: GoldenCassetteFile | null =
            store.entries.length > 0 || hasCacheHits || hasPreInspectCache
              ? {
                  version: 1,
                  goldenId: store.goldenId,
                  createdAt: store.createdAt,
                  updatedAt: new Date().toISOString(),
                  recordedCostUsd: costUsd,
                  callCount: store.entries.length,
                  serviceCounts: { ...store.serviceCounts },
                  entries: store.entries,
                  ...(hasCacheHits ? { firestoreCacheHits: store.firestoreCacheHits } : {}),
                  ...(hasPreInspectCache ? { preInspectCache: store.preInspectCache } : {}),
                }
              : null;
          await onFinish(cassette, {
            truncated: store.truncated,
            entryCount: store.entries.length,
          });
        } catch {
          // ignore
        }
      }
    }
  });
}

// Re-export type for convenience
export type { CassetteServiceName, GoldenCassetteFile };
