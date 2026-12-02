import { describe, it, expect, jest } from '@jest/globals';
import { SVGOverlayService } from '../services/marking/svgOverlayService.js';
import { OCRService } from '../services/ocr/OCRService.js';
import { GoogleVisionService } from '../services/ocr/GoogleVisionService.js';
import { AnnotationLinker } from '../services/marking/core/AnnotationLinker.js';

describe('Essay Zero-Overlap Callouts & VISION_VERBATIM Printed-Block Iron Dome Vetoes', () => {
  it('suppresses multi-line white reasoning boxes over dense full-width essay prose while preserving word circles and margin pills', () => {
    const denseLinedPaperRects = Array.from({ length: 28 }, (_, idx) => ({
      x: 55,
      y: 120 + idx * 72,
      w: 1490,
      h: 58,
    }));

    const annotations: any[] = [
      {
        action: 'circle',
        text: '[AO6] Spelling',
        student_text: 'immesurable',
        reasoning: "Spelling: 'immesurable' -> 'immeasurable'",
        bbox: [180, 624, 210, 48],
      },
      {
        action: 'tick',
        text: '[AO5 L3]',
        student_text: 'What if there was a way to make this process feel less tedious?',
        reasoning: 'Clear conversational hook engages reader',
        bbox: [90, 696, 1320, 48],
      },
    ];

    const denseInkMap = {
      getInkDensity: () => 0.22,
    };

    const svg = (SVGOverlayService as any).createSVGOverlay(
      annotations,
      1650,
      2339,
      { width: 1650, height: 2339 },
      [{ scoreText: '30/45' }],
      '30/45',
      false,
      [],
      false,
      denseInkMap,
      undefined,
      undefined,
      denseLinedPaperRects
    ) as string;

    // Yellow circle over misspelled word and compact right-margin badges remain intact
    expect(svg).toContain('stroke="#f59e0b"');
    expect(svg).toContain('AO6 Spell');
    expect(svg).toContain('AO5 L3');

    // Multi-line translucent white callout boxes (`fill="rgba(255, 255, 255, 0.75)"`) must NOT be stamped over student handwriting
    expect(svg).not.toContain('fill="rgba(255, 255, 255, 0.75)"');
    expect(svg).not.toContain('Clear conversational');
  });

  it('renders a compact 1-word *immeasurable micro-tag above a circled spelling mistake when clean inter-line whitespace exists', () => {
    // Generous inter-line gap above y=640 so the 1-word micro-tag fits without touching handwriting
    const spacedProseRects = [
      { x: 60, y: 500, w: 1460, h: 42 },
      { x: 60, y: 640, w: 1460, h: 42 },
      { x: 60, y: 760, w: 1460, h: 42 },
    ];

    const annotations: any[] = [
      {
        action: 'circle',
        text: '[AO6] Spelling',
        student_text: 'immesurable',
        reasoning: "Spelling: 'immesurable' -> 'immeasurable'",
        bbox: [180, 640, 210, 42],
      },
    ];

    // Dense ink everywhere except the clean inter-line whitespace strip at y=585..638
    const selectiveInkMap = {
      getInkDensity: (_px: number, py: number, _pw: number, ph: number) => {
        if (py >= 580 && py + ph <= 639) return 0.01;
        return 0.25;
      },
    };

    const svg = (SVGOverlayService as any).createSVGOverlay(
      annotations,
      1650,
      2339,
      { width: 1650, height: 2339 },
      undefined,
      undefined,
      false,
      [],
      false,
      selectiveInkMap,
      undefined,
      undefined,
      spacedProseRects
    ) as string;

    expect(svg).toContain('>*immeasurable</text>');
    expect(svg).not.toContain('fill="rgba(255, 255, 255, 0.75)"');
  });

  it('tags printed left-margin bullets/question numbers as isPrinted=true in VISION_VERBATIM while keeping handwritten words isHandwritten=true', async () => {
    const detectSpy = jest.spyOn(GoogleVisionService, 'detectText').mockResolvedValue({ fullTextAnnotation: {} } as any);
    const processSpy = jest.spyOn(GoogleVisionService, 'processTextAnnotation').mockReturnValue([
      {
        text: '2',
        confidence: 0.99,
        geometry: { minX: 95, minY: 1450, width: 28, height: 36 },
      },
      {
        text: 'immesurable',
        confidence: 0.88,
        geometry: { minX: 220, minY: 640, width: 195, height: 42 },
      },
      {
        text: '[4 marks]',
        confidence: 0.99,
        geometry: { minX: 1380, minY: 420, width: 140, height: 34 },
      },
    ] as any);

    try {
      const res = await (OCRService as any).processVisionVerbatimStrategy(
        Buffer.from('fake'),
        { width: 1650, height: 2339 },
        { pageIndex: 0 }
      );

      expect(res.mathBlocks).toHaveLength(3);
      const bulletBlock = res.mathBlocks.find((b: any) => b.googleVisionText === '2');
      const wordBlock = res.mathBlocks.find((b: any) => b.googleVisionText === 'immesurable');
      const marksBlock = res.mathBlocks.find((b: any) => b.googleVisionText === '[4 marks]');

      expect(bulletBlock.isPrinted).toBe(true);
      expect(bulletBlock.isHandwritten).toBe(false);

      expect(wordBlock.isPrinted).toBe(false);
      expect(wordBlock.isHandwritten).toBe(true);

      expect(marksBlock.isPrinted).toBe(true);
      expect(marksBlock.isHandwritten).toBe(false);

      // Verify AnnotationLinker Fidelity Veto rejects linking a non-matching student answer onto printed bullet "2"
      const linked = AnnotationLinker.resolveLinksWithZones(
        [
          {
            action: 'cross',
            text: '0',
            subQuestion: '7a',
            line_id: 'p0_q7_line_2',
            linked_ocr_id: 'p0_ocr_0',
            ocr_match_status: 'MATCHED',
            student_text: '16.5 sensor',
            pageIndex: 0,
          },
        ],
        {
          '7a': [{ pageIndex: 0, startY: 1200, endY: 1700, x: 80, width: 1400 }],
        },
        [
          {
            id: 'p0_ocr_0',
            pageIndex: 0,
            text: '2',
            bbox: [95, 1450, 28, 36],
            coordinates: { x: 95, y: 1450, width: 28, height: 36 },
            isHandwritten: false,
            isPrinted: true,
          },
        ],
        [],
        '7',
        [{ line_id: 'p0_q7_line_2', pageIndex: 0, text: '16.5 sensor', bbox: [25, 62, 20, 3], unit: 'percentage', isHandwritten: true }],
        new Map([[0, { width: 1650, height: 2339 }]]),
        ['7a']
      );

      expect(linked[0].ocr_match_status).toBe('UNMATCHED');
    } finally {
      detectSpy.mockRestore();
      processSpy.mockRestore();
    }
  });
});
