import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import sharp from 'sharp';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = path.resolve(__dirname, '../..');
dotenv.config({ path: path.join(BACKEND_ROOT, '.env.local') });
dotenv.config({ path: path.join(BACKEND_ROOT, '.env') });

process.env.CACHE_NAMESPACE = 'eval_helium_medres';
process.env.EVAL_COLD_CACHE = 'true';
process.env.EVAL_READONLY_CATALOG = 'true';
process.env.EVAL_BUDGET_USD = '0.05';

import { GoogleGenAI, HarmCategory, HarmBlockThreshold, ThinkingLevel, PartMediaResolutionLevel } from '@google/genai';
import { getPrompt } from '../../config/prompts.js';
import { MarkingResultParser } from '../../services/marking/MarkingResultParser.js';
import { ImageUtils } from '../../utils/ImageUtils.js';
import { assertWithinEvalBudget, recordEvalSpend, getEvalSpendUsd, resetEvalSpend } from '../../utils/EvalEnvironment.js';

const MODEL_ID = 'gemini-helium';
const INPUT_PRICE_PER_1M = 1.50;
const OUTPUT_PRICE_PER_1M = 7.50;
const CACHED_INPUT_PRICE_PER_1M = 0.075;

const SAFETY_SETTINGS = [
  { category: HarmCategory.HARM_CATEGORY_HARASSMENT, threshold: HarmBlockThreshold.BLOCK_NONE },
  { category: HarmCategory.HARM_CATEGORY_HATE_SPEECH, threshold: HarmBlockThreshold.BLOCK_NONE },
  { category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT, threshold: HarmBlockThreshold.BLOCK_NONE },
  { category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT, threshold: HarmBlockThreshold.BLOCK_NONE },
];

async function cropLeftHalfDataUrl(imgPath: string): Promise<string> {
  const meta = await sharp(imgPath).metadata();
  const w = meta.width || 1000;
  const h = meta.height || 750;
  const cropW = Math.round(w * 0.49);
  const buf = await sharp(imgPath)
    .extract({ left: 0, top: 0, width: cropW, height: h })
    .jpeg({ quality: 88 })
    .toBuffer();
  return `data:image/jpeg;base64,${buf.toString('base64')}`;
}

function toMediumImagePart(dataUrl: string) {
  const cleanData = dataUrl.includes('base64,') ? dataUrl.split('base64,')[1] : dataUrl;
  const mimeMatch = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,/);
  return {
    inlineData: {
      mimeType: mimeMatch ? mimeMatch[1] : 'image/jpeg',
      data: cleanData,
    },
    mediaResolution: { level: PartMediaResolutionLevel.MEDIA_RESOLUTION_MEDIUM },
  };
}

function inspectPage(pageObj: any, idx: number) {
  const coords: Array<[number, number, number, number]> = [];
  const walk = (node: any) => {
    if (!node || typeof node !== 'object') return;
    const work = node.w || node.studentWorkLines || [];
    for (const item of work) {
      if (Array.isArray(item) && item.length >= 5) {
        coords.push([Number(item[1]), Number(item[2]), Number(item[3]), Number(item[4])]);
      }
    }
    const subs = node.sq || node.subQuestions || [];
    for (const sq of subs) walk(sq);
  };
  const qs = Array.isArray(pageObj?.qs) ? pageObj.qs : Array.isArray(pageObj?.questions) ? pageObj.questions : [];
  for (const q of qs) walk(q);

  const dump = JSON.stringify(pageObj || {});
  const leakedTeacherCodes = /\b(B1|M1|A1)\b/.test(dump);
  const nonIntegerCount = coords.flat().filter(n => !Number.isInteger(n)).length;
  const avgW = coords.length ? coords.reduce((a, c) => a + c[2], 0) / coords.length : 0;
  const avgH = coords.length ? coords.reduce((a, c) => a + c[3], 0) / coords.length : 0;
  const swappedLikely = coords.length > 0 && avgH > avgW * 1.5;

  return {
    page: idx + 1,
    lineCount: coords.length,
    leakedTeacherCodes,
    nonIntegerCoordCount: nonIntegerCount,
    swappedLikely,
  };
}

async function main() {
  resetEvalSpend();
  const ai = new GoogleGenAI({});

  const mDir = path.join(BACKEND_ROOT, 'tests/fixtures/golden/teacher-maths-9MA01');
  const q1Light = await ImageUtils.createLightweightCopy(await cropLeftHalfDataUrl(path.join(mDir, 'IMG_7648_page_2.jpeg')), 1200);
  const q2Light = await ImageUtils.createLightweightCopy(await cropLeftHalfDataUrl(path.join(mDir, 'IMG_7649_page_3.jpeg')), 1200);
  const q3Light = await ImageUtils.createLightweightCopy(await cropLeftHalfDataUrl(path.join(mDir, 'IMG_7650_page_4.jpeg')), 1200);

  const clsSystemPrompt =
    getPrompt('classification.heavy.system') +
    `\n\n**INTEGER COORDINATES**: Output ALL [x, y, w, h] coordinates in "w" and "dp" as integers (0-100, no decimals).\n**TEACHER-INK EXCLUSION (CRITICAL)**: Completely IGNORE any red/green/pink teacher marking annotations, tick codes (B1, M1, A1), circled totals, or teacher corrections. Transcribe ONLY the student's own pencil/black/blue handwriting.`;
  const clsUserPrompt = `Classify all 3 A-Level Pure Maths pages together and extract ALL question text and student work (ignoring red teacher marks like B1, M1, A1).\n\n--- Page 1 (Q1a, Q1b) ---\n--- Page 2 (Q2a, Q2bi, Q2bii) ---\n--- Page 3 (Q3a, Q3b) ---`;

  assertWithinEvalBudget(0.025);
  const t0 = Date.now();
  const res = await ai.models.generateContent({
    model: MODEL_ID,
    contents: [
      toMediumImagePart(q1Light),
      toMediumImagePart(q2Light),
      toMediumImagePart(q3Light),
      { text: clsUserPrompt },
    ],
    config: {
      systemInstruction: clsSystemPrompt,
      maxOutputTokens: 16384,
      temperature: 0,
      topP: 1,
      topK: 1,
      seed: 42,
      responseMimeType: 'application/json',
      thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
      safetySettings: SAFETY_SETTINGS,
    },
  });
  const latencyMs = Date.now() - t0;

  const usage: any = res.usageMetadata || {};
  const inputTokens = Number(usage.promptTokenCount || 0);
  const cachedTokens = Number(usage.cachedContentTokenCount || 0);
  const thoughtTokens = Number(usage.thoughtsTokenCount || 0);
  const outputTokens = Number(usage.candidatesTokenCount || 0) + thoughtTokens;
  const uncachedIn = Math.max(0, inputTokens - cachedTokens);
  const costUsd =
    (uncachedIn / 1_000_000) * INPUT_PRICE_PER_1M +
    (cachedTokens / 1_000_000) * CACHED_INPUT_PRICE_PER_1M +
    (outputTokens / 1_000_000) * OUTPUT_PRICE_PER_1M;
  recordEvalSpend(costUsd, '9ma01_cls_medium_int', MODEL_ID);

  const parsed = MarkingResultParser.repairJson(MarkingResultParser.extractJsonFromResponse(res.text || ''), false);
  const pages = Array.isArray(parsed?.pages) ? parsed.pages : [];
  const audits = [0, 1, 2].map(i => inspectPage(pages[i], i));

  const baselineCostUsd = 0.0226755;
  const passed =
    audits.length === 3 &&
    audits.every(a => !a.leakedTeacherCodes && !a.swappedLikely) &&
    audits[0].lineCount >= 5 &&
    audits[1].lineCount >= 9 &&
    audits[2].lineCount >= 8 &&
    costUsd < baselineCostUsd;

  const report = {
    createdAt: new Date().toISOString(),
    modelId: MODEL_ID,
    mediaResolution: 'MEDIUM',
    thinkingLevel: 'MINIMAL',
    integerCoordsRequested: true,
    baselineDefault: { inputTokens: 7767, outputTokens: 1470, costUsd: baselineCostUsd, lineCounts: [6, 11, 10] },
    measured: { inputTokens, cachedTokens, outputTokens, thoughtTokens, costUsd, latencyMs, finishReason: res.candidates?.[0]?.finishReason },
    audits,
    passed,
    savingsVsDefaultUsd: Number((baselineCostUsd - costUsd).toFixed(6)),
    savingsVsDefaultPct: Number((((baselineCostUsd - costUsd) / baselineCostUsd) * 100).toFixed(2)),
    totalLiveSpendUsd: Number(getEvalSpendUsd().toFixed(6)),
  };

  const outPath = path.join(BACKEND_ROOT, 'tests/evals/runs/2026-12-20_gemini-helium_9ma01_medium_res.json');
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));

  console.log(`🤖 [9MA01-MED-INT] in=${inputTokens.toLocaleString()}${cachedTokens ? ` (cached=${cachedTokens})` : ''} out=${outputTokens.toLocaleString()} (thoughts=${thoughtTokens}) | $${costUsd.toFixed(6)} vs default $${baselineCostUsd.toFixed(6)} (${report.savingsVsDefaultPct}%) | ${(latencyMs / 1000).toFixed(2)}s`);
  console.log(`🔎 [AUDITS] ${JSON.stringify(audits)}`);
  console.log(`✅ [GATE] passed=${passed} | saved -> ${outPath}`);
}

main().catch(err => {
  console.error('❌ [MED-RES-CHECK] Fatal error:', err?.message || err);
  process.exit(1);
});
