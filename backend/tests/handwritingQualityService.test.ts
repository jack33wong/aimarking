import {
  buildHandwritingOcrLinks,
  HandwritingQualityService
} from '../services/marking/HandwritingQualityService.js';

describe('HandwritingQualityService — false-positive filtering', () => {
  it('skips [circled] MCQ printed options so printed text misreads are never flagged as handwriting issues', () => {
    const rawAnnotations = [
      {
        line_id: 'p0_q4_line_1',
        linked_ocr_id: 'p0_ocr_13',
        ocr_match_status: 'MATCHED',
        action: 'cross',
        subQuestion: '4',
        pageIndex: 0
      }
    ];
    const ocrTextForPrompt = '[ID: p0_q4_line_1] [circled] C. 3.0 \\times 10^6\\text{ cm/s}';
    const rawOcrBlocks = [
      { id: 'p0_ocr_13', text: 'C.30 x 10 cm / s', confidence: 0.72 }
    ];

    const links = buildHandwritingOcrLinks(rawAnnotations, ocrTextForPrompt, rawOcrBlocks);
    expect(links).toHaveLength(0);
  });

  it('ignores spacing/hyphen differences ("X - rays" vs "x-rays"), unit block splits ("340" vs "340 /s"), and printed blocks', () => {
    const result = HandwritingQualityService.analyze([
      {
        questionNumber: '8',
        score: { awardedMarks: 2, totalMarks: 6 },
        handwritingOcrLinks: [
          {
            lineId: 'p0_q8_line_2',
            classificationText: '340 \\text{ /s}',
            linkedOcrId: 'p0_ocr_9',
            ocrText: '340',
            ocrMatchStatus: 'MATCHED',
            confidenceRate: 0.94,
            isWrongStep: true,
            subQuestion: '8bi'
          }
        ]
      },
      {
        questionNumber: '10',
        score: { awardedMarks: 5, totalMarks: 7 },
        handwritingOcrLinks: [
          {
            lineId: 'p1_q10_line_5',
            classificationText: 'x-rays',
            linkedOcrId: 'p1_ocr_3',
            ocrText: 'X - rays',
            ocrMatchStatus: 'MATCHED',
            confidenceRate: 0.96,
            isWrongStep: false,
            subQuestion: '10bi'
          },
          {
            lineId: 'p1_q10_line_6',
            classificationText: 'visible light',
            linkedOcrId: 'p1_ocr_5',
            ocrText: 'visibie light',
            ocrMatchStatus: 'MATCHED',
            confidenceRate: 0.95,
            isPrinted: true,
            isWrongStep: true,
            subQuestion: '10bii'
          }
        ]
      }
    ]);

    expect(result).not.toBeNull();
    expect(result!.summary.rating).toBe('clear');
    expect(result!.summary.issues).toHaveLength(0);
  });

  it('flags genuine Vision-LLM digit/symbol ambiguities (e.g. "807" vs "800") while staying Clear on OCR-only mismatches', () => {
    const ocrOnly = HandwritingQualityService.analyze([
      {
        questionNumber: '8',
        score: { awardedMarks: 1, totalMarks: 3 },
        handwritingOcrLinks: [
          {
            lineId: 'p0_q8_line_6',
            classificationText: '340 / 800 = 0.425',
            linkedOcrId: 'p0_ocr_22',
            ocrText: '340 / 807 = 0.425',
            ocrMatchStatus: 'MATCHED',
            confidenceRate: 0.74,
            isWrongStep: true,
            subQuestion: '8bii'
          }
        ],
        visionHandwritingRisks: []
      }
    ]);
    expect(ocrOnly!.summary.rating).toBe('clear');
    expect(ocrOnly!.summary.issues).toHaveLength(0);

    const visionFlagged = HandwritingQualityService.analyze([
      {
        questionNumber: '8',
        score: { awardedMarks: 1, totalMarks: 3 },
        visionHandwritingRisks: [
          {
            lineId: 'p0_q8_line_6',
            subQuestion: '8bii',
            pageIndex: 0,
            category: 'ambiguous_digit',
            writtenSnippet: '800',
            looksLike: '807',
            examinerRisk: 'Close the final 0 clearly so examiners do not read 807.',
            severity: 'critical',
            isWrongStep: true
          }
        ]
      }
    ]);

    expect(visionFlagged).not.toBeNull();
    expect(visionFlagged!.summary.rating).toBe('needs_care');
    expect(visionFlagged!.summary.issues.length).toBeGreaterThan(0);
    expect(visionFlagged!.summary.issues[0].q).toBe('8');
  });

  it('ignores chemistry LaTeX arrows/subscripts (\\longrightarrow, _, Unicode →/₂) and calibrates Google Vision (vision_verbatim) confidence cleanly', () => {
    const result = HandwritingQualityService.analyze([
      {
        questionNumber: '1',
        score: { awardedMarks: 8, totalMarks: 9 },
        handwritingOcrLinks: [
          {
            lineId: 'p0_q1_line_11',
            classificationText: 'Mole of Mg_3N_2 = 0.05',
            linkedOcrId: 'p0_ocr_45',
            ocrText: 'more of Mg3 N₂ = 0.05',
            ocrMatchStatus: 'MATCHED',
            confidenceRate: 0.82,
            isWrongStep: false,
            subQuestion: '1biv',
            ocrSource: 'vision_verbatim'
          }
        ]
      },
      {
        questionNumber: '5',
        score: { awardedMarks: 7, totalMarks: 13 },
        handwritingOcrLinks: [
          {
            lineId: 'p1_q5_line_13',
            classificationText: '\\text{CH}_3\\text{CH}_2\\text{CH}_2\\text{COOH} + [\\text{H}] \\longrightarrow \\text{CH}_3\\text{CH}_2\\text{CH}_2\\text{CH}_2\\text{OH}',
            linkedOcrId: 'p1_ocr_44',
            ocrText: 'CH3 CH2 CH2COOH + [ H ] → CH 3 CH 2 CH 2 CH 2 OH',
            ocrMatchStatus: 'MATCHED',
            confidenceRate: 0.83,
            isWrongStep: true,
            subQuestion: '5ciii',
            ocrSource: 'vision_verbatim'
          }
        ]
      }
    ]);

    expect(result).not.toBeNull();
    expect(result!.summary.rating).toBe('clear');
    expect(result!.summary.label).toBe('Clear');
    expect(result!.summary.issues).toHaveLength(0);
  });

  it('ignores multi-block OCR splits where OCR cleanly read one line or fragment of the full answer', () => {
    const result = HandwritingQualityService.analyze([
      {
        questionNumber: '4',
        score: { awardedMarks: 6, totalMarks: 8 },
        handwritingOcrLinks: [
          {
            lineId: 'p0_q4_line_6',
            classificationText: '\\text{CF}_3\\text{CHBrCl} \\rightarrow \\cdot \\text{CF}_3\\text{CHCl} + \\cdot \\text{Br}',
            linkedOcrId: 'p0_ocr_49',
            ocrText: 'CF 3 CHBr Cl → • CF3 CH CL',
            ocrMatchStatus: 'MATCHED',
            confidenceRate: 0.84,
            isWrongStep: false,
            subQuestion: '4bii',
            ocrSource: 'vision_verbatim'
          }
        ]
      },
      {
        questionNumber: '5',
        score: { awardedMarks: 7, totalMarks: 13 },
        handwritingOcrLinks: [
          {
            lineId: 'p0_q5_line_8',
            classificationText: 'Electrophilic Substitution',
            linkedOcrId: 'p0_ocr_30',
            ocrText: 'Substitution',
            ocrMatchStatus: 'MATCHED',
            confidenceRate: 0.85,
            isWrongStep: true,
            subQuestion: '5a',
            ocrSource: 'vision_verbatim'
          }
        ]
      }
    ]);

    expect(result).not.toBeNull();
    expect(result!.summary.rating).toBe('clear');
    expect(result!.summary.issues).toHaveLength(0);
  });

  it('ignores high-confidence OCR homoglyphs (O↔0, I↔1) on correct chemistry steps', () => {
    const result = HandwritingQualityService.analyze([
      {
        questionNumber: '5',
        score: { awardedMarks: 7, totalMarks: 13 },
        handwritingOcrLinks: [
          {
            lineId: 'p0_q5_line_9',
            classificationText: '\\text{C-I bond weaker than C-Br bond.}',
            linkedOcrId: 'p0_ocr_35',
            ocrText: 'C - 1 bond weaker than',
            ocrMatchStatus: 'MATCHED',
            confidenceRate: 0.84,
            isWrongStep: false,
            subQuestion: '5b',
            ocrSource: 'vision_verbatim'
          }
        ]
      },
      {
        questionNumber: '6',
        score: { awardedMarks: 7, totalMarks: 7 },
        handwritingOcrLinks: [
          {
            lineId: 'p1_q6_line_14',
            classificationText: 'C_3H_3O_2^+',
            linkedOcrId: 'p1_ocr_39',
            ocrText: 'C3H302',
            ocrMatchStatus: 'MATCHED',
            confidenceRate: 0.85,
            isWrongStep: false,
            subQuestion: '6cii',
            ocrSource: 'vision_verbatim'
          }
        ]
      }
    ]);

    expect(result).not.toBeNull();
    expect(result!.summary.rating).toBe('clear');
    expect(result!.summary.issues).toHaveLength(0);
  });
});
