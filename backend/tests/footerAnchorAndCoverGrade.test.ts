import { MarkingZoneService } from '../services/marking/MarkingZoneService.js';
import { MarkingInstructionService } from '../services/marking/MarkingInstructionService.js';

describe('Page-footer bare-digit guard & Q16 boundary isolation (1MA1/1H p15 regression)', () => {
  it('anchors Q16 on the real question header instead of the bottom page-number footer "16" and isolates Q15 vs Q16 OCR blocks', () => {
    const pageDimensionsMap = new Map<number, { width: number; height: number }>([
      [15, { width: 1819, height: 2573 }]
    ]);

    const rawBlocks = [
      { id: 'p15_ocr_1', pageIndex: 15, text: '15 (a) Factorise a^2 - b^2', coordinates: { x: 140, y: 260, width: 520, height: 42 } },
      { id: 'p15_ocr_2', pageIndex: 15, text: '(a+b)(a-b)', coordinates: { x: 240, y: 380, width: 220, height: 42 } },
      { id: 'p15_ocr_5', pageIndex: 15, text: '(b) Hence, or otherwise, simplify fully (x^2+4)^2 - (x^2-2)^2', coordinates: { x: 180, y: 600, width: 920, height: 46 } },
      { id: 'p15_ocr_8', pageIndex: 15, text: '12', coordinates: { x: 1400, y: 1160, width: 80, height: 40 } },
      { id: 'p15_ocr_10', pageIndex: 15, text: '16 There are only red counters, blue counters and purple counters in a bag.', coordinates: { x: 140, y: 1320, width: 1200, height: 44 } },
      { id: 'p15_ocr_11', pageIndex: 15, text: 'The ratio of the number of red counters to the number of blue counters is 3 : 17', coordinates: { x: 180, y: 1380, width: 1200, height: 44 } },
      { id: 'p15_ocr_14', pageIndex: 15, text: 'Work out the probability that Sam takes a red counter.', coordinates: { x: 180, y: 1520, width: 900, height: 44 } },
      { id: 'p15_ocr_22', pageIndex: 15, text: '0.12', coordinates: { x: 1480, y: 2240, width: 110, height: 44 } },
      // Bottom-left printed page number "16" on even page of Edexcel exam paper
      { id: 'p15_ocr_23', pageIndex: 15, text: '16', coordinates: { x: 120, y: 2450, width: 45, height: 36 } }
    ];

    const expectedQuestions = [
      { label: '15a', text: 'Factorise a^2 - b^2 (1)', targetPages: [15] },
      { label: '15b', text: 'Hence, or otherwise, simplify fully (x^2+4)^2 - (x^2-2)^2 (3)', targetPages: [15] },
      // Slim non-DB summary text (matches exact log case)
      { label: '16', text: 'Work out probability Sam takes a red counter (3)', targetPages: [15] }
    ];

    const zones = MarkingZoneService.detectSemanticZones(rawBlocks, pageDimensionsMap, expectedQuestions);

    const footerBlock = rawBlocks.find(b => b.id === 'p15_ocr_23') as any;
    const realQ16Block = rawBlocks.find(b => b.id === 'p15_ocr_10') as any;

    expect(footerBlock._isInstruction).not.toBe(true);
    expect(footerBlock._associatedQuestion).toBeUndefined();
    expect(realQ16Block._isInstruction).toBe(true);
    expect(realQ16Block._associatedQuestion).toBe('16');
    expect(zones['16']?.[0]?.startY).toBe(1320);

    // End-to-end OCR fencing check: Q15 does not steal Q16 blocks, and Q16 retains its answer block "0.12"
    const q15Blocks = MarkingInstructionService.sanitizeOcrBlocks(rawBlocks, null, '15');
    const q16Blocks = MarkingInstructionService.sanitizeOcrBlocks(rawBlocks, null, '16');

    expect(q15Blocks.map(b => b.id)).toContain('p15_ocr_8');
    expect(q15Blocks.map(b => b.id)).not.toContain('p15_ocr_10');
    expect(q15Blocks.map(b => b.id)).not.toContain('p15_ocr_22');
    expect(q16Blocks.map(b => b.id)).toContain('p15_ocr_10');
    expect(q16Blocks.map(b => b.id)).toContain('p15_ocr_22');
  });
});
