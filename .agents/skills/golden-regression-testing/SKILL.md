---
name: golden-regression-testing
description: >-
  Run, extend, and maintain the $0.00 offline golden regression tests and
  record-and-replay LLM/OCR cassettes for the AI Marking pipeline. Use when
  modifying marking, PDF ingestion, OCR, scheme resolution, scoring, ordering,
  auto-catalog, or user-facing marking copy, or when adding/replaying golden
  folder test cases.
---

# Golden Regression Testing & Cassette Workflow

Use this two-layer `$0.00` defense to protect all 7 marking requirements without paying live LLM/OCR costs during normal development or CI.

## Architecture

- **Manifest:** `backend/tests/fixtures/golden/manifest.ts` — Declarative spec for all 14 golden folders.
- **Layer 1 — Fast Requirement Matrix (`$0.00`, ~8s):**
  - `backend/tests/goldenRegressionMatrix.test.ts` — Hard-blocks `ModelProvider.callGeminiChat` and `callGeminiText` (`EXTERNAL_API_BLOCKED`). Tests all 7 requirements directly plus a static `"No Rubric"` scan across `frontend/src` and user-facing backend copy.
  - `backend/tests/goldenCassetteHarness.test.ts` — Offline self-tests for the cassette recorder/replayer (atomic flush, parallel `Promise.all` matching, volatile ID normalization, `maxCalls` abort, zero base64 leaks, `CASSETTE_MISS_EXTERNAL_API_BLOCKED`).
- **Layer 2 — Full-Pipeline Recorded Cassette Replay (`$0.00`, ~90s):**
  - `backend/tests/helpers/goldenCassette.ts` — Wraps `ModelProvider`, `GoogleVisionService`, `MathpixService`, `GradeBoundaryService`, `QuestionDetectionService`, and `DigitalPaperStructureService` via `wrapMethod` (`jest.fn`). Stubs `getFirestore` -> `null`, `QuestionDetectionService` list lookups -> `[]`, and `ImageStorageService` uploads in replay mode so zero network/open-handle hangs occur.
  - `backend/tests/goldenCassetteReplay.test.ts` — Replays `MarkingPipelineService.executePipeline(...)` end-to-end for every folder that has both `cassette.json` and local fixture media on disk.

## Currently Recorded Core Cassettes

1. `edexcel-econ-ms-screenshots` (`2.5M`, 17 calls) — Loose shuffled photos, MS screenshot interception (`+1 more`), page straightening (`IMG_7072→7075`), Dual-AO LoR Q13 (`20m`).
2. `computer` (`3.6M`, 50/48 calls) — Digital QP, `DigitalPaperStructure` reconciliation (`75/75 OK`), `resolvedMarkingSource.type === 'general'`, `PIPELINE-HEALTH: OK`.
3. `edexcel-wec11-econ` (`7.6M`, 68/67 calls) — Digital QP + user-uploaded MS (`80m`), `VISION_VERBATIM` optional-choice pruning of unattempted `Q14`, zero phantom `Q15`/`Q21–24`, `PIPELINE-HEALTH: OK`.
4. `maths` (`1.9M`, 75 calls) — Scanned Maths QP + Mathpix LaTeX + 59p Vision MS (`100m`), partial-chunk `paperTotalMarks: 50` rejection (zero `DENOMINATOR_ANOMALY`).

*(Note: `edexcel-wec11-econ` uses 67 of 68 recorded calls after Fix 1A pruned unattempted optional Q14. `maths` keeps `hasCorruptedGlyphs=true` because its real 59p MS PDF has 1,812 MathType PUA chars.)*

## Commands

### 1. Fast Offline Check (`$0.00`, ~8s)
```bash
cd backend && npx jest --runInBand tests/goldenRegressionMatrix.test.ts tests/goldenCassetteHarness.test.ts --no-coverage
```

### 2. Full Golden Suite (`$0.00`, includes matrix + harness + unit suites)
```bash
cd backend && npm run test:golden
```

### 3. Full-Pipeline E2E Cassette Replay (`$0.00`, ~90s, requires local gitignored media)
```bash
cd backend && npm run test:golden-cassette
```

### 4. Backend Build Check
```bash
cd backend && npm run build
```

## Red -> Green Bugfix Workflow

1. Add a focused `$0.00` regression test to `backend/tests/goldenRegressionMatrix.test.ts` (or invariant assertion to `goldenCassetteReplay.test.ts`) reproducing the bug.
2. Run the test and confirm it **fails** (Red) before editing production code.
3. Implement the smallest clean fix.
4. Re-run `goldenRegressionMatrix.test.ts`, `goldenCassetteHarness.test.ts`, `npm run test:golden-cassette`, and `npm run build` inside the sandbox (confirm 0 failures, 0 TS errors, 0 open handles).

## Recording a New Cassette (GATED — Explicit User Approval Required)

**NEVER** run recording or live tests without explicit user approval and a hard budget cap:

```bash
cd backend && RECORD_GOLDEN_CASSETTE=true GOLDEN_CASE=<folder-id> EVAL_BUDGET_USD=0.50 CASSETTE_MAX_CALLS=200 npx jest --runInBand tests/goldenCassetteReplay.test.ts --no-coverage
```

Guardrails automatically enforced by `goldenCassette.ts`:
- `EVAL_COLD_CACHE=true`, `EVAL_READONLY_CATALOG=true`, `CACHE_NAMESPACE=golden_cassette_record`
- Hard `EVAL_BUDGET_USD` cap and `CASSETTE_MAX_CALLS` abort (default `200`)
- Atomic compact JSON writes (`cassette.json.tmp` -> `cassette.json`)
- Zero `data:image/` base64 blobs stored (SHA-256 fingerprints only)
- Immediately verify offline sandboxed replay (`npm run test:golden-cassette`) after recording.
- Check `hasDataImage: false` in the recorded JSON before committing.

## When to Run a Live Sanity Check

Cassettes freeze previous LLM outputs. After major prompt edits or Gemini model upgrades, ask the user before running a single cheap live check (`edexcel-econ-ms-screenshots`, ~`$0.12`).
