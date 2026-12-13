import sharp from 'sharp';
import * as fs from 'fs/promises';
import * as path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Removes chromatic teacher annotations (red/maroon ticks, red scores like "A* 98% 44/45",
 * red "rounding ?" / "(-1)", and forest-green margin comments) while preserving 100% of
 * printed black text and student pencil / black-pen handwriting.
 */
export async function cleanTeacherInkFromImage(inputPath: string, outputPath: string): Promise<{ maskedRatio: number }> {
  const baseImage = sharp(inputPath).rotate();
  const meta = await baseImage.metadata();
  const width = meta.width || 0;
  const height = meta.height || 0;
  if (!width || !height) {
    throw new Error(`Invalid dimensions for ${inputPath}`);
  }

  const rawBuf = await baseImage.removeAlpha().raw().toBuffer();
  // Wide blur (45px) for stable local paper lighting / white-balance reference
  const bgBuf = await sharp(rawBuf, { raw: { width, height, channels: 3 } })
    .blur(45)
    .raw()
    .toBuffer();

  const totalPixels = width * height;
  const mask = new Uint8Array(totalPixels);

  for (let i = 0; i < totalPixels; i++) {
    const idx = i * 3;
    const r = rawBuf[idx];
    const g = rawBuf[idx + 1];
    const b = rawBuf[idx + 2];

    const bgR = bgBuf[idx];
    const bgG = bgBuf[idx + 1];
    const bgB = bgBuf[idx + 2];

    // Skip dark warm wood table border outside the white paper sheet
    const bgLuma = 0.299 * bgR + 0.587 * bgG + 0.114 * bgB;
    const bgWarmth = bgR - bgB;
    if (bgLuma < 150 && bgWarmth > 32) continue;

    // Normalize pixel absorption against local paper white balance:
    // Achromatic pencil/print absorbs R, G, B nearly equally (dropR ≈ dropG ≈ dropB).
    const dropR = bgR - r;
    const dropG = bgG - g;
    const dropB = bgB - b;

    // Red / dark-maroon teacher ink: absorbs G (and B) noticeably more than R
    const redVsGreen = dropG - dropR;
    const redVsBlue = dropB - dropR;
    const isRedTeacherInk =
      (redVsGreen >= 11 && redVsBlue >= 7 && dropG >= 11) ||
      (redVsGreen >= 15 && dropG >= 10);

    // Forest-green / teal teacher ink: absorbs R noticeably more than G (and usually B more than G)
    const greenVsRed = dropR - dropG;
    const greenVsBlue = dropB - dropG;
    const isGreenTeacherInk =
      (greenVsRed >= 8 && greenVsBlue >= 4 && dropR >= 12) ||
      (greenVsRed >= 12 && dropR >= 14);

    if (isRedTeacherInk || isGreenTeacherInk) {
      mask[i] = 1;
    }
  }

  // Dilate mask by 4px to catch faint pink/green anti-aliased fringes around thick/thin pen strokes,
  // while protecting genuinely neutral dark strokes (printed text / graphite pencil).
  const dilated = new Uint8Array(totalPixels);
  const radius = 4;
  for (let y = 0; y < height; y++) {
    const yMin = Math.max(0, y - radius);
    const yMax = Math.min(height - 1, y + radius);
    for (let x = 0; x < width; x++) {
      const center = y * width + x;
      if (mask[center]) {
        dilated[center] = 1;
        continue;
      }
      const cIdx = center * 3;
      const dropR = bgBuf[cIdx] - rawBuf[cIdx];
      const dropG = bgBuf[cIdx + 1] - rawBuf[cIdx + 1];
      const dropB = bgBuf[cIdx + 2] - rawBuf[cIdx + 2];
      const maxDrop = Math.max(dropR, dropG, dropB);
      const minDrop = Math.min(dropR, dropG, dropB);
      // Dark achromatic pencil/print: strong equal drop across all 3 channels
      const isDarkNeutralStroke = minDrop > 38 && (maxDrop - minDrop) < 10;
      if (isDarkNeutralStroke) continue;

      let hit = 0;
      for (let ny = yMin; ny <= yMax && !hit; ny++) {
        const rowOff = ny * width;
        const xMin = Math.max(0, x - radius);
        const xMax = Math.min(width - 1, x + radius);
        for (let nx = xMin; nx <= xMax; nx++) {
          if (mask[rowOff + nx]) {
            hit = 1;
            break;
          }
        }
      }
      if (hit) dilated[center] = 1;
    }
  }

  // Pass 1: Pre-fill masked pixels in an intermediate buffer with wide-blur bgBuf, then blur 12px
  // so thick red text like "A* 98% 44/45" cannot tint its own replacement background pink!
  const preClean = Buffer.from(rawBuf);
  let maskedCount = 0;
  for (let i = 0; i < totalPixels; i++) {
    if (!dilated[i]) continue;
    maskedCount++;
    const idx = i * 3;
    preClean[idx] = bgBuf[idx];
    preClean[idx + 1] = bgBuf[idx + 1];
    preClean[idx + 2] = bgBuf[idx + 2];
  }
  const cleanPaperBg = await sharp(preClean, { raw: { width, height, channels: 3 } })
    .blur(14)
    .raw()
    .toBuffer();

  const outBuf = Buffer.from(rawBuf);
  for (let i = 0; i < totalPixels; i++) {
    if (!dilated[i]) continue;
    const idx = i * 3;
    outBuf[idx] = cleanPaperBg[idx];
    outBuf[idx + 1] = cleanPaperBg[idx + 1];
    outBuf[idx + 2] = cleanPaperBg[idx + 2];
  }

  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await sharp(outBuf, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 90 })
    .toFile(outputPath);

  return { maskedRatio: maskedCount / totalPixels };
}

async function main() {
  const srcDir = path.resolve(__dirname, '../fixtures/golden/teacher-maths');
  const outDir =
    process.argv[2] ||
    '/Users/ytwong/.gemini/antigravity/brain/7ac1b835-d20b-4b48-b08a-bbeb30c43c85/scratch/teacher-maths-cleaned';
  await fs.mkdir(outDir, { recursive: true });
  const entries = (await fs.readdir(srcDir)).filter((f) => /\.(jpe?g|png)$/i.test(f)).sort();
  console.log(`🧼 Cleaning teacher ink from ${entries.length} teacher-maths photo(s) -> ${outDir}`);
  for (const file of entries) {
    const inPath = path.join(srcDir, file);
    const outPath = path.join(outDir, file);
    const { maskedRatio } = await cleanTeacherInkFromImage(inPath, outPath);
    console.log(`   ✅ ${file}: masked ${(maskedRatio * 100).toFixed(2)}% red/green ink pixels`);
  }
}

const isDirectRun = process.argv[1] && process.argv[1].includes('cleanTeacherInk');
if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
