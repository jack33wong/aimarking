import {
  isPdfExportIntent,
  collectAnnotatedImageSourcesFromSession,
  buildMarkedPaperFilename,
  generateMarkedPaperPdf
} from '../services/pdf/MarkedPdfExportService.js';

// Valid 1x1 white PNG as base64 data URI
const TINY_PNG_DATA_URI =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';

describe('MarkedPdfExportService', () => {
  describe('isPdfExportIntent', () => {
    it('detects PDF export requests', () => {
      expect(isPdfExportIntent('Can u send me this as pdf')).toBe(true);
      expect(isPdfExportIntent('download pdf')).toBe(true);
      expect(isPdfExportIntent('Please export this marked paper as a PDF')).toBe(true);
      expect(isPdfExportIntent('give me a pdf copy')).toBe(true);
      expect(isPdfExportIntent('save as pdf')).toBe(true);
    });

    it('ignores study questions that happen to mention pdf', () => {
      expect(isPdfExportIntent('Why did I lose marks on Q2 in the pdf?')).toBe(false);
      expect(isPdfExportIntent('Explain question 3 from the pdf')).toBe(false);
      expect(isPdfExportIntent('How do I solve question 2d?')).toBe(false);
      expect(isPdfExportIntent('')).toBe(false);
    });
  });

  describe('collectAnnotatedImageSourcesFromSession', () => {
    it('collects annotated assistant images in order and skips raw PDFs/duplicates', () => {
      const session = {
        messages: [
          {
            role: 'user',
            type: 'marking_upload',
            imageDataArray: ['https://example.com/raw.pdf', 'https://example.com/user_p1.jpg']
          },
          {
            role: 'assistant',
            type: 'marking_annotated',
            imageDataArray: [
              { url: 'https://example.com/annotated_p1.jpg' },
              { imageData: 'https://example.com/annotated_p2.jpg' },
              { url: 'https://example.com/annotated_p1.jpg' }
            ]
          }
        ]
      };

      expect(collectAnnotatedImageSourcesFromSession(session)).toEqual([
        'https://example.com/annotated_p1.jpg',
        'https://example.com/annotated_p2.jpg'
      ]);
    });
  });

  describe('buildMarkedPaperFilename', () => {
    it('uses the chat history session title when present', () => {
      const filename = buildMarkedPaperFilename({
        title: 'Eduqas Geography C112U10-1 · Summer 2025 Q1–Q3',
        detectedQuestion: { examPapers: [{ examBoard: 'WJEC Eduqas', examCode: 'C112U10-1' }] },
        totalScore: '32/100'
      });
      expect(filename).toBe('Eduqas Geography C112U10-1 - Summer 2025 Q1-Q3.pdf');
    });

    it('sanitizes slashes in session titles (e.g. CIE 2210/12 · October/November 2023 Q1–Q13)', () => {
      const filename = buildMarkedPaperFilename({
        title: 'CIE Comp Sci 2210/12 · October/November 2023 Q1–Q13'
      });
      expect(filename).toBe('CIE Comp Sci 2210-12 - October-November 2023 Q1-Q13.pdf');
    });

    it('builds a clean filename from board, paperCode, and score when title is absent', () => {
      const filename = buildMarkedPaperFilename({
        detectedQuestion: { examPapers: [{ board: 'CIE', paperCode: '2210/12' }] },
        totalScore: '36/75'
      });
      expect(filename).toBe('CIE_2210_12_Marked_36_of_75.pdf');
    });
  });

  describe('generateMarkedPaperPdf', () => {
    it('compiles image data URIs into a valid PDF buffer', async () => {
      const pdfBuf = await generateMarkedPaperPdf([TINY_PNG_DATA_URI, TINY_PNG_DATA_URI]);
      expect(Buffer.isBuffer(pdfBuf)).toBe(true);
      expect(pdfBuf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
      expect(pdfBuf.length).toBeGreaterThan(500);
    });
  });
});
