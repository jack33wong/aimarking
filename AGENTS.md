# AI Marking — Agent & Developer Workflow Rules

Always follow these rules in every conversation and task touching `backend/` or `frontend/` marking flows.

## 7 Non-Negotiable Marking Requirements

1. **Custom Marking Scheme Priority:** Always respect a user-uploaded marking scheme. Reuse official DB schemes ONLY via verified Tier 0 (SHA-256) / Tier 1 (canonical text hash) / Tier 1.5 (deterministic content verification at `$0.00`); otherwise extract from the uploaded file. If uploaded MS parsing fails, **pause with 0 credits** and prompt the user to re-upload or confirm **General Marking Scheme**. Partial custom MS grades covered questions with the uploaded MS and uncovered questions with General Marking Scheme.
2. **Total Mark of the Paper:** Preserve cover-priority paper totals, reconcile generic tasks against checksum-verified `DigitalPaperStructure`, prune unattempted optional-choice tasks before Stage 4 Marking, and never let a partial-chunk `paperTotalMarks` override a larger merged question sum.
3. **Final Result Page & Question Ordering:** Preserve physical page order on single digital PDFs and compiled topic packs; straighten loose/shuffled photos (`24→27`); sort questions canonically via `getQuestionSortValue` (`1.2 < 1.10`, `S2-1`, `P2-2`).
4. **Follow User Instructions (e.g. `"attempted only"`):** Exclude unattempted questions and unattempted sub-questions from **both** user score and denominator (point-based and composite/LoR).
5. **No False Positive Question Detection:** Keep the existing DB consensus gate and `verifySchemeAlignment` LLM guardrail; keep fallback question numbering bounded so trailing unnumbered pages never invent phantom `Q(max+1)`.
6. **Auto-Catalog Reliability & Manual Recovery:** Dump clean, directly-importable canonical JSON to terminal logs and alert email via `AdminAlertService.recordAutoCatalogRecovery` on incomplete persists and runtime exceptions. Do not add a Firestore recovery queue or Admin UI unless requested.
7. **Never Show `"Rubric"` to Users + Accuracy:** **NEVER** display the word `"Rubric"` in frontend UI or user-facing backend copy (use `"Marking Scheme"` or `"General Marking Scheme"`). Keep internal code identifiers (`rubricEvaluation`, `gradeWithGeneralRubric`, etc.) unchanged so existing contracts stay intact.

## Mandatory Testing & Cost Workflow

- **TDD Order:** Fix marking bugs **Test First (Red) -> Code Fix (Green)** at **`$0.00`**.
- **Strict Cost Guard:** **NEVER** run `RECORD_GOLDEN_CASSETTE=true` or `LIVE_GOLDEN=true` without explicit user approval and an explicit `EVAL_BUDGET_USD` cap.
- **Required Verification Before Finishing / Pushing:**
  - Fast offline matrix (~8s, `$0.00`):
    ```bash
    cd backend && npx jest --runInBand tests/goldenRegressionMatrix.test.ts tests/goldenCassetteHarness.test.ts --no-coverage
    ```
  - Full offline E2E cassette replay (~90s, `$0.00`, required whenever marking/PDF/OCR pipeline files change):
    ```bash
    cd backend && npm run test:golden-cassette
    ```
  - Backend TypeScript build:
    ```bash
    cd backend && npm run build
    ```
- **Detailed Runbook:** Load `.agents/skills/golden-regression-testing/SKILL.md` whenever working on golden tests, cassettes, or `manifest.ts`.

## Repository Conventions

- **Backend ESM Imports:** Always use `.js` extensions on relative imports in `backend/`.
- **Gitignored Golden Media:** Golden PDFs/images are gitignored locally; guard reads in tests with `if (fs.existsSync(...))` so fresh CI clones pass.
- **Keep Cassettes Compact & Clean:** Never store base64 `data:image/` payloads in `cassette.json` files.
