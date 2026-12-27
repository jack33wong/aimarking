# Golden Fixture: Edexcel Economics Section D Q13 (Mixed Loose Photos + Mobile MS Screenshots)

- **Session ID (anonymized):** `sub-1798395009627-l9oolh`
- **Board / Subject:** Pearson Edexcel IAL Economics (Section D, Q13 — Nigeria 5% indirect fuel tax)
- **Upload Shape:** 6 loose mobile images (4 `.jpeg` camera photos of handwritten student work + 2 `.png` mobile screenshots of a multi-AO Level-of-Response Mark Scheme)
  - `IMG_7072_p24_student_q13.jpg` — Student answer Page 24 (diagram + opening definitions)
  - `IMG_7073_p25_student_q13.jpg` — Student answer Page 25
  - `IMG_7074_p26_student_q13.jpg` — Student answer Page 26 (note OCR noise `"60"` above printed footer `"26"`)
  - `IMG_7075_p27_student_q13.jpg` — Student answer Page 27
  - `IMG_7076_mark_scheme_p1.jpg` — Official Mark Scheme screenshot 1 (KAA 12 marks + L1–L3 descriptors)
  - `IMG_7077_mark_scheme_p2.jpg` — Official Mark Scheme screenshot 2 (L1–L4 KAA + Evaluation 8 marks + L1–L3 descriptors)

## Why This Fixture Exists
Unlike all other non-Maths golden folders (which are 2-PDF uploads), this fixture covers the mobile loose-image workflow where:
1. Pre-Inspect previously sampled only `[0, mid]` and missed appended `.png` MS screenshots.
2. `gemini-3.5-flash-lite` (`preFlight`) missed both tall mobile MS screenshots, causing General AI Rubric fallback (`8/12`) instead of the uploaded 20-mark scheme (`12` KAA + `8` Evaluation, `DUAL_AO_LOR`).
3. Page 26 OCR had handwritten `"so"` misread as `"60"` above the bottom printed footer `"26"`, causing Page 27 to sort before Page 26.

## Expected Invariants
- `PreInspectService` inspects the `.png` MS screenshot and returns `markSchemeSource: 'user_attached'`, `hasMarkScheme: true`.
- `MarkSchemePageDetector` promotes `p1` (`IMG_7076`) and `p2` (`IMG_7077`) with `confidence: 'high'` and keeps `p0`, `p3`, `p4`, `p5` as student work (`isMarkScheme: false`).
- Total expected question tariff: **20 marks** (`12` KAA + `8` Evaluation, `DUAL_AO_LOR`).
- Student page sorting order: `24 → 25 → 26 → 27`.
