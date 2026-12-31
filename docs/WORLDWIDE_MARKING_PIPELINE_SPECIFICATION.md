# AI Marking — Worldwide Generic Exam Paper Marking Pipeline Specification

> **Document Status:** Current Production Design Specification  
> **Baseline Commit:** `2b385bd6` (`master` / `origin/master`)  
> **Primary Objective:** A single generic, curriculum-agnostic marking pipeline that accurately grades worldwide exam papers (UK GCSE/A-Level/IAL AQA, Pearson Edexcel, OCR, WJEC, Eduqas, CCEA, SQA; CIE IGCSE/O-Level/A-Level; IB; AP; HKDSE; university STEM & humanities; scanned photos, born-digital PDFs, multi-PDF Student + QP + MS bundles, and topic packs) without brittle board-specific forks.

---

## 1. Executive Overview

The AI Marking pipeline is designed around three core architectural principles:

1. **Hybrid Deterministic + Semantic Architecture:**
   - **Deterministic system code** owns structural integrity, hashing, caching, math/budget conservation, canonical ordering, policy immutability, circuit breakers, and user-facing safety guarantees.
   - **Semantic LLMs** own worldwide exam interpretation: handwritten OCR semantics, diagram reading, arbitrary board/language layouts, mark-scheme extraction, optional-question recognition, duplicate-paper arbitration, and grading judgements.
2. **One Generic Pipeline + Composable Calibration Packs:**
   - Rather than forking separate pipelines per subject or exam board, all subjects execute through a unified 6-stage coordinator (`MarkingPipelineService.executePipeline`).
   - High-volume subjects inject lightweight, curriculum-adaptive domain rigor via `SUBJECT_CALIBRATION_PACKS` (e.g., `ECONOMICS` in `backend/config/subjectProfiles.ts`) while keeping the underlying pipeline universal.
3. **Zero-Cost Regression Protection (`$0.00` Offline Verification):**
   - Every non-negotiable requirement and historical production bug is locked down by a two-layer `$0.00` offline test suite: a fast requirement matrix (`goldenRegressionMatrix.test.ts`) and full-pipeline record-and-replay E2E cassettes (`goldenCassetteReplay.test.ts`), including self-contained passive cassettes downloadable directly from production.

---

## 2. The 7+1 Non-Negotiable Requirements

The pipeline enforces the **7 Golden Requirements** (codified in `AGENTS.md`) plus an explicit **8th Defense** against false-positive duplicate question number rejections.

### Requirement 1 — Custom Marking Scheme Priority & 3-Tier Reuse
- **Rule:** Always respect a user-uploaded marking scheme. Reuse an official database marking scheme **only** via verified deterministic tiers:
  - **Tier 0:** Exact SHA-256 PDF binary hash (`parsedMarkingSchemesCache`).
  - **Tier 1:** Canonical digital text hash.
  - **Tier 1.5:** `$0.00` deterministic content verification via `ExamCatalogRepository.getCatalogedSchemeFromDatabase`.
- **Fallback & Parse Failure:** If none of Tiers 0/1/1.5 verify a match, extract directly from the uploaded file. If uploaded MS parsing fails, **pause with 0 credits charged** and prompt the user to re-upload or confirm **General Marking Scheme**.
- **Partial Custom MS Isolation:** Covered questions are graded using the uploaded MS; uncovered questions cleanly fall back to **General Marking Scheme**.
- **Legacy Client Role Sanitization:** `sanitizeIncomingFileRoles` (`backend/services/marking/stages/PolicyCompiler.ts`) strips auto-stamped `'student_work'` defaults on unrefreshed multi-file uploads (`fileRolesManual === false && fileCount >= 2` covering every index), preserving explicit `'mark_scheme'` / `'question_paper'` hints so MS PDFs are never silently suppressed.

### Requirement 2 — Paper Total Mark & Optional-Choice Integrity
- **Cover-Priority Paper Totals:** `resolveCoverPriorityPaperTotal` (`backend/services/marking/stages/IntakePreFlightStage.ts`) prioritizes explicit front-cover pages (`is_cover_page === true`) so interior section subtotals never outvote the printed cover total.
- **Digital Structure Checksum Reconciliation:** `reconcileAndValidatePaperBudgets` (`backend/domain/marking/QuestionBudgetResolver.ts`) reconciles generic tasks against checksum-verified `DigitalPaperStructureService` output.
- **Pre-Stage-4 Optional-Choice Pruning:** `pruneUnattemptedOptionalTasks` (`backend/services/marking/stages/PipelineQuotaHelpers.ts`) prunes unattempted optional-choice tasks (including on `VISION_VERBATIM` pages) before Stage 4 Marking. For example, on Edexcel `WEC11/01` (optional Q13/Q14) or `WEC13/01` (optional Q8/Q9/Q10), the cataloged scheme retains all optional questions (`100m` / `120m`), while the candidate's graded paper total stays exactly **`80m`**.
- **Partial-Chunk Guard:** A partial-chunk `paperTotalMarks` (e.g. `50m` from half of a 59-page Maths MS) is never allowed to override a larger merged question sum (`100m`).

### Requirement 3 — Final Result Page & Canonical Question Ordering
- **Single Digital PDFs & Compiled Topic Packs:** Physical page order is preserved (`computeIsScrambledPdf` in `backend/services/marking/stages/ClassificationMappingStage.ts`).
- **Loose / Shuffled Mobile Photos:** Straightened back to logical exam order (e.g., `IMG_7072→7075`, booklet pages `24→27`), with unresolved meta pages anchored via `anchorUnresolvedMetaPagesByBooklet`.
- **Canonical Question Sort:** Sorted via `getQuestionSortValue` (`1.2 < 1.10`, scoped prefixes such as `S2-1`, `P2-2`).
- **Single-Bucket Sync:** When splitting/ejecting leaves exactly one bucket, `syncSinglePaperBucketState` (`backend/services/marking/stages/SubjectGateAndSplittingRunner.ts`) keeps `standardizedPages`, `lightweightPages`, `geometryResults`, and `interceptedSchemeImages` synchronized.

### Requirement 4 — Strict Adherence to User Instructions
- **Immutable Policy Compilation:** Stage 0 compiles incoming requests, prior session instructions, cached profiles, and role flags into a frozen `MarkingPolicy` (`compileMarkingPolicy` and `refineMarkingPolicyWithIntent` in `backend/services/marking/stages/PolicyCompiler.ts`).
- **Stage 1B Intent Resolution & Input Separation:** `resolveUploadInstructionIntent` (`backend/services/marking/MarkingScopeUtils.ts`) separates `gradingInstructions` from `pastedReferenceMaterial` (6,000-character cap) and trusts LLM-extracted `focusAreas`.
- **Precedence & Recovery:** Incoming explicit instructions always override conflicting earlier ones (e.g., `"lenient"` overrides `"strict"`). When a follow-up upload has only a system placeholder, prior pre-marking instructions are recovered from the session.
- **`"attempted only"` & Scoped Marking:** Unattempted questions and unattempted sub-questions are excluded from **both** awarded score and denominator across point-based and composite/Level-of-Response (LoR) questions, with zero `not_attempted` pills.

### Requirement 5 — Zero False-Positive Question Detection & Bounded Numbering
- **DB Consensus Gate + Semantic Verifier:** Official DB candidates must pass consensus checks and the `verifySchemeAlignment` LLM guardrail (`backend/services/marking/SchemeAlignmentVerifier.ts`, invoked from `SchemeCatalogStage.ts`).
- **Exact Sitting / Paper-Code Identity:** `hasSeriesConflict`, `normalizeFullPaperCode`, and `pickBestPaperCode` prevent cross-sitting collisions (e.g., January 2024 vs October 2022 vs May 2024 `WEC11/01`).
- **Bounded Fallback Numbering:** Trailing unnumbered pages, blank fillers, and reference inserts never invent phantom `Q(max+1)` entries.

### Requirement 6 — Auto-Catalog Reliability & Manual Recovery
- **Decoupled Job Execution:** `AutoCatalogEngine.ts` handles three idempotent job kinds (`official_ms_and_qp`, `standalone_qp`, `examiner_report`) via Cloud Tasks with local in-process fallback.
- **Scoped-Parse Decoupling:** When grading uses a student-scoped MS slice, Auto-Catalog re-parses the full immutable digital MS from `fullDigitalMsPageTexts` so partial slices never corrupt the global catalog.
- **Digital-QP & Unofficial Gates:** Scanned/photographed QPs skip `fullExamPapers` (`SKIPPED(non_digital_qp)`) while still persisting verified digital MS PDFs. Unofficial/practice worksheets are blocked from auto-cataloging.
- **Manual Recovery Only:** On incomplete persists or runtime exceptions, clean, directly-importable canonical JSON is dumped to terminal logs and alert email via `AdminAlertService.recordAutoCatalogRecovery`. No Firestore recovery queue or extra Admin UI is created unless explicitly requested.

### Requirement 7 — Zero `"Rubric"` User-Facing Copy + Scoring & Annotation Accuracy
- **Strict Copy Ban:** The word `"Rubric"` is **never** displayed in `frontend/src` or user-facing backend copy (always use `"Marking Scheme"` or `"General Marking Scheme"`). Internal code identifiers (`rubricEvaluation`, `gradeWithGeneralRubric`, etc.) remain unchanged to preserve contracts. Enforced by a static scan in `goldenRegressionMatrix.test.ts`.
- **Scoring & Visual Accuracy:** Unified `ScoringContract` (`HOLISTIC` vs `ADDITIVE`), zero-annotation `POINT_BASED` score preservation, per-question anchored summary stamps, exact page-circle score parity, and clause-aware merged margin-note truncation (`formatMarginReasoningText`).

### Requirement 8 (Extension) — Eliminating False-Positive Duplicate Question Number Blocks
False duplicate-question rejections seriously hurt UX (forcing students to split legitimate uploads like a QP + typed answer PDF or an official exam with a Section C answer booklet), while genuinely missing duplicates corrupt marking. The pipeline uses a **3-Layer Defense**:

1. **Layer A — Deterministic Structural Allowances (`backend/services/marking/PaperSplitterService.ts`):**
   - `isOpeningQuestionStemOnPage` strips section/choice boilerplate (`Answer one/two/three/four/any/all questions from this section`, `Section X`, `If you change your mind`, `Put a line through the box`) before comparing stems.
   - **Cross-File Merged QP + Continuation PDF:** When `entries[i].sourceFile !== entries[j].sourceFile` and at least one side is a blank prompt (`!hasWork`), repeated question numbers are allowed as QP + student continuation answers.
   - **Checksum-Verified Single Official Exam Paper:** When `isVerifiedSingleExamPaper === true` (from `digitalPaperStructure.checksumMatched`), two blank-prompt occurrences (e.g., Section C question overview page + lined answer booklet page) are allowed.
   - **Nested Sub-Part Progressions:** `(a)` intro followed by `(a)(i)/(ii)` or `(b)` followed by `(i)` is recognized as one continuous question.
2. **Layer B — Semantic LLM Arbitrator (`PaperSplitterService.verifySinglePaperClassification`):**
   - Before rejecting an upload as a duplicate pack, the pipeline calls the `lite` tier (`gemini-3.5-flash-lite`) with a compact outline (`P1 [file=...]: Q8[a,b] [blank-prompt]: "..."`) and the primary PDF checksum note.
   - Returns `{"isDuplicatePackOrMultiPaper": boolean, "reason": string}` and rejects **only** when the upload genuinely mixes multiple unrelated papers, a topic pack, or unrelated duplicate questions.
3. **Layer C — MS-Side Stray-Duplicate Cleanup, Scoped Multi-Block Resolution & Landmark Fence Guard:**
   - **Official Single-Paper MS Protection (`MarkingSchemeParserService.ts`):** When `hasOfficialSinglePaperIdentity` holds, 1-page adjacent overlaps are treated as continuations, and a single isolated non-adjacent duplicate (e.g., a marking-scheme table mis-labeled `"1"`) is dropped instead of poisoning the entire paper with `S2-*` + `isUnofficialOrPractice = true`. Only `>= 2` distinct non-adjacent resetting base questions or explicit pack/source conflicts trigger multi-paper splitting.
   - **Legitimate Multi-Section & Topic-Pack Scoping (`DuplicateQuestionScopeService.ts`):** Real duplicates are deterministically assigned unique scoped prefixes (`S2-4`, `P4-2`) via `scopeDuplicateMapperPages`, `normalizeSourcePaperId`, and `normalizePackQuestionNumber`, propagated across continuations, and resolved against MS blocks via 3-tier QP↔MS matching (`resolveDuplicateMarkSchemeMapping`). `assertNoDuplicateQuestionsInMarkScheme` allows cleanly scoped multi-block schemes through.
   - **Iron Dome Landmark Fence Guard (`MarkingInstructionService.ts`):** `quantityRangeRegex` prevents quantitative/economics axis notation (`Q1 to Q2`, `Q1 -> Q2`, `Q1 - Q2`) from being misread as printed question headers `Q1`/`Q2`.

---

## 3. Deterministic vs. Semantic Hybrid Design

Rather than relying on fragile worldwide regexes (which fail across non-UK boards, languages, and layouts) or trusting LLMs with arithmetic/state invariants (which hallucinate totals or drop constraints), each responsibility is assigned to its strongest engine:

| Concern | Deterministic System Code Role | Semantic LLM Role (`Tier`) | Why Hybrid Wins |
| :--- | :--- | :--- | :--- |
| **File Ingestion & MS Reuse** | Deduplicate `(name, sha256)`, sanitize stale `fileRoles`, Tier 0/1/1.5 hashes (`DocumentIngestor.ts`, `PolicyCompiler.ts`, `ExamCatalogRepository.ts`) | `preInspect` / `preFlight` classifies loose images/PDF pages (`lite`) | Zero-cost reuse on exact matches; semantic recognition for unlabeled scans & screenshots |
| **Paper Identity & DB Match** | Exact `paperCode` + `examSeries` lock, `hasSeriesConflict`, checksum checks (`IntakePreFlightStage.ts`, `ClassificationDbSkipGuard.ts`) | `verifySchemeAlignment` confirms content truly matches candidate DB paper (`lite`/`fast`) | Blocks cross-sitting collisions while catching modified shadow papers |
| **User Instructions & Scope** | Freeze `MarkingPolicy`, enforce precedence, filter unattempted totals (`PolicyCompiler.ts`) | `resolveUploadInstructionIntent` separates `gradingInstructions` from pasted extracts | Natural-language flexibility worldwide without losing strict math/scope invariants |
| **Page Mapping & Structuring** | Checksum-verified `DigitalPaperStructureService`, booklet anchoring, physical vs shuffled sort (`ClassificationMappingStage.ts`) | `mapper` reads printed numbering & visual layouts (`fast` / `lite` text-only) | Saves cost on born-digital PDFs; handles arbitrary scans and photo sequences |
| **Duplicate Question Handling** | `sourceFile` asymmetry, checksum blank-page allowance, `S2-`/`P4-` scoping, stray-MS drop (`PaperSplitterService.ts`, `DuplicateQuestionScopeService.ts`) | `verifySinglePaperClassification` arbitrates ambiguous multi-page outlines (`lite`) | Eliminates false UX blocks while still separating true multi-paper packs |
| **Classification & OCR** | `MATHPIX_LATEX` vs `VISION_VERBATIM` routing, DB-skip backfill, `RECITATION` sentinel & cache guard (`ClassificationService.ts`) | `classification` extracts `"w"`, `"d"`, `"dp"`, marks (`fast`, `gpt-4o` fallback) | High accuracy across maths/prose with deterministic zero-drop safety nets |
| **Paper Total & Budgets** | Cover-priority totals, `reconcileAndValidatePaperBudgets`, `pruneUnattemptedOptionalTasks` | LLM extracts printed mark allocations & optional-choice phrasing | Exact arithmetic (e.g., `80m` vs `100m` optional pool) across any board |
| **Marking & Scoring Mode** | `ScoringContract` (`HOLISTIC` vs `ADDITIVE`), zero-annotation preservation, paper invariant audit | Marking call evaluates student work & emits explicit wire mode + annotations (`fast`/`thinking`/`pro`) | Prevents tick+stamp double-counting and keeps page circles equal to total |
| **Iron Dome Landmarking** | `quantityRangeRegex` ignores `Q1→Q2` axis ranges; strict printed landmark rules (`MarkingInstructionService.ts`) | Classification associates instructions with question numbers | Stops Economics/Maths diagram labels from truncating question fences |
| **Visual Annotations** | Per-question stamp anchoring, collision separation, `formatMarginReasoningText` (`svgOverlayService.ts`) | LLM produces concise reasoning & integer coordinates (`0-100`) | Readable, non-overlapping annotations with no broken trailing `;` fragments |
| **Auto-Cataloging** | Digital-QP gate, completeness validator, manual recovery JSON dump (`AutoCatalogEngine.ts`) | Extracts canonical MS/QP JSON structure (`fast`) | Never corrupts global catalog with partial slices or scanned OCR errors |
| **Cost & Fault Guardrails** | `guardExpandedMarkingTasks`, `evaluatePipelineHealth`, 0-credit early exits (`PipelineCircuitBreaker.ts`) | N/A (strictly deterministic) | Bounds worst-case LLM bills and surfaces anomalies immediately |

### Model Tier Routing & Cost Governance (`backend/config/aiModels.ts`)

| Logical Tier | Default Model ID | Thinking Level | Phases Assigned | Cost / Policy Notes |
| :--- | :--- | :--- | :--- | :--- |
| **`lite`** (internal) | `gemini-3.5-flash-lite` | `NONE` / `LOW` | `preInspect`, `preFlight`, `performanceSummary`, `blankPageCatalog` (default), digital text-only `mapper`, semantic duplicate verifier | Never exposed in UI; never burns user Pro credits |
| **`fast`** | `gemini-helium` | `MINIMAL` (`mapper`/`classification`), `LOW` (marking) | **Locked** for `classification`; default Vision `mapper`, default marking, MS parsing, checksum-escalation `blankPageCatalog` | `MINIMAL` thinking eliminates hidden thought-token burn in mapping/classification |
| **`thinking`** | `gemini-helium` | `HIGH` | User-selected deep marking, `questionMode` (minimum `MEDIUM`) | ~1.5–2× credits for step-by-step mark-scheme reasoning |
| **`pro`** | `gemini-4-carbon` | `HIGH` | User-selected frontier marking (A-Level proofs & complex essays) | ~3–4× credits |
| **Fallback** | `openai-gpt-4o` | `NONE` | Single-page `RECITATION` recovery when `OPENAI_API_KEY` is set | Used only after Gemini anti-recitation retry + binary split exhaust |

---

## 4. End-to-End Pipeline Architecture

```mermaid
flowchart TD
    S0["Stage 0: PolicyCompiler (Frozen MarkingPolicy & fileRoles Sanitization)"]
    S1A["Stage 1A: IntakeRasterizationRunner (Dedup, Pre-Raster, Pre-Inspect Geometry)"]
    S1B["Stage 1B: SubjectGateAndSplittingRunner (Subject/Layout Gates, DB Pre-Check, Multi-Paper Buckets, Quotas)"]
    S2["Stage 2: ClassificationAndOcrRunner (Mapper, Slim/DB-Skip Classification, RECITATION Recovery, OCR + MS Parse)"]
    S3["Stage 3: SchemeAndReindexRunner (Auto-Catalog v2, 3-Tier Duplicate Resolver, Booklet Straightening)"]
    S4["Stage 4: TaskAndMarkingRunner (Task Assembly, Optional Pruning, Circuit Breakers, Parallel Marking & Verifier)"]
    S5["Stage 5: OutputAndPersistenceRunner (ScoringContract Invariants, Grade Boundaries, SVG Overlay, Health Telemetry, Persist)"]
    REM["Zero-Reupload Remark Pipeline (RemarkPipelineService: FULL / PATCH_QUESTION / RELABEL)"]
    EARLY["Zero-Credit Early Exit (PipelineExitService: MS Parse Fail / Pre-Check Pause)"]

    S0 --> S1A --> S1B --> S2 --> S3 --> S4 --> S5
    S1A -. "Invalid / Multi-Cover" .-> EARLY
    S1B -. "Parse Fail / Quota" .-> EARLY
    S2 -. "Unresolved Duplicate Pack" .-> EARLY
    S5 --> REM
    REM -. "Reuses pipelineCache & sibling results" .-> S4
```

### Stage Summary (`backend/services/marking/MarkingPipelineService.ts`)
- **Stage 0 — `PolicyCompiler.ts`:** Freezes `MarkingPolicy` and sanitizes stale client `fileRoles`.
- **Stage 1A — `IntakeRasterizationRunner.ts`:** Deduplicates files (`DocumentIngestor.ts`), runs PDF pre-rasterization planning, and performs semantic geometry pre-flight (`PreInspectService.ts`, `ImageGeometryService.ts`).
- **Stage 1B — `SubjectGateAndSplittingRunner.ts`:** Applies subject/layout gates, minority-page consensus rescue, official DB pre-check / auto-generic fallback, LLM upload intent resolution, multi-paper bucket splitting, single-bucket sync, and free/paid page/credit quotas.
- **Stage 2 — `ClassificationAndOcrRunner.ts`:** Runs Mapper (or reuses checksum-verified `DigitalPaperStructureService`), runs Pass-2 Classification with `dbSkipContext` (`isDigitalQp`, `hasUploadedMarkScheme`) and `RECITATION` recovery, verifies single-paper integrity (`verifySinglePaperClassification`), donates question stems to separate answer sheets (`SeparateAnswerMatcher.ts`), and executes concurrent MS parsing + Mathpix/Vision OCR.
- **Stage 3 — `SchemeAndReindexRunner.ts`:** Dispatches Auto-Catalog v2 (`AutoCatalogEngine.ts`), runs 3-tier duplicate QP↔MS resolution (`DuplicateQuestionScopeService.ts`), orchestrates scheme merging (including partial custom MS + General Marking Scheme fallback), and straightens loose photo booklets.
- **Stage 4 — `TaskAndMarkingRunner.ts`:** Builds marking tasks (tagging `hasClassificationFailure` / `hasUnexplainedPreFlightHandwriting`), reconciles budgets, prunes unattempted optional-choice tasks, applies runtime circuit breakers (`guardExpandedMarkingTasks`), executes parallel marking (with deduplicated-page point-based batching and second-pass verifier), and applies the point-based guillotine.
- **Stage 5 — `OutputAndPersistenceRunner.ts`:** Merges mixed Question-Only results, audits `ScoringContract` invariants, resolves historical indicative grade boundaries, renders SVG annotations and page-score circles, logs `[PIPELINE-HEALTH]`, and persists session state (`MarkingPersistenceService.ts`).

### Zero-Reupload Surgical Remark Pipeline (`backend/services/marking/RemarkPipelineService.ts`)
Supports three targeted modes without forcing users to re-upload files:
- `FULL_PAPER_REMARK`
- `PATCH_QUESTION`
- `RELABEL_SINGLE_QUESTION`

Key safeguards:
- **Sibling Result Recovery:** `extractPriorResultsForRemarkPatch` recovers untouched sibling questions from `pipelineCache`, `sessionMessages[].questionResponses`, or `markingContext.questionResults`.
- **Blank-Page / Off-By-One Guard:** `resolveRemarkTaskPagesForTargetQuestion` detects when a remark target landed on a blank/filler page (e.g., `"BLANK PAGE / SECTION B STARTS"`) and re-targets the real OCR-matched question page.
- **Payload Hygiene:** `sanitizeForFirestore`, `aoBreakdown` normalization, missing-task synthesis, and strict `attempted_only` denominator exclusion.

---

## 5. Handling Missing Student Questions/Answers from Classification `RECITATION` Blocks

### Root Cause
On scanned/photographed official past papers (e.g., Edexcel `WBI14/01` May 2024 Biology, 31 pages), Gemini Classification can fail with `finishReason=RECITATION` when prompted to reproduce long copyrighted printed question paragraphs or data tables verbatim inside `"t"`. Previously, swallowed chunk errors silently dropped affected questions or caused downstream tasks to short-circuit as `0 / Not attempted` even when handwritten answers were visibly present on the page.

### 3-Layer Prevention, Recovery & Safety-Net Architecture

```mermaid
flowchart TD
    L1["Layer 1: Proactive Prompt Diet (ClassificationDbSkipGuard.ts)"]
    D1["DB-Verified Paper: SKIP_PRINTED_TEXT_SYSTEM_RULE (Canary Chunk-0 + Late Anchor + Backfill)"]
    D2["Scanned QP + Uploaded MS: SLIM_SCANNED_UPLOADED_MS_SYSTEM_RULE (<=10-word summary + marks; 100% verbatim w)"]
    D3["Non-DB No-MS: SLIM_NON_DB_QUESTION_TEXT_SYSTEM_RULE (<=10-word stem + marks)"]
    D4["Born-Digital QP + Uploaded MS: Full printed text kept (Auto-Catalog fidelity intact)"]

    L2["Layer 2: Runtime Cascading Recovery (ClassificationService.ts runChunk)"]
    R1["1. Retry with ANTI_RECITATION_RETRY_SYSTEM_RULE (t = empty or marks only; 100% verbatim w)"]
    R2["2. Recursive binary chunk split (leftIndices / rightIndices) if multi-page"]
    R3["3. OpenAI gpt-4o Vision fallback on single page (if configured)"]
    R4["4. Failed-page sentinel (classificationFailed: true, preserves Mapper stubs, blocks metadata downgrade & cache write)"]

    L3["Layer 3: Downstream Safety Net & Telemetry"]
    S4A["TaskAndMarkingRunner tags hasClassificationFailure / hasUnexplainedPreFlightHandwriting"]
    S4B["shouldBypassUnattemptedShortCircuitForVisualTask returns true -> Stage 4 Vision inspects images directly"]
    S4C["PipelineCircuitBreaker raises CLASSIFICATION_FAILED + clsFailedPages=N"]

    L1 --> D1
    L1 --> D2
    L1 --> D3
    L1 --> D4
    D1 --> L2
    D2 --> L2
    D3 --> L2
    D4 --> L2
    L2 -- "isRecitationBlockError" --> R1 --> R2 --> R3 --> R4
    R4 --> L3 --> S4A --> S4B --> S4C
```

### Why Slim Scanned Mode Has Zero Auto-Catalog or Marking Impact
- **Auto-Catalog unaffected:** `isDigitalQpForCls` is computed via `isDigitalPdfForAutoCatalog` (`ClassificationAndOcrRunner.ts`). Born-digital QPs keep Layer 1 slim mode **off** so Auto-Catalog retains verbatim text, while scanned QPs already skip `fullExamPapers` (`SKIPPED(non_digital_qp)` — digital text extraction uses `pdfjs` when digital).
- **Stage 4 Marking unaffected:** Stage 4 receives the actual page images + full official/uploaded Mark Scheme + **100% verbatim student work (`"w"`), MCQ crosses/ticks, `"d"`, `"dp"`, and integer coordinates (`0–100`)**.
- **Cache Poisoning Blocked:** Outer worker catch handlers preserve failed-page sentinels instead of swallowing errors, prevent failed pages from downgrading to `'metadata'`, and refuse to write failed pages into `classificationCache`.
- **Compatibility Guard:** `SLIM_NON_DB_QUESTION_TEXT_SYSTEM_RULE` is preserved verbatim alongside the newer `SLIM_SCANNED_UPLOADED_MS_SYSTEM_RULE` and `ANTI_RECITATION_RETRY_SYSTEM_RULE`.

---

## 6. Golden Folder Regression Test & `$0.00` Offline Cassette Design

### Two-Layer `$0.00` Defense

| Layer | Suite(s) | Runtime & Cost | What It Protects |
| :--- | :--- | :--- | :--- |
| **Layer 1 — Fast Requirement Matrix** | `backend/tests/goldenRegressionMatrix.test.ts` + `backend/tests/goldenCassetteHarness.test.ts` | ~8s, **`$0.00`** | Hard-blocks `ModelProvider.callGeminiChat` / `callGeminiText` (`EXTERNAL_API_BLOCKED`). Directly asserts Requirements 1–7, duplicate-question UX (Tests `13J`/`13K`), `RECITATION` recovery (Test `13L`), merged margin notes (Test `13M`), static `"No Rubric"` scan, and cassette harness invariants. |
| **Layer 2 — Full-Pipeline E2E Cassette Replay** | `backend/tests/goldenCassetteReplay.test.ts` + `backend/tests/helpers/goldenCassette.ts` | ~90–110s, **`$0.00`** | Replays `MarkingPipelineService.executePipeline(...)` end-to-end across every golden folder that has both `cassette.json` and local gitignored fixture media on disk, verifying scoring invariants, totals, page order, phantom-question absence, and `[PIPELINE-HEALTH]`. |

### Golden Manifest (`backend/tests/fixtures/golden/manifest.ts`)
- Registers **15 real-world golden folders** covering AQA Geography/Biology/Chemistry, CIE Computer Science, Edexcel Economics (`WEC11`, `WEC13`, MS screenshots), Edexcel Biology, English Language, Maths (including teacher-marked & `9MA01`), and same-page/section duplicate packs.
- Binary PDFs/images are gitignored locally; test reads guard with `if (fs.existsSync(...))` so fresh CI clones pass cleanly.
- **5 Committed Verified E2E Cassettes (`$0.00`):**
  1. `computer` (`CIE 2210/12`, digital QP, `75/75` full / `68` attempted-only, `VISION_VERBATIM`)
  2. `edexcel-econ-ms-screenshots` (loose shuffled photos `IMG_7072→7075`, intercepted MS screenshots, Dual-AO LoR Q13)
  3. `edexcel-wec11-econ` (digital QP + uploaded MS `80m`, optional Q14 pruning, zero phantom questions)
  4. `edexcel-wec13-econ-multi-pdf` (multi-PDF bundle: 8p student PDF with redundant partial MS screenshots + pasted cross-paper essay `Q35` + full Oct 2024 QP/MS, `60/80`, `preInspectCache` + `firestoreCacheHits`)
  5. `maths` (scanned Maths QP + Mathpix LaTeX + 59p Vision MS `100m`, partial-chunk `50m` rejection)

### Self-Contained Passive Production Cassette Recorder (`ProductionCassetteRecorder.ts` & `CassetteCodec.ts`)
- **Zero-impact production capture:** Scoped via Node `AsyncLocalStorage`, downloadable from admin alert emails / UI for instant offline bug reproduction without re-running live LLMs.
- **Hard Safety Caps:** `400` entries / `32 MB` raw serialized cap (`~2–3 MB` gzipped). Strictly rejects any serialized payload containing `data:image/`.
- **Turn-1 & Cache Self-Containment:**
  - Captures `preInspectCache`: `pdfRolesBySha256`, `fileGeosBySha256`, and **upload-order-independent** `consumedGeometry` keyed by file SHA-256 + page.
  - Captures `firestoreCacheHits`: Tier-0 PDF MS, Tier-1 digital text MS, image-based MS (`parseMarkingSchemeImages`), Tier-1.5 DB hits (`ExamCatalogRepository`), and `classificationCache`.
  - Replay mode sets `GOLDEN_CASSETTE_REPLAY_CACHE='true'` and `EVAL_COLD_CACHE='false'` (deleting `CACHE_NAMESPACE` when `firestoreCacheHits` is present) to bypass real in-memory caches and 72h TTL expiration during replay, restoring all env vars in `restore()`.

### Cross-OS Replay Parity & Fail-Closed Matching (`goldenCassette.ts`)
- **`osAgnosticLlmIndex`:** Matches calls strictly on `(service, phase, model, forceJson, imageCount, anchors)` while ignoring OS-dependent JPEG `imageHashes` differences (Linux Cloud Run vs macOS). Ambiguous or missing matches **fail closed** (`CASSETTE_MISS_EXTERNAL_API_BLOCKED`) — never silently fall through to live APIs.
- **OCR Byte-Length Drift Tolerance:** `±3%` nearest `bufferLength` fallback for Vision/Mathpix OCR handles `pdftoppm`/`sharp` encoding drift (verified `<= 0.117%` across all 32 WEC13 Vision pages).
- **Production-vs-Jest Batching Parity:** Auto-enables `FORCE_CLASSIFICATION_PACKING` and `FORCE_POINT_BASED_BATCH_MARKING` when replaying production-recorded cassettes so Jest matches Cloud Run multi-page packing and MCQ batch marking.

### Mandatory TDD & Cost Governance Workflow
- **Bugfix Loop:** Test First (**Red**) → Code Fix (**Green**) at **`$0.00`**.
- **Cost Guard:** **Never** run `RECORD_GOLDEN_CASSETTE=true` or `LIVE_GOLDEN=true` without explicit user approval, `EVAL_BUDGET_USD`, and `CASSETTE_MAX_CALLS` (default `200`).
- **Required Pre-Push Commands:**
  ```bash
  cd backend && npx jest --runInBand tests/goldenRegressionMatrix.test.ts tests/goldenCassetteHarness.test.ts --no-coverage
  cd backend && npm run test:golden-cassette
  cd backend && npm run build
  ```

---

## 7. Additional Critical Production Subsystems

### 7.1 Unified Scoring Contract & Invariant Gate (`backend/domain/marking/ScoringContract.ts`)
Single source of truth (`resolveQuestionScoringMode`) choosing `HOLISTIC` vs `ADDITIVE` with strict priority:
1. Explicit wire mode emitted by the Marking LLM
2. Explicit `rubricEvaluation.scoringType`
3. Scheme paradigm / level descriptors (`SINGLE_AO_LOR`, `DUAL_AO_LOR`, `LEVEL_OF_RESPONSE`)
4. Qualitative LoR annotation signature (when no additive mark codes like `M1`/`A1`/`B1`/`+1` exist)
5. Default `ADDITIVE`

- `synthesizeHolisticRubricEvaluation` ensures holistic LoR questions take marks from the authoritative level/score stamp (never summing qualitative ticks + stamps).
- `validateAndAuditPaperScoringInvariants` checks score bounds, syncs `rubricEvaluation` / `rubricStamp` / single-item `aoBreakdown` with `score.awardedMarks`/`totalMarks`, and verifies `sum(pageCircles) === overallScore`.

### 7.2 Runtime Circuit Breakers & `[PIPELINE-HEALTH]` Telemetry (`backend/domain/marking/PipelineCircuitBreaker.ts`)
Prevents runaway bills and silent scoring blowups even if an upstream planner bug slips past unit tests:
- **Per-question chunk cap:** `MAX_CHUNKS_PER_QUESTION = 6` (reverts only the exploding question back to 1 unchunked call).
- **Global marking-call cap:** `max(parentTasks.length * 2 + 4, 24)` (reverts all chunking if exceeded).
- **Second-pass verifier cap:** `MAX_SECOND_PASS_CALLS_PER_SUBMISSION = 4`.
- **7 Post-Run `[PIPELINE-HEALTH]` Anomaly Flags:**
  - `HIGH_COST` (`totalCostUsd > $0.50`)
  - `EXCESSIVE_MARKING_CALLS` (`markingCalls > max(ceil(questionCount * 1.8) + 3, 18)`)
  - `DENOMINATOR_ANOMALY` (`totalMarksDenominator > expectedPaperTotalMarks * 1.45`)
  - `ANNOTATION_FLOOD` (`maxAnnotationsPerPage > 40`)
  - `LEAKED_MARK_SCHEME_IN_STUDENT_WORK` (`leakedMarkSchemePageCount > 0`)
  - `CLASSIFICATION_FAILED` (`classificationFailedPageCount > 0`)
  - `BUDGET_MISMATCH` (`budgetAuditReport.status === 'MISMATCH'`)

### 7.3 OCR Strategy, Visual Batching & Chunk Isolation
- **Subject-Driven OCR:** `MATHPIX_LATEX` for maths/equation-heavy papers; `VISION_VERBATIM` for humanities, prose, and `UNIVERSAL_BYOMS` subjects such as Computer Science (`backend/config/subjectProfiles.ts`).
- **Hybrid Scanned-QP Guard:** Rejects text-only fast digital mapping on scanned/hybrid QPs.
- **Deduplicated-Page Point-Based Batching:** Co-located MCQs and short-answer point-based questions are batched with deduplicated physical page images and per-page `LOW`/`HIGH` media resolution (`MarkingExecutor.ts`).
- **Orphan Stimulus Isolation:** `MarkingChunkPlanner.ts` isolates orphan stimulus pages so blank sub-question chunks short-circuit cleanly.

### 7.4 Visual Overlay, Annotation Anchoring & Readability (`svgOverlayService.ts`, `AnnotationCollisionService.ts`)
- Anchors summary callout stamps directly per question rather than piling them at the page bottom.
- Page-score circles always match the exact sum of individual questions on that page.
- `formatMarginReasoningText` distinguishes single English AO badges (`/^AO\d+\s+(?:L[1-5]|Level\s*[0-5])$/i`, tight **`7 words / 62 chars`** cap) from merged badges like `Flaw L1 2/6` (**`14 words / 85 chars`** cap), and performs clause-aware `;` truncation so dangling fragments (e.g., `"; Level"`) are cleanly dropped.
- `AnnotationCollisionService.ts` separates overlapping matched annotations vertically while keeping the first anchor fixed.

### 7.5 Post-Marking Follow-Up Chat & Indicative Grade Boundaries (`ChatContextBuilder.ts`, `GradeBoundaryService.ts`)
- Provides Deep Focus on the asked question alongside soft-focus `"Other Questions on This Paper"` context so cross-paper follow-ups stay accurate.
- When exact sitting grade boundaries are unavailable, looks up historical reference boundaries and returns clearly labeled indicative/predicted grades (never fabricating exact official boundaries and never refusing unhelpfully).

### 7.6 Quota/Credit Protection & Zero-Credit Early Exits (`PipelineQuotaHelpers.ts`, `PipelineExitService.ts`)
- Pre-rasterization page/credit planning and free-tier partial marking scopes protect users from unexpected large-PDF charges.
- `emitEarlyExit` centralizes consistent 0-credit early termination on MS parse failures, pre-check pauses, or unsupported/duplicate-pack rejections.

### 7.7 Admin Catalog Integrity
- Keeps `fullExamPapers.totalMarks` synchronized while preserving `optionalGroups` and `completeness` warnings when a cataloged official scheme contains optional questions whose sum exceeds the single-candidate paper total (e.g. `100m` cataloged vs `80m` candidate paper).
- Admin Raw JSON `PATCH` persistence reports inline save errors rather than failing silently.

---

## 8. Key File Reference Index

| Subsystem | Primary File(s) |
| :--- | :--- |
| **Workflow & 7 Requirements** | `AGENTS.md`, `.agents/skills/golden-regression-testing/SKILL.md` |
| **Pipeline Coordinator** | `backend/services/marking/MarkingPipelineService.ts` |
| **Stage Runners (1A–5)** | `backend/services/marking/stages/IntakeRasterizationRunner.ts`, `SubjectGateAndSplittingRunner.ts`, `ClassificationAndOcrRunner.ts`, `SchemeAndReindexRunner.ts`, `TaskAndMarkingRunner.ts`, `OutputAndPersistenceRunner.ts` |
| **Policy & Instruction Separation** | `backend/services/marking/stages/PolicyCompiler.ts`, `backend/services/marking/MarkingScopeUtils.ts` |
| **Pre-Flight & Cover Totals** | `backend/services/marking/stages/IntakePreFlightStage.ts`, `backend/services/marking/PreInspectService.ts`, `backend/services/marking/ImageGeometryService.ts` |
| **Subject Profiles & Calibration Packs** | `backend/config/subjectProfiles.ts` |
| **Model Tier Routing & Costs** | `backend/config/aiModels.ts` |
| **Digital Structure & Budgets** | `backend/services/marking/DigitalPaperStructureService.ts`, `backend/domain/marking/QuestionBudgetResolver.ts`, `backend/services/marking/stages/PipelineQuotaHelpers.ts` |
| **Duplicate Question Defense & Scoping** | `backend/services/marking/PaperSplitterService.ts`, `backend/services/marking/DuplicateQuestionScopeService.ts`, `backend/services/marking/MarkingSchemeParserService.ts`, `backend/services/marking/MarkingInstructionService.ts` |
| **Classification, DB-Skip & `RECITATION`** | `backend/services/marking/ClassificationService.ts`, `backend/services/marking/ClassificationDbSkipGuard.ts`, `backend/services/marking/ClassificationMapper.ts`, `backend/services/marking/stages/ClassificationMappingStage.ts` |
| **Scheme Verification & Auto-Catalog** | `backend/services/marking/SchemeAlignmentVerifier.ts`, `backend/services/marking/stages/SchemeCatalogStage.ts`, `backend/services/marking/catalog/AutoCatalogEngine.ts`, `backend/services/marking/catalog/ExamCatalogRepository.ts` |
| **Marking Execution & Chunking** | `backend/services/marking/MarkingExecutor.ts`, `backend/domain/marking/MarkingChunkPlanner.ts`, `backend/services/marking/MarkingResultParser.ts` |
| **Scoring Contract & Circuit Breakers** | `backend/domain/marking/ScoringContract.ts`, `backend/domain/marking/PipelineCircuitBreaker.ts` |
| **Zero-Reupload Remark Pipeline** | `backend/services/marking/RemarkPipelineService.ts` |
| **Overlay, Chat & Grade Boundaries** | `backend/services/marking/svgOverlayService.ts`, `backend/services/marking/AnnotationCollisionService.ts`, `backend/services/marking/ChatContextBuilder.ts`, `backend/services/marking/GradeBoundaryService.ts` |
| **Golden Tests & Production Cassettes** | `backend/tests/fixtures/golden/manifest.ts`, `backend/tests/goldenRegressionMatrix.test.ts`, `backend/tests/goldenCassetteHarness.test.ts`, `backend/tests/goldenCassetteReplay.test.ts`, `backend/tests/helpers/goldenCassette.ts`, `backend/utils/ProductionCassetteRecorder.ts`, `backend/utils/CassetteCodec.ts` |
