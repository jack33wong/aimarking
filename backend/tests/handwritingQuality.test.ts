import sharp from 'sharp';
import {
  HandwritingQualityService,
  buildHandwritingOcrLinks,
  buildVisionHandwritingRisks
} from '../services/marking/HandwritingQualityService.js';
import { SessionManagementService } from '../services/sessionManagementService.js';

describe('HandwritingQualityService v2 (Zero-False-Positive Vision-LLM Architecture)', () => {
  it('builds ID-linked OCR pairs for typed-detection and passive corroboration', () => {
    const ocrTextForPrompt = [
      '[SUB-QUESTION 1b]',
      '[ID: p0_q1_line_2] - each casts are independent',
      '[ID: p0_q1_line_3] \\mathbb{P}(\\text{catching a fish}) \\text{ is constant}',
      '[ID: p0_q1_line_4] \\mathbb{P}(X=3) = (0.2)(1-0.2)^2'
    ].join('\n');

    const rawOcrBlocks = [
      { id: 'p0_ocr_27', text: 'b) - each custs are independent', mathpixConfidenceRate: 0.89, isPrinted: false },
      { id: 'p0_ocr_29', text: 'IPl castching a tigh) is con itant', mathpixConfidenceRate: 0.74, isPrinted: false }
    ];

    const rawAnnotations = [
      { action: 'tick', line_id: 'p0_q1_line_2', linked_ocr_id: 'p0_ocr_27', ocr_match_status: 'MATCHED', subQuestion: '1b', pageIndex: 2 },
      { action: 'tick', line_id: 'p0_q1_line_3', linked_ocr_id: 'p0_ocr_29', ocr_match_status: 'MATCHED', subQuestion: '1b', pageIndex: 2 },
      { action: 'tick', line_id: 'p0_q1_line_4', linked_ocr_id: null, ocr_match_status: 'UNMATCHED', subQuestion: '1ci', pageIndex: 3 }
    ];

    const links = buildHandwritingOcrLinks(rawAnnotations, ocrTextForPrompt, rawOcrBlocks);
    expect(links).toHaveLength(3);
    expect(links[0]).toMatchObject({
      lineId: 'p0_q1_line_2',
      linkedOcrId: 'p0_ocr_27',
      ocrText: 'b) - each custs are independent',
      ocrMatchStatus: 'MATCHED',
      confidenceRate: 0.89,
      subQuestion: '1b',
      pageIndex: 2
    });
  });

  it('produces ZERO false positives when OCR struggles on dotted lines or low Vision confidence with no Vision-LLM risks', () => {
    const analysis = HandwritingQualityService.analyze([
      {
        questionNumber: '2',
        score: { awardedMarks: 5, totalMarks: 7 },
        handwritingOcrLinks: [
          {
            lineId: 'p1_q2_line_11',
            classificationText: '0.00325',
            linkedOcrId: 'p1_ocr_15',
            ocrText: '0.00325 ............. m / s',
            ocrMatchStatus: 'MATCHED',
            confidenceRate: 0.72,
            isPrinted: false,
            isWrongStep: true,
            subQuestion: '2c',
            pageIndex: 2,
            ocrSource: 'vision_verbatim'
          }
        ],
        visionHandwritingRisks: []
      },
      {
        questionNumber: '8',
        score: { awardedMarks: 7, totalMarks: 12 },
        handwritingOcrLinks: [
          {
            lineId: 'p1_q8_line_14',
            classificationText: 'charge',
            linkedOcrId: 'p1_ocr_0',
            ocrText: '.. ( maveje',
            ocrMatchStatus: 'MATCHED',
            confidenceRate: 0.65,
            isPrinted: false,
            isWrongStep: true,
            subQuestion: '8ci',
            pageIndex: 11,
            ocrSource: 'vision_verbatim'
          }
        ],
        visionHandwritingRisks: []
      },
      {
        questionNumber: '11',
        score: { awardedMarks: 4, totalMarks: 11 },
        handwritingOcrLinks: [
          {
            lineId: 'p1_q11_line_12',
            classificationText: '5.75',
            linkedOcrId: 'p1_ocr_12',
            ocrText: 'S.7.S.',
            ocrMatchStatus: 'MATCHED',
            confidenceRate: 0.70,
            isPrinted: false,
            isWrongStep: true,
            subQuestion: '11b',
            pageIndex: 16,
            ocrSource: 'vision_verbatim'
          }
        ],
        visionHandwritingRisks: []
      }
    ]);

    expect(analysis).not.toBeNull();
    expect(analysis!.summary.rating).toBe('clear');
    expect(analysis!.summary.label).toBe('Clear');
    expect(analysis!.summary.issues).toEqual([]);
    expect(analysis!.summary.source).toBe('vision_llm');
  });

  it('keeps badge Clear (with 1 exam tip) when only 1 minor warn risk exists, and escalates to Fair at >= 2 warn risks', () => {
    const singleWarn = HandwritingQualityService.analyze([
      {
        questionNumber: '2',
        score: { awardedMarks: 5, totalMarks: 7 },
        visionHandwritingRisks: [
          {
            lineId: 'p1_q2_line_3',
            subQuestion: '2a',
            pageIndex: 1,
            category: 'ambiguous_digit',
            writtenSnippet: '0.016',
            looksLike: '0.010',
            examinerRisk: 'Close the loop on 6 clearly so examiners do not read 0.',
            severity: 'warn'
          }
        ]
      }
    ]);

    expect(singleWarn).not.toBeNull();
    expect(singleWarn!.summary.rating).toBe('clear');
    expect(singleWarn!.summary.label).toBe('Clear');
    expect(singleWarn!.summary.issues).toHaveLength(1);
    expect(singleWarn!.summary.issues[0]).toMatchObject({
      q: '2',
      subQ: '2a',
      category: 'ambiguous_digit',
      ocrText: '0.010',
      intendedText: '0.016'
    });

    const twoWarns = HandwritingQualityService.analyze([
      {
        questionNumber: '2',
        score: { awardedMarks: 5, totalMarks: 7 },
        visionHandwritingRisks: [
          {
            lineId: 'p1_q2_line_3',
            subQuestion: '2a',
            pageIndex: 1,
            category: 'ambiguous_digit',
            writtenSnippet: '0.016',
            looksLike: '0.010',
            examinerRisk: 'Close the loop on 6 clearly so examiners do not read 0.',
            severity: 'warn'
          }
        ]
      },
      {
        questionNumber: '6',
        score: { awardedMarks: 2, totalMarks: 8 },
        visionHandwritingRisks: [
          {
            lineId: 'p6_q6_line_1',
            subQuestion: '6c',
            pageIndex: 6,
            category: 'ambiguous_term',
            writtenSnippet: 'alkene',
            looksLike: 'alkane',
            examinerRisk: 'Form the "e" distinctly so alkene is not read as alkane.',
            severity: 'warn',
            isWrongStep: true
          }
        ]
      }
    ]);

    expect(twoWarns).not.toBeNull();
    expect(twoWarns!.summary.rating).toBe('fair');
    expect(twoWarns!.summary.label).toBe('Fair');
    expect(twoWarns!.summary.issues).toHaveLength(2);
    // Lost-mark step Q6c prioritized first
    expect(twoWarns!.summary.issues[0].q).toBe('6');
  });

  it('escalates to Needs Care on a critical illegible/overwritten risk and attaches summary on 1-question fast path', async () => {
    const analysis = HandwritingQualityService.analyze([
      {
        questionNumber: '1',
        score: { awardedMarks: 1, totalMarks: 3 },
        visionHandwritingRisks: [
          {
            lineId: 'p0_q1_line_1',
            subQuestion: '1a',
            pageIndex: 0,
            category: 'overwritten_correction',
            writtenSnippet: '5x + 2',
            looksLike: '8x + 2',
            examinerRisk: 'Cross out old digits cleanly instead of writing 5 over 8.',
            severity: 'critical',
            isWrongStep: true
          }
        ]
      }
    ]);

    expect(analysis!.summary.rating).toBe('needs_care');

    const raw = await SessionManagementService.generateMasterPerformanceSummary(
      [{ questionNumber: '1', score: { awardedMarks: 1, totalMarks: 3 }, annotations: [] }],
      'fast',
      undefined,
      undefined,
      undefined,
      undefined,
      { awardedMarks: 1, totalMarks: 3 },
      undefined,
      undefined,
      analysis
    );

    const parsed = JSON.parse(raw!);
    expect(parsed.handwriting).toBeDefined();
    expect(parsed.handwriting.rating).toBe('needs_care');
    expect(parsed.handwriting.issues[0]).toMatchObject({
      q: '1',
      category: 'overwritten_correction',
      ocrText: '8x + 2',
      intendedText: '5x + 2'
    });
  });

  it('filters out invalid, drawing, crossed-out, printed, and identical-snippet Vision risks in precision gate', () => {
    const resolved = buildVisionHandwritingRisks(
      [
        {
          line_id: 'p0_visual_drawing_1_2',
          category: 'faint_or_cramped',
          writtenSnippet: 'matching line',
          examinerRisk: 'Should be dropped because drawing.',
          severity: 'warn'
        },
        {
          line_id: 'p0_q1_line_1',
          category: 'ambiguous_digit',
          writtenSnippet: '45',
          looksLike: '45',
          examinerRisk: 'Identical snippet must be dropped.',
          severity: 'warn'
        },
        {
          line_id: 'p0_q1_line_2',
          category: 'ambiguous_digit',
          writtenSnippet: '16',
          looksLike: '10',
          examinerRisk: 'Crossed out line must be dropped.',
          severity: 'warn'
        }
      ],
      [],
      [],
      '[ID: p0_q1_line_1] 45\n[ID: p0_q1_line_2] [crossed out] 16',
      []
    );

    const analysis = HandwritingQualityService.analyze([
      {
        questionNumber: '1',
        score: { awardedMarks: 4, totalMarks: 4 },
        studentWork: '45',
        visionHandwritingRisks: resolved
      }
    ]);

    expect(analysis).not.toBeNull();
    expect(analysis!.summary.rating).toBe('clear');
    expect(analysis!.summary.issues).toEqual([]);
  });

  it('marks uniformly printed high-confidence submissions as isTyped', () => {
    const analysis = HandwritingQualityService.analyze([
      {
        questionNumber: '1',
        score: { awardedMarks: 3, totalMarks: 3 },
        handwritingOcrLinks: [
          { lineId: 'p0_q1_line_1', classificationText: '2x + 1 = 7', linkedOcrId: 'p0_ocr_1', ocrText: '2x + 1 = 7', ocrMatchStatus: 'MATCHED', confidenceRate: 0.999, isPrinted: true }
        ],
        visionHandwritingRisks: []
      }
    ]);

    expect(analysis).not.toBeNull();
    expect(analysis!.summary.isTyped).toBe(true);
    expect(HandwritingQualityService.formatForSummaryPrompt(analysis)).toBe('');
  });

  it('crops a crisp JPEG thumbnail via sharp and strips internal bbox fields', async () => {
    const testPng = await sharp({
      create: {
        width: 400,
        height: 300,
        channels: 3,
        background: { r: 255, g: 255, b: 255 }
      }
    }).png().toBuffer();

    const analysis = HandwritingQualityService.analyze([
      {
        questionNumber: '4',
        score: { awardedMarks: 2, totalMarks: 5 },
        visionHandwritingRisks: [
          {
            lineId: 'p0_q4_line_2',
            subQuestion: '4b',
            pageIndex: 0,
            category: 'ambiguous_digit',
            writtenSnippet: '4.9',
            looksLike: '9.9',
            examinerRisk: 'Keep the top of 4 open so it cannot be misread as 9.',
            severity: 'warn',
            bbox: [60, 100, 120, 32],
            bboxUnit: 'pixels'
          }
        ]
      }
    ]);

    await HandwritingQualityService.attachCropThumbnails(analysis, [
      { imageData: `data:image/png;base64,${testPng.toString('base64')}`, width: 400, height: 300 }
    ]);

    expect(analysis!.summary.issues).toHaveLength(1);
    const issue = analysis!.summary.issues[0];
    expect(issue.cropDataUrl).toMatch(/^data:image\/jpeg;base64,/);
    expect(issue.bbox).toBeUndefined();
    expect(issue.bboxUnit).toBeUndefined();
  });
});
