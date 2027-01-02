# AI Marking — Worldwide Generic Exam Paper Marking Pipeline Specification

> **Document Status:** Current Production Design Specification  
> **Baseline Commit:** `4a02a252` (`master` / `origin/master`)  
> **Primary Objective:** A single generic, curriculum-agnostic marking pipeline that accurately grades worldwide exam papers (UK GCSE/A-Level/IAL AQA, Pearson Edexcel, OCR, WJEC, Eduqas, CCEA, SQA; CIE IGCSE/O-Level/A-Level; IB; AP; HKDSE; university STEM & humanities; scanned photos, born-digital PDFs, multi-PDF Student + QP + MS bundles, reverse-scanned scripts, and topic packs) without brittle board-specific forks.

---

## 1. Executive Overview

The AI Marking pipeline is designed around four core architectural principles:

1. **Hybrid Deterministic + Semantic Architecture:**
   - **Deterministic system code** owns structural integrity, hashing, caching, math/budget conservation, canonical ordering, policy immutability, circuit breakers, and user-facing safety guarantees.
   - **Semantic LLMs** own worldwide exam interpretation: handwritten OCR semantics, diagram reading, arbitrary board/language layouts, mark-scheme extraction, optional-question recognition, duplicate-paper arbitration, and grading judgements.
2. **Helium Authority & Anti-Poisoning Rule:**
   - **Critical steps in the whole pipeline rely on the Helium model (`gemini-helium`).** Neither the `lite` model (`gemini-3.5-flash-lite` in Pre-Inspect / Pre-Flight with `thinking=NONE`) nor brittle deterministic system code is allowed to poison downstream stages with premature vetoes, subject locks, destructive page slicing, or false-positive exclusions.
   - Upstream `lite` checks handle only non-critical, high-signal tasks (orientation, born-digital MS PDF deferral, advisory photo-quality hints); high-stakes page-role classification, document-boundary mapping, student-work extraction, and grading stay under Helium's holistic view.
3. **One Generic Pipeline + Composable Calibration Packs:**
   - Rather than forking separate pipelines per subject or exam board, all subjects execute through a unified 6-stage coordinator (`MarkingPipelineService.executePipeline`).
   - High-volume subjects inject lightweight, curriculum-adaptive domain rigor via `SUBJECT_CALIBRATION_PACKS` (e.g., `ECONOMICS` in `backend/config/subjectProfiles.ts`) while keeping the underlying pipeline universal.
4. **Zero-Cost Regression Protection (`$0.00` Offline Verification):**
   - Every non-negotiable requirement and historical production bug is locked down by a two-layer `$0.00` offline test suite: a fast 3-suite requirement & pillar matrix (`goldenRegressionMatrix.test.ts`, `goldenCassetteHarness.test.ts`, `worldwidePillarGoldenRegression.test.ts`) and full-pipeline record-and-replay E2E cassettes (`goldenCassetteReplay.test.ts`), including self-contained passive cassettes downloadable directly from production.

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
- **Legacy Client Role Sanitization & MS Rescue:** `sanitizeIncomingFileRoles` (`backend/services/marking/stages/PolicyCompiler.ts`) strips auto-stamped `'student_work'` defaults on unrefreshed multi-file uploads (`fileRolesManual === false && fileCount >= 2` covering every index), preserving explicit `'mark_scheme'` / `'question_paper'` hints so MS PDFs are never silently suppressed. Single-image MS exemptions require `[OCR-MS-RESCUE]` Vision OCR confirmation or a full-res Helium re-check so Pre-Flight `lite` cannot poison student pages.
- **Cropped `tier3_vision` LoR Preservation:** Level-of-Response fields (`[LEVEL DESCRIPTORS]`, `[INDICATIVE CONTENT]`, `[AO BREAKDOWN]`) are normalized and rendered even when point-based `marks` is empty; `[MS-FORMAT-EMPTY]` fails loudly if a matched user-uploaded question with `maxScore > 0` renders zero criteria lines.

### Requirement 2 — Paper Total Mark & Optional-Choice Integrity
- **Cover-Priority Paper Totals:** `resolveCoverPriorityPaperTotal` (`backend/services/marking/stages/IntakePreFlightStage.ts`) prioritizes explicit front-cover pages (`is_cover_page === true`) so interior section subtotals never outvote the printed cover total. When `SEPARATE-ANSWER DEMUX` ejects a blank Reference QP PDF, `ejectedGeometryResults` / `coverTotalMarks` are preserved so the ejected QP front cover still anchors the paper total.
- **Digital Structure Checksum Reconciliation:** `reconcileAndValidatePaperBudgets` (`backend/domain/marking/QuestionBudgetResolver.ts`) reconciles generic tasks against checksum-verified `DigitalPaperStructureService` output.
- **Pre-Stage-4 Optional-Choice Pruning & Omitted Compulsory Synthesis:** `pruneUnattemptedOptionalTasks` (`backend/services/marking/stages/PipelineQuotaHelpers.ts`) prunes unattempted optional-choice tasks (including on `VISION_VERBATIM` pages) before Stage 4 Marking. For example, on Edexcel `WEC11/01` (optional Q13/Q14), `WEC13/01` (optional Q8/Q9/Q10), or `9EC0/01` (Section C optional Q7 vs Q8), the cataloged scheme retains all optional questions (`100m` / `120m`), while the candidate's graded paper total stays exact (`80m` / `100m`). Conversely, on full-paper separate-answer uploads, omitted compulsory questions (e.g., WPH11 `Q13` & `Q14`, 6m each) are synthesized at `$0.00` with `pageIndex: -1` and `isOmittedFromSeparateAnswer: true` so full paper totals `26/80` while Page 0's circle stays `14/21`. Generic mode also deducts printed marks of unattempted sub-questions.
- **Partial-Chunk Guard:** A partial-chunk `paperTotalMarks` (e.g. `50m` from half of a 59-page Maths MS) is never allowed to override a larger merged question sum (`100m`).

### Requirement 3 — Final Result Page & Canonical Question Ordering
- **Single Digital PDFs & Compiled Topic Packs:** Physical page order is preserved (`computeIsScrambledPdf` in `backend/services/marking/stages/ClassificationMappingStage.ts`).
- **Loose / Shuffled Mobile Photos & Reverse-Scanned Scripts:** Shuffled loose photos are straightened back to logical exam order (e.g., `IMG_7072→7075`, booklet pages `24→27`), with unresolved meta pages anchored via `anchorUnresolvedMetaPagesByBooklet`. Reverse-scanned `student_script` PDFs (descending transitions, e.g., `8→7→6e→...→1a`) trigger `[EARLY-REVERSE-FIX]` before scoping/classification so essays align cleanly.
- **Separate-Answer Demux & Atomic Compaction:** When a blank born-digital Reference QP PDF is paired with a handwritten answer PDF, `compactPipelineArraysAfterReferenceEjection` (`ClassificationAndOcrRunner.ts`) atomically compacts `standardizedPages`, `lightweightPages`, `geometryResults`, `allClassificationResults`, and `pageDimensionsMap` so final annotated output contains **only** the sorted student answer pages.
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
- **Visual Diagram, Photo Quality & Linker Safety:** `PhotoQualityService.ts` (`iq`/`pq` compact keys) surfaces advisory photo/scan quality alongside Handwriting Clarity so skewed/blurry captures are transparent to users. Generic visual-diagram MCQs are isolated from `POINT-BATCH` and blind-verified via `ULTRA_HIGH` 2nd pass. Loose-script anchoring prevents formula-line `[QT Q#]` hijacks, preserves `[QT Q#]`-page handwritten OCR blocks (choice boxes and unheaded `Q1a` diagrams above `[QT Q1b]`), applies page-level coordinate normalization, and enforces same-page + multi-token guards on `[LINKER-RESCUE]` (`AnnotationLinker.ts`).

### Requirement 8 (Extension) — Eliminating False-Positive Duplicate Question Number Blocks
False duplicate-question rejections seriously hurt UX (forcing students to split legitimate uploads like a QP + typed answer PDF or an official exam with a Section C answer booklet), while genuinely missing duplicates corrupt marking. The pipeline uses a **4-Layer Defense**:

0. **Layer 0 — Helium Mapper 7-Role Taxonomy & PDF-Boundary Isolation (`ClassificationMapper.ts`, `DuplicateQuestionScopeService.ts`):**
   - `MapperPageRole` classifies every page into one of 7 mutually exclusive roles: `blank_qp`, `qp_with_work`, `student_script`, `stimulus`, `front_page`, `meta`, and `mark_scheme`, while respecting PDF document boundaries (`respectDocumentBoundaries: true`) so carry-forward context never leaks from a blank QP PDF into a separate scanned answer PDF.
   - `reconcileBlankReferenceQpPageMaps` (`[BLANK-QP-RECONCILE]`) downgrades noisy false-positive `questionAnswer` pages on a born-digital Reference QP when those questions are answered in a separate script, and locks them via Stage-2 `confirmedBlankRefPageIndices` — replacing blind `S2-`/`S3-`/`S4-` duplication with clean stem-harvesting + `SEPARATE-ANSWER DEMUX`.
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

### 3.1 Critical Pipeline Authority & Anti-Poisoning Rule (Helium vs. Lite vs. Deterministic Code)

Production incidents (e.g., `sub-1798806483575-bjjxt4` page-slicing truncation, `sub-1798825699368-yphxnk` Economics mis-tagged as Business Studies, and `sub-1798839983725-edwwjh` blank QP + reverse-scanned script collision) proved a strict architectural boundary: **critical steps in the whole pipeline rely on the Helium model (`gemini-helium`), and neither `lite` Pre-Inspect/Pre-Flight nor brittle deterministic code may poison downstream stages.**

| Engine | Permitted Responsibilities | Strictly Forbidden (Anti-Poisoning) |
| :--- | :--- | :--- |
| **`flash-lite` (`Pre-Inspect` / `Pre-Flight`, `thinking=NONE`)** | Orientation checks, born-digital Mark Scheme PDF deferral (near-100% text reliability), advisory `iq`/`pq` photo-quality hints, `performanceSummary`, digital text-only mapper, semantic duplicate tie-breaker | Locking `SUBJECT-GATE`, unilaterally vetoing camera/screenshot MS pages without `[OCR-MS-RESCUE]` / Helium confirmation, forcing display-only preprocessing on camera photos (born-digital PDFs only), or gating downstream grading authority |
| **`gemini-helium` (Mapper, Classification, Marking)** | Holistic `BUCKET_SIZE=32` mapping with interleaved `[IMAGE i]` anchors & PDF document-boundary isolation, 7-role `MapperPageRole` assignment, verbatim student-work extraction (`"w"`, `"d"`, `"dp"`), MS parsing, marking, and `ULTRA_HIGH` blind 2nd-pass diagram MCQ verification | Bypassed only via verified `$0.00` deterministic identity matches (Tier 0/1/1.5 MS, checksum-verified digital structure, blank-lined / duplicate-dotted blank Reference QP pages) |
| **Deterministic System Code** | Provable structural & mathematical invariants: SHA-256 caching, cover-priority totals, canonical sorting, atomic array compaction after `SEPARATE-ANSWER DEMUX`, Stage-2 `confirmedBlankRefPageIndices` locking, `$0.00` blank-lined & duplicate-dotted QP skipping (`isBlankLinedReferenceQpPage`, `isDuplicateDottedSubQuestionRefPage`), flat sub-question multi-page merge (`extractFlatSubQuestionPart`), work-only bloated chunk narrowing, `repairMalformedCoordinateTuples`, `ScoringContract`, circuit breakers | Fragile page-slicing heuristics that hide pages from Helium, dropping handwritten OCR blocks on `[QT Q#]` pages, or discarding valid student work based on regex guesswork |

### 3.2 Responsibility Split Matrix

Rather than relying on fragile worldwide regexes (which fail across non-UK boards, languages, and layouts) or trusting LLMs with arithmetic/state invariants (which hallucinate totals or drop constraints), each responsibility is assigned to its strongest engine:

| Concern | Deterministic System Code Role | Semantic LLM Role (`Tier`) | Why Hybrid Wins |
| :--- | :--- | :--- | :--- |
| **File Ingestion & MS Reuse** | Deduplicate `(name, sha256)`, sanitize stale `fileRoles`, Tier 0/1/1.5 hashes (`DocumentIngestor.ts`, `PolicyCompiler.ts`, `ExamCatalogRepository.ts`) | `preInspect` / `preFlight` checks orientation & digital MS deferral (`lite`); `[OCR-MS-RESCUE]` confirms single MS photos via Vision/Helium | Zero-cost reuse on exact matches; prevents `lite` from poisoning student/MS routing |
| **Paper Identity & DB Match** | Exact `paperCode` + `examSeries` lock, `hasSeriesConflict`, checksum checks (`IntakePreFlightStage.ts`, `ClassificationDbSkipGuard.ts`) | `verifySchemeAlignment` confirms content truly matches candidate DB paper (`lite`/`fast`) | Blocks cross-sitting collisions while catching modified shadow papers |
| **User Instructions & Scope** | Freeze `MarkingPolicy`, enforce precedence, filter unattempted totals (`PolicyCompiler.ts`) | `resolveUploadInstructionIntent` separates `gradingInstructions` from pasted extracts | Natural-language flexibility worldwide without losing strict math/scope invariants |
| **Page Mapping & Structuring** | Checksum-verified `DigitalPaperStructureService`, booklet anchoring, `[EARLY-REVERSE-FIX]`, `reconcileBlankReferenceQpPageMaps`, atomic `SEPARATE-ANSWER DEMUX` compaction (`ClassificationMappingStage.ts`, `ClassificationAndOcrRunner.ts`) | Holistic `BUCKET_SIZE=32` `mapper` assigns 7 `MapperPageRole` values with `[IMAGE i]` anchors & PDF-boundary isolation (`gemini-helium`) | Gives Helium full holistic context across arbitrary layouts, missing pages, and reverse scans without cross-PDF contamination |
| **Duplicate Question Handling** | `sourceFile` asymmetry, checksum blank-page allowance, `S2-`/`P4-` scoping, stray-MS drop (`PaperSplitterService.ts`, `DuplicateQuestionScopeService.ts`) | `verifySinglePaperClassification` arbitrates ambiguous multi-page outlines (`lite`) | Eliminates false UX blocks while still separating true multi-paper packs |
| **Classification & OCR** | `MATHPIX_LATEX` vs `VISION_VERBATIM` routing, Stage-2 `blank_qp` lock, `[BLANK-QP-SKIP]` & `[DOTTED-QP-SKIP]` (`$0.00`), `repairMalformedCoordinateTuples`, `RECITATION` sentinel & cache guard (`ClassificationService.ts`) | `classification` extracts `"w"`, `"d"`, `"dp"`, marks (`gemini-helium`, `gpt-4o` fallback) | High accuracy across maths/prose, zero blank/dotted QP waste, and zero-drop safety nets |
| **Paper Total & Budgets** | Cover-priority totals (incl. `ejectedGeometryResults`), `reconcileAndValidatePaperBudgets`, `pruneUnattemptedOptionalTasks`, omitted compulsory synthesis | LLM extracts printed mark allocations & optional-choice phrasing | Exact arithmetic (e.g., `80m` / `100m` optional pool, `26/80` omitted compulsory) across any board |
| **Marking & Scoring Mode** | `ScoringContract` (`HOLISTIC` vs `ADDITIVE`), flat sub-q merge (`extractFlatSubQuestionPart`), work-only bloated chunk narrowing, visual stimulus filtering (`MarkingChunkPlanner.ts`) | Marking call evaluates student work & emits explicit wire mode + annotations (`gemini-helium` / `pro`); `ULTRA_HIGH` blind 2nd pass for generic visual MCQs | Prevents tick+stamp double-counting, stops `RefPage_18`-style prompt leaks, and shrinks bloated essay chunks |
| **Iron Dome Landmarking** | `quantityRangeRegex` ignores `Q1→Q2` axis ranges; preserves `[QT Q#]`-page & `Q1a` OCR blocks (`MarkingInstructionService.ts`); same-page + multi-token `[LINKER-RESCUE]` (`AnnotationLinker.ts`) | Classification associates instructions with question numbers | Stops Economics/Maths diagram labels from truncating question fences and prevents cross-page snaps |
| **Visual Annotations** | Per-question stamp anchoring, collision separation, `formatMarginReasoningText` (`svgOverlayService.ts`), `PhotoQualityService.ts` (`iq`/`pq`) | LLM produces concise reasoning & integer coordinates (`0-100`) | Readable, non-overlapping annotations with no broken trailing `;` fragments |
| **Auto-Cataloging** | Digital-QP gate, completeness validator, manual recovery JSON dump (`AutoCatalogEngine.ts`) | Extracts canonical MS/QP JSON structure (`gemini-helium`) | Never corrupts global catalog with partial slices or scanned OCR errors |
| **Cost & Fault Guardrails** | `guardExpandedMarkingTasks`, `evaluatePipelineHealth`, 0-credit early exits (`PipelineCircuitBreaker.ts`) | N/A (strictly deterministic) | Bounds worst-case LLM bills and surfaces anomalies immediately |

### Model Tier Routing & Cost Governance (`backend/config/aiModels.ts`)

| Logical Tier | Default Model ID | Thinking Level | Phases Assigned | Cost / Policy Notes |
| :--- | :--- | :--- | :--- | :--- |
| **`lite`** (internal) | `gemini-3.5-flash-lite` | `NONE` / `LOW` | Non-critical `preInspect`, `preFlight` (orientation & born-digital MS deferral), `performanceSummary`, `blankPageCatalog` (default), digital text-only `mapper`, semantic duplicate verifier | Never exposed in UI; never burns user Pro credits; **no veto/lock authority** over `SUBJECT-GATE` or camera-photo MS exemptions |
| **`fast`** | `gemini-helium` | `MINIMAL` (`mapper`/`classification`), `LOW` (marking) | **Locked** for `classification`; holistic `BUCKET_SIZE=32` Vision `mapper`, default marking, MS parsing, `[OCR-MS-RESCUE]` confirmation, checksum-escalation `blankPageCatalog` | `MINIMAL` thinking eliminates hidden thought-token burn in mapping/classification while retaining Helium accuracy |
| **`thinking`** | `gemini-helium` | `HIGH` | User-selected deep marking, `questionMode` (minimum `MEDIUM`), `ULTRA_HIGH` blind 2nd pass on generic visual-diagram MCQs | ~1.5–2× credits for step-by-step mark-scheme reasoning |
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
- **Stage 1A — `IntakeRasterizationRunner.ts`:** Deduplicates files (`DocumentIngestor.ts`), runs PDF pre-rasterization planning, resolves PDF-local `_localPdfPageIndex` Pre-Inspect geometry cache hits, performs non-critical `lite` pre-flight (orientation, born-digital MS deferral, advisory `iq`/`pq` hints), and runs `[OCR-MS-RESCUE]` before exempting single MS images.
- **Stage 1B — `SubjectGateAndSplittingRunner.ts`:** Applies subject/layout gates (without `flash-lite` lock authority), minority-page consensus rescue, official DB pre-check / auto-generic fallback, LLM upload intent resolution, multi-paper bucket splitting, single-bucket sync, and free/paid page/credit quotas. Display-only preprocessing is restricted to born-digital PDFs so camera photos keep full enhancement.
- **Stage 2 — `ClassificationAndOcrRunner.ts`:** Runs holistic Helium Mapper (`BUCKET_SIZE=32`, interleaved `[IMAGE i]` anchors, sequential carry-forward for `>32p`, PDF document-boundary isolation, 7 `MapperPageRole` values — or checksum-verified `DigitalPaperStructureService`), runs `[EARLY-REVERSE-FIX]` for reverse-scanned scripts and `[BLANK-QP-RECONCILE]` (`reconcileBlankReferenceQpPageMaps`), locks blank Reference QP pages via Stage-2 `confirmedBlankRefPageIndices`, skips blank-lined continuation & duplicate dotted repeat QP pages at `$0.00` (`[BLANK-QP-SKIP]` / `[DOTTED-QP-SKIP]`), runs Pass-2 Classification with `repairMalformedCoordinateTuples`, `dbSkipContext`, and `RECITATION` recovery, verifies single-paper integrity (`verifySinglePaperClassification`), donates question stems & eligible stimuli (`isEligibleEjectedStimulusText`, blocking dotted prompt pages like `RefPage_18`), executes `SEPARATE-ANSWER DEMUX` with atomic `compactPipelineArraysAfterReferenceEjection`, merges flat sub-questions (`extractFlatSubQuestionPart`), and runs concurrent MS parsing + Mathpix/Vision OCR.
- **Stage 3 — `SchemeAndReindexRunner.ts`:** Dispatches Auto-Catalog v2 (`AutoCatalogEngine.ts`), runs 3-tier duplicate QP↔MS resolution (`DuplicateQuestionScopeService.ts`), orchestrates scheme merging (including partial custom MS + General Marking Scheme fallback and `tier3_vision` LoR normalization), preserves `ejectedGeometryResults` cover totals, and straightens loose photo booklets.
- **Stage 4 — `TaskAndMarkingRunner.ts`:** Builds marking tasks (tagging `hasClassificationFailure` / `hasUnexplainedPreFlightHandwriting`), reconciles budgets, prunes unattempted optional-choice tasks, synthesizes omitted compulsory separate-answer tasks (`pageIndex: -1`), narrows bloated sub-question chunks via work-only `[ID: p{N}_` tags and filters per-chunk visual stimuli (`MarkingChunkPlanner.ts`), applies runtime circuit breakers (`guardExpandedMarkingTasks`), executes parallel marking (with deduplicated-page point-based batching, `ULTRA_HIGH` blind 2nd-pass for generic visual MCQs, and second-pass verifier), and applies the point-based guillotine.
- **Stage 5 — `OutputAndPersistenceRunner.ts`:** Merges mixed Question-Only results, audits `ScoringContract` invariants, resolves historical indicative grade boundaries, enforces `[QT Q#]`-page OCR block preservation & same-page `[LINKER-RESCUE]` (`AnnotationLinker.ts`), renders SVG annotations and page-score circles, logs `[PIPELINE-HEALTH]`, and persists session state (`MarkingPersistenceService.ts`).

### Zero-Reupload Surgical Remark Pipeline (`backend/services/marking/RemarkPipelineService.ts`)
Supports three targeted modes without forcing users to re-upload files:
- `FULL_PAPER_REMARK`
- `PATCH_QUESTION`
- `RELABEL_SINGLE_QUESTION`

Key safeguards:
- **Sibling Result Recovery:** `extractPriorResultsForRemarkPatch` recovers untouched sibling questions from `pipelineCache`, `sessionMessages[].questionResponses`, or `markingContext.questionResults`.
- **Blank-Page / Off-By-One Guard:** `resolveRemarkTaskPagesForTargetQuestion` detects when a remark target landed on a blank/filler page (e.g., `"BLANK PAGE / SECTION B STARTS"`) and re-targets the real OCR-matched question page.
- **Admin Recovery Safeguards:** `extractOriginalUserPrompt` ignores follow-up chat complaints during admin re-marks, and `admin_recovery` bypasses the user credit gate without mutating `planId`.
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
| **Layer 1 — Fast Requirement & Pillar Matrix** | `backend/tests/goldenRegressionMatrix.test.ts` + `backend/tests/goldenCassetteHarness.test.ts` + `backend/tests/worldwidePillarGoldenRegression.test.ts` | ~11s, **`$0.00`** | **123 offline tests** hard-blocking `ModelProvider.callGeminiChat` / `callGeminiText` (`EXTERNAL_API_BLOCKED`). Directly asserts Requirements 1–7, duplicate-question UX (`13J`/`13K`), `RECITATION` recovery (`13L`), merged margin notes (`13M`), holistic `scoringMode` (`13N`), separate-answer/anchoring/scaling/linker guards (`13O`–`13Z`), `BUCKET_SIZE=32` (`14A`), `tier3_vision` LoR & `LINKER-RESCUE` (`14B`), Pre-Flight narrowing & 7-role isolation (`14C`), `blank_qp` Stage-2 lock & stimulus filtering (`14D`), flat sub-q merge / chunk narrowing / `DOTTED-QP-SKIP` (`14E`), static `"No Rubric"` scan, and cassette harness invariants. |
| **Layer 2 — Full-Pipeline E2E Cassette Replay** | `backend/tests/goldenCassetteReplay.test.ts` + `backend/tests/helpers/goldenCassette.ts` | ~74s, **`$0.00`** | Replays `MarkingPipelineService.executePipeline(...)` end-to-end across all **7** golden folders that have both `cassette.json` and local gitignored fixture media on disk (accelerated via replay-only SHA-256 PDF raster cache), verifying scoring invariants, totals, page order, phantom-question absence, and `[PIPELINE-HEALTH]`. |

### Golden Manifest (`backend/tests/fixtures/golden/manifest.ts`)
- Registers **17 real-world golden folders** covering AQA Geography/Biology/Chemistry, CIE Computer Science, Edexcel Economics (`WEC11`, `WEC13`, `9EC0`, MS screenshots), Edexcel Physics (`WPH11`), Edexcel Biology, English Language, Maths (including teacher-marked & `9MA01`), and same-page/section duplicate packs.
- Binary PDFs/images are gitignored locally; test reads guard with `if (fs.existsSync(...))` so fresh CI clones pass cleanly.
- **7 Committed Verified E2E Cassettes (`$0.00`):**
  1. `computer` (`CIE 2210/12`, digital QP, `75/75` full / `68` attempted-only, `VISION_VERBATIM`)
  2. `edexcel-econ-ms-screenshots` (loose shuffled photos `IMG_7072→7075`, intercepted MS screenshots, Dual-AO LoR Q13)
  3. `edexcel-wec11-econ` (digital QP + uploaded MS `80m`, optional Q14 pruning, zero phantom questions)
  4. `edexcel-wec13-econ-multi-pdf` (multi-PDF bundle: 8p student PDF with redundant partial MS screenshots + pasted cross-paper essay `Q35` + full Oct 2024 QP/MS, `60/80`, `preInspectCache` + `firestoreCacheHits`)
  5. `maths` (scanned Maths QP + Mathpix LaTeX + 59p Vision MS `100m`, partial-chunk `50m` rejection)
  6. `edexcel-wph11-physics-separate-answer` (`26/80`, 4 loose handwritten pages + 24p blank QP + 18p digital MS, omitted compulsory `Q13`/`Q14` synthesis, Page 0 circle `14/21`, selective diagram rasterization)
  7. `edexcel-9ec0-econ-reverse-separate-pdf` (`59/100`, 17p reverse-scanned handwritten script + 32p blank QP + 31p digital MS; runs with `FORCE_MAPPER_HOLISTIC_BUCKET=true` & `FORCE_CLASSIFICATION_PACKING=true`, verifying `[EARLY-REVERSE-FIX]`, `[BLANK-QP-RECONCILE]`, `[DOTTED-QP-SKIP]`, `[SEPARATE-ANSWER DEMUX]`, `Q6d` 4p narrowing, zero `RefPage_18`, `U:0`)

### Self-Contained Passive Production Cassette Recorder (`ProductionCassetteRecorder.ts` & `CassetteCodec.ts`)
- **Zero-impact production capture:** Scoped via Node `AsyncLocalStorage`, downloadable from admin alert emails / UI for instant offline bug reproduction without re-running live LLMs.
- **Hard Safety Caps:** `400` entries / `32 MB` raw serialized cap (`~2–3 MB` gzipped). Strictly rejects any serialized payload containing `data:image/`.
- **Turn-1 & Cache Self-Containment:**
  - Captures `preInspectCache`: `pdfRolesBySha256`, `fileGeosBySha256`, and **upload-order-independent** `consumedGeometry` keyed by file SHA-256 + page.
  - Captures `firestoreCacheHits`: Tier-0 PDF MS, Tier-1 digital text MS, image-based MS (`parseMarkingSchemeImages`), Tier-1.5 DB hits (`ExamCatalogRepository`), and `classificationCache`.
  - Replay mode sets `GOLDEN_CASSETTE_REPLAY_CACHE='true'` and `EVAL_COLD_CACHE='false'` (deleting `CACHE_NAMESPACE` when `firestoreCacheHits` is present) to bypass real in-memory caches and 72h TTL expiration during replay, restoring all env vars in `restore()`.

### Cross-OS Replay Parity, Replay Adapters & Fail-Closed Matching (`goldenCassette.ts`)
- **`osAgnosticLlmIndex`:** Matches calls strictly on `(service, phase, model, forceJson, imageCount, anchors)` while ignoring OS-dependent JPEG `imageHashes` differences (Linux Cloud Run vs macOS). Ambiguous or missing matches **fail closed** (`CASSETTE_MISS_EXTERNAL_API_BLOCKED`) — never silently fall through to live APIs.
- **OCR Byte-Length Drift Tolerance:** `±3%` nearest `bufferLength` fallback for Vision/Mathpix OCR handles `pdftoppm`/`sharp` encoding drift (verified `<= 0.117%` across all 32 WEC13 Vision pages).
- **Replay-Only SHA-256 PDF Raster Cache:** Caches rasterized PDF page buffers during replay (`fe4cebec`) so 7 E2E cassettes execute in ~74s at `$0.00`.
- **Shrunk-Chunk `p{N}_` Rebasing & Stitched Classification Replay:** When deterministic fixes shrink a bloated marking task (e.g., `Q6d` `12p → 4p`) or `[DOTTED-QP-SKIP]` causes previously split classification calls (`p7`, `p11+p12`, `p26`) to pack into one request (`p7,p11,p26`), the replay adapter rebases relative `p{N}_` annotation prefixes and stitches exact recorded page slices so verified cassettes remain `$0.00` without re-recording.
- **Production-vs-Jest Batching Parity:** Auto-enables `FORCE_CLASSIFICATION_PACKING` and `FORCE_POINT_BASED_BATCH_MARKING` when replaying production-recorded cassettes so Jest matches Cloud Run multi-page packing and MCQ batch marking.

### 6.4 Known Golden Regression Test Limitations & Compatibility Trade-Offs

1. **Mapper Bucket Size `32` (Production) vs. Legacy `10`-Bucket Cassette Incompatibility (`resolveMapperBucketConfig`):**
   - Production runs `bucketSize = 32, overlap = 3, sequentialCarryForward = true, interleaveImageLabels = true, respectDocumentBoundaries = true` in `ClassificationMapper.ts`.
   - Under `NODE_ENV === 'test'`, `resolveMapperBucketConfig` defaults back to the legacy **`bucketSize = 10, overlap = 2`** configuration (with `sequentialCarryForward`, `interleaveImageLabels`, and `respectDocumentBoundaries` all `false`) whenever `FORCE_MAPPER_HOLISTIC_BUCKET !== 'true'`. This keeps the **6 pre-upgrade cassettes** (`computer`, `edexcel-econ-ms-screenshots`, `edexcel-wec11-econ`, `edexcel-wec13-econ-multi-pdf`, `maths`, `edexcel-wph11-physics-separate-answer`) passing at `$0.00` without spending LLM credits to re-record them.
   - **Trade-off / Blind Spot:** Those 6 older cassettes do **not** exercise the production 32-bucket holistic path, interleaved `[IMAGE i]` anchors, sequential carry-forward (`>32p`), or PDF-boundary isolation.
   - **Mitigation:** Newly recorded cassettes opt into full production parity via `FORCE_MAPPER_HOLISTIC_BUCKET=true` (starting with `edexcel-9ec0-econ-reverse-separate-pdf`), and Layer 1 unit tests (`Test 14A`, `Test 14C`–`14E`) directly assert the 32-bucket and PDF-boundary code paths.
2. **Additional `NODE_ENV === 'test'` Parity Flags:**
   - `FORCE_CLASSIFICATION_PACKING` (`ClassificationService.ts`) and `FORCE_SMALL_UPLOAD_DIRECT_BATCH` (`shouldUseDirectSmallBatchClassification`) similarly default off in Jest for legacy cassette compatibility unless explicitly enabled per spec or via production-cassette auto-detection.
3. **Replay-Adapter Fidelity Ceiling:**
   - Matching fallbacks (`osAgnosticLlmIndex`, `mqpKey`, relative `p{N}_` rebasing, and stitched multi-entry classification replay) verify **deterministic pipeline behavior** against frozen recorded LLM outputs at `$0.00`. They **cannot** predict how a live LLM responds to materially changed prompts, output schemas, thinking levels, or image groupings—those still require a fresh production cassette or a budget-capped live verification run (`EVAL_BUDGET_USD`).
4. **Local Gitignored Media & Mocked Persistence:**
   - E2E cassette replay requires local gitignored PDFs/images (`fs.existsSync` skips missing folders in fresh CI clones so Layer 1 runs everywhere) and replays recorded `firestoreCacheHits` / `preInspectCache` rather than exercising live Firestore, Cloud Vision, or Mathpix endpoints.

### Mandatory TDD & Cost Governance Workflow
- **Bugfix Loop:** Test First (**Red**) → Code Fix (**Green**) at **`$0.00`**.
- **Cost Guard:** **Never** run `RECORD_GOLDEN_CASSETTE=true` or `LIVE_GOLDEN=true` without explicit user approval, `EVAL_BUDGET_USD`, and `CASSETTE_MAX_CALLS` (default `200`).
- **Required Pre-Push Commands:**
  ```bash
  cd backend && npx jest --runInBand tests/goldenRegressionMatrix.test.ts tests/goldenCassetteHarness.test.ts tests/worldwidePillarGoldenRegression.test.ts --no-coverage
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
| **Pre-Flight & Cover Totals** | `backend/services/marking/stages/IntakePreFlightStage.ts`, `backend/services/marking/PreInspectService.ts`, `backend/services/marking/ImageGeometryService.ts`, `backend/services/marking/PhotoQualityService.ts` |
| **Subject Profiles & Calibration Packs** | `backend/config/subjectProfiles.ts` |
| **Model Tier Routing & Costs** | `backend/config/aiModels.ts` |
| **Digital Structure & Budgets** | `backend/services/marking/DigitalPaperStructureService.ts`, `backend/domain/marking/QuestionBudgetResolver.ts`, `backend/services/marking/stages/PipelineQuotaHelpers.ts` |
| **Duplicate Question Defense & Scoping** | `backend/services/marking/PaperSplitterService.ts`, `backend/services/marking/DuplicateQuestionScopeService.ts`, `backend/services/marking/MarkingSchemeParserService.ts`, `backend/services/marking/MarkingInstructionService.ts` |
| **Classification, DB-Skip & `RECITATION`** | `backend/services/marking/ClassificationService.ts`, `backend/services/marking/ClassificationDbSkipGuard.ts`, `backend/services/marking/ClassificationMapper.ts`, `backend/services/marking/stages/ClassificationMappingStage.ts` |
| **Scheme Verification & Auto-Catalog** | `backend/services/marking/SchemeAlignmentVerifier.ts`, `backend/services/marking/stages/SchemeCatalogStage.ts`, `backend/services/marking/catalog/AutoCatalogEngine.ts`, `backend/services/marking/catalog/ExamCatalogRepository.ts` |
| **Marking Execution & Chunking** | `backend/services/marking/MarkingExecutor.ts`, `backend/domain/marking/MarkingChunkPlanner.ts`, `backend/services/marking/MarkingResultParser.ts` |
| **Scoring Contract & Circuit Breakers** | `backend/domain/marking/ScoringContract.ts`, `backend/domain/marking/PipelineCircuitBreaker.ts` |
| **Zero-Reupload Remark Pipeline** | `backend/services/marking/RemarkPipelineService.ts` |
| **Overlay, Linker, Chat & Grade Boundaries** | `backend/services/marking/svgOverlayService.ts`, `backend/services/marking/AnnotationCollisionService.ts`, `backend/services/marking/core/AnnotationLinker.ts`, `backend/services/marking/SeparateAnswerMatcher.ts`, `backend/services/marking/ChatContextBuilder.ts`, `backend/services/marking/GradeBoundaryService.ts` |
| **Golden Tests & Production Cassettes** | `backend/tests/fixtures/golden/manifest.ts`, `backend/tests/goldenRegressionMatrix.test.ts`, `backend/tests/goldenCassetteHarness.test.ts`, `backend/tests/worldwidePillarGoldenRegression.test.ts`, `backend/tests/goldenCassetteReplay.test.ts`, `backend/tests/helpers/goldenCassette.ts`, `backend/utils/ProductionCassetteRecorder.ts`, `backend/utils/CassetteCodec.ts` |
