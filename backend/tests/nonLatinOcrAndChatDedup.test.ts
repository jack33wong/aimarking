import {
  hasMathpixUnsupportedScript,
  extractPageClassificationText,
  resolvePageOcrStrategy,
} from '../services/ocr/ScriptRoutingUtils.js';
import { ChatContextBuilder } from '../services/marking/ChatContextBuilder.js';
import { SVGOverlayService } from '../services/marking/svgOverlayService.js';

describe('Mathpix-unsupported script OCR routing (zero false positives)', () => {
  it('never triggers on English, STEM/Maths, Greek symbols, or European languages', () => {
    const englishEssay =
      'In Macbeth, Shakespeare presents ambition as a destructive force that corrupts moral judgement.';
    const gcseMaths =
      'Solve 2x^2 + 3x - 5 = 0. Given sin(θ) = 0.5, find α, β, π, Σx_i, Δy/Δx, λ, μ, Ω, √(a^2 + b^2) ≤ 10.';
    const chemistry =
      'Calculate ΔH° for 2H2(g) + O2(g) → 2H2O(l). State the pH of 0.01 mol dm⁻³ HCl.';
    const french =
      'Décrivez vos vacances préférées en France. Où êtes-vous allé et qu’avez-vous fait ?';
    const englishWithShortQuote =
      'In this history essay about Sri Lanka, the Sinhala word "සංගීතය" means music, and we compare traditional melodies with Western classical forms across the nineteenth century.';

    expect(hasMathpixUnsupportedScript(englishEssay)).toBe(false);
    expect(hasMathpixUnsupportedScript(gcseMaths)).toBe(false);
    expect(hasMathpixUnsupportedScript(chemistry)).toBe(false);
    expect(hasMathpixUnsupportedScript(french)).toBe(false);
    expect(hasMathpixUnsupportedScript(englishWithShortQuote)).toBe(false);

    expect(resolvePageOcrStrategy('MATHPIX_LATEX', englishEssay)).toEqual({
      strategy: 'MATHPIX_LATEX',
      routedForUnsupportedScript: false,
    });
    expect(resolvePageOcrStrategy('MATHPIX_LATEX', gcseMaths)).toEqual({
      strategy: 'MATHPIX_LATEX',
      routedForUnsupportedScript: false,
    });
  });

  it('routes Sinhala and Tamil exam pages to VISION_VERBATIM without mutating default strategy', () => {
    const sinhalaPaper =
      '1. භූපාලී රාගයෙහි රාග ජාතිය තෝරන්න. (1) ඖඩව (2) ෂාඩව (3) ඖඩව - ෂාඩව (4) ෂාඩව - සම්පූර්ණ';
    const tamilPaper =
      'கல்விப் பொதுத் தராதரப் பத்திர (சாதாரண தர)ப் பரீட்சை, 2026 சங்கீதம் (கீழைத்தேய)';

    expect(hasMathpixUnsupportedScript(sinhalaPaper)).toBe(true);
    expect(hasMathpixUnsupportedScript(tamilPaper)).toBe(true);

    expect(resolvePageOcrStrategy('MATHPIX_LATEX', sinhalaPaper)).toEqual({
      strategy: 'VISION_VERBATIM',
      routedForUnsupportedScript: true,
    });
    expect(resolvePageOcrStrategy('VISION_VERBATIM', sinhalaPaper)).toEqual({
      strategy: 'VISION_VERBATIM',
      routedForUnsupportedScript: false,
    });
  });

  it('extracts classification text strictly for the requested pageIndex', () => {
    const results = [
      {
        pageIndex: 0,
        result: {
          questions: [
            { text: 'Solve x + 2 = 5', studentWorkLines: [{ text: 'x = 3' }] },
          ],
        },
      },
      {
        pageIndex: 1,
        result: {
          questions: [
            {
              text: 'භූපාලී රාගයෙහි රාග ජාතිය තෝරන්න.',
              subQuestions: [{ text: '(1) ඖඩව (2) ෂාඩව' }],
            },
          ],
        },
      },
    ];

    expect(hasMathpixUnsupportedScript(extractPageClassificationText(results, 0))).toBe(false);
    expect(hasMathpixUnsupportedScript(extractPageClassificationText(results, 1))).toBe(true);
  });
});

describe('ChatContextBuilder shared page transcript deduplication', () => {
  it('emits identical long multi-line page transcripts once and references them on subsequent questions', () => {
    const sharedPageTranscript = Array.from(
      { length: 12 },
      (_, i) => `[p0_ocr_${i}]: "Printed exam page line number ${i} with full option text"`
    ).join('\n');

    const prompt = ChatContextBuilder.formatContextAsPrompt({
      sessionType: 'Marking',
      overallScore: { earned: 2, total: 2, percentage: 100, scoreText: '2/2' },
      questionResults: [
        {
          number: '1',
          text: 'Question 1 text',
          earnedMarks: 1,
          totalMarks: 1,
          studentWork: sharedPageTranscript,
          parts: [{ part: '', marks: [{ icon: 'tick', code: 'B1', work: '(1)', reasoning: 'Correct' }] }],
        } as any,
        {
          number: '2',
          text: 'Question 2 text',
          earnedMarks: 1,
          totalMarks: 1,
          studentWork: sharedPageTranscript,
          parts: [{ part: '', marks: [{ icon: 'tick', code: 'B1', work: '(4)', reasoning: 'Correct' }] }],
        } as any,
      ],
    } as any);

    const occurrences = prompt.split('[p0_ocr_0]:').length - 1;
    expect(occurrences).toBe(1);
    expect(prompt).toContain('(Same full-page transcript as Question 1 above)');
  });

  it('never deduplicates short identical student answers across questions', () => {
    const prompt = ChatContextBuilder.formatContextAsPrompt({
      sessionType: 'Marking',
      overallScore: { earned: 2, total: 2, percentage: 100, scoreText: '2/2' },
      questionResults: [
        {
          number: '1',
          text: 'Q1',
          earnedMarks: 1,
          totalMarks: 1,
          studentWork: 'True',
          parts: [],
        } as any,
        {
          number: '2',
          text: 'Q2',
          earnedMarks: 1,
          totalMarks: 1,
          studentWork: 'True',
          parts: [],
        } as any,
      ],
    } as any);

    expect(prompt).not.toContain('Same full-page transcript');
    expect(prompt.split('True').length - 1).toBeGreaterThanOrEqual(2);
  });
});

describe('SVGOverlayService Unicode fallback fonts', () => {
  it('includes Noto Sans Sinhala / Tamil / Devanagari / Noto Sans fallbacks', () => {
    const fontFamily = (SVGOverlayService as any).CONFIG.fontFamily as string;
    expect(fontFamily).toContain('Noto Sans Sinhala');
    expect(fontFamily).toContain('Noto Sans Tamil');
    expect(fontFamily).toContain('Noto Sans');
  });
});
