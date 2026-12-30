import crypto from 'node:crypto';

export type CassetteServiceName =
  | 'ModelProvider.callGeminiChat'
  | 'ModelProvider.callGeminiText'
  | 'ModelProvider.callOpenAIChat'
  | 'ModelProvider.callOpenAIText'
  | 'ModelProvider.callOpenAIChatWithMultipleImages'
  | 'GoogleVisionService.detectText'
  | 'GoogleVisionService.performRobustRecognition'
  | 'MathpixService.processImage'
  | 'GradeBoundaryService.findMatchingGradeBoundary'
  | 'QuestionDetectionService.detectQuestion'
  | 'QuestionDetectionService.findCorrespondingMarkingScheme'
  | 'DigitalPaperStructureService.resolveDigitalPaperStructure';

export interface CassetteEntry {
  seq: number;
  service: CassetteServiceName;
  exactKey: string;
  structuralKey: string;
  phase?: string;
  model?: string;
  forceJson?: boolean;
  imageCount?: number;
  imageHashes?: string[];
  bufferLength?: number;
  promptPreview?: string;
  recordedAt: string;
  response: any;
}

export interface CassettePreInspectCache {
  pdfRolesBySha256?: Record<string, any>;
  fileGeosBySha256?: Record<string, any[]>;
  consumedGeometry?: {
    reusedByFileAndPage: Record<string, any>;
    reusedByFileSha256AndPage?: Record<string, any>;
    reusedPageCount: number;
    matchedPaper?: any;
    catalogedScheme?: any;
    extractedMeta?: any;
  };
}

export interface GoldenCassetteFile {
  version: 1;
  goldenId: string;
  createdAt: string;
  updatedAt: string;
  recordedCostUsd: number;
  callCount: number;
  serviceCounts: Record<string, number>;
  entries: CassetteEntry[];
  firestoreCacheHits?: Record<string, any>;
  preInspectCache?: CassettePreInspectCache;
}

export function sha256Hex(input: string | Buffer, len = 24): string {
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, len);
}

export function normalizeImageFingerprint(img: string): string {
  const clean = img.includes('base64,') ? img.slice(img.indexOf('base64,') + 7) : img;
  return sha256Hex(clean, 14);
}

export function normalizeVolatileText(text: string): string {
  return String(text || '')
    .replace(/\bsub-\d+-[a-z0-9]+\b/gi, 'sub-NORMALIZED')
    .replace(/\bpi-\d+-[a-z0-9]+\b/gi, 'pi-NORMALIZED')
    .replace(/\blive-golden-[^\s"',]+/gi, 'live-golden-NORMALIZED')
    .replace(/\bgolden-cassette-[^\s"',]+/gi, 'golden-cassette-NORMALIZED')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, 'ISO-TIMESTAMP');
}

export function extractQuestionOrPageAnchor(text: string): string {
  const clean = normalizeVolatileText(text);
  const qMatches = Array.from(
    clean.matchAll(/(?:question|qn|Q)\s*#?\s*(\d+[a-z]?)/gi)
  )
    .slice(0, 6)
    .map((m) => m[1].toLowerCase());
  const pMatches = Array.from(clean.matchAll(/\bpage\s*(\d+)\b/gi))
    .slice(0, 4)
    .map((m) => `p${m[1]}`);
  const headerSlice = clean.trim().slice(0, 80).replace(/\s+/g, ' ');
  return `${qMatches.join(',')}|${pMatches.join(',')}|${sha256Hex(headerSlice, 10)}`;
}

export function buildLlmKeys(params: {
  service: CassetteServiceName;
  phase?: string;
  model?: string;
  forceJson?: boolean;
  userPrompt: string;
  imageHashes: string[];
}): { exactKey: string; structuralKey: string } {
  const normalizedPrompt = normalizeVolatileText(params.userPrompt);
  const phase = String(params.phase || 'other');
  const model = String(params.model || 'auto');
  const forceJson = Boolean(params.forceJson);
  const exactKey = sha256Hex(
    JSON.stringify({
      service: params.service,
      phase,
      model,
      forceJson,
      prompt: normalizedPrompt,
      imageHashes: params.imageHashes,
    }),
    24
  );
  const structuralKey = [
    params.service,
    phase,
    model,
    String(forceJson),
    params.imageHashes.join(','),
    extractQuestionOrPageAnchor(normalizedPrompt),
  ].join('|');
  return { exactKey, structuralKey };
}

export function buildBinaryKeys(params: {
  service: CassetteServiceName;
  imageBuffer: Buffer;
  optionsTag: string;
}): { exactKey: string; structuralKey: string } {
  const bufHash = sha256Hex(params.imageBuffer, 16);
  const exactKey = `${bufHash}:${params.optionsTag}`;
  const structuralKey = `${params.service}|${params.optionsTag}|${params.imageBuffer.length}`;
  return { exactKey, structuralKey };
}

export function buildDbKeys(
  service: CassetteServiceName,
  args: any[]
): { exactKey: string; structuralKey: string } {
  const serialized = normalizeVolatileText(JSON.stringify(args ?? []));
  const exactKey = sha256Hex(`${service}|${serialized}`, 24);
  const structuralKey = `${service}|${sha256Hex(serialized.slice(0, 200), 16)}`;
  return { exactKey, structuralKey };
}

export function toJsonSafe(value: any): any {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value));
}
