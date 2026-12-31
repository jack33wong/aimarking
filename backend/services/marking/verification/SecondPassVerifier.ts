/**
 * Second-Pass Chief-Examiner Verification Service
 *
 * Runs a lightweight, targeted 2nd-pass audit (`thinking='LOW'`) ONLY on:
 *   1. High-tariff Level-of-Response essays (`totalMarks >= 12`, e.g. 12–45 mark English, Literature,
 *      Economics, History, RS, Geography, Business essays) to verify band placement, AO/SPaG split,
 *      and anti-inflation consistency.
 *   2. Disputed multi-mark point-based FRQs (`totalMarks >= 6`) where the 1st-pass AI-stated score
 *      diverges from `ScoreAuditor`'s reconciled mark sum by >= 2 marks.
 *
 * Cost & Determinism Guard:
 *   - Routine point-based questions (`< 6` marks or clean agreement) pay $0 / 0 extra calls.
 *   - Disabled during automated Jest runs (`NODE_ENV === 'test'`) unless `forceEnableInTest: true`
 *     is explicitly passed by `SecondPassVerifier` unit tests, guaranteeing $0 test execution.
 */

import { ModelProvider } from '../../../utils/ModelProvider.js';
import type UsageTracker from '../../../utils/UsageTracker.js';
import { MarkingPromptService } from '../MarkingPromptService.js';
import type { UserInstructionProfile } from '../MarkingScopeUtils.js';
import { MAX_SECOND_PASS_CALLS_PER_SUBMISSION } from '../../../domain/marking/PipelineCircuitBreaker.js';

export interface SecondPassVerificationInput {
  questionId: string | number;
  isLoRQuestion: boolean;
  totalMarks: number;
  firstPassAwardedMarks: number;
  rawAiStatedAwardedMarks?: number;
  rubricEvaluation?: any;
  subQuestionRubrics?: Record<string, any> | null;
  questionText?: string;
  studentWorkText?: string;
  markingScheme?: any;
  firstPassAnnotations?: any[];
  firstPassFeedback?: string;
  customText?: string;
  userInstructionProfile?: UserInstructionProfile | null;
  pageImages?: string[];
  model?: any;
  tracker?: UsageTracker;
  maxCallsPerSubmission?: number;
  forceEnableInTest?: boolean;
  isGenericVisualDiagramMcq?: boolean;
  studentSelectedOption?: string | null;
  zoomedDiagramImage?: string | null;
}

export interface SecondPassVerificationResult {
  triggered: boolean;
  reason?: 'high_tariff_lor' | 'composite_high_tariff_lor' | 'disputed_frq' | 'generic_visual_mcq_disagreement';
  adjusted: boolean;
  awardedMarks: number;
  scoreText: string;
  rubricEvaluation?: any;
  subQuestionRubrics?: Record<string, any>;
  auditNote?: string;
  verifiedCorrectOption?: string;
  verifiedFeedback?: string;
  verifiedAnnotationReasoning?: string;
}

export class SecondPassVerifier {
  private static submissionCallCounts = new WeakMap<object, number>();

  private static tryReserveSubmissionSlot(
    tracker: UsageTracker | undefined,
    maxCalls?: number
  ): { allowed: boolean; used: number; limit: number } {
    const limit = Math.max(
      1,
      Number(maxCalls ?? process.env.MAX_SECOND_PASS_VERIFICATIONS ?? MAX_SECOND_PASS_CALLS_PER_SUBMISSION)
    );
    if (!tracker || typeof tracker !== 'object') {
      return { allowed: true, used: 0, limit };
    }
    const used = this.submissionCallCounts.get(tracker) || 0;
    if (used >= limit) {
      return { allowed: false, used, limit };
    }
    this.submissionCallCounts.set(tracker, used + 1);
    return { allowed: true, used: used + 1, limit };
  }

  static getQualifyingCompositeLoRKeys(subQuestionRubrics?: Record<string, any> | null, minMarks = 10): string[] {
    if (!subQuestionRubrics || typeof subQuestionRubrics !== 'object') return [];
    const keys: string[] = [];
    for (const [k, v] of Object.entries(subQuestionRubrics)) {
      if (!v || typeof v !== 'object') continue;
      const contentMax = Number(v.maxMarks || 0);
      const spagMax = Number(v.spag?.maxMarks || 0);
      if (contentMax + spagMax >= minMarks) {
        keys.push(k);
      }
    }
    return keys;
  }

  static shouldTrigger(input: SecondPassVerificationInput): {
    trigger: boolean;
    reason?: 'high_tariff_lor' | 'composite_high_tariff_lor' | 'disputed_frq' | 'generic_visual_mcq_disagreement';
  } {
    if (process.env.DISABLE_SECOND_PASS_VERIFIER === 'true') {
      return { trigger: false };
    }
    if (process.env.NODE_ENV === 'test' && !input.forceEnableInTest) {
      return { trigger: false };
    }

    const total = Number(input.totalMarks || 0);
    if (total <= 0) return { trigger: false };

    // 1. High-tariff standalone Level-of-Response essays (>= 12 marks)
    if (input.isLoRQuestion && total >= 12) {
      return { trigger: true, reason: 'high_tariff_lor' };
    }

    // 1b. Composite questions containing a high-tariff LoR sub-question (>= 10 marks incl. SPaG, e.g. Geo 1.10 9+3=12m, Econ 12e 14m)
    if (!input.isLoRQuestion && this.getQualifyingCompositeLoRKeys(input.subQuestionRubrics, 10).length > 0) {
      return { trigger: true, reason: 'composite_high_tariff_lor' };
    }

    // 2. Disputed multi-mark point-based FRQs (>= 6 marks with >= 2-mark discrepancy)
    if (
      !input.isLoRQuestion &&
      total >= 6 &&
      typeof input.rawAiStatedAwardedMarks === 'number' &&
      !Number.isNaN(input.rawAiStatedAwardedMarks) &&
      Math.abs(input.rawAiStatedAwardedMarks - input.firstPassAwardedMarks) >= 2
    ) {
      return { trigger: true, reason: 'disputed_frq' };
    }

    // 3. Generic-mode visual-diagram MCQs (1-2 marks) marked 0 when student selected an option
    if (
      !input.isLoRQuestion &&
      input.isGenericVisualDiagramMcq === true &&
      total >= 1 &&
      total <= 2 &&
      input.firstPassAwardedMarks === 0 &&
      Boolean(input.studentSelectedOption)
    ) {
      return { trigger: true, reason: 'generic_visual_mcq_disagreement' };
    }

    return { trigger: false };
  }

  static async verifyIfEligible(input: SecondPassVerificationInput): Promise<SecondPassVerificationResult> {
    const baseScoreText = `${input.firstPassAwardedMarks}/${input.totalMarks}`;
    const check = this.shouldTrigger(input);
    if (!check.trigger || !check.reason) {
      return {
        triggered: false,
        adjusted: false,
        awardedMarks: input.firstPassAwardedMarks,
        scoreText: baseScoreText,
        rubricEvaluation: input.rubricEvaluation,
      };
    }

    // Blind independent solver for Generic visual-diagram MCQs marked 0 (never sees student's letter or Pass 1 verdict)
    if (check.reason === 'generic_visual_mcq_disagreement') {
      const studentOption = String(input.studentSelectedOption || '').trim().toUpperCase();
      const blindImages = Array.from(
        new Set(
          [input.zoomedDiagramImage, input.pageImages?.[0]].filter(
            (img): img is string => typeof img === 'string' && img.trim().length > 0
          )
        )
      );
      if (!studentOption || blindImages.length === 0) {
        return {
          triggered: false,
          adjusted: false,
          awardedMarks: input.firstPassAwardedMarks,
          scoreText: baseScoreText,
          rubricEvaluation: input.rubricEvaluation,
        };
      }

      const slot = this.tryReserveSubmissionSlot(input.tracker, input.maxCallsPerSubmission);
      if (!slot.allowed) {
        console.warn(
          `🛑 [CIRCUIT-BREAKER] SecondPassVerifier submission cap reached (${slot.used}/${slot.limit}) — skipping blind visual MCQ check Q${input.questionId}.`
        );
        return {
          triggered: false,
          adjusted: false,
          awardedMarks: input.firstPassAwardedMarks,
          scoreText: baseScoreText,
          rubricEvaluation: input.rubricEvaluation,
        };
      }

      const blindSystemPrompt = `You are an independent Subject Examiner solving a single visual-diagram multiple-choice question from scratch.
Always say "marking scheme" — never "rubric".
Ignore any student crosses, ticks, or handwritten sketches on the page; solve strictly from the printed stem diagram and printed options.
1. Identify every exact printed feature of the stem diagram (e.g. exact direction/angle of every arrow or vector, axis labels, circuit connections, signs, curve shape).
2. Inspect EVERY printed option (A, B, C, D, ...) one by one — explicitly noting arrowhead directions (tip-to-tail vs closed loop for vectors, resultant arrow pointing from free tail to free tip), curve shapes, polarity, or labels.
3. Determine the single uniquely correct option letter.
4. Return ONLY valid JSON: {"correctOption":"A"|"B"|"C"|"D"|"E"|"F","confidence":"high"|"medium"|"low","stemSummary":"<=20 words","optionCheck":{"A":"...","B":"...","C":"...","D":"..."},"shortReason":"<=10 words"}`;

      const blindUserPrompt = `Question ${input.questionId}
Printed Question Stem:
${String(input.questionText || 'Inspect the attached image.').slice(0, 1200)}
${input.zoomedDiagramImage && blindImages.length > 1 ? 'Image 1 is a zoomed close-up of the diagram and options; Image 2 is the full page.' : 'Inspect the attached page image closely.'}`;

      try {
        const resp = await ModelProvider.callGeminiChat(
          blindSystemPrompt,
          blindUserPrompt,
          blindImages,
          input.model || 'fast',
          true,
          input.tracker,
          'marking',
          'HIGH',
          { imageMediaResolutions: blindImages.map(() => 'ULTRA_HIGH' as const) }
        );

        const cleanJson = String(resp.content || '')
          .replace(/^```json\s*/i, '')
          .replace(/```\s*$/i, '')
          .trim();
        const parsed = JSON.parse(cleanJson);
        const correctOptMatch = String(parsed?.correctOption || '').trim().toUpperCase().match(/^([A-H])$/);
        const correctOption = correctOptMatch ? correctOptMatch[1] : null;
        const confidence = String(parsed?.confidence || 'medium').trim().toLowerCase();
        const shortReason = String(parsed?.shortReason || '').trim();

        if (correctOption && correctOption === studentOption && confidence !== 'low') {
          console.log(
            `⚖️ [SECOND-PASS VERIFIER] Q${input.questionId} (generic_visual_mcq_disagreement): Blind visual solve confirmed option ${correctOption} matches student selection -> overturning 0/${input.totalMarks} to ${input.totalMarks}/${input.totalMarks}!`
          );
          return {
            triggered: true,
            reason: check.reason,
            adjusted: true,
            awardedMarks: input.totalMarks,
            scoreText: `${input.totalMarks}/${input.totalMarks}`,
            rubricEvaluation: input.rubricEvaluation,
            verifiedCorrectOption: correctOption,
            verifiedAnnotationReasoning: shortReason || `Correct option ${correctOption}`,
            verifiedFeedback: `Correct. ${shortReason || `Option ${correctOption} is the correct diagram.`}`,
            auditNote: `Blind visual verification confirmed ${correctOption}`,
          };
        }

        console.log(
          `✅ [SECOND-PASS VERIFIER] Q${input.questionId} (generic_visual_mcq_disagreement): Blind visual solve returned ${correctOption || 'unknown'} (student=${studentOption}, confidence=${confidence}) — keeping 0/${input.totalMarks}.`
        );
        return {
          triggered: true,
          reason: check.reason,
          adjusted: false,
          awardedMarks: input.firstPassAwardedMarks,
          scoreText: baseScoreText,
          rubricEvaluation: input.rubricEvaluation,
          verifiedCorrectOption: correctOption || undefined,
          auditNote: correctOption ? `Blind visual verification returned ${correctOption}` : undefined,
        };
      } catch (err) {
        console.warn(`⚠️ [SECOND-PASS VERIFIER] Blind visual MCQ check Q${input.questionId} skipped on non-fatal error:`, err);
        return {
          triggered: true,
          reason: check.reason,
          adjusted: false,
          awardedMarks: input.firstPassAwardedMarks,
          scoreText: baseScoreText,
          rubricEvaluation: input.rubricEvaluation,
        };
      }
    }

    const studentText = String(input.studentWorkText || '').trim();
    if (!studentText || studentText.length < 15) {
      return {
        triggered: false,
        adjusted: false,
        awardedMarks: input.firstPassAwardedMarks,
        scoreText: baseScoreText,
        rubricEvaluation: input.rubricEvaluation,
      };
    }

    if (check.reason === 'composite_high_tariff_lor' && input.subQuestionRubrics) {
      const qualifyingKeys = this.getQualifyingCompositeLoRKeys(input.subQuestionRubrics, 10);
      const updatedSubRubrics: Record<string, any> = { ...input.subQuestionRubrics };
      let totalDelta = 0;
      let anyAdjusted = false;
      const auditNotes: string[] = [];

      for (const subKey of qualifyingKeys) {
        const sr = input.subQuestionRubrics[subKey];
        const contentMax = Math.max(0, Number(sr?.maxMarks || 0));
        const spagMax = Math.max(0, Number(sr?.spag?.maxMarks || 0));
        const subTotalMax = contentMax + spagMax;
        if (subTotalMax <= 0) continue;

        const firstContent = Math.max(0, Number(sr?.awardedMarks || 0));
        const firstSpag = Math.max(0, Number(sr?.spag?.awardedMarks || 0));
        const firstSubAwarded = Math.min(subTotalMax, firstContent + firstSpag);
        const subStem = String(input.markingScheme?.subQuestionTexts?.[subKey] || input.questionText || '').slice(0, 1200);
        const subMeta = input.markingScheme?.subQuestionMetadata?.[subKey];
        const subSchemeSummary = JSON.stringify({
          subQuestion: subKey,
          maxMarks: contentMax,
          spagMaxMarks: spagMax || undefined,
          levels: subMeta?.levels || input.markingScheme?.levels,
          guidance: subMeta?.guidance || input.markingScheme?.guidance,
        }, null, 2).slice(0, 12000);

        const isCeiling = (firstSubAwarded / subTotalMax) >= 0.9;
        const sysPrompt = `You are the SENIOR MODERATOR conducting a rapid Second-Pass Mark Verification on composite LoR sub-question ${subKey}.
Always say "marking scheme" — never "rubric".
1. Confirm ("confirmed": true) UNLESS there is clear band inflation/deflation, missed evidence, or SPaG mismatch.
2. ${isCeiling ? 'CEILING-SCORE AUDIT (FIRST PASS >= 90%): Actively check for factual/conceptual slips, off-AO filler, missing comparative weighing/evaluation, or over-generalized causal leaps. Moderate down if any substantive gap exists.' : 'Check depth of analysis, balanced evaluation, evidence accuracy, and justified judgement.'}
3. Never shift by more than 1 band unless clearly off-topic.
4. Return ONLY valid JSON: {"confirmed":boolean,"adjustedAwardedMarks":number,"adjustedLevel":number|null,"adjustedLevelLabel":string|null,"auditNote":"1 concise sentence"}`;

        const usrPrompt = `Question ${input.questionId} Sub-question ${subKey} (Max ${subTotalMax} marks = ${contentMax}${spagMax ? ` + ${spagMax} SPaG` : ''})
Stem: ${subStem}
Scheme: ${subSchemeSummary}
Student Work (excerpt): ${studentText.slice(0, 12000)}
First-Pass Sub-Rubric: ${JSON.stringify(sr).slice(0, 1500)}
First-Pass Score: ${firstSubAwarded}/${subTotalMax}`;

        try {
          const slot = this.tryReserveSubmissionSlot(input.tracker, input.maxCallsPerSubmission);
          if (!slot.allowed) {
            console.warn(
              `🛑 [CIRCUIT-BREAKER] SecondPassVerifier submission cap reached (${slot.used}/${slot.limit}) — skipping Q${input.questionId} (${subKey}).`
            );
            break;
          }
          const resp = await ModelProvider.callGeminiChat(
            sysPrompt,
            usrPrompt,
            [],
            input.model || 'fast',
            true,
            input.tracker,
            'marking',
            isCeiling ? 'MEDIUM' : 'LOW'
          );
          const cleanJson = String(resp.content || '').replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
          const parsed = JSON.parse(cleanJson);
          if (parsed?.confirmed === false && typeof parsed?.adjustedAwardedMarks === 'number') {
            const maxLoRDelta = Math.max(3, Math.ceil(subTotalMax * 0.2));
            const rawTarget = Math.max(0, Math.min(subTotalMax, Math.round(parsed.adjustedAwardedMarks)));
            const bounded = Math.max(
              Math.max(0, firstSubAwarded - maxLoRDelta),
              Math.min(subTotalMax, firstSubAwarded + maxLoRDelta, rawTarget)
            );
            if (bounded !== firstSubAwarded) {
              const updatedContent = spagMax > 0 ? Math.max(0, Math.min(contentMax, bounded - firstSpag)) : Math.min(contentMax, bounded);
              const nextSr = { ...sr, awardedMarks: updatedContent };
              if (typeof parsed.adjustedLevel === 'number') nextSr.awardedLevel = parsed.adjustedLevel;
              if (typeof parsed.adjustedLevelLabel === 'string' && parsed.adjustedLevelLabel.trim()) {
                nextSr.levelLabel = parsed.adjustedLevelLabel.trim();
              }
              const lvlLabel = nextSr.levelLabel || (typeof nextSr.awardedLevel === 'number' ? `L${nextSr.awardedLevel}` : '');
              nextSr.rubricStamp = spagMax > 0
                ? `[${bounded}/${subTotalMax} · ${lvlLabel} (${updatedContent}/${contentMax}) + SPaG ${firstSpag}/${spagMax}]`
                : `[${bounded}/${subTotalMax}${lvlLabel ? ` · ${lvlLabel}` : ''}]`;
              updatedSubRubrics[subKey] = nextSr;
              totalDelta += (bounded - firstSubAwarded);
              anyAdjusted = true;
              if (parsed.auditNote) auditNotes.push(`${subKey}: ${parsed.auditNote}`);
            }
          }
        } catch (subErr) {
          console.warn(`⚠️ [SECOND-PASS VERIFIER] Composite Q${input.questionId}[${subKey}] skipped on non-fatal error:`, subErr);
        }
      }

      const nextAwarded = Math.max(0, Math.min(input.totalMarks, input.firstPassAwardedMarks + totalDelta));
      return {
        triggered: true,
        reason: 'composite_high_tariff_lor',
        adjusted: anyAdjusted && nextAwarded !== input.firstPassAwardedMarks,
        awardedMarks: nextAwarded,
        scoreText: `${nextAwarded}/${input.totalMarks}`,
        rubricEvaluation: input.rubricEvaluation,
        subQuestionRubrics: updatedSubRubrics,
        auditNote: auditNotes.join(' | ') || undefined,
      };
    }

    try {
      const isCeilingLoR =
        check.reason === 'high_tariff_lor' &&
        input.totalMarks > 0 &&
        (input.firstPassAwardedMarks / input.totalMarks) >= 0.9;

      const ceilingAuditRule = isCeilingLoR
        ? `\n2b. CEILING-SCORE AUDIT (CRITICAL — FIRST PASS >= 90%): Do NOT rubber-stamp near-perfect or 100% essay marks merely because the prose is fluent and structured. Actively audit for: (i) factual or conceptual inaccuracies, (ii) uncritiqued evidence or off-AO filler, (iii) missing comparative weighing against rival factors/interpretations, or (iv) over-generalized causal leaps or SPaG/syntax slips. If ANY substantive gap exists, you MUST moderate the score down realistically (set "confirmed": false) into the appropriate band.`
        : '';

      const userInstructionBlock = MarkingPromptService.formatStudentInstruction(
        input.customText,
        { profile: input.userInstructionProfile }
      );
      const userInstructionRule = userInstructionBlock
        ? `\n3b. Respect all MANDATORY USER INSTRUCTIONS (e.g. strict marking, focus areas, ignoring teacher ink, custom marking scheme criteria) when moderating; do NOT undo strictness or user-requested criteria.`
        : '';

      const systemPrompt = `You are the SENIOR MODERATOR conducting a rapid Second-Pass Mark Verification.
Audit whether the First-Pass Examiner's awarded score is strictly justified by the marking scheme and the student's verbatim response. Always say "marking scheme" — never use the word "rubric".
Rules:
1. Confirm the first-pass mark ("confirmed": true) UNLESS there is a clear band inflation/deflation error, AO/SPaG arithmetic mismatch, or missed valid point.
2. For Level-of-Response essays, check: (a) register/audience sustainment, (b) depth vs generic assertions, (c) SPaG accuracy if separately weighted. Never shift by more than 1 band unless clearly off-topic.${ceilingAuditRule}
3. For point-based multi-part questions (Trigger: disputed_frq), audit EACH sub-question strictly against its own max score and mark scheme. NEVER award marks to a sub-question whose answer fails the mark scheme criteria (e.g. circular reasoning or missing required scientific/mathematical point), and NEVER exceed any sub-question's max score. Remember that in CIE schemes (e.g. C1 + A2), A2 is a cumulative 2-mark total (NOT 1 + 2 = 3).${userInstructionRule}
4. Return ONLY valid JSON:
{
  "confirmed": boolean,
  "adjustedAwardedMarks": number,
  "adjustedLevel": number | null,
  "adjustedLevelLabel": string | null,
  "adjustedAoAwards": [{ "ao": string, "awardedMarks": number }] | null,
  "auditNote": "Concise 1-sentence moderator note"
}`;

      const rawScheme = input.markingScheme || {};
      const schemePayload: Record<string, any> = {
        totalMarks: input.totalMarks,
        levels: rawScheme.levels,
        indicativeContent: rawScheme.indicativeContent,
        guidance: rawScheme.guidance,
      };
      if (rawScheme.subQuestionMaxScores && Object.keys(rawScheme.subQuestionMaxScores).length > 0) {
        schemePayload.subQuestionMaxScores = rawScheme.subQuestionMaxScores;
      }
      if (rawScheme.subQuestionTexts && Object.keys(rawScheme.subQuestionTexts).length > 0) {
        schemePayload.subQuestionTexts = rawScheme.subQuestionTexts;
      }
      if (rawScheme.subQuestionMarks && Object.keys(rawScheme.subQuestionMarks).length > 0) {
        schemePayload.subQuestionMarks = rawScheme.subQuestionMarks;
      } else if (Array.isArray(rawScheme.marks) && rawScheme.marks.length > 0) {
        schemePayload.marks = rawScheme.marks.slice(0, 25);
      }
      const MAX_SCHEME_SUMMARY_CHARS = 20000;
      let schemeSummary = JSON.stringify(schemePayload, null, 2);
      if (schemeSummary.length > MAX_SCHEME_SUMMARY_CHARS && schemePayload.subQuestionTexts) {
        const trimmed = { ...schemePayload };
        delete trimmed.subQuestionTexts;
        schemeSummary = JSON.stringify(trimmed, null, 2);
      }
      if (schemeSummary.length > MAX_SCHEME_SUMMARY_CHARS && Array.isArray(schemePayload.indicativeContent)) {
        const trimmed: Record<string, any> = {
          ...schemePayload,
          indicativeContent: schemePayload.indicativeContent.slice(0, 12),
        };
        delete trimmed.subQuestionTexts;
        schemeSummary = JSON.stringify(trimmed, null, 2);
      }
      if (schemeSummary.length > MAX_SCHEME_SUMMARY_CHARS) {
        schemeSummary = schemeSummary.slice(0, MAX_SCHEME_SUMMARY_CHARS);
      }

      const firstPassAnnoSummary = Array.isArray(input.firstPassAnnotations) && input.firstPassAnnotations.length > 0
        ? input.firstPassAnnotations
            .map((a: any) => {
              const sym = a.action === 'cross' ? '✗' : a.action === 'tick' ? '✓' : '•';
              const sub = a.subQuestion ? `[${a.subQuestion}] ` : '';
              const reason = a.reasoning ? ` (${String(a.reasoning).slice(0, 120)})` : '';
              return `${sub}${sym} ${a.text || ''}${reason}`;
            })
            .join('\n')
            .slice(0, 2000)
        : 'N/A';

      const MAX_VERIFIER_STUDENT_CHARS = 18000;
      const formattedStudentText = studentText.length <= MAX_VERIFIER_STUDENT_CHARS
        ? studentText
        : `${studentText.slice(0, 11000)}\n\n[... middle excerpt omitted for prompt length; do NOT treat as cut off ...]\n\n${studentText.slice(-7000)}`;

      const userPrompt = `Question ${input.questionId} (Max ${input.totalMarks} marks, Trigger: ${check.reason})
Question Stem:
${String(input.questionText || 'See scheme').slice(0, 1200)}

Scheme / Rubric Summary:
${schemeSummary}

Student Response:
${formattedStudentText}

First-Pass Score: ${input.firstPassAwardedMarks}/${input.totalMarks}${
        typeof input.rawAiStatedAwardedMarks === 'number' ? ` (Raw AI stated: ${input.rawAiStatedAwardedMarks})` : ''
      }
First-Pass Annotations:
${firstPassAnnoSummary}
First-Pass Feedback:
${String(input.firstPassFeedback || 'N/A').slice(0, 800)}
First-Pass Rubric Evaluation:
${input.rubricEvaluation ? JSON.stringify(input.rubricEvaluation).slice(0, 2000) : 'N/A'}${userInstructionBlock}`;

      const needsVerifierImages =
        (check.reason === 'disputed_frq' || studentText.includes('[DRAWING]')) &&
        Array.isArray(input.pageImages) &&
        input.pageImages.length > 0;
      const verifierImages = needsVerifierImages ? input.pageImages!.slice(0, 2) : [];

      const slot = this.tryReserveSubmissionSlot(input.tracker, input.maxCallsPerSubmission);
      if (!slot.allowed) {
        console.warn(
          `🛑 [CIRCUIT-BREAKER] SecondPassVerifier submission cap reached (${slot.used}/${slot.limit}) — skipping Q${input.questionId}.`
        );
        return {
          triggered: false,
          adjusted: false,
          awardedMarks: input.firstPassAwardedMarks,
          scoreText: baseScoreText,
          rubricEvaluation: input.rubricEvaluation,
        };
      }

      const resp = await ModelProvider.callGeminiChat(
        systemPrompt,
        userPrompt,
        verifierImages,
        input.model || 'fast',
        true,
        input.tracker,
        'marking',
        isCeilingLoR ? 'MEDIUM' : 'LOW',
        needsVerifierImages ? { defaultMediaResolution: 'MEDIUM' } : undefined
      );

      const cleanJson = String(resp.content || '')
        .replace(/^```json\s*/i, '')
        .replace(/```\s*$/i, '')
        .trim();
      const parsed = JSON.parse(cleanJson);

      if (parsed?.confirmed === true || typeof parsed?.adjustedAwardedMarks !== 'number') {
        console.log(
          `✅ [SECOND-PASS VERIFIER] Q${input.questionId} (${check.reason}): Confirmed ${input.firstPassAwardedMarks}/${input.totalMarks}.`
        );
        return {
          triggered: true,
          reason: check.reason,
          adjusted: false,
          awardedMarks: input.firstPassAwardedMarks,
          scoreText: baseScoreText,
          rubricEvaluation: input.rubricEvaluation,
          auditNote: parsed?.auditNote,
        };
      }

      // Clamp adjustment safely: within [0, totalMarks] and bounded to maxDelta for LoR stability
      const maxLoRDelta = Math.max(3, Math.ceil(input.totalMarks * 0.2));
      const rawTarget = Math.max(0, Math.min(input.totalMarks, Math.round(parsed.adjustedAwardedMarks)));
      const boundedAwarded = input.isLoRQuestion
        ? Math.max(
            Math.max(0, input.firstPassAwardedMarks - maxLoRDelta),
            Math.min(input.totalMarks, input.firstPassAwardedMarks + maxLoRDelta, rawTarget)
          )
        : rawTarget;

      if (boundedAwarded === input.firstPassAwardedMarks) {
        return {
          triggered: true,
          reason: check.reason,
          adjusted: false,
          awardedMarks: input.firstPassAwardedMarks,
          scoreText: baseScoreText,
          rubricEvaluation: input.rubricEvaluation,
          auditNote: parsed?.auditNote,
        };
      }

      let updatedRubric = input.rubricEvaluation ? { ...input.rubricEvaluation } : undefined;
      if (updatedRubric) {
        if (Array.isArray(parsed.adjustedAoAwards) && Array.isArray(updatedRubric.aoBreakdown)) {
          const aoMap = new Map<string, number>(
            parsed.adjustedAoAwards.map((a: any) => [String(a.ao || '').toUpperCase(), Number(a.awardedMarks || 0)])
          );
          const nextBreakdown = updatedRubric.aoBreakdown.map((item: any) => {
            const key = String(item.ao || '').toUpperCase();
            if (!aoMap.has(key)) return item;
            const capped = Math.max(0, Math.min(Number(item.maxMarks || input.totalMarks), Math.round(aoMap.get(key)!)));
            return { ...item, awardedMarks: capped };
          });
          const aoSum = nextBreakdown.reduce((s: number, a: any) => s + Number(a.awardedMarks || 0), 0);
          if (aoSum === boundedAwarded) {
            updatedRubric.aoBreakdown = nextBreakdown;
          }
        }
        updatedRubric.awardedMarks = updatedRubric.spag
          ? Math.max(0, boundedAwarded - Number(updatedRubric.spag.awardedMarks || 0))
          : boundedAwarded;
        if (typeof parsed.adjustedLevel === 'number') updatedRubric.awardedLevel = parsed.adjustedLevel;
        if (typeof parsed.adjustedLevelLabel === 'string' && parsed.adjustedLevelLabel.trim()) {
          updatedRubric.levelLabel = parsed.adjustedLevelLabel.trim();
        }
        const stampLevel = updatedRubric.levelLabel || (typeof updatedRubric.awardedLevel === 'number' ? `Level ${updatedRubric.awardedLevel}` : '');
        updatedRubric.rubricStamp = stampLevel
          ? `[${boundedAwarded}/${input.totalMarks} · ${stampLevel}]`
          : `[${boundedAwarded}/${input.totalMarks}]`;
      }

      console.log(
        `⚖️ [SECOND-PASS VERIFIER] Q${input.questionId} (${check.reason}): Moderated ${input.firstPassAwardedMarks}/${input.totalMarks} -> ${boundedAwarded}/${input.totalMarks} (${parsed.auditNote || 'moderator adjustment'})`
      );

      return {
        triggered: true,
        reason: check.reason,
        adjusted: true,
        awardedMarks: boundedAwarded,
        scoreText: `${boundedAwarded}/${input.totalMarks}`,
        rubricEvaluation: updatedRubric,
        auditNote: parsed?.auditNote,
      };
    } catch (err) {
      console.warn(`⚠️ [SECOND-PASS VERIFIER] Q${input.questionId} skipped on non-fatal error:`, err);
      return {
        triggered: true,
        reason: check.reason,
        adjusted: false,
        awardedMarks: input.firstPassAwardedMarks,
        scoreText: baseScoreText,
        rubricEvaluation: input.rubricEvaluation,
      };
    }
  }
}
