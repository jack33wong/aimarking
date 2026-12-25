import crypto from 'crypto';
import PdfProcessingService from '../../pdf/PdfProcessingService.js';
import { buildIntakePdfArtifact, type IntakePdfArtifact, type PipelineExecutionContext } from './PipelineTypes.js';

export type ExplicitUserFileRole = 'student_work' | 'mark_scheme' | 'question_paper';

export interface DocumentArtifact {
  readonly docId: string;
  readonly originalIndex: number;
  readonly file: Express.Multer.File;
  readonly originalName: string;
  readonly mimeType: string;
  readonly size: number;
  readonly sha256: string;
  readonly explicitUserRole?: ExplicitUserFileRole;
  readonly pdfArtifact?: IntakePdfArtifact;
}

export interface ImmutableDocumentSet {
  readonly artifacts: DocumentArtifact[];
  readonly byDocId: ReadonlyMap<string, DocumentArtifact>;
  readonly byFile: WeakMap<Express.Multer.File, DocumentArtifact>;
  readonly intakePdfArtifacts: Map<number, IntakePdfArtifact>;
}

export function computeFileSha256(file: Express.Multer.File): string {
  if (file?.buffer && file.buffer.length > 0) {
    return crypto.createHash('sha256').update(file.buffer).digest('hex');
  }
  return `size_${file?.size || 0}_${(file?.originalname || '').trim().toLowerCase()}`;
}

export function isPdfMagicBuffer(buf?: Buffer | null): boolean {
  if (!buf || buf.length < 4) return false;
  const idx = buf.indexOf('%PDF-');
  return idx >= 0 && idx < 2048;
}

export function repairMimeFromMagicBytes(file: Express.Multer.File): void {
  if (!file?.buffer || file.buffer.length < 4) return;
  const buf = file.buffer;
  const isRealPdf = isPdfMagicBuffer(buf);
  const isJpeg = buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF;
  const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47;
  const isWebp = buf.length >= 12 && buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP';

  if (isRealPdf && file.mimetype !== 'application/pdf') {
    console.log(`🧼 [MIME-REPAIR] Corrected "${file.originalname}" to application/pdf based on %PDF- header.`);
    file.mimetype = 'application/pdf';
  } else if (file.mimetype === 'application/pdf' && !isRealPdf) {
    if (isJpeg) {
      console.warn(`🧼 [MIME-REPAIR] File "${file.originalname}" declared as PDF but buffer is JPEG. Correcting to image/jpeg.`);
      file.mimetype = 'image/jpeg';
    } else if (isPng) {
      console.warn(`🧼 [MIME-REPAIR] File "${file.originalname}" declared as PDF but buffer is PNG. Correcting to image/png.`);
      file.mimetype = 'image/png';
    } else if (isWebp) {
      console.warn(`🧼 [MIME-REPAIR] File "${file.originalname}" declared as PDF but buffer is WebP. Correcting to image/webp.`);
      file.mimetype = 'image/webp';
    }
  }
}

/**
 * Stage 1: Document Ingestion & Immutable Artifact Store.
 *
 * - Pre-binds explicit user `fileRoles` directly onto each file BEFORE deduplication can shift indices.
 * - Deduplicates identical `(originalname, sha256)` files.
 * - Repairs declared MIME types using binary magic bytes.
 * - Extracts born-digital PDF text once per unique PDF (reusing cached `_intakePdfArtifact` in fan-out runs).
 * - Indexes every file by stable `docId` (`sha256`) and WeakMap `byFile`, never relying solely on array index.
 */
export async function ingestUploadedDocuments(
  files: Express.Multer.File[],
  fileRoles?: Record<string, ExplicitUserFileRole>
): Promise<ImmutableDocumentSet> {
  // 1. Pre-bind explicit user fileRoles BEFORE dedup or session-merge can shift array indices.
  if (fileRoles && Object.keys(fileRoles).length > 0) {
    files.forEach((file, origIdx) => {
      if (!file) return;
      const byIndex = fileRoles[String(origIdx)];
      const lowerName = (file.originalname || '').trim().toLowerCase();
      const byName = lowerName ? fileRoles[lowerName] : undefined;
      const boundRole = byIndex || byName;
      if (boundRole) {
        (file as any)._explicitUserRole = boundRole;
      }
    });
  }

  // 2. Deduplicate identical originalname + binary content in-place.
  if (files.length > 1) {
    const seenFileSignatures = new Set<string>();
    const dedupedFiles: Express.Multer.File[] = [];
    for (const file of files) {
      const cleanName = (file?.originalname || '').trim().toLowerCase();
      const contentHash = computeFileSha256(file);
      const sig = `${cleanName}::${contentHash}`;
      if (seenFileSignatures.has(sig)) {
        console.log(`🧹 [DEDUP-FILES] Dropping duplicate uploaded file "${file?.originalname}" (${file?.size || 0} bytes).`);
        continue;
      }
      seenFileSignatures.add(sig);
      dedupedFiles.push(file);
    }
    if (dedupedFiles.length > 0 && dedupedFiles.length < files.length) {
      files.length = 0;
      files.push(...dedupedFiles);
    }
  }

  // 3. Repair MIME types from binary magic bytes.
  files.forEach(repairMimeFromMagicBytes);

  // 4. One-time digital PDF text extraction (reuses cached `_intakePdfArtifact` when already extracted).
  const intakePdfArtifacts = new Map<number, IntakePdfArtifact>();
  const artifacts: DocumentArtifact[] = [];
  const byDocId = new Map<string, DocumentArtifact>();
  const byFile = new WeakMap<Express.Multer.File, DocumentArtifact>();

  const pdfTargets = files
    .map((file, idx) => ({ file, idx }))
    .filter(({ file }) => file?.mimetype === 'application/pdf' && file.buffer && file.buffer.length >= 8);

  const extractedByIndex = new Map<number, IntakePdfArtifact>();
  if (pdfTargets.length > 0) {
    await Promise.all(
      pdfTargets.map(async ({ file, idx }) => {
        const cached: IntakePdfArtifact | undefined = (file as any)._intakePdfArtifact;
        if (cached && cached.sha256) {
          const reindexed = cached.fileIndex === idx ? cached : { ...cached, fileIndex: idx };
          extractedByIndex.set(idx, reindexed);
          intakePdfArtifacts.set(idx, reindexed);
          (file as any)._intakePdfArtifact = reindexed;
          return;
        }
        const sha256 = computeFileSha256(file);
        const extracted = await PdfProcessingService.extractPdfPagesText(file.buffer).catch(() => null);
        const artifact = buildIntakePdfArtifact({
          fileIndex: idx,
          originalName: file.originalname || `document-${idx}.pdf`,
          sha256,
          extracted,
        });
        extractedByIndex.set(idx, artifact);
        intakePdfArtifacts.set(idx, artifact);
        (file as any)._intakePdfArtifact = artifact;
        console.log(
          `📄 [INTAKE-PDF-TEXT] "${artifact.originalName}": ${artifact.pageCount}p | digital=${artifact.isDigitalTextRich} (bornDigital=${artifact.hasDigitalTextLayer}, nonEmpty=${artifact.nonEmptyPageCount}/${artifact.pageCount}, chars=${artifact.totalChars.toLocaleString()}${artifact.hasCorruptedGlyphs ? ', corruptedGlyphs=true' : ''})`
        );
      })
    );
  }

  files.forEach((file, idx) => {
    if (!file) return;
    const pdfArtifact = extractedByIndex.get(idx);
    const sha256 = pdfArtifact?.sha256 || computeFileSha256(file);
    const docId = sha256;
    (file as any)._docId = docId;

    const docArtifact: DocumentArtifact = Object.freeze({
      docId,
      originalIndex: idx,
      file,
      originalName: file.originalname || `document-${idx}`,
      mimeType: file.mimetype || 'application/octet-stream',
      size: file.size || file.buffer?.length || 0,
      sha256,
      explicitUserRole: (file as any)._explicitUserRole,
      pdfArtifact,
    });
    artifacts.push(docArtifact);
    if (!byDocId.has(docId)) {
      byDocId.set(docId, docArtifact);
    }
    byFile.set(file, docArtifact);
  });

  return {
    artifacts,
    byDocId,
    byFile,
    intakePdfArtifacts,
  };
}

/**
 * Atomically prepends recovered student files (from SESSION-MERGE) onto `files`,
 * shifts existing `intakePdfArtifacts` keys to preserve alignment, extracts digital PDF
 * artifacts for any recovered PDFs, and returns an updated `ImmutableDocumentSet`.
 */
export async function prependRecoveredDocuments(
  docSet: ImmutableDocumentSet,
  files: Express.Multer.File[],
  recoveredFiles: Express.Multer.File[]
): Promise<ImmutableDocumentSet> {
  if (!recoveredFiles || recoveredFiles.length === 0) return docSet;

  recoveredFiles.forEach(repairMimeFromMagicBytes);
  files.unshift(...recoveredFiles);

  const shiftOffset = recoveredFiles.length;
  const newIntakePdfArtifacts = new Map<number, IntakePdfArtifact>();

  for (const [oldIdx, art] of docSet.intakePdfArtifacts.entries()) {
    const newIdx = oldIdx + shiftOffset;
    const updatedArt: IntakePdfArtifact = { ...art, fileIndex: newIdx };
    newIntakePdfArtifacts.set(newIdx, updatedArt);
    const movedFile = files[newIdx];
    if (movedFile) {
      (movedFile as any)._intakePdfArtifact = updatedArt;
    }
  }

  // Also mutate original map in place so any existing reference sees shifted keys
  docSet.intakePdfArtifacts.clear();
  for (const [k, v] of newIntakePdfArtifacts.entries()) {
    docSet.intakePdfArtifacts.set(k, v);
  }

  await Promise.all(
    recoveredFiles.map(async (rf, rIdx) => {
      if (rf?.mimetype === 'application/pdf' && rf.buffer && rf.buffer.length >= 8) {
        const sha256 = computeFileSha256(rf);
        const extracted = await PdfProcessingService.extractPdfPagesText(rf.buffer).catch(() => null);
        const artifact = buildIntakePdfArtifact({
          fileIndex: rIdx,
          originalName: rf.originalname || `document-${rIdx}.pdf`,
          sha256,
          extracted,
        });
        docSet.intakePdfArtifacts.set(rIdx, artifact);
        (rf as any)._intakePdfArtifact = artifact;
      }
    })
  );

  const artifacts: DocumentArtifact[] = [];
  const byDocId = new Map<string, DocumentArtifact>();
  const byFile = new WeakMap<Express.Multer.File, DocumentArtifact>();

  files.forEach((file, idx) => {
    if (!file) return;
    const pdfArtifact = docSet.intakePdfArtifacts.get(idx) || (file as any)._intakePdfArtifact;
    const sha256 = pdfArtifact?.sha256 || computeFileSha256(file);
    const docId = sha256;
    (file as any)._docId = docId;

    const docArtifact: DocumentArtifact = Object.freeze({
      docId,
      originalIndex: idx,
      file,
      originalName: file.originalname || `document-${idx}`,
      mimeType: file.mimetype || 'application/octet-stream',
      size: file.size || file.buffer?.length || 0,
      sha256,
      explicitUserRole: (file as any)._explicitUserRole,
      pdfArtifact,
    });
    artifacts.push(docArtifact);
    if (!byDocId.has(docId)) {
      byDocId.set(docId, docArtifact);
    }
    byFile.set(file, docArtifact);
  });

  return {
    artifacts,
    byDocId,
    byFile,
    intakePdfArtifacts: docSet.intakePdfArtifacts,
  };
}

/**
 * Single shared resolver for finding the immutable `IntakePdfArtifact` associated with a file.
 * Checks object-bound `_intakePdfArtifact` first, then `documentSet.byFile`, then index/name fallback.
 */
export function resolveArtifactForFile(
  targetFile: Express.Multer.File | undefined,
  ctx: Pick<PipelineExecutionContext, 'files' | 'intakePdfArtifacts' | 'documentSet'>
): IntakePdfArtifact | undefined {
  if (!targetFile) return undefined;
  const bound: IntakePdfArtifact | undefined = (targetFile as any)._intakePdfArtifact;
  if (bound) return bound;

  const fromDocSet = ctx.documentSet?.byFile.get(targetFile)?.pdfArtifact;
  if (fromDocSet) return fromDocSet;

  if (!ctx.intakePdfArtifacts) return undefined;
  const fileIdx = Array.isArray(ctx.files) ? ctx.files.indexOf(targetFile) : -1;
  if (fileIdx >= 0 && ctx.intakePdfArtifacts.has(fileIdx)) {
    return ctx.intakePdfArtifacts.get(fileIdx);
  }
  const name = String(targetFile.originalname || '').trim().toLowerCase();
  if (!name) return undefined;
  for (const art of ctx.intakePdfArtifacts.values()) {
    if (art.originalName.trim().toLowerCase() === name) return art;
  }
  return undefined;
}
