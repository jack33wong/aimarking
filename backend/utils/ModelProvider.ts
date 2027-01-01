import type { ModelType } from '../types/index.js';
import * as path from 'path';
import crypto from 'crypto';
import { assertWithinEvalBudget, recordEvalSpend } from './EvalEnvironment.js';

export type ModelPhase = 'preInspect' | 'preFlight' | 'mapper' | 'blankPageCatalog' | 'classification' | 'marking' | 'questionMode' | 'contextChat' | 'modelAnswer' | 'markingScheme' | 'sampleQuestion' | 'analysis' | 'performanceSummary' | 'other';

interface PromptCacheEntry {
  cacheName: string | null;
  expiresAtMs: number;
  unsupported?: boolean;
}

export function buildOrderedGeminiChatContents(
  userPrompt: string,
  imageParts: any[],
  interleaveImageLabels?: boolean
): any[] {
  if (interleaveImageLabels && imageParts.length > 1) {
    const parts: any[] = [{ text: userPrompt }];
    imageParts.forEach((imgPart, idx) => {
      parts.push({ text: `[IMAGE ${idx}]` });
      parts.push(imgPart);
    });
    return parts;
  }
  return [{ text: userPrompt }, ...imageParts];
}

export class ModelProvider {
  private static systemPromptCache = new Map<string, PromptCacheEntry>();
  private static pendingPromptCaches = new Map<string, Promise<string | null>>();
  // Minimum character length (~4,100+ tokens) before attempting explicit Gemini CachedContent creation
  private static readonly MIN_EXPLICIT_CACHE_CHARS = 16500;
  private static readonly EXPLICIT_CACHE_TTL_SECONDS = 3600;

  public static clearPromptCacheForTesting(): void {
    this.systemPromptCache.clear();
    this.pendingPromptCaches.clear();
  }

  private static isExplicitContextCacheEnabled(): boolean {
    if (process.env.ENABLE_GEMINI_CONTEXT_CACHE === 'false') return false;
    if (process.env.NODE_ENV === 'test' && process.env.ENABLE_GEMINI_CONTEXT_CACHE !== 'true') {
      return false;
    }
    return true;
  }

  private static computePromptCacheKey(modelName: string, systemPrompt: string): string {
    return crypto.createHash('sha256').update(`v1:${modelName}:${systemPrompt}`).digest('hex');
  }

  private static invalidateSystemPromptCache(modelName: string, systemPrompt: string): void {
    const key = this.computePromptCacheKey(modelName, systemPrompt);
    this.systemPromptCache.delete(key);
    this.pendingPromptCaches.delete(key);
  }

  /**
   * Deduplicated explicit system-prompt cache lookup/creator via `ai.caches.create`.
   * Falls back to `null` (standard inline `systemInstruction` + automatic Gemini Implicit Caching)
   * whenever disabled, below token minimum, or unsupported by the target endpoint.
   */
  private static async getOrCreateSystemPromptCache(
    ai: any,
    modelName: string,
    systemPrompt: string
  ): Promise<string | null> {
    if (!this.isExplicitContextCacheEnabled()) return null;
    if (!systemPrompt || systemPrompt.length < this.MIN_EXPLICIT_CACHE_CHARS) return null;
    // gemini-4-hydrogen & gemini-helium use automatic Implicit Prefix Caching and reject explicit `caches.create` with HTTP 400
    const lowerForCache = modelName.toLowerCase();
    if (lowerForCache.includes('gemini-4-hydrogen') || lowerForCache.includes('gemini-helium')) return null;
    if (!ai?.caches || typeof ai.caches.create !== 'function') return null;

    const key = this.computePromptCacheKey(modelName, systemPrompt);
    const now = Date.now();
    const existing = this.systemPromptCache.get(key);
    if (existing && existing.expiresAtMs > now) {
      return existing.unsupported ? null : existing.cacheName;
    }

    const inflight = this.pendingPromptCaches.get(key);
    if (inflight) return inflight;

    const createPromise = (async (): Promise<string | null> => {
      try {
        const created = await ai.caches.create({
          model: modelName,
          config: {
            systemInstruction: systemPrompt,
            displayName: `aimarking-sys-${key.slice(0, 12)}`,
            ttl: `${this.EXPLICIT_CACHE_TTL_SECONDS}s`
          }
        });
        const cacheName = typeof created?.name === 'string' && created.name.trim() ? created.name.trim() : null;
        if (cacheName) {
          this.systemPromptCache.set(key, {
            cacheName,
            // Refresh 10 minutes before server-side TTL expiry
            expiresAtMs: Date.now() + (this.EXPLICIT_CACHE_TTL_SECONDS - 600) * 1000
          });
          console.log(`⚡ [CONTEXT-CACHE] Created Gemini system-prompt cache "${cacheName}" for ${modelName} (${systemPrompt.length.toLocaleString()} chars).`);
          return cacheName;
        }
      } catch {
        // Prompt may be under 4,096 tokens after tokenization or model/tier rejects explicit cache;
        // memoize for 1h so subsequent calls incur 0ms overhead and rely on Implicit Caching.
      }
      this.systemPromptCache.set(key, {
        cacheName: null,
        unsupported: true,
        expiresAtMs: Date.now() + 3600 * 1000
      });
      return null;
    })();

    this.pendingPromptCaches.set(key, createPromise);
    try {
      return await createPromise;
    } finally {
      this.pendingPromptCaches.delete(key);
    }
  }

  private static resolveThinkingConfig(
    effectiveThinkingLevel: 'NONE' | 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH',
    modelName: string,
    ThinkingLevelEnum: any
  ): any {
    const lower = modelName.toLowerCase();
    const isHelium = lower.includes('helium');
    if (effectiveThinkingLevel === 'HIGH') {
      return { thinkingLevel: ThinkingLevelEnum.HIGH };
    }
    if (effectiveThinkingLevel === 'MEDIUM') {
      return { thinkingLevel: ThinkingLevelEnum.MEDIUM };
    }
    if (effectiveThinkingLevel === 'LOW') {
      return { thinkingLevel: ThinkingLevelEnum.LOW };
    }
    if (effectiveThinkingLevel === 'MINIMAL') {
      return { thinkingLevel: isHelium ? ThinkingLevelEnum.MINIMAL : ThinkingLevelEnum.LOW };
    }
    // CRITICAL GEMINI 4 / HELIUM GUARD: Omitting thinkingConfig on Gemini 4 or Helium defaults to HIGH thinking!
    // Always clamp 'NONE' to MINIMAL on Helium and LOW on Gemini 4 models (which do not support MINIMAL), while keeping undefined on 3.5-flash-lite (0 thoughts).
    if (isHelium) {
      return { thinkingLevel: ThinkingLevelEnum.MINIMAL };
    }
    if (lower.includes('gemini-4')) {
      return { thinkingLevel: ThinkingLevelEnum.LOW };
    }
    return undefined;
  }
  /**
   * Check if an OpenAI model supports temperature 0
   * Some newer models (e.g., gpt-5-mini) only support default temperature (1)
   * @param modelName - The OpenAI model name (e.g., 'gpt-5-mini', 'gpt-4o')
   * @returns true if model supports temperature 0, false if it requires default
   */
  private static supportsTemperatureZero(modelName: string): boolean {
    // Models that only support default temperature (1)
    const modelsRequiringDefault = ['gpt-5-mini', 'gpt-5'];

    // Check if model name contains any of the restricted models
    return !modelsRequiringDefault.some(restricted => modelName.includes(restricted));
  }


  // --- Exponential Backoff Helper ---
  /**
   * Execute an operation with exponential backoff retry logic
   * Specifically handles 429 (Too Many Requests) and 503 (Service Unavailable)
   */
  public static async withRetry<T>(
    operation: () => Promise<T>,
    retries = 3, // Default retries
    initialDelay = 2000 // Start with 2 seconds
  ): Promise<T> {
    let attempt = 0;

    while (true) {
      try {
        return await operation();
      } catch (error: any) {
        if (error?.isEvalBudgetExceeded) {
          throw error;
        }
        attempt++;

        // Check if we should retry
        const isRetryable =
          error.message.includes('429') || // Too Many Requests
          error.message.includes('503') || // Service Unavailable
          error.message.includes('Resource exhausted') || // Gemini specific
          error.message.includes('fetch failed') || // Node/Undici network error
          error.message.includes('timeout') || // Connection or request timeout
          error.message.includes('ECONNRESET') || // Connection reset
          error.message.includes('ETIMEDOUT') || // Connection timeout
          error.message.includes('UND_ERR_CONNECT_TIMEOUT'); // Specific Undici timeout

        if (attempt > retries || !isRetryable) {
          throw error;
        }

        // Calculate delay with exponential backoff and jitter
        // delay = initialDelay * 2^(attempt-1) + random_jitter
        const backoff = initialDelay * Math.pow(2, attempt - 1);
        const jitter = Math.random() * 1000; // 0-1000ms jitter
        const delay = backoff + jitter;

        console.warn(`⚠️ [API RETRY] Attempt ${attempt}/${retries} failed. Retrying in ${Math.round(delay)}ms... (Error: ${error.message})`);

        // Wait before retrying
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  }

  static async callGeminiText(
    systemPrompt: string,
    userPrompt: string,
    model: ModelType = 'auto',
    forceJsonResponse: boolean = false,
    tracker?: any,
    phase: ModelPhase = 'other',
    thinkingLevelOverride?: 'NONE' | 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH',
    callOptions?: { forceThinkingLevel?: boolean; maxOutputTokensOverride?: number }
  ): Promise<{ content: string; usageTokens: number; inputTokens?: number; outputTokens?: number; finishReason?: string }> {
    return this.withRetry(async () => {
      const { resolveExecutionPlan } = await import('../config/aiModels.js');
      const plan = resolveExecutionPlan(model as string, phase);
      const modelName = plan.modelName;

      const { GoogleGenAI, HarmCategory, HarmBlockThreshold, ThinkingLevel } = await import('@google/genai');
      const ai = new GoogleGenAI({});
      
      const isLowTempPhase = forceJsonResponse || phase === 'marking' || phase === 'classification' || phase === 'performanceSummary';
      const lowerModelName = modelName.toLowerCase();
      const supportsCustomTemp = !lowerModelName.includes('argon') && !lowerModelName.includes('carbon') && !lowerModelName.includes('neon');

      const maxTokens = callOptions?.maxOutputTokensOverride || plan.maxOutputTokens;
      const rank: Record<string, number> = { NONE: 0, MINIMAL: 1, LOW: 2, MEDIUM: 3, HIGH: 4 };
      const effectiveThinkingLevel =
        thinkingLevelOverride &&
        (callOptions?.forceThinkingLevel || (rank[thinkingLevelOverride] ?? 0) > (rank[plan.thinkingLevel] ?? 0))
          ? thinkingLevelOverride
          : plan.thinkingLevel;
      const thinkingConfig = this.resolveThinkingConfig(effectiveThinkingLevel, modelName, ThinkingLevel);

      const safetySettings = [
        { category: HarmCategory.HARM_CATEGORY_HARASSMENT, threshold: HarmBlockThreshold.BLOCK_NONE },
        { category: HarmCategory.HARM_CATEGORY_HATE_SPEECH, threshold: HarmBlockThreshold.BLOCK_NONE },
        { category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT, threshold: HarmBlockThreshold.BLOCK_NONE },
        { category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT, threshold: HarmBlockThreshold.BLOCK_NONE }
      ];

      const cachedContentName = await this.getOrCreateSystemPromptCache(ai, modelName, systemPrompt);
      const buildTextConfig = (cacheName: string | null) => ({
        maxOutputTokens: forceJsonResponse ? Math.min(65536, maxTokens * 2) : maxTokens,
        ...(forceJsonResponse && { responseMimeType: "application/json" }),
        ...(cacheName ? { cachedContent: cacheName } : { systemInstruction: systemPrompt }),
        ...(isLowTempPhase && supportsCustomTemp ? { temperature: 0, topP: 1, topK: 1, seed: 42 } : {}),
        ...(thinkingConfig ? { thinkingConfig } : {}),
        safetySettings
      });

      const approxInputEstUsd =
        (((systemPrompt?.length || 0) + (userPrompt?.length || 0)) / 4 / 1_000_000) * plan.inputPricePer1M;
      assertWithinEvalBudget(approxInputEstUsd);

      let response: any;
      try {
        response = await ai.models.generateContent({
          model: modelName,
          contents: userPrompt,
          config: buildTextConfig(cachedContentName)
        });
      } catch (genErr: any) {
        if (cachedContentName && /cachedcontent|not[\s_]?found|404|expired/i.test(String(genErr?.message || ''))) {
          this.invalidateSystemPromptCache(modelName, systemPrompt);
          response = await ai.models.generateContent({
            model: modelName,
            contents: userPrompt,
            config: buildTextConfig(null)
          });
        } else {
          throw genErr;
        }
      }

      let content = response.text;
      
      if (!content) {
         throw new Error(`Gemini API error: No content in response`);
      }

      // --- NEW TELEMETRY ---
      const finishReason = response.candidates?.[0]?.finishReason;
      // Log abnormal stops (e.g., 'MAX_TOKENS', 'SAFETY', 'RECITATION')
      if (finishReason !== 'STOP' && finishReason !== undefined) {
          console.warn(`⚠️ [GEMINI FINISH REASON] Abnormal termination detected: ${finishReason}`);
          if (finishReason === 'MAX_TOKENS' && !forceJsonResponse) {
            content = `${content.trimEnd()}\n\n*(Response reached the length limit — reply "continue" to see the rest.)*`;
          }
      }
      // ---------------------

      const promptTokens = response.usageMetadata?.promptTokenCount || 0;
      const candidateTokens = response.usageMetadata?.candidatesTokenCount || 0;
      const thoughtTokens = (response.usageMetadata as any)?.thoughtsTokenCount || 0;
      const rawCachedTokens = Number((response.usageMetadata as any)?.cachedContentTokenCount || 0);
      let inputTokens = promptTokens;
      // Google bills thoughtsTokenCount at the output token rate
      let outputTokens = candidateTokens + thoughtTokens;
      let totalTokens = response.usageMetadata?.totalTokenCount || (inputTokens + outputTokens);

      if (totalTokens === 0 && content) {
        inputTokens = Math.ceil((systemPrompt.length + userPrompt.length) / 4);
        outputTokens = Math.ceil(content.length / 4);
        totalTokens = inputTokens + outputTokens;
      }

      const cachedTokens = Math.max(0, Math.min(inputTokens, rawCachedTokens));
      const uncachedInputTokens = Math.max(0, inputTokens - cachedTokens);
      const callCost =
        (uncachedInputTokens / 1_000_000) * plan.inputPricePer1M +
        (cachedTokens / 1_000_000) * plan.cachedInputPricePer1M +
        (outputTokens / 1_000_000) * plan.outputPricePer1M;
      const cacheLogSuffix = cachedTokens > 0 ? ` [cached=${cachedTokens.toLocaleString()}]` : '';
      console.log(
        `🤖 [LLM-EXEC] phase=${phase.padEnd(14)} | req=${String(model).padEnd(8)} -> model=${plan.modelName} (thinking=${effectiveThinkingLevel}) | in=${inputTokens.toLocaleString()}${cacheLogSuffix} out=${outputTokens.toLocaleString()} (thoughts=${thoughtTokens.toLocaleString()}) | cost=$${callCost.toFixed(6)}`
      );
      recordEvalSpend(callCost, phase, plan.modelName);

      if (tracker) {
        if (typeof tracker.recordPhaseUsage === 'function') {
          tracker.recordPhaseUsage(phase, inputTokens, outputTokens, thoughtTokens, plan.modelName, callCost, 1, cachedTokens);
        } else {
          switch (phase) {
            case 'preInspect': tracker.recordPreInspect?.(inputTokens, outputTokens); break;
            case 'preFlight': tracker.recordPreFlight(inputTokens, outputTokens); break;
            case 'mapper': tracker.recordMapper?.(inputTokens, outputTokens); break;
            case 'classification': tracker.recordClassification(inputTokens, outputTokens); break;
            case 'marking': tracker.recordMarking(inputTokens, outputTokens); break;
            case 'questionMode': tracker.recordQuestionMode(inputTokens, outputTokens); break;
            case 'contextChat': tracker.recordContextChat(inputTokens, outputTokens); break;
            case 'modelAnswer': tracker.recordModelAnswer(inputTokens, outputTokens); break;
            case 'markingScheme': tracker.recordMarkingScheme(inputTokens, outputTokens); break;
            case 'sampleQuestion': tracker.recordSampleQuestion(inputTokens, outputTokens); break;
            case 'analysis': tracker.recordAnalysis(inputTokens, outputTokens); break;
            case 'performanceSummary': tracker.recordPerformanceSummary(inputTokens, outputTokens); break;
            default: tracker.recordOther(inputTokens, outputTokens);
          }
        }
      }

      return { content, usageTokens: totalTokens, inputTokens, outputTokens, finishReason };
    }, 5, 2000);
  }

  static async callGeminiChat(
    systemPrompt: string,
    userPrompt: string,
    imageData: string | string[],
    model: ModelType = 'auto',
    forceJsonResponse: boolean = true,
    tracker?: any,
    phase: ModelPhase = 'other',
    thinkingLevelOverride?: 'NONE' | 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH',
    callOptions?: {
      maxOutputTokensOverride?: number;
      forceThinkingLevel?: boolean;
      imageMediaResolutions?: Array<'LOW' | 'MEDIUM' | 'HIGH' | 'ULTRA_HIGH'>;
      defaultMediaResolution?: 'LOW' | 'MEDIUM' | 'HIGH' | 'ULTRA_HIGH';
      interleaveImageLabels?: boolean;
    }
  ): Promise<{ content: string; usageTokens: number; inputTokens?: number; outputTokens?: number; finishReason?: string }> {
    return this.withRetry(async () => {
      const { resolveExecutionPlan } = await import('../config/aiModels.js');
      const plan = resolveExecutionPlan(model as string, phase);
      const modelName = plan.modelName;

      // Never downgrade an already-higher thinking level unless explicitly forced (e.g. MAX_TOKENS retry)
      const rank: Record<string, number> = { NONE: 0, MINIMAL: 1, LOW: 2, MEDIUM: 3, HIGH: 4 };
      const effectiveThinkingLevel =
        thinkingLevelOverride &&
        (callOptions?.forceThinkingLevel || (rank[thinkingLevelOverride] ?? 0) > (rank[plan.thinkingLevel] ?? 0))
          ? thinkingLevelOverride
          : plan.thinkingLevel;

      const { GoogleGenAI, HarmCategory, HarmBlockThreshold, ThinkingLevel, PartMediaResolutionLevel } = await import('@google/genai');
      const ai = new GoogleGenAI({});
      
      const images = (Array.isArray(imageData) ? imageData : imageData ? [imageData] : [])
        .filter((img): img is string => typeof img === 'string' && img.length > 0);
      const resolvePartRes = (level?: 'LOW' | 'MEDIUM' | 'HIGH' | 'ULTRA_HIGH') => {
        if (!level || !PartMediaResolutionLevel || process.env.DISABLE_PART_MEDIA_RESOLUTION === 'true') return undefined;
        if (level === 'LOW' && PartMediaResolutionLevel.MEDIA_RESOLUTION_LOW) {
          return { level: PartMediaResolutionLevel.MEDIA_RESOLUTION_LOW };
        }
        if (level === 'MEDIUM' && PartMediaResolutionLevel.MEDIA_RESOLUTION_MEDIUM) {
          return { level: PartMediaResolutionLevel.MEDIA_RESOLUTION_MEDIUM };
        }
        if (level === 'HIGH' && PartMediaResolutionLevel.MEDIA_RESOLUTION_HIGH) {
          return { level: PartMediaResolutionLevel.MEDIA_RESOLUTION_HIGH };
        }
        if (level === 'ULTRA_HIGH') {
          const ultra = PartMediaResolutionLevel.MEDIA_RESOLUTION_ULTRA_HIGH || PartMediaResolutionLevel.MEDIA_RESOLUTION_HIGH;
          return ultra ? { level: ultra } : undefined;
        }
        return undefined;
      };
      const imageParts = images.map((img, idx) => {
        const cleanImageData = img.includes('base64,') ? img.split('base64,')[1] : img;
        const mimeMatch = img.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,/);
        const mediaRes = resolvePartRes(callOptions?.imageMediaResolutions?.[idx] || callOptions?.defaultMediaResolution);
        return {
          inlineData: {
            mimeType: mimeMatch ? mimeMatch[1] : 'image/jpeg',
            data: cleanImageData
          },
          ...(mediaRes ? { mediaResolution: mediaRes } : {})
        };
      });

      const isLowTempPhase = forceJsonResponse || phase === 'marking' || phase === 'classification' || phase === 'performanceSummary';
      const lowerModelName = modelName.toLowerCase();
      const supportsCustomTemp = !lowerModelName.includes('argon') && !lowerModelName.includes('carbon') && !lowerModelName.includes('neon');

      const maxTokens = callOptions?.maxOutputTokensOverride || plan.maxOutputTokens;
      const thinkingConfig = this.resolveThinkingConfig(effectiveThinkingLevel, modelName, ThinkingLevel);

      const defaultMaxOutputTokens = forceJsonResponse ? Math.min(65536, maxTokens * 2) : maxTokens;
      const effectiveMaxOutputTokens =
        typeof callOptions?.maxOutputTokensOverride === 'number' && callOptions.maxOutputTokensOverride > 0
          ? Math.min(65536, callOptions.maxOutputTokensOverride)
          : defaultMaxOutputTokens;

      const safetySettings = [
        { category: HarmCategory.HARM_CATEGORY_HARASSMENT, threshold: HarmBlockThreshold.BLOCK_NONE },
        { category: HarmCategory.HARM_CATEGORY_HATE_SPEECH, threshold: HarmBlockThreshold.BLOCK_NONE },
        { category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT, threshold: HarmBlockThreshold.BLOCK_NONE },
        { category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT, threshold: HarmBlockThreshold.BLOCK_NONE }
      ];

      const cachedContentName = await this.getOrCreateSystemPromptCache(ai, modelName, systemPrompt);
      const buildChatConfig = (cacheName: string | null) => ({
        maxOutputTokens: effectiveMaxOutputTokens,
        ...(forceJsonResponse && { responseMimeType: "application/json" }),
        ...(cacheName ? { cachedContent: cacheName } : { systemInstruction: systemPrompt }),
        ...(isLowTempPhase && supportsCustomTemp ? { temperature: 0, topP: 1, topK: 1, seed: 42 } : {}),
        ...(thinkingConfig ? { thinkingConfig } : {}),
        safetySettings
      });

      const approxChatInputEstUsd =
        ((((systemPrompt?.length || 0) + (userPrompt?.length || 0)) / 4 + imageParts.length * 516) / 1_000_000) *
        plan.inputPricePer1M;
      assertWithinEvalBudget(approxChatInputEstUsd);

      let response: any;
      // Place text prompt BEFORE per-question images so `systemInstruction + userPrompt header` maximizes Gemini Implicit Prefix Caching!
      const orderedContents = buildOrderedGeminiChatContents(
        userPrompt,
        imageParts,
        callOptions?.interleaveImageLabels
      ) as any;
      try {
        response = await ai.models.generateContent({
          model: modelName,
          contents: orderedContents,
          config: buildChatConfig(cachedContentName)
        });
      } catch (genErr: any) {
        if (cachedContentName && /cachedcontent|not[\s_]?found|404|expired/i.test(String(genErr?.message || ''))) {
          this.invalidateSystemPromptCache(modelName, systemPrompt);
          response = await ai.models.generateContent({
            model: modelName,
            contents: orderedContents,
            config: buildChatConfig(null)
          });
        } else {
          throw genErr;
        }
      }

      const content = response.text;
      const finishReason = response.candidates?.[0]?.finishReason;
      const blockReason = (response as any)?.promptFeedback?.blockReason;

      if (!content) {
         const details = [
           finishReason ? `finishReason=${finishReason}` : null,
           blockReason ? `blockReason=${blockReason}` : null
         ].filter(Boolean).join(', ');
         throw new Error(`Gemini API error: No content in response${details ? ` (${details})` : ''}`);
      }

      // --- NEW TELEMETRY ---
      if (finishReason !== 'STOP' && finishReason !== undefined) {
          console.warn(`⚠️ [GEMINI FINISH REASON] Abnormal termination detected: ${finishReason}`);
      }
      // ---------------------

      const promptTokens = response.usageMetadata?.promptTokenCount || 0;
      const candidateTokens = response.usageMetadata?.candidatesTokenCount || 0;
      const thoughtTokens = (response.usageMetadata as any)?.thoughtsTokenCount || 0;
      const rawCachedTokens = Number((response.usageMetadata as any)?.cachedContentTokenCount || 0);
      let inputTokens = promptTokens;
      // Google bills thoughtsTokenCount at the output token rate
      let outputTokens = candidateTokens + thoughtTokens;
      let totalTokens = response.usageMetadata?.totalTokenCount || (inputTokens + outputTokens);

      if (totalTokens === 0 && content) {
        inputTokens = 258 + Math.ceil((systemPrompt.length + userPrompt.length) / 4);
        outputTokens = Math.ceil(content.length / 4);
        totalTokens = inputTokens + outputTokens;
      }

      const cachedTokens = Math.max(0, Math.min(inputTokens, rawCachedTokens));
      const uncachedInputTokens = Math.max(0, inputTokens - cachedTokens);
      const callCost =
        (uncachedInputTokens / 1_000_000) * plan.inputPricePer1M +
        (cachedTokens / 1_000_000) * plan.cachedInputPricePer1M +
        (outputTokens / 1_000_000) * plan.outputPricePer1M;
      const cacheLogSuffix = cachedTokens > 0 ? ` [cached=${cachedTokens.toLocaleString()}]` : '';
      console.log(
        `🤖 [LLM-EXEC] phase=${phase.padEnd(14)} | req=${String(model).padEnd(8)} -> model=${plan.modelName} (thinking=${effectiveThinkingLevel}) | in=${inputTokens.toLocaleString()}${cacheLogSuffix} out=${outputTokens.toLocaleString()} (thoughts=${thoughtTokens.toLocaleString()}) | cost=$${callCost.toFixed(6)}`
      );
      recordEvalSpend(callCost, phase, plan.modelName);

      if (tracker) {
        if (typeof tracker.recordPhaseUsage === 'function') {
          tracker.recordPhaseUsage(phase, inputTokens, outputTokens, thoughtTokens, plan.modelName, callCost, 1, cachedTokens);
        } else {
          switch (phase) {
            case 'preInspect': tracker.recordPreInspect?.(inputTokens, outputTokens); break;
            case 'preFlight': tracker.recordPreFlight(inputTokens, outputTokens); break;
            case 'mapper': tracker.recordMapper?.(inputTokens, outputTokens); break;
            case 'classification': tracker.recordClassification(inputTokens, outputTokens); break;
            case 'marking': tracker.recordMarking(inputTokens, outputTokens); break;
            case 'questionMode': tracker.recordQuestionMode(inputTokens, outputTokens); break;
            case 'contextChat': tracker.recordContextChat(inputTokens, outputTokens); break;
            case 'modelAnswer': tracker.recordModelAnswer(inputTokens, outputTokens); break;
            case 'markingScheme': tracker.recordMarkingScheme(inputTokens, outputTokens); break;
            case 'sampleQuestion': tracker.recordSampleQuestion(inputTokens, outputTokens); break;
            case 'analysis': tracker.recordAnalysis(inputTokens, outputTokens); break;
            case 'performanceSummary': tracker.recordPerformanceSummary(inputTokens, outputTokens); break;
            default: tracker.recordOther(inputTokens, outputTokens);
          }
        }
      }

      return { content, usageTokens: totalTokens, inputTokens, outputTokens, finishReason };
    }, 5, 2000);
  }

  /**
   * Zero-cost exact input token counting via Gemini `countTokens` API ($0 billed).
   */
  static async countGeminiTokens(
    systemPrompt: string,
    userPrompt: string,
    imageData?: string | string[],
    modelName: string = 'gemini-helium',
    imageMediaResolutions?: Array<'LOW' | 'MEDIUM' | 'HIGH' | 'ULTRA_HIGH'>
  ): Promise<{ totalTokens: number }> {
    const { GoogleGenAI, PartMediaResolutionLevel } = await import('@google/genai');
    const ai = new GoogleGenAI({});
    const images = (Array.isArray(imageData) ? imageData : imageData ? [imageData] : []).filter(
      (img): img is string => typeof img === 'string' && img.length > 0
    );
    const imageParts = images.map((img, idx) => {
      const cleanImageData = img.includes('base64,') ? img.split('base64,')[1] : img;
      const mimeMatch = img.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,/);
      const lvl = imageMediaResolutions?.[idx];
      const mediaResolution =
        lvl === 'LOW' && PartMediaResolutionLevel?.MEDIA_RESOLUTION_LOW
          ? { level: PartMediaResolutionLevel.MEDIA_RESOLUTION_LOW }
          : lvl === 'MEDIUM' && PartMediaResolutionLevel?.MEDIA_RESOLUTION_MEDIUM
            ? { level: PartMediaResolutionLevel.MEDIA_RESOLUTION_MEDIUM }
            : lvl === 'HIGH' && PartMediaResolutionLevel?.MEDIA_RESOLUTION_HIGH
              ? { level: PartMediaResolutionLevel.MEDIA_RESOLUTION_HIGH }
              : lvl === 'ULTRA_HIGH'
                ? { level: PartMediaResolutionLevel?.MEDIA_RESOLUTION_ULTRA_HIGH || PartMediaResolutionLevel?.MEDIA_RESOLUTION_HIGH }
                : undefined;
      return {
        inlineData: {
          mimeType: mimeMatch ? mimeMatch[1] : 'image/jpeg',
          data: cleanImageData,
        },
        ...(mediaResolution ? { mediaResolution } : {}),
      };
    });
    const combinedText = systemPrompt ? `${systemPrompt}\n\n${userPrompt}` : userPrompt;
    const res = await ai.models.countTokens({
      model: modelName,
      contents: [...imageParts, { text: combinedText }] as any,
    });
    return { totalTokens: Number(res?.totalTokens || 0) };
  }







  // ----------------------------------------------------------------------------
  // Unified Text Call - Routes to Gemini or OpenAI based on model type
  // ----------------------------------------------------------------------------
  static async callText(
    systemPrompt: string,
    userPrompt: string,
    model: ModelType = 'auto',
    forceJsonResponse: boolean = false,
    tracker?: any,
    phase: ModelPhase = 'other'
  ): Promise<{ content: string; usageTokens: number; inputTokens?: number; outputTokens?: number; finishReason?: string }> {
    const rawModelStr = String(model || '').toLowerCase();
    const isOpenAI = rawModelStr.startsWith('openai-') || rawModelStr === 'gpt-4o' || rawModelStr === 'gpt-4o-mini';

    if (isOpenAI) {
      // Use OpenAI - extract model name from full ID (e.g., 'openai-gpt-4o' -> 'gpt-4o')
      const openaiModelName = rawModelStr.replace('openai-', '');
      const result = await this.callOpenAIText(systemPrompt, userPrompt, openaiModelName, forceJsonResponse, tracker, phase);
      return {
        content: result.content,
        usageTokens: result.usageTokens,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens
      };
    } else {
      // Pass raw model and phase directly so resolveExecutionPlan preserves the requested tier
      return await this.callGeminiText(systemPrompt, userPrompt, model, forceJsonResponse, tracker, phase);
    }
  }

  // ----------------------------------------------------------------------------
  // OpenAI Chat Completions (fallback and direct calls)
  // ----------------------------------------------------------------------------
  static async callOpenAIChat(
    systemPrompt: string,
    userPrompt: string,
    imageData?: string | string[],
    modelName?: string,
    forceJsonResponse: boolean = true,
    tracker?: any,
    phase: ModelPhase = 'other'
  ): Promise<{ content: string; usageTokens: number; modelName: string; inputTokens?: number; outputTokens?: number }> {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error('OpenAI API key not configured');
    }
    const { getOpenAIEndpoint, getOpenAIModelName } = await import('../config/aiModels.js');
    const endpoint = getOpenAIEndpoint();
    const model = modelName || getOpenAIModelName();

    // Build messages. If imageData is provided, use array content with image_url per OpenAI vision design
    let userContent: any[] = [{ type: 'text', text: userPrompt }];

    if (imageData) {
      const images = (Array.isArray(imageData) ? imageData : imageData ? [imageData] : [])
        .filter((img): img is string => typeof img === 'string' && img.length > 0);
      images.forEach(img => {
        if (img && img.trim() !== '') {
          const cleanImageData = img.includes('base64,') ? img.split('base64,')[1] : img;
          userContent.push({
            type: 'image_url',
            image_url: { url: `data:image/jpeg;base64,${cleanImageData}` }
          });
        }
      });
    }

    const messages: any[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent }
    ];

    const body: any = {
      model,
      messages,
      max_tokens: 8192
    };

    // Only add JSON format if requested (Question Mode doesn't need it)
    if (forceJsonResponse) {
      body.response_format = { type: 'json_object' };
    }

    // Set temperature 0 for deterministic marking/summary or when JSON is forced
    if (this.supportsTemperatureZero(model) || forceJsonResponse || phase === 'marking' || phase === 'performanceSummary') {
      body.temperature = 0;
      body.seed = 42;
    }

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify(body)
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`OpenAI API error: ${response.status} ${response.statusText} - ${text}`);
    }

    const json = await response.json() as any;
    const content = json.choices?.[0]?.message?.content || '';

    // Extract REAL input/output split
    const inputTokens = json.usage?.prompt_tokens || 0;
    const outputTokens = json.usage?.completion_tokens || 0;
    const totalTokens = json.usage?.total_tokens || 0;

    // Auto-record via tracker
    if (tracker) {
      if (typeof tracker.recordPhaseUsage === 'function') {
        tracker.recordPhaseUsage(phase, inputTokens, outputTokens, 0, modelName);
      } else {
        switch (phase) {
          case 'preFlight': tracker.recordPreFlight(inputTokens, outputTokens); break;
          case 'mapper': tracker.recordMapper?.(inputTokens, outputTokens); break;
          case 'classification': tracker.recordClassification(inputTokens, outputTokens); break;
          case 'marking': tracker.recordMarking(inputTokens, outputTokens); break;
          case 'questionMode': tracker.recordQuestionMode(inputTokens, outputTokens); break;
          case 'contextChat': tracker.recordContextChat(inputTokens, outputTokens); break;
          case 'modelAnswer': tracker.recordModelAnswer(inputTokens, outputTokens); break;
          case 'markingScheme': tracker.recordMarkingScheme(inputTokens, outputTokens); break;
          case 'sampleQuestion': tracker.recordSampleQuestion(inputTokens, outputTokens); break;
          case 'analysis': tracker.recordAnalysis(inputTokens, outputTokens); break;
          case 'performanceSummary': tracker.recordPerformanceSummary(inputTokens, outputTokens); break;
          default: tracker.recordOther(inputTokens, outputTokens);
        }
      }
    }

    return { content, usageTokens: totalTokens, modelName: model, inputTokens, outputTokens };
  }

  static async callOpenAIChatWithMultipleImages(
    systemPrompt: string,
    userContent: Array<{ type: string; text?: string; image_url?: { url: string } }>,
    modelName?: string
  ): Promise<{ content: string; usageTokens: number; modelName: string; inputTokens?: number; outputTokens?: number }> {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error('OpenAI API key not configured');
    }
    const { getOpenAIEndpoint, getOpenAIModelName } = await import('../config/aiModels.js');
    const endpoint = getOpenAIEndpoint();
    const model = modelName || getOpenAIModelName();

    const messages: any[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent }
    ];

    const body: any = {
      model,
      messages,
      response_format: { type: 'json_object' },
      max_tokens: 8192
    };

    if (this.supportsTemperatureZero(model)) {
      body.temperature = 0;
      body.seed = 42;
    }

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify(body)
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`OpenAI API error: ${response.status} ${response.statusText} - ${text}`);
    }

    const json = await response.json() as any;
    const content = json.choices?.[0]?.message?.content || '';
    const inputTokens = json.usage?.prompt_tokens || 0;
    const outputTokens = json.usage?.completion_tokens || 0;
    const totalTokens = json.usage?.total_tokens || 0;
    return { content, usageTokens: totalTokens, modelName: model, inputTokens, outputTokens };
  }

  /**
   * OpenAI text-only call (no images)
   * Similar to callGeminiText but for OpenAI
   */
  static async callOpenAIText(
    systemPrompt: string,
    userPrompt: string,
    modelName: string = 'gpt-4o-mini',
    forceJsonResponse: boolean = false,
    tracker?: any,
    phase: ModelPhase = 'other'
  ): Promise<{ content: string; usageTokens: number; inputTokens?: number; outputTokens?: number; finishReason?: string }> {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error('OpenAI API key not configured');
    }
    const { getOpenAIEndpoint } = await import('../config/aiModels.js');
    const endpoint = getOpenAIEndpoint();

    const messages: any[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ];

    const body: any = {
      model: modelName,
      messages,
      max_tokens: 8192
    };

    // Set temperature 0 for deterministic marking/summary or when JSON is forced
    if (this.supportsTemperatureZero(modelName) || forceJsonResponse || phase === 'marking' || phase === 'performanceSummary') {
      body.temperature = 0;
      body.seed = 42;
    }

    // Add JSON response format if requested
    if (forceJsonResponse) {
      body.response_format = { type: 'json_object' };
    }

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify(body)
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`OpenAI API error: ${response.status} ${response.statusText} - ${text}`);
    }

    const json = await response.json() as any;
    const content = json.choices?.[0]?.message?.content || '';

    // Extract REAL input/output split from OpenAI response
    const inputTokens = json.usage?.prompt_tokens || 0;
    const outputTokens = json.usage?.completion_tokens || 0;
    const totalTokens = json.usage?.total_tokens || 0;

    // Auto-record via tracker
    if (tracker) {
      if (typeof tracker.recordPhaseUsage === 'function') {
        tracker.recordPhaseUsage(phase, inputTokens, outputTokens, 0, modelName);
      } else {
        switch (phase) {
          case 'preFlight': tracker.recordPreFlight(inputTokens, outputTokens); break;
          case 'mapper': tracker.recordMapper?.(inputTokens, outputTokens); break;
          case 'classification': tracker.recordClassification(inputTokens, outputTokens); break;
          case 'marking': tracker.recordMarking(inputTokens, outputTokens); break;
          case 'questionMode': tracker.recordQuestionMode(inputTokens, outputTokens); break;
          case 'contextChat': tracker.recordContextChat(inputTokens, outputTokens); break;
          case 'modelAnswer': tracker.recordModelAnswer(inputTokens, outputTokens); break;
          case 'markingScheme': tracker.recordMarkingScheme(inputTokens, outputTokens); break;
          case 'sampleQuestion': tracker.recordSampleQuestion(inputTokens, outputTokens); break;
          case 'analysis': tracker.recordAnalysis(inputTokens, outputTokens); break;
          case 'performanceSummary': tracker.recordPerformanceSummary(inputTokens, outputTokens); break;
          default: tracker.recordOther(inputTokens, outputTokens);
        }
      }
    }

    return { content, usageTokens: totalTokens, inputTokens, outputTokens };
  }

}
