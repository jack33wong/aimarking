import fs from 'fs';
import path from 'path';
import {
  detectMarkSchemePageFromText,
  extractTextFromVisionAnnotation,
} from '../domain/marking/MarkSchemePageDetector.js';
import {
  findLeakedMarkSchemePagesInOcr,
  extractHeliumRectifiedMarkSchemePages,
  ejectRectifiedMarkSchemePagesFromPipelineArrays,
} from '../services/marking/stages/ClassificationAndOcrRunner.js';
import { ClassificationMapper } from '../services/marking/ClassificationMapper.js';
import { ModelProvider } from '../utils/ModelProvider.js';
import { formatUploadedSchemeFileNames } from '../services/marking/stages/SchemeResolver.js';
import { runIntakeRasterizationStage } from '../services/marking/stages/IntakeRasterizationRunner.js';
import { runSubjectGateAndSplittingStage } from '../services/marking/stages/SubjectGateAndSplittingRunner.js';
import { ModeSplitService } from '../services/marking/ModeSplitService.js';
import { GoogleVisionService } from '../services/ocr/GoogleVisionService.js';
import { SessionManagementService } from '../services/sessionManagementService.js';
import * as creditService from '../services/creditService.js';
import {
  PreInspectService,
  selectLooseImageIndicesToInspect,
} from '../services/marking/PreInspectService.js';
import { ImageGeometryService } from '../services/marking/ImageGeometryService.js';
import {
  extractBookletPageNumber,
  comparePageSortEntries,
} from '../services/marking/stages/ClassificationMappingStage.js';
import { evaluatePipelineHealth } from '../domain/marking/PipelineCircuitBreaker.js';
import { UsageTracker } from '../utils/UsageTracker.js';
import { reindexClassificationNodeIndices } from '../services/marking/stages/SchemeAndReindexRunner.js';
import { injectDrawingPlaceholdersIntoClassification } from '../services/marking/stages/TaskAndMarkingRunner.js';
import { MarkingTaskFactory } from '../services/marking/core/MarkingTaskFactory.js';
import { sanitizeIncomingFileRoles } from '../services/marking/stages/PolicyCompiler.js';

const GOLDEN_DIR = path.join(
  __dirname,
  'fixtures',
  'golden',
  'edexcel-econ-ms-screenshots'
);
const DIGEST_PATH = path.join(
  GOLDEN_DIR,
  'session-digest-sub-1798395009627-l9oolh.txt'
);

function parseOcrBlocksByPage(digestText: string): Map<number, Array<{ id: string; text: string }>> {
  const map = new Map<number, Array<{ id: string; text: string }>>();
  const regex = /^\[(p(\d+)_ocr_\d+)\]:\s*"(.*)"\s*$/gm;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(digestText)) !== null) {
    const pageIdx = parseInt(match[2], 10);
    const list = map.get(pageIdx) || [];
    list.push({ id: match[1], text: match[3] });
    map.set(pageIdx, list);
  }
  return map;
}

describe('Golden: Edexcel Economics MS Screenshots Rescue (sub-1798395009627-l9oolh)', () => {
  const digestText = fs.readFileSync(DIGEST_PATH, 'utf8');
  const ocrBlocksByPage = parseOcrBlocksByPage(digestText);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('has all 6 golden image files and session digest log on disk', () => {
    const expectedFiles = [
      'IMG_7072_p24_student_q13.jpg',
      'IMG_7073_p25_student_q13.jpg',
      'IMG_7074_p26_student_q13.jpg',
      'IMG_7075_p27_student_q13.jpg',
      'IMG_7076_mark_scheme_p1.jpg',
      'IMG_7077_mark_scheme_p2.jpg',
      'session-digest-sub-1798395009627-l9oolh.txt',
      'README.md',
    ];
    for (const fileName of expectedFiles) {
      const fullPath = path.join(GOLDEN_DIR, fileName);
      expect(fs.existsSync(fullPath)).toBe(true);
      expect(fs.statSync(fullPath).size).toBeGreaterThan(0);
    }
    expect(ocrBlocksByPage.size).toBe(6);
  });

  it('detects both real MS screenshots (p1 & p2) as high-confidence mark schemes and keeps all 4 student pages (p0, p3, p4, p5) as student work', () => {
    const pageText = (pIdx: number) =>
      (ocrBlocksByPage.get(pIdx) || []).map((b) => b.text).join(' ');

    // MS screenshots p1 (IMG_7076) and p2 (IMG_7077)
    const p1 = detectMarkSchemePageFromText(pageText(1), { hasHandwriting: false });
    const p2 = detectMarkSchemePageFromText(pageText(2), { hasHandwriting: false });
    expect(p1.isMarkScheme).toBe(true);
    expect(p1.confidence).toBe('high');
    expect(p2.isMarkScheme).toBe(true);
    expect(p2.confidence).toBe('high');

    // Also verify extractTextFromVisionAnnotation handles nested pages/blocks structure
    const nestedAnnotation = {
      pages: [
        {
          blocks: [
            {
              paragraphs: [
                {
                  words: pageText(1)
                    .split(/\s+/)
                    .slice(0, 60)
                    .map((w) => ({ symbols: w.split('').map((ch) => ({ text: ch })) })),
                },
              ],
            },
          ],
        },
      ],
    };
    const extracted = extractTextFromVisionAnnotation(nestedAnnotation);
    expect(extracted).toContain('Indicative content guidance');

    // Student pages p0, p3, p4, p5 (must NEVER be misclassified)
    for (const studentIdx of [0, 3, 4, 5]) {
      const res = detectMarkSchemePageFromText(pageText(studentIdx), {
        hasHandwriting: true,
      });
      expect(res.isMarkScheme).toBe(false);
      expect(res.confidence).toBe('none');
    }
    // Even if flash-lite falsely reported hasHandwriting: false on p0/p3/p4/p5
    for (const studentIdx of [0, 3, 4, 5]) {
      const resNoHw = detectMarkSchemePageFromText(pageText(studentIdx), {
        hasHandwriting: false,
      });
      expect(resNoHw.isMarkScheme).toBe(false);
    }
  });

  it('enforces zero-false-positive vetoes and catches printed point-based MS tables', () => {
    // Teacher-marked Maths student script with handwritten M1/A1/B1
    const teacherMarkedScript = detectMarkSchemePageFromText(
      'Solve 2x + 5 = 17. Student answer: 2x = 12 (M1), x = 6 (A1). Good work! Allow follow through for arithmetic slip. B1.',
      { hasHandwriting: true }
    );
    expect(teacherMarkedScript.isMarkScheme).toBe(false);
    expect(teacherMarkedScript.confidence).toBe('none');

    // 2-page photographed exam spread with handwriting
    const spread = detectMarkSchemePageFromText(
      'Level Mark Descriptor Level 1 1-3 Isolated knowledge Level 2 4-6 Elements of knowledge. Indicative content guidance.',
      { hasHandwriting: true, isTwoPageSpread: true }
    );
    expect(spread.isMarkScheme).toBe(false);
    expect(spread.vetoReasons).toContain('TWO_PAGE_SPREAD');

    // Principal Examiner Report
    const examinerReport = detectMarkSchemePageFromText(
      "Principal Examiner's Report. General commentary on candidate performance. Many candidates scored well on Question 13.",
      { hasHandwriting: false }
    );
    expect(examinerReport.isMarkScheme).toBe(false);
    expect(examinerReport.isExaminerReport).toBe(true);

    // Printed point-based Science/Maths Mark Scheme table
    const pointBasedMs = detectMarkSchemePageFromText(
      'Question | Answers | Extra information | Mark. 1(a) 42 M1 A1. Allow 42.0. Ignore units. Reject 41. cao. oe. B1.',
      { hasHandwriting: false }
    );
    expect(pointBasedMs.isMarkScheme).toBe(true);
    expect(pointBasedMs.confidence).toBe('high');
  });

  it('selects MS screenshots during Pre-Inspect (single-shot mixed MIME, incremental, and byte-sync)', async () => {
    const makeFile = (name: string, mime: string, seed: string, size = 1024): Express.Multer.File => ({
      fieldname: 'files',
      originalname: name,
      encoding: '7bit',
      mimetype: mime,
      size,
      buffer: Buffer.from(seed.padEnd(size, 'x')),
      stream: null as any,
      destination: '',
      filename: name,
      path: '',
    });

    // 1. Fresh 6-file mixed upload (4 .jpeg student photos + 2 .png MS screenshots)
    const files6 = [
      makeFile('IMG_7072.jpeg', 'image/jpeg', 'stu-1'),
      makeFile('IMG_7073.jpeg', 'image/jpeg', 'stu-2'),
      makeFile('IMG_7074.jpeg', 'image/jpeg', 'stu-3'),
      makeFile('IMG_7075.jpeg', 'image/jpeg', 'stu-4'),
      makeFile('IMG_7076.png', 'image/png', 'ms-1'),
      makeFile('IMG_7077.png', 'image/png', 'ms-2'),
    ];
    const pickedMixed = selectLooseImageIndicesToInspect(files6, [0, 1, 2, 3, 4, 5]);
    expect(pickedMixed).toContain(0);
    expect(pickedMixed).toContain(4); // first .png MS screenshot guaranteed

    // 2. Byte-sync guard: when frontend sent 1-byte placeholders except idx 0 and idx 2
    const placeholderFiles = [
      makeFile('IMG_7072.jpeg', 'image/jpeg', 'real-0', 1024),
      makeFile('IMG_7073.jpeg', 'image/jpeg', 'p', 1),
      makeFile('IMG_7074.jpeg', 'image/jpeg', 'real-2', 1024),
      makeFile('IMG_7075.jpeg', 'image/jpeg', 'p', 1),
      makeFile('IMG_7076.png', 'image/png', 'p', 1),
      makeFile('IMG_7077.png', 'image/png', 'p', 1),
    ];
    expect(selectLooseImageIndicesToInspect(placeholderFiles, [0, 1, 2, 3, 4, 5])).toEqual([0, 2]);

    // 3. End-to-end PreInspectService: single-shot 6-file mixed upload detects user_attached MS
    const analyzeSpy = jest
      .spyOn(ImageGeometryService, 'analyze')
      .mockImplementation(async (img: string) => {
        const isPng = img.startsWith('data:image/png');
        return isPng
          ? {
              is_acceptable_quality: true,
              needs_rotation: 0,
              is_two_page_spread: false,
              is_marking_scheme: true,
              document_role: 'mark_scheme',
              is_supported_doc: true,
              detected_subject: 'UNSUPPORTED_SUBJECT',
              unsupported_subject_name: 'Economics',
              exam_board: 'Pearson Edexcel',
              has_handwriting: false,
              has_printed_questions: true,
            }
          : {
              is_acceptable_quality: true,
              needs_rotation: 0,
              is_two_page_spread: false,
              is_marking_scheme: false,
              document_role: 'student_paper',
              is_supported_doc: false,
              detected_subject: 'UNSUPPORTED_SUBJECT',
              unsupported_subject_name: 'Economics',
              exam_board: 'Pearson Edexcel',
              has_handwriting: true,
              has_printed_questions: true,
            };
      });

    const singleShot = await PreInspectService.inspectFiles({
      files: files6,
      userId: 'guest:ms-screenshot-single',
      digestSessionId: 'pi-ms-single',
      usageTracker: new UsageTracker(),
    });
    expect(singleShot.hasMarkScheme).toBe(true);
    expect(singleShot.markSchemeSource).toBe('user_attached');
    expect(singleShot.perFileRoles.find((f) => f.fileName === 'IMG_7076.png')?.role).toBe('mark_scheme');
    expect(analyzeSpy).toHaveBeenCalled();

    // 4. Incremental upload: 4 .jpeg photos first, then 2 .png MS screenshots appended
    analyzeSpy.mockClear();
    const userInc = 'guest:ms-screenshot-inc';
    await PreInspectService.inspectFiles({
      files: files6.slice(0, 4),
      userId: userInc,
      digestSessionId: 'pi-ms-inc-1',
      usageTracker: new UsageTracker(),
    });
    const callsAfterJpegs = analyzeSpy.mock.calls.length;
    expect(callsAfterJpegs).toBeGreaterThanOrEqual(2);

    const inc2 = await PreInspectService.inspectFiles({
      files: files6,
      userId: userInc,
      digestSessionId: 'pi-ms-inc-2',
      usageTracker: new UsageTracker(),
    });
    expect(analyzeSpy.mock.calls.length).toBeGreaterThan(callsAfterJpegs);
    expect(inc2.hasMarkScheme).toBe(true);
    expect(inc2.markSchemeSource).toBe('user_attached');
  });

  it('findLeakedMarkSchemePagesInOcr (Hook 1B) rescues p1 & p2 even if all geometryResults said is_marking_scheme=false', () => {
    const allPagesOcrData = [0, 1, 2, 3, 4, 5].map((pIdx) => ({
      pageIndex: pIdx,
      ocrData: {
        text: (ocrBlocksByPage.get(pIdx) || []).map((b) => b.text).join(' '),
      },
    }));
    const geometryResults = [0, 1, 2, 3, 4, 5].map((pIdx) => ({
      is_marking_scheme: false,
      has_handwriting: pIdx === 0 || pIdx >= 3,
      is_two_page_spread: false,
    }));

    const leaked = findLeakedMarkSchemePagesInOcr(allPagesOcrData, geometryResults);
    expect(leaked.map((l) => l.pageIndex)).toEqual([1, 2]);
  });

  it('extractBookletPageNumber scans backward so printed footer "26" beats OCR noise "60" and sorts 24→25→26→27', () => {
    const studentPageIndices = [0, 3, 4, 5]; // real physical order: 24, 25, 27, 26
    const extracted = studentPageIndices.map((pIdx) => {
      const blocks = (ocrBlocksByPage.get(pIdx) || []).map((b) => ({
        googleVisionText: b.text,
      }));
      return {
        originalIdx: pIdx,
        bookletPage: extractBookletPageNumber(blocks, 13),
        isFrontCover: false,
        minQ: 13,
        hasPrintedStem: pIdx === 0,
      };
    });

    expect(extracted.map((e) => e.bookletPage)).toEqual([24, 25, 27, 26]);
    const sorted = [...extracted].sort(comparePageSortEntries);
    expect(sorted.map((e) => e.bookletPage)).toEqual([24, 25, 26, 27]);
  });

  it('evaluatePipelineHealth flags LEAKED_MARK_SCHEME_IN_STUDENT_WORK anomaly', () => {
    const report = evaluatePipelineHealth({
      questionResults: [{ questionNumber: '13', score: { totalMarks: 12 }, annotations: [] }],
      totalPossibleScore: 12,
      leakedMarkSchemePageCount: 2,
      usageSnapshot: {
        totalCostUsd: 0.0911,
        phases: { marking: { requestCount: 2, costUsd: 0.0511 } },
      },
    });
    expect(report.healthy).toBe(false);
    expect(report.flags).toContain('LEAKED_MARK_SCHEME_IN_STUDENT_WORK');
    expect(report.summaryLine).toContain('leakedMsPages=2');
  });

  it('ClassificationMapper expands "c":"ms" and "c":"markScheme" to markScheme with empty questions', async () => {
    jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValueOnce({
      content: JSON.stringify({
        p: [
          { c: 'qa', q: ['13'] },
          { c: 'ms', q: ['13'] },
          { c: 'markScheme', q: [['13', ['a']]] },
        ],
      }),
      modelName: 'gemini-helium',
      usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
    } as any);

    const mapped = await ClassificationMapper.mapQuestionsToPages([
      { imageData: 'img0', pageIndex: 0 },
      { imageData: 'img1', pageIndex: 1 },
      { imageData: 'img2', pageIndex: 2 },
    ]);

    expect(mapped[0].category).toBe('questionAnswer');
    expect(mapped[0].flatQuestions).toEqual(['13']);
    expect(mapped[1].category).toBe('markScheme');
    expect(mapped[1].questions).toEqual([]);
    expect(mapped[1].flatQuestions).toEqual([]);
    expect(mapped[2].category).toBe('markScheme');
    expect(mapped[2].questions).toEqual([]);
  });

  it('extractHeliumRectifiedMarkSchemePages respects user fileRoles, spread guard, and never ejects every page', () => {
    const cls = [
      { pageIndex: 0, mapperCategory: 'questionAnswer', result: { category: 'questionAnswer' } },
      { pageIndex: 1, mapperCategory: 'markScheme', result: { category: 'markScheme' } }, // non-English / regex miss caught by Helium
      { pageIndex: 2, mapperCategory: 'markScheme', result: { category: 'markScheme' } }, // protected by explicit user fileRoles
      { pageIndex: 3, mapperCategory: 'markScheme', result: { category: 'markScheme' } }, // protected 2-page handwritten spread
    ];
    const geos = [
      { is_marking_scheme: false, has_handwriting: true, is_two_page_spread: false },
      { is_marking_scheme: false, has_handwriting: false, is_two_page_spread: false },
      { is_marking_scheme: false, has_handwriting: false, is_two_page_spread: false },
      { is_marking_scheme: false, has_handwriting: true, is_two_page_spread: true },
    ];
    const explicitUserStudent = new Set<number>([2]);

    expect(extractHeliumRectifiedMarkSchemePages(cls, geos, explicitUserStudent)).toEqual([1]);

    // Never eject all pages in the upload
    const allMs = [
      { pageIndex: 0, result: { category: 'markScheme' } },
      { pageIndex: 1, result: { category: 'markScheme' } },
    ];
    const allNonMsGeos = [
      { is_marking_scheme: false },
      { is_marking_scheme: false },
    ];
    expect(extractHeliumRectifiedMarkSchemePages(allMs, allNonMsGeos)).toEqual([]);
  });

  it('ejectRectifiedMarkSchemePagesFromPipelineArrays ejects p1 & p2 and re-indexes p0,p3,p4,p5 to 0..3 across all arrays', () => {
    const stdPages: any[] = [0, 1, 2, 3, 4, 5].map((i) => ({
      pageIndex: i,
      imageData: `data:image/jpeg;base64,img${i}`,
      originalFileName: `p${i}.jpg`,
      width: 1000,
      height: 1400,
      _sourceIndex: i,
      _rawPageIndex: i,
    }));
    const lightPages: any[] = stdPages.map((p) => ({ ...p, imageData: `light-${p.pageIndex}` }));
    const geos: any[] = [0, 1, 2, 3, 4, 5].map((i) => ({
      is_marking_scheme: false,
      has_handwriting: i === 0 || i >= 3,
    }));
    const cls: any[] = [0, 1, 2, 3, 4, 5].map((i) => ({
      pageIndex: i,
      mapperCategory: i === 1 || i === 2 ? 'markScheme' : 'questionAnswer',
      result: {
        category: i === 1 || i === 2 ? 'markScheme' : 'questionAnswer',
        questions:
          i === 1 || i === 2
            ? []
            : [
                {
                  questionNumber: '13',
                  pageIndex: i,
                  sourceImageIndex: i,
                  sourceImageIndices: [i],
                  studentWorkLines: [
                    { text: `line on ${i}`, pageIndex: i, position: { pageIndex: i, x: 10, y: 20 } },
                  ],
                  subQuestions: [
                    {
                      part: 'a',
                      pageIndex: i,
                      sourceImageIndex: i,
                      sourceImageIndices: [i],
                      studentWorkLines: [
                        { text: `sub line on ${i}`, pageIndex: i, position: { pageIndex: i, x: 10, y: 30 } },
                      ],
                    },
                  ],
                },
              ],
      },
    }));
    const ocrData: any[] = [0, 1, 2, 3, 4, 5].map((i) => ({
      pageIndex: i,
      ocrData: { text: `ocr-${i}`, mathBlocks: [] },
      classificationText: '',
    }));
    const dimMap = new Map<number, any>([
      [0, { w: 100 }],
      [1, { w: 101 }],
      [2, { w: 102 }],
      [3, { w: 103 }],
      [4, { w: 104 }],
      [5, { w: 105 }],
    ]);
    const interceptedSchemeImages: string[] = [];
    const interceptedSchemeMeta: any[] = [];

    const out = ejectRectifiedMarkSchemePagesFromPipelineArrays({
      ejectedPageIndices: [1, 2],
      standardizedPages: stdPages,
      lightweightPages: lightPages,
      geometryResults: geos,
      allClassificationResults: cls,
      allPagesOcrData: ocrData,
      pageDimensionsMap: dimMap,
      interceptedSchemeImages,
      interceptedSchemeMeta,
    });

    expect(interceptedSchemeImages).toEqual([
      'data:image/jpeg;base64,img1',
      'data:image/jpeg;base64,img2',
    ]);
    expect(interceptedSchemeMeta.map((m) => m.originalFileName)).toEqual(['p1.jpg', 'p2.jpg']);
    expect(out.standardizedPages.map((p) => `${p.pageIndex}:${p.originalFileName}`)).toEqual([
      '0:p0.jpg',
      '1:p3.jpg',
      '2:p4.jpg',
      '3:p5.jpg',
    ]);
    expect(out.lightweightPages.map((p) => p.pageIndex)).toEqual([0, 1, 2, 3]);
    expect(out.geometryResults).toHaveLength(4);
    expect(out.allPagesOcrData?.map((o) => `${o.pageIndex}:${o.ocrData.text}`)).toEqual([
      '0:ocr-0',
      '1:ocr-3',
      '2:ocr-4',
      '3:ocr-5',
    ]);
    expect(Array.from(out.pageDimensionsMap!.entries())).toEqual([
      [0, { w: 100 }],
      [1, { w: 103 }],
      [2, { w: 104 }],
      [3, { w: 105 }],
    ]);
    // Verify nested classification question/subQuestion/line indices remapped accurately
    expect(out.allClassificationResults.map((c) => c.pageIndex)).toEqual([0, 1, 2, 3]);
    const p3Entry = out.allClassificationResults[1];
    expect(p3Entry.result.questions[0].pageIndex).toBe(1);
    expect(p3Entry.result.questions[0].sourceImageIndex).toBe(1);
    expect(p3Entry.result.questions[0].sourceImageIndices).toEqual([1]);
    expect(p3Entry.result.questions[0].studentWorkLines[0].pageIndex).toBe(1);
    expect(p3Entry.result.questions[0].studentWorkLines[0].position.pageIndex).toBe(1);
    expect(p3Entry.result.questions[0].subQuestions[0].pageIndex).toBe(1);
    expect(p3Entry.result.questions[0].subQuestions[0].studentWorkLines[0].position.pageIndex).toBe(1);
  });

  it('ImageGeometryService.analyze stays on lite by default and escalates to fast (Helium) with OCR excerpt when requested', async () => {
    const chatSpy = jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
      content: JSON.stringify({
        is_acceptable_quality: true,
        is_two_page_spread: false,
        is_marking_scheme: true,
        document_role: 'mark_scheme',
        is_supported_doc: true,
      }),
      modelName: 'gemini-helium',
      usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
    } as any);

    await ImageGeometryService.analyze('data:image/png;base64,abc', 800, 1200, 'lite', undefined, 'preFlight');
    expect(chatSpy).toHaveBeenNthCalledWith(
      1,
      expect.any(String),
      'Analyze this image and return the JSON.',
      'data:image/png;base64,abc',
      'lite',
      true,
      undefined,
      'preFlight'
    );

    await ImageGeometryService.analyze(
      'data:image/png;base64,def',
      800,
      1600,
      'lite',
      undefined,
      'preFlight',
      { escalateToHelium: true, ocrSnippet: 'Indicative content guidance for Q13' }
    );
    expect(chatSpy).toHaveBeenNthCalledWith(
      2,
      expect.any(String),
      expect.stringContaining('Indicative content guidance for Q13'),
      'data:image/png;base64,def',
      'fast',
      true,
      undefined,
      'preFlight'
    );
  });

  it('formatUploadedSchemeFileNames formats single, multiple, and duplicate mark-scheme filenames', () => {
    expect(formatUploadedSchemeFileNames([])).toBeUndefined();
    expect(formatUploadedSchemeFileNames([undefined, null, '  '])).toBeUndefined();
    expect(formatUploadedSchemeFileNames(['IMG_7076_page_5.png'])).toBe('IMG_7076_page_5.png');
    expect(
      formatUploadedSchemeFileNames(['IMG_7076_page_5.png', 'IMG_7077_page_6.png'])
    ).toBe('IMG_7076_page_5.png +1 more');
    expect(
      formatUploadedSchemeFileNames(['ms.pdf', 'ms.pdf', '  ms.pdf  '])
    ).toBe('ms.pdf');
    expect(
      formatUploadedSchemeFileNames(['ms1.png', 'ms2.png', 'ms3.png'])
    ).toBe('ms1.png +2 more');
  });

  it('ImageGeometryService promotes document_role=mark_scheme to is_marking_scheme=true even when compact ms=false', async () => {
    jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValueOnce({
      content: JSON.stringify({
        pages: [
          { dr: 'sp', ms: false, hw: true, pq: false, s: 'US', sn: 'Business Studies' },
          { dr: 'ms', ms: false, hw: false, pq: false, s: 'US', sn: 'Economics' },
        ],
      }),
      modelName: 'gemini-3.5-flash-lite',
      usage: { inputTokens: 50, outputTokens: 20, totalTokens: 70 },
    } as any);

    const results = await ImageGeometryService.analyzeBatch([
      { imageData: 'data:image/jpeg;base64,stu', width: 1000, height: 1400 },
      { imageData: 'data:image/png;base64,ms2', width: 800, height: 1700 },
    ]);

    expect(results[0].is_marking_scheme).toBe(false);
    expect(results[0].document_role).toBe('student_paper');
    expect(results[1].document_role).toBe('mark_scheme');
    expect(results[1].is_marking_scheme).toBe(true);
  });

  it('Chained Test A: PreInspect -> IntakeRasterization -> SubjectGate rescues BOTH real MS screenshots even when flash-lite returns dr:sp, ms:false', async () => {
    const loadRealFile = (diskName: string, origName: string, mimetype: string): Express.Multer.File => {
      const buf = fs.readFileSync(path.join(GOLDEN_DIR, diskName));
      return {
        fieldname: 'files',
        originalname: origName,
        encoding: '7bit',
        mimetype,
        size: buf.length,
        buffer: buf,
        stream: null as any,
        destination: '',
        filename: origName,
        path: path.join(GOLDEN_DIR, diskName),
      };
    };

    // Exact shuffled upload order from production run sub-1798397847255-nknz96
    const realFiles = [
      loadRealFile('IMG_7075_p27_student_q13.jpg', 'IMG_7075_page_4.jpeg', 'image/jpeg'),
      loadRealFile('IMG_7076_mark_scheme_p1.jpg', 'IMG_7076_page_5.png', 'image/png'),
      loadRealFile('IMG_7077_mark_scheme_p2.jpg', 'IMG_7077_page_6.png', 'image/png'),
      loadRealFile('IMG_7072_p24_student_q13.jpg', 'IMG_7072_page_1.jpeg', 'image/jpeg'),
      loadRealFile('IMG_7073_p25_student_q13.jpg', 'IMG_7073_page_2.jpeg', 'image/jpeg'),
      loadRealFile('IMG_7074_p26_student_q13.jpg', 'IMG_7074_page_3.jpeg', 'image/jpeg'),
    ];
    const pageText = (pIdx: number) =>
      (ocrBlocksByPage.get(pIdx) || []).map((b) => b.text).join(' ');
    const ocrByShuffledOrder = [
      pageText(4), // IMG_7075 (Page 27)
      pageText(1), // IMG_7076 (MS p1)
      pageText(2), // IMG_7077 (MS p2)
      pageText(0), // IMG_7072 (Page 24)
      pageText(3), // IMG_7073 (Page 25)
      pageText(5), // IMG_7074 (Page 26)
    ];

    jest.spyOn(creditService, 'checkCredits').mockResolvedValue({ canProceed: true, remaining: 999 } as any);
    jest.spyOn(SessionManagementService, 'uploadOriginalFiles').mockResolvedValue({
      originalImageLinks: [],
      pdfLinks: [],
    } as any);

    // 1. Run real PreInspectService (only images 0, 1, 5 inspected; IMG_7077_page_6.png skipped!)
    const preInspectSpy = jest
      .spyOn(ModelProvider, 'callGeminiChat')
      .mockImplementation(async (_sys, _usr, imgs: any, _model, _json, _tracker, phase) => {
        const count = Array.isArray(imgs) ? imgs.length : 1;
        if (phase === 'preInspect') {
          return {
            content: JSON.stringify({
              pages: [
                { dr: 'sp', ms: false, hw: true, pq: false, s: 'US', sn: 'Economics' }, // IMG_7075
                { dr: 'ms', ms: true, hw: false, pq: true, s: 'US', sn: 'Economics' }, // IMG_7076
                { dr: 'sp', ms: false, hw: true, pq: false, s: 'US', sn: 'Economics' }, // IMG_7074
              ].slice(0, count),
            }),
            modelName: 'gemini-3.5-flash-lite',
            usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
          } as any;
        }
        // Adversarial preFlight: flash-lite completely misses IMG_7077_page_6.png!
        return {
          content: JSON.stringify({
            pages: Array.from({ length: count }, () => ({
              dr: 'sp',
              ms: false,
              hw: false,
              pq: false,
              s: 'US',
              sn: 'Economics',
            })),
          }),
          modelName: 'gemini-3.5-flash-lite',
          usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        } as any;
      });

    const preInspectRes = await PreInspectService.inspectFiles({
      files: realFiles,
      userId: 'chained-test-a',
      digestSessionId: 'pi-chained-a',
      usageTracker: new UsageTracker(),
    });
    expect(preInspectRes.hasMarkScheme).toBe(true);
    expect(preInspectRes.markSchemeSource).toBe('user_attached');
    expect(preInspectRes.perFileRoles[2]?.inspected).toBe(false); // IMG_7077 skipped in Pre-Inspect

    // 2. Mock Vision Orientation to return exact verbatim golden OCR text in shuffled order
    let visionCallIdx = 0;
    jest.spyOn(GoogleVisionService, 'detectOrientationWithText').mockImplementation(async () => {
      const idx = visionCallIdx++;
      return {
        rotationNeeded: 0,
        width: 1000,
        height: 1400,
        fullTextAnnotation: { text: ocrByShuffledOrder[idx] || '' } as any,
      };
    });

    // 3. Chain REAL stage runners with NO fake fileRoles override (matches fixed UnifiedChatInput)
    const ctx: any = {
      req: { body: { preInspectToken: preInspectRes.preInspectToken }, user: { uid: 'chained-test-a' }, headers: {} },
      files: realFiles,
      submissionId: 'sub-chained-a',
      options: {
        model: 'fast',
        userId: 'chained-test-a',
        userPlan: 'pro',
        preInspectToken: preInspectRes.preInspectToken,
      },
      progressCallback: () => {},
      usageTracker: new UsageTracker(),
      startTime: Date.now(),
      stepTimings: {},
      totalLLMTokens: 0,
      actualModel: 'fast',
      questionOnlyResult: null,
      logStep: () => () => {},
    };

    const s1a = await runIntakeRasterizationStage(ctx);
    expect('earlyReturn' in s1a).toBe(false);
    const s1b = await runSubjectGateAndSplittingStage(ctx);
    expect('earlyReturn' in s1b).toBe(false);

    expect(ctx.interceptedSchemeImages).toHaveLength(2);
    expect(
      formatUploadedSchemeFileNames(ctx.interceptedSchemeMeta.map((m: any) => m.originalFileName))
    ).toBe('IMG_7076_page_5.png +1 more');
    expect(ctx.standardizedPages).toHaveLength(4);
    expect(ctx.standardizedPages.map((p: any) => p.pageIndex)).toEqual([0, 1, 2, 3]);
    expect(ctx.hasUploadedMarkingScheme).toBe(true);
    expect(preInspectSpy).toHaveBeenCalled();
  });

  it('Chained Test B: promotes contradictory { dr:ms, ms:false } through real Intake + SubjectGate even with empty Vision OCR', async () => {
    const loadRealFile = (diskName: string, origName: string, mimetype: string): Express.Multer.File => {
      const buf = fs.readFileSync(path.join(GOLDEN_DIR, diskName));
      return {
        fieldname: 'files',
        originalname: origName,
        encoding: '7bit',
        mimetype,
        size: buf.length,
        buffer: buf,
        stream: null as any,
        destination: '',
        filename: origName,
        path: path.join(GOLDEN_DIR, diskName),
      };
    };

    const realFiles = [
      loadRealFile('IMG_7075_p27_student_q13.jpg', 'IMG_7075_page_4.jpeg', 'image/jpeg'),
      loadRealFile('IMG_7076_mark_scheme_p1.jpg', 'IMG_7076_page_5.png', 'image/png'),
      loadRealFile('IMG_7077_mark_scheme_p2.jpg', 'IMG_7077_page_6.png', 'image/png'),
      loadRealFile('IMG_7072_p24_student_q13.jpg', 'IMG_7072_page_1.jpeg', 'image/jpeg'),
      loadRealFile('IMG_7073_p25_student_q13.jpg', 'IMG_7073_page_2.jpeg', 'image/jpeg'),
      loadRealFile('IMG_7074_p26_student_q13.jpg', 'IMG_7074_page_3.jpeg', 'image/jpeg'),
    ];

    jest.spyOn(creditService, 'checkCredits').mockResolvedValue({ canProceed: true, remaining: 999 } as any);
    jest.spyOn(SessionManagementService, 'uploadOriginalFiles').mockResolvedValue({
      originalImageLinks: [],
      pdfLinks: [],
    } as any);
    // Simulate non-English / empty Vision OCR so ONLY ImageGeometryService dr:'ms' promotion saves it
    jest.spyOn(GoogleVisionService, 'detectOrientationWithText').mockResolvedValue({
      rotationNeeded: 0,
      width: 1000,
      height: 1400,
      fullTextAnnotation: { text: '' } as any,
    });
    jest.spyOn(ModelProvider, 'callGeminiChat').mockResolvedValue({
      content: JSON.stringify({
        pages: [
          { dr: 'sp', ms: false, hw: true, pq: false, s: 'US', sn: 'Economics' },
          { dr: 'ms', ms: false, hw: false, pq: true, s: 'US', sn: 'Economics' },
          { dr: 'ms', ms: false, hw: false, pq: false, s: 'US', sn: 'Economics' },
          { dr: 'sp', ms: false, hw: true, pq: true, s: 'US', sn: 'Economics' },
          { dr: 'sp', ms: false, hw: true, pq: true, s: 'US', sn: 'Economics' },
          { dr: 'sp', ms: false, hw: true, pq: false, s: 'US', sn: 'Economics' },
        ],
      }),
      modelName: 'gemini-3.5-flash-lite',
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
    } as any);

    const ctx: any = {
      req: { body: {}, user: { uid: 'chained-test-b' }, headers: {} },
      files: realFiles,
      submissionId: 'sub-chained-b',
      options: { model: 'fast', userId: 'chained-test-b', userPlan: 'pro' },
      progressCallback: () => {},
      usageTracker: new UsageTracker(),
      startTime: Date.now(),
      stepTimings: {},
      totalLLMTokens: 0,
      actualModel: 'fast',
      questionOnlyResult: null,
      logStep: () => () => {},
    };

    const s1a = await runIntakeRasterizationStage(ctx);
    expect('earlyReturn' in s1a).toBe(false);
    const s1b = await runSubjectGateAndSplittingStage(ctx);
    expect('earlyReturn' in s1b).toBe(false);

    expect(ctx.interceptedSchemeImages).toHaveLength(2);
    expect(ctx.standardizedPages).toHaveLength(4);
    expect(ctx.standardizedPages.map((p: any) => p.pageIndex)).toEqual([0, 1, 2, 3]);
  });

  it('Chained Test C: ModeSplitService compacts sparse indices [0,2,3,4] -> [0,1,2,3] when a markScheme page is dropped', () => {
    const pages: any[] = [0, 1, 2, 3, 4].map((i) => ({
      pageIndex: i,
      originalFileName: `p${i}.jpg`,
      imageData: `data:image/jpeg;base64,img${i}`,
      width: 1000,
      height: 1400,
    }));
    const results: any[] = [0, 1, 2, 3, 4].map((i) => ({
      pageIndex: i,
      result: {
        category: i === 1 ? 'markScheme' : 'questionAnswer',
        questions:
          i === 1
            ? []
            : [
                {
                  questionNumber: '13',
                  pageIndex: i,
                  sourceImageIndex: i,
                  sourceImageIndices: [i],
                  studentWorkLines: [
                    { text: `line-${i}`, pageIndex: i, position: { pageIndex: i, x: 10, y: 20 } },
                  ],
                },
              ],
      },
    }));

    const split = ModeSplitService.splitMixedContent(pages, results);
    expect(split.mode).toBe('marking');
    expect(split.finalPages.map((p) => p.pageIndex)).toEqual([0, 1, 2, 3]);
    expect(split.finalClassificationResults.map((c) => c.pageIndex)).toEqual([0, 1, 2, 3]);
    expect(split.finalClassificationResults[1].result.questions[0].pageIndex).toBe(1);
    expect(split.finalClassificationResults[1].result.questions[0].sourceImageIndex).toBe(1);
    expect(split.finalClassificationResults[1].result.questions[0].sourceImageIndices).toEqual([1]);
    expect(split.finalClassificationResults[1].result.questions[0].studentWorkLines[0].pageIndex).toBe(1);
    expect(split.finalClassificationResults[1].result.questions[0].studentWorkLines[0].position.pageIndex).toBe(1);
  });

  it('re-indexes shuffled multi-page Q13 drawing placeholder onto logical page 0 (Page 24), not page 3 (Page 27)', () => {
    // Upload order: [p27 (0), p24 (1), p25 (2), p26 (3)] -> sorted order: [p24 (0), p25 (1), p26 (2), p27 (3)]
    const originalToNew = new Map<number, number>([
      [0, 3],
      [1, 0],
      [2, 1],
      [3, 2],
    ]);

    const q13: any = {
      questionNumber: '13',
      text: 'Evaluate the likely microeconomic effects of the introduction of this indirect tax on fuel.',
      pageIndex: 0,
      sourceImageIndex: 0, // stuck on first uploaded page (Page 27)
      sourceImageIndices: [0, 1, 2, 3],
      hasStudentDrawing: true,
      studentDrawingPages: [
        { pageIndex: 1, position: { x: 8, y: 60, width: 42, height: 28 } }, // Page 24 diagram
      ],
      studentDrawingPosition: { x: 8, y: 60, width: 42, height: 28 },
      studentWorkLines: [
        { id: 'p0_q13_line_1', text: 'So to increase their revenue', pageIndex: 0, position: { pageIndex: 0, x: 10, y: 12, width: 60, height: 4 } },
        { id: 'p1_q13_line_2', text: 'Indirect tax - government tax', pageIndex: 1, position: { pageIndex: 1, x: 10, y: 20, width: 60, height: 4 } },
        { id: 'p2_q13_line_3', text: 'while equilibrium price will increase', pageIndex: 2, position: { pageIndex: 2, x: 10, y: 15, width: 60, height: 4 } },
        { id: 'p3_q13_line_4', text: 'Government could use revenue', pageIndex: 3, position: { pageIndex: 3, x: 10, y: 15, width: 60, height: 4 } },
      ],
      subQuestions: [],
    };

    const classificationResult = { questions: [q13] };
    reindexClassificationNodeIndices(q13, originalToNew);

    expect(q13.sourceImageIndex).toBe(0);
    expect(q13.studentDrawingPages[0].pageIndex).toBe(0);

    injectDrawingPlaceholdersIntoClassification(classificationResult);

    const dims = new Map<number, { width: number; height: number }>([
      [0, { width: 1000, height: 1400 }],
      [1, { width: 1000, height: 1400 }],
      [2, { width: 1000, height: 1400 }],
      [3, { width: 1000, height: 1400 }],
    ]);
    const pages = [0, 1, 2, 3].map((i) => ({
      pageIndex: i,
      originalFileName: `page_${i + 24}.jpg`,
      imageData: `data:image/jpeg;base64,img${i}`,
      width: 1000,
      height: 1400,
    }));
    const ocrPages = [0, 1, 2, 3].map((i) => ({
      pageIndex: i,
      ocrData: { text: `Page ${i + 24}`, mathBlocks: [] },
    }));
    const schemes = new Map<string, any>([
      ['13_main', { questionNumber: '13', totalMarks: 20, isGeneric: false }],
    ]);

    const tasks = MarkingTaskFactory.createTasksFromClassification(
      classificationResult,
      ocrPages,
      schemes,
      dims,
      pages
    );

    expect(tasks).toHaveLength(1);
    const task = tasks[0];
    expect(task.classificationStudentWork).toContain('p0_visual_drawing_13_');
    expect(task.classificationStudentWork).not.toContain('p3_visual_drawing_13_');
    const drawingSegs = ((task.aiSegmentationResults || []) as any[]).filter((s: any) => s.content === '[DRAWING]');
    expect(drawingSegs).toHaveLength(1);
    expect(drawingSegs[0].pageIndex).toBe(0);
  });

  it('emits separate [DRAWING] placeholders for multi-page drawings (Page 24 and Page 26)', () => {
    const originalToNew = new Map<number, number>([
      [0, 3],
      [1, 0],
      [2, 1],
      [3, 2],
    ]);

    const q13: any = {
      questionNumber: '13',
      text: 'Evaluate the indirect tax with diagrams.',
      pageIndex: 0,
      sourceImageIndex: 0,
      sourceImageIndices: [0, 1, 2, 3],
      hasStudentDrawing: true,
      studentDrawingPages: [
        { pageIndex: 1, position: { x: 8, y: 60, width: 42, height: 28 } }, // Page 24 -> 0
        { pageIndex: 3, position: { x: 10, y: 40, width: 40, height: 25 } }, // Page 26 -> 2
      ],
      studentWorkLines: [
        { id: 'p1_q13_line_1', text: 'Diagram 1 text', pageIndex: 1, position: { pageIndex: 1, x: 10, y: 20, width: 60, height: 4 } },
        { id: 'p3_q13_line_2', text: 'Diagram 2 text', pageIndex: 3, position: { pageIndex: 3, x: 10, y: 20, width: 60, height: 4 } },
      ],
      subQuestions: [],
    };

    const classificationResult = { questions: [q13] };
    reindexClassificationNodeIndices(q13, originalToNew);
    injectDrawingPlaceholdersIntoClassification(classificationResult);

    const dims = new Map<number, { width: number; height: number }>([
      [0, { width: 1000, height: 1400 }],
      [1, { width: 1000, height: 1400 }],
      [2, { width: 1000, height: 1400 }],
      [3, { width: 1000, height: 1400 }],
    ]);
    const pages = [0, 1, 2, 3].map((i) => ({
      pageIndex: i,
      originalFileName: `page_${i + 24}.jpg`,
      imageData: `data:image/jpeg;base64,img${i}`,
      width: 1000,
      height: 1400,
    }));
    const ocrPages = [0, 1, 2, 3].map((i) => ({
      pageIndex: i,
      ocrData: { text: `Page ${i + 24}`, mathBlocks: [] },
    }));
    const schemes = new Map<string, any>([
      ['13_main', { questionNumber: '13', totalMarks: 20, isGeneric: false }],
    ]);

    const tasks = MarkingTaskFactory.createTasksFromClassification(
      classificationResult,
      ocrPages,
      schemes,
      dims,
      pages
    );

    expect(tasks).toHaveLength(1);
    expect(tasks[0].classificationStudentWork).toContain('p0_visual_drawing_13_');
    expect(tasks[0].classificationStudentWork).toContain('p2_visual_drawing_13_');
    expect(tasks[0].classificationStudentWork).not.toContain('p3_visual_drawing_13_');
    const drawingPages = (tasks[0].aiSegmentationResults || [])
      .filter((s: any) => s.content === '[DRAWING]')
      .map((s: any) => s.pageIndex)
      .sort((a: number, b: number) => a - b);
    expect(drawingPages).toEqual([0, 2]);
  });

  it('places [DRAWING] on the second page for a 2-page sub-question whose drawing is only on page 2', () => {
    const subQ: any = {
      part: 'c',
      text: 'Illustrate your answer with a supply and demand diagram.',
      pageIndex: 0,
      sourceImageIndex: 0,
      sourceImageIndices: [0, 1],
      hasStudentDrawing: true,
      studentDrawingPages: [
        { pageIndex: 1, position: { x: 10, y: 20, width: 50, height: 35 } },
      ],
      studentWorkLines: [
        { id: 'p0_q12_line_1', text: 'First page explanation', pageIndex: 0, position: { pageIndex: 0, x: 10, y: 70, width: 60, height: 4 } },
        { id: 'p1_q12_line_2', text: 'Second page diagram labels', pageIndex: 1, position: { pageIndex: 1, x: 10, y: 60, width: 60, height: 4 } },
      ],
    };
    const q12: any = {
      questionNumber: '12',
      text: 'Question 12',
      pageIndex: 0,
      sourceImageIndex: 0,
      sourceImageIndices: [0, 1],
      hasStudentDrawing: false,
      studentWorkLines: [],
      subQuestions: [subQ],
    };

    const classificationResult = { questions: [q12] };
    injectDrawingPlaceholdersIntoClassification(classificationResult);

    const dims = new Map<number, { width: number; height: number }>([
      [0, { width: 1000, height: 1400 }],
      [1, { width: 1000, height: 1400 }],
    ]);
    const pages = [0, 1].map((i) => ({
      pageIndex: i,
      originalFileName: `p${i}.jpg`,
      imageData: `data:image/jpeg;base64,img${i}`,
      width: 1000,
      height: 1400,
    }));
    const ocrPages = [0, 1].map((i) => ({
      pageIndex: i,
      ocrData: { text: `Page ${i}`, mathBlocks: [] },
    }));
    const schemes = new Map<string, any>([
      ['12_c', { questionNumber: '12', totalMarks: 6, isGeneric: false }],
    ]);

    const tasks = MarkingTaskFactory.createTasksFromClassification(
      classificationResult,
      ocrPages,
      schemes,
      dims,
      pages
    );

    expect(tasks).toHaveLength(1);
    expect(tasks[0].classificationStudentWork).toContain('p1_visual_drawing_12_');
    expect(tasks[0].classificationStudentWork).not.toContain('p0_visual_drawing_12_');
    const drawingSegs = ((tasks[0].aiSegmentationResults || []) as any[]).filter((s: any) => s.content === '[DRAWING]');
    expect(drawingSegs).toHaveLength(1);
    expect(drawingSegs[0].pageIndex).toBe(1);
  });

  describe('sanitizeIncomingFileRoles (stale cached client guard)', () => {
    it('strips legacy non-manual all-student_work payload covering all 4 files (8uvml5 / hh8hqg scenario)', () => {
      const result = sanitizeIncomingFileRoles({
        rawFileRoles: JSON.stringify({
          '0': 'student_work',
          'img_7123.jpeg': 'student_work',
          '1': 'student_work',
          'img_7125.jpeg': 'student_work',
          '2': 'student_work',
          'img_7126.jpeg': 'student_work',
          '3': 'student_work',
          'img_7118.png': 'student_work',
        }),
        fileRolesManual: false,
        fileCount: 4,
      });
      expect(result.fileRoles).toBeUndefined();
      expect(result.strippedLegacyStudentDefaults).toBe(8);
    });

    it('keeps mark_scheme entries and strips blanket student_work entries in legacy non-manual 6-file payload (nknz96 scenario)', () => {
      const result = sanitizeIncomingFileRoles({
        rawFileRoles: {
          '0': 'student_work',
          'img_7075_page_4.jpeg': 'student_work',
          '1': 'mark_scheme',
          'img_7076_page_5.png': 'mark_scheme',
          '2': 'student_work',
          'img_7077_page_6.png': 'student_work',
          '3': 'student_work',
          'img_7072_page_1.jpeg': 'student_work',
          '4': 'student_work',
          'img_7073_page_2.jpeg': 'student_work',
          '5': 'student_work',
          'img_7074_page_3.jpeg': 'student_work',
        },
        fileRolesManual: false,
        fileCount: 6,
      });
      expect(result.fileRoles).toEqual({
        '1': 'mark_scheme',
        'img_7076_page_5.png': 'mark_scheme',
      });
      expect(result.strippedLegacyStudentDefaults).toBe(10);
    });

    it('preserves every entry untouched when fileRolesManual is true', () => {
      const payload = {
        '0': 'student_work',
        '1': 'student_work',
        '2': 'student_work',
        '3': 'student_work',
      };
      const result = sanitizeIncomingFileRoles({
        rawFileRoles: payload,
        fileRolesManual: true,
        fileCount: 4,
      });
      expect(result.fileRoles).toEqual(payload);
      expect(result.strippedLegacyStudentDefaults).toBe(0);
    });

    it('preserves sparse non-manual override on multi-file upload', () => {
      const result = sanitizeIncomingFileRoles({
        rawFileRoles: { '2': 'student_work' },
        fileRolesManual: false,
        fileCount: 4,
      });
      expect(result.fileRoles).toEqual({ '2': 'student_work' });
      expect(result.strippedLegacyStudentDefaults).toBe(0);
    });

    it('preserves single-file upload untouched', () => {
      const result = sanitizeIncomingFileRoles({
        rawFileRoles: { '0': 'student_work', 'single.png': 'student_work' },
        fileRolesManual: false,
        fileCount: 1,
      });
      expect(result.fileRoles).toEqual({ '0': 'student_work', 'single.png': 'student_work' });
      expect(result.strippedLegacyStudentDefaults).toBe(0);
    });
  });
});
