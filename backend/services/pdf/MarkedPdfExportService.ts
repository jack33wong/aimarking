import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import sharp from 'sharp';

/**
 * Detects whether a user's follow-up chat message is asking to download/export/receive
 * their marked paper as a PDF, while avoiding false positives on normal study questions
 * that merely mention the word "pdf".
 */
export function isPdfExportIntent(message: string): boolean {
  const text = String(message || '').trim().toLowerCase();
  if (!text || text.length > 180) return false;
  if (!/\bpdf\b/i.test(text)) return false;

  // Exclude actual study/marking questions that happen to mention "pdf"
  if (/\b(explain|why\s+did|how\s+(?:do|to)\s+solve|what\s+is\s+the\s+answer|question\s*\d+|q\d+)\b/i.test(text)) {
    return false;
  }

  return /\b(send|download|export|save|give|get|generate|create|make|convert|share|email|mail|turn|as\s+a?\s*pdf|in\s+pdf|pdf\s+(?:file|copy|version|report|download))\b/i.test(
    text
  );
}

/**
 * Collects ordered annotated page image sources (HTTPS URLs or base64 data URIs)
 * from a UnifiedSession, mirroring frontend `getSessionImages` priority.
 */
export function collectAnnotatedImageSourcesFromSession(session: any): string[] {
  const messages = Array.isArray(session?.messages) ? session.messages : [];
  const annotated: string[] = [];
  const fallback: string[] = [];
  const seen = new Set<string>();

  const pushIfValid = (raw: unknown, target: string[]) => {
    if (typeof raw !== 'string') return;
    const src = raw.trim();
    if (!src || seen.has(src)) return;
    const lower = src.toLowerCase();
    if (lower.split('?')[0].endsWith('.pdf') || lower.startsWith('data:application/pdf') || lower.startsWith('blob:')) {
      return;
    }
    if (!lower.startsWith('http://') && !lower.startsWith('https://') && !lower.startsWith('data:image/')) {
      return;
    }
    seen.add(src);
    target.push(src);
  };

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const isAnnotated = msg.type === 'marking_annotated' || msg.role === 'assistant';
    const target = isAnnotated ? annotated : fallback;

    if (Array.isArray(msg.imageDataArray) && msg.imageDataArray.length > 0) {
      for (const item of msg.imageDataArray) {
        if (typeof item === 'string') {
          pushIfValid(item, target);
        } else if (item && typeof item === 'object') {
          pushIfValid(item.imageData || item.url || item.imageLink, target);
        }
      }
    }
    pushIfValid(msg.imageLink, target);
    pushIfValid(msg.imageData, target);
  }

  return annotated.length > 0 ? annotated : fallback;
}

/**
 * Builds a clean, filesystem-safe PDF filename for a marked session.
 */
export function buildMarkedPaperFilename(session: any): string {
  const rawTitle = typeof session?.title === 'string' ? session.title.trim() : '';
  const isGenericTitle = !rawTitle || /^(new chat|untitled|marking|homework|session)$/i.test(rawTitle);

  if (!isGenericTitle) {
    const cleanTitle = rawTitle
      .replace(/[–—]/g, '-')
      .replace(/\s*·\s*/g, ' - ')
      .replace(/[/\\:*?"<>|]+/g, '-')
      .replace(/[^\x20-\x7E]+/g, '')
      .replace(/\s+/g, ' ')
      .replace(/-{2,}/g, '-')
      .replace(/^[\s.-]+|[\s.-]+$/g, '')
      .slice(0, 120)
      .trim();

    if (cleanTitle) {
      return `${cleanTitle}.pdf`;
    }
  }

  const parts: string[] = [];
  const paper = session?.detectedQuestion?.examPapers?.[0];
  const board = paper?.examBoard || paper?.board || session?.examMetadata?.board;
  const code = paper?.examCode || paper?.paperCode || paper?.code || session?.examMetadata?.paperCode;
  const scoreText = session?.totalScore || session?.overallScoreText;

  if (board) parts.push(String(board));
  if (code) parts.push(String(code));
  parts.push('Marked');
  if (scoreText && /^\d+\s*\/\s*\d+$/.test(String(scoreText).trim())) {
    parts.push(String(scoreText).trim().replace(/\s*\/\s*/, '_of_'));
  }

  const sanitized = parts
    .join('_')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');

  return `${sanitized || 'Marked_Paper'}.pdf`;
}

async function fetchImageAsJpegBuffer(source: string): Promise<Buffer> {
  let rawBuffer: Buffer;
  if (source.startsWith('data:image/')) {
    const commaIdx = source.indexOf(',');
    if (commaIdx === -1) throw new Error('Invalid base64 image data URI');
    rawBuffer = Buffer.from(source.slice(commaIdx + 1), 'base64');
  } else {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const resp = await fetch(source, { signal: controller.signal });
      if (!resp.ok) {
        throw new Error(`Failed to fetch annotated image (${resp.status})`);
      }
      const arr = await resp.arrayBuffer();
      rawBuffer = Buffer.from(arr);
    } finally {
      clearTimeout(timer);
    }
  }

  // Normalize any format (WebP, PNG with alpha, JPEG) into clean RGB JPEG for pdf-lib
  return sharp(rawBuffer)
    .flatten({ background: { r: 255, g: 255, b: 255 } })
    .jpeg({ quality: 88, mozjpeg: true })
    .toBuffer();
}

/**
 * Assembles an ordered list of annotated page images into a single multi-page PDF buffer.
 */
export async function generateMarkedPaperPdf(
  imageSources: string[],
  options?: { footerText?: string }
): Promise<Buffer> {
  if (!Array.isArray(imageSources) || imageSources.length === 0) {
    throw new Error('No annotated pages available to export.');
  }

  const CONCURRENCY = 4;
  const jpegBuffers: Array<Buffer | null> = new Array(imageSources.length).fill(null);
  let nextIdx = 0;

  const worker = async () => {
    while (nextIdx < imageSources.length) {
      const current = nextIdx++;
      try {
        jpegBuffers[current] = await fetchImageAsJpegBuffer(imageSources[current]);
      } catch (err) {
        console.warn(`⚠️ [PDF-EXPORT] Failed to load page ${current + 1}:`, err);
        jpegBuffers[current] = null;
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, imageSources.length) }, () => worker()));

  const validBuffers = jpegBuffers.filter((b): b is Buffer => Boolean(b));
  if (validBuffers.length === 0) {
    throw new Error('Could not load any annotated page images for PDF export.');
  }

  const pdfDoc = await PDFDocument.create();
  pdfDoc.setTitle('Marked Exam Paper');
  pdfDoc.setCreator('AI Marking');

  const footerText = options?.footerText ?? 'Marked with AI Marking';
  const font = footerText ? await pdfDoc.embedFont(StandardFonts.Helvetica) : null;
  const A4_WIDTH = 595.28;

  for (const jpegBuf of validBuffers) {
    const embedded = await pdfDoc.embedJpg(jpegBuf);
    const scale = A4_WIDTH / embedded.width;
    const pageHeight = Math.max(200, embedded.height * scale);
    const page = pdfDoc.addPage([A4_WIDTH, pageHeight]);

    page.drawImage(embedded, {
      x: 0,
      y: 0,
      width: A4_WIDTH,
      height: pageHeight
    });

    if (font && footerText) {
      const fontSize = 7.5;
      const textWidth = font.widthOfTextAtSize(footerText, fontSize);
      page.drawText(footerText, {
        x: (A4_WIDTH - textWidth) / 2,
        y: 6,
        size: fontSize,
        font,
        color: rgb(0.55, 0.55, 0.55)
      });
    }
  }

  const pdfBytes = await pdfDoc.save();
  return Buffer.from(pdfBytes);
}
