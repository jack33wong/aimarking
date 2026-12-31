import sharp from 'sharp';

/**
 * ImageUtils - Enhanced image processing for better AI classification
 */
export class ImageUtils {

  /**
   * Verifies that a raw buffer can actually be decoded as a supported raster image by sharp.
   * Returns format & dimensions if valid, or null if unsupported/corrupt.
   */
  static async probeImageBuffer(buffer: Buffer): Promise<{ format?: string; width?: number; height?: number } | null> {
    try {
      if (!buffer || buffer.length === 0) return null;
      const meta = await sharp(buffer).metadata();
      if (!meta || !meta.format || !meta.width || !meta.height) return null;
      return { format: meta.format, width: meta.width, height: meta.height };
    } catch {
      return null;
    }
  }

  /**
   * Normalizes the image orientation based on EXIF data and optimizes encoding.
   * (Implementation remains the same as previous successful turns)
   */
  static async normalizeOrientation(imageData: string): Promise<string> {
    try {
      const startTime = Date.now();
      let imageBuffer: Buffer;
      if (imageData.startsWith('data:')) {
        const base64Data = imageData.split(',')[1];
        if (!base64Data) throw new Error('Invalid data URL format');
        imageBuffer = Buffer.from(base64Data, 'base64');
      } else {
        imageBuffer = Buffer.from(imageData, 'base64');
      }

      const normalizedBuffer = await sharp(imageBuffer)
        .rotate()
        .jpeg({ quality: 95, progressive: true })
        .toBuffer();

      const normalizedBase64 = normalizedBuffer.toString('base64');
      const normalizedDataUrl = `data:image/jpeg;base64,${normalizedBase64}`;

      return normalizedDataUrl;

    } catch (error) {
      console.error('❌ [IMAGE UTILS] Error normalizing orientation, returning original:', error);
      return imageData;
    }
  }

  /**
   * Preprocess image quality using techniques optimized for handwriting recognition.
   * Aims to remove shadows and normalize background without making handwriting look like print.
   * Assumes input image orientation is already normalized.
   * @param imageData Base64 image data (Normalized orientation, Color JPEG)
   * @returns Preprocessed base64 image data (Color JPEG)
   */
  static async preProcess(imageData: string): Promise<string> {
    const res = await this.preProcessWithMetadata(imageData);
    return res.imageData;
  }

  /**
   * Preprocess image quality and return both:
   * - `imageData`: clean resized WebP for UI display/annotations and Vision Marking (no sharpen/normalize halos)
   * - `ocrImageData`: grayscale + normalized + sharpened WebP tuned for Mathpix OCR
   * Both share the exact same resized pixel dimensions so OCR coordinates align 1:1.
   */
  static async preProcessWithMetadata(
    imageData: string,
    options?: { skipOcrVariant?: boolean }
  ): Promise<{
    imageData: string;
    ocrImageData?: string;
    width?: number;
    height?: number;
    captureMetrics?: { width: number; height: number; meanLuminance: number; contrastStdDev: number };
  }> {
    try {
      let imageBuffer: Buffer;
      if (imageData.startsWith('data:')) {
        const base64Data = imageData.split(',')[1];
        if (!base64Data) throw new Error('Invalid data URL format');
        imageBuffer = Buffer.from(base64Data, 'base64');
      } else {
        imageBuffer = Buffer.from(imageData, 'base64');
      }

      const computeCaptureMetrics = async (buf: Buffer, width?: number, height?: number) => {
        if (!width || !height) return undefined;
        try {
          const stats = await sharp(buf).stats();
          const rgbChannels = (stats.channels || []).slice(0, 3);
          if (rgbChannels.length === 0) return undefined;
          const meanLuminance = Math.round(
            rgbChannels.reduce((s, c) => s + Number(c.mean || 0), 0) / rgbChannels.length
          );
          const contrastStdDev = Math.round(
            rgbChannels.reduce((s, c) => s + Number(c.stdev || 0), 0) / rgbChannels.length
          );
          return { width, height, meanLuminance, contrastStdDev };
        } catch {
          return undefined;
        }
      };

      // Fast single-pass display-only path for non-handwritten pages (saves ~60% CPU/RAM on blank/cover/meta pages)
      if (options?.skipOcrVariant) {
        const { data: displayBuffer, info } = await sharp(imageBuffer)
          .resize({ width: 2000, withoutEnlargement: true })
          .webp({ quality: 88 })
          .toBuffer({ resolveWithObject: true });

        const captureMetrics = await computeCaptureMetrics(displayBuffer, info.width, info.height);
        return {
          imageData: `data:image/webp;base64,${displayBuffer.toString('base64')}`,
          width: info.width,
          height: info.height,
          captureMetrics
        };
      }

      // Single resize pass so display and OCR images share identical pixel dimensions
      const { data: resizedBuffer, info } = await sharp(imageBuffer)
        .resize({ width: 2000, withoutEnlargement: true })
        .toBuffer({ resolveWithObject: true });

      const [displayBuffer, ocrBuffer, captureMetrics] = await Promise.all([
        sharp(resizedBuffer)
          .webp({ quality: 90 })
          .toBuffer(),
        sharp(resizedBuffer)
          .grayscale() // Drops file size by 66% (1 channel instead of 3 RGB channels)
          .normalize() // Forces background to pure white and text to pure black
          .sharpen() // Hardens the edges of faint decimal points for Mathpix
          .webp({ quality: 90 })
          .toBuffer(),
        computeCaptureMetrics(resizedBuffer, info.width, info.height)
      ]);

      return {
        imageData: `data:image/webp;base64,${displayBuffer.toString('base64')}`,
        ocrImageData: `data:image/webp;base64,${ocrBuffer.toString('base64')}`,
        width: info.width,
        height: info.height,
        captureMetrics
      };
    } catch (error) {
      console.error('❌ [IMAGE UTILS] Error enhancing image, returning original:', error);
      return { imageData };
    }
  }
  /**
   * Rotates an image by a specified angle.
   * @param imageData Base64 image data (Data URL or raw base64)
   * @param angle Angle in degrees (90, 180, 270)
   * @returns Rotated image buffer
   */
  static async rotateImage(imageData: string, angle: number): Promise<Buffer> {
    try {
      let imageBuffer: Buffer;
      if (imageData.startsWith('data:')) {
        const base64Data = imageData.split(',')[1];
        if (!base64Data) throw new Error('Invalid data URL format');
        imageBuffer = Buffer.from(base64Data, 'base64');
      } else {
        imageBuffer = Buffer.from(imageData, 'base64');
      }

      return await sharp(imageBuffer)
        .rotate(angle)
        .toBuffer();
    } catch (error) {
      console.error(`❌ [IMAGE UTILS] Error rotating image by ${angle} degrees:`, error);
      throw error;
    }
  }

  /**
   * Splits an image into a symmetric grid (1x2, 2x1, or 2x2) in reading order
   * (row-major: left-to-right, top-to-bottom), refining internal cut lines within
   * ±8% of the midpoint to land on the whitest gutter rather than slicing through text.
   */
  static async splitImageGrid(
    imageData: string,
    rows: 1 | 2,
    cols: 1 | 2
  ): Promise<Array<{ imageData: string; width: number; height: number }>> {
    try {
      const isDataUrl = imageData.startsWith('data:');
      const mimeType = isDataUrl ? imageData.split(';')[0].split(':')[1] || 'image/jpeg' : 'image/jpeg';
      let imageBuffer: Buffer;

      if (isDataUrl) {
        const base64Data = imageData.split(',')[1];
        if (!base64Data) throw new Error('Invalid data URL format');
        imageBuffer = Buffer.from(base64Data, 'base64');
      } else {
        imageBuffer = Buffer.from(imageData, 'base64');
      }

      const metadata = await sharp(imageBuffer).metadata();
      if (!metadata.width || !metadata.height) {
        throw new Error('Unable to extract dimensions for grid splitting.');
      }

      const origW = metadata.width;
      const origH = metadata.height;

      if (rows === 1 && cols === 1) {
        return [{ imageData, width: origW, height: origH }];
      }

      // Compute refined cut coordinates using a fast downscaled grayscale buffer
      let splitX = Math.floor(origW / 2);
      let splitY = Math.floor(origH / 2);

      try {
        const sampleW = Math.min(origW, 240);
        const sampleH = Math.max(1, Math.round((origH / origW) * sampleW));
        const { data: gray, info } = await sharp(imageBuffer)
          .resize({ width: sampleW, height: sampleH, fit: 'fill' })
          .grayscale()
          .raw()
          .toBuffer({ resolveWithObject: true });

        const sW = info.width;
        const sH = info.height;

        if (cols === 2 && sW >= 20) {
          const midX = Math.floor(sW / 2);
          const band = Math.max(2, Math.floor(sW * 0.08));
          let bestX = midX;
          let bestScore = -1;
          for (let x = Math.max(1, midX - band); x <= Math.min(sW - 2, midX + band); x++) {
            let sum = 0;
            for (let y = 0; y < sH; y++) {
              sum += gray[y * sW + x];
            }
            const mean = sum / sH;
            // Tiny center bias (0.05 brightness units per pixel away) so uniform white picks exact midpoint
            const score = mean - Math.abs(x - midX) * 0.05;
            if (score > bestScore) {
              bestScore = score;
              bestX = x;
            }
          }
          splitX = Math.max(1, Math.min(origW - 1, Math.round((bestX / sW) * origW)));
        }

        if (rows === 2 && sH >= 20) {
          const midY = Math.floor(sH / 2);
          const band = Math.max(2, Math.floor(sH * 0.08));
          let bestY = midY;
          let bestScore = -1;
          for (let y = Math.max(1, midY - band); y <= Math.min(sH - 2, midY + band); y++) {
            let sum = 0;
            const rowOffset = y * sW;
            for (let x = 0; x < sW; x++) {
              sum += gray[rowOffset + x];
            }
            const mean = sum / sW;
            const score = mean - Math.abs(y - midY) * 0.05;
            if (score > bestScore) {
              bestScore = score;
              bestY = y;
            }
          }
          splitY = Math.max(1, Math.min(origH - 1, Math.round((bestY / sH) * origH)));
        }
      } catch {
        // Fallback safely to exact geometric midpoint
      }

      const xRanges: Array<{ left: number; width: number }> =
        cols === 2
          ? [
              { left: 0, width: splitX },
              { left: splitX, width: origW - splitX }
            ]
          : [{ left: 0, width: origW }];

      const yRanges: Array<{ top: number; height: number }> =
        rows === 2
          ? [
              { top: 0, height: splitY },
              { top: splitY, height: origH - splitY }
            ]
          : [{ top: 0, height: origH }];

      const tiles: Array<{ imageData: string; width: number; height: number }> = [];
      for (const yr of yRanges) {
        for (const xr of xRanges) {
          const tileBuf = await sharp(imageBuffer)
            .extract({ left: xr.left, top: yr.top, width: xr.width, height: yr.height })
            .toBuffer();
          tiles.push({
            imageData: `data:${mimeType};base64,${tileBuf.toString('base64')}`,
            width: xr.width,
            height: yr.height
          });
        }
      }

      return tiles;
    } catch (error) {
      console.error(`❌ [IMAGE UTILS] Error splitting image grid (${rows}x${cols}):`, error);
      throw error;
    }
  }

  /**
   * Fast grayscale check for OneNote-style infinite-canvas exports where real exam content
   * sits in one horizontal half (~45%) while the opposite half is overwhelmingly empty white.
   */
  static async detectAsymmetricCanvasWhitespace(imageData: string): Promise<{
    isAsymmetricCanvas: boolean;
    leftInkRatio: number;
    rightInkRatio: number;
  }> {
    try {
      const isDataUrl = imageData.startsWith('data:');
      const base64Data = isDataUrl ? imageData.split(',')[1] : imageData;
      if (!base64Data) {
        return { isAsymmetricCanvas: false, leftInkRatio: 0, rightInkRatio: 0 };
      }
      const imageBuffer = Buffer.from(base64Data, 'base64');
      const { data: gray, info } = await sharp(imageBuffer)
        .resize({ width: 200, withoutEnlargement: true })
        .grayscale()
        .raw()
        .toBuffer({ resolveWithObject: true });

      const w = info.width;
      const h = info.height;
      if (w < 20 || h < 20) {
        return { isAsymmetricCanvas: false, leftInkRatio: 0, rightInkRatio: 0 };
      }

      const leftEnd = Math.floor(w * 0.45);
      const rightStart = Math.floor(w * 0.55);
      let leftInk = 0;
      let leftTotal = 0;
      let rightInk = 0;
      let rightTotal = 0;

      for (let y = 0; y < h; y++) {
        const row = y * w;
        for (let x = 0; x < leftEnd; x++) {
          leftTotal++;
          if (gray[row + x] < 235) leftInk++;
        }
        for (let x = rightStart; x < w; x++) {
          rightTotal++;
          if (gray[row + x] < 235) rightInk++;
        }
      }

      const leftInkRatio = leftTotal > 0 ? leftInk / leftTotal : 0;
      const rightInkRatio = rightTotal > 0 ? rightInk / rightTotal : 0;

      // One side has substantial printed/handwritten exam content (>= 2.5% dark pixels)
      // while the opposite 45% of the sheet is almost completely blank (<= 0.5% dark pixels, i.e. >= 99.5% white,
      // or <= 1.2% with >= 6x contrast ratio to allow minor stray rough scribbles in OneNote whitespace).
      const leftHeavyRightBlank =
        leftInkRatio >= 0.025 && rightInkRatio <= 0.012 && leftInkRatio / Math.max(rightInkRatio, 0.0001) >= 6;
      const rightHeavyLeftBlank =
        rightInkRatio >= 0.025 && leftInkRatio <= 0.012 && rightInkRatio / Math.max(leftInkRatio, 0.0001) >= 6;

      return {
        isAsymmetricCanvas: leftHeavyRightBlank || rightHeavyLeftBlank,
        leftInkRatio,
        rightInkRatio
      };
    } catch {
      return { isAsymmetricCanvas: false, leftInkRatio: 0, rightInkRatio: 0 };
    }
  }

  /**
   * Fast grayscale check to detect completely blank split tiles (e.g. the empty half of a
   * single-sided sheet scanned on a 2-up flatbed). Ignores a 4% outer border to avoid
   * false ink counts from scanner edge shadows.
   */
  static async isImageBlank(
    imageData: string,
    maxInkRatio: number = 0.0015
  ): Promise<{ isBlank: boolean; inkRatio: number }> {
    try {
      const isDataUrl = imageData.startsWith('data:');
      const base64Data = isDataUrl ? imageData.split(',')[1] : imageData;
      if (!base64Data) {
        return { isBlank: false, inkRatio: 1 };
      }
      const imageBuffer = Buffer.from(base64Data, 'base64');
      const { data: gray, info } = await sharp(imageBuffer)
        .resize({ width: 200, withoutEnlargement: true })
        .grayscale()
        .raw()
        .toBuffer({ resolveWithObject: true });

      const w = info.width;
      const h = info.height;
      if (w < 20 || h < 20) {
        return { isBlank: false, inkRatio: 1 };
      }

      const marginX = Math.floor(w * 0.04);
      const marginY = Math.floor(h * 0.04);
      let inkPixels = 0;
      let totalPixels = 0;

      for (let y = marginY; y < h - marginY; y++) {
        const row = y * w;
        for (let x = marginX; x < w - marginX; x++) {
          totalPixels++;
          if (gray[row + x] < 225) inkPixels++;
        }
      }

      const inkRatio = totalPixels > 0 ? inkPixels / totalPixels : 0;
      return { isBlank: inkRatio <= maxInkRatio, inkRatio };
    } catch {
      return { isBlank: false, inkRatio: 1 };
    }
  }

  /**
   * Splits a wide image down the middle vertically into two separate images (Left and Right).
   * @param imageData Base64 image data (Data URL or raw base64)
   * @returns Array of two Base64 Data URLs [LeftHalf, RightHalf]
   */
  static async splitImageVertically(imageData: string): Promise<string[]> {
    const tiles = await this.splitImageGrid(imageData, 1, 2);
    return tiles.map(t => t.imageData);
  }

  /**
   * Creates a lightweight down-sampled copy of the image for fast AI classification.
   * Maintains aspect ratio while restricting maximum width to save token bandwidth.
   * @param imageData Base64 image data
   * @param maxWidth Maximum width in pixels (default: 800)
   * @returns Down-sampled base64 image data
   */
  static async createLightweightCopy(imageData: string, maxWidth: number = 800): Promise<string> {
    try {
      let imageBuffer: Buffer;
      let mimeType = 'image/jpeg';

      if (imageData.startsWith('data:')) {
        const matches = imageData.match(/^data:(image\/\w+);base64,/);
        if (matches) mimeType = matches[1];
        const base64Data = imageData.split(',')[1];
        if (!base64Data) throw new Error('Invalid data URL format');
        imageBuffer = Buffer.from(base64Data, 'base64');
      } else {
        imageBuffer = Buffer.from(imageData, 'base64');
      }

      // Tier 2 (Low-Res): Extremely lightweight copy for Gemini
      const resizedBuffer = await sharp(imageBuffer)
        .resize({ width: maxWidth, withoutEnlargement: true })
        .webp({ quality: 70 }) // Extremely lightweight
        .toBuffer();
        
      return `data:image/webp;base64,${resizedBuffer.toString('base64')}`;
    } catch (error) {
      console.error(`❌ [IMAGE UTILS] Error creating lightweight copy, falling back to original:`, error);
      return imageData;
    }
  }

  /**
   * Crops a crisp, generously padded close-up band around a question's OCR blocks
   * so small printed diagram arrows/labels occupy 2-3x more pixels during visual-MCQ grading.
   * Returns null if bounds are missing, too small, or already cover >= 75% of the page.
   */
  static async cropQuestionBand(
    imageData: string,
    mathBlocks: any[],
    pageDimensions?: { width?: number; height?: number }
  ): Promise<string | null> {
    try {
      if (!imageData || !Array.isArray(mathBlocks) || mathBlocks.length === 0) return null;
      const base64Data = imageData.includes('base64,') ? imageData.split('base64,')[1] : imageData;
      if (!base64Data) return null;
      const imageBuffer = Buffer.from(base64Data, 'base64');
      const meta = await sharp(imageBuffer).metadata();
      const imgW = meta.width || pageDimensions?.width || 0;
      const imgH = meta.height || pageDimensions?.height || 0;
      if (imgW < 200 || imgH < 200) return null;

      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let validCount = 0;

      for (const blk of mathBlocks) {
        if (!blk || typeof blk !== 'object') continue;
        let x: number | undefined;
        let y: number | undefined;
        let w: number | undefined;
        let h: number | undefined;
        if (Array.isArray(blk.bbox) && blk.bbox.length === 4) {
          [x, y, w, h] = blk.bbox.map(Number);
        } else if (Array.isArray(blk.coordinates) && blk.coordinates.length === 4) {
          [x, y, w, h] = blk.coordinates.map(Number);
        } else if (blk.boundingBox && typeof blk.boundingBox === 'object') {
          x = Number(blk.boundingBox.x ?? blk.boundingBox.left);
          y = Number(blk.boundingBox.y ?? blk.boundingBox.top);
          w = Number(blk.boundingBox.width ?? blk.boundingBox.w ?? 0);
          h = Number(blk.boundingBox.height ?? blk.boundingBox.h ?? 0);
        } else if (typeof blk.x === 'number' && typeof blk.y === 'number') {
          x = Number(blk.x);
          y = Number(blk.y);
          w = Number(blk.width ?? blk.w ?? 0);
          h = Number(blk.height ?? blk.h ?? 0);
        }
        if (![x, y, w, h].every(v => typeof v === 'number' && Number.isFinite(v))) continue;
        if ((w as number) < 0 || (h as number) < 0) continue;

        // Detect normalized 0-100 percentage coordinates vs pixel coordinates
        const isPercent =
          (blk.bboxUnit === 'percentage') ||
          ((x as number) <= 100 && (y as number) <= 100 && (x as number) + (w as number) <= 100.5 && (y as number) + (h as number) <= 100.5 && imgW > 200);
        const pxX = isPercent ? ((x as number) / 100) * imgW : (x as number);
        const pxY = isPercent ? ((y as number) / 100) * imgH : (y as number);
        const pxW = isPercent ? ((w as number) / 100) * imgW : (w as number);
        const pxH = isPercent ? ((h as number) / 100) * imgH : (h as number);

        minX = Math.min(minX, pxX);
        minY = Math.min(minY, pxY);
        maxX = Math.max(maxX, pxX + pxW);
        maxY = Math.max(maxY, pxY + pxH);
        validCount++;
      }

      if (validCount === 0 || !Number.isFinite(minX) || !Number.isFinite(minY)) return null;

      const padTop = Math.max(Math.round(imgH * 0.08), 120);
      const padBottom = Math.max(Math.round(imgH * 0.08), 220);
      const rawWidth = maxX - minX;
      const useFullWidth = rawWidth < imgW * 0.6;
      const left = useFullWidth ? Math.max(0, Math.round(imgW * 0.04)) : Math.max(0, Math.round(minX - imgW * 0.1));
      const right = useFullWidth ? Math.min(imgW, Math.round(imgW * 0.96)) : Math.min(imgW, Math.round(maxX + imgW * 0.2));
      const top = Math.max(0, Math.round(minY - padTop));
      const bottom = Math.min(imgH, Math.round(maxY + padBottom));

      const cropW = right - left;
      const cropH = bottom - top;
      if (cropW < 180 || cropH < 180) return null;
      if (cropW * cropH >= imgW * imgH * 0.75) return null;

      let pipeline = sharp(imageBuffer).extract({ left, top, width: cropW, height: cropH });
      const targetWidth = Math.min(1800, Math.max(cropW, 1200));
      if (targetWidth !== cropW) {
        pipeline = pipeline.resize({ width: targetWidth });
      }
      const outBuf = await pipeline.webp({ quality: 92 }).toBuffer();
      return `data:image/webp;base64,${outBuf.toString('base64')}`;
    } catch {
      return null;
    }
  }
}