import {
  extractDeterministicInstructionProfile,
  isSystemGeneratedCustomText,
  parseMarkingScope,
  type MarkingScope,
  type UserInstructionProfile,
} from '../MarkingScopeUtils.js';

export { isSystemGeneratedCustomText };

export interface MarkingPolicy {
  readonly rawCustomText: string;
  readonly sanitizedInstruction: string;
  readonly isSystemPlaceholder: boolean;
  readonly scope: MarkingScope | null;
  readonly profile: UserInstructionProfile;
  readonly fileRolesByKey: Readonly<Record<string, 'student_work' | 'mark_scheme' | 'question_paper'>>;
  readonly forceUseUploadedScheme: boolean;
  readonly allowGenericSubjectMarking: boolean;
  readonly bypassDuplicateQuestionGuard: boolean;
  readonly bypassPreCheckPause: boolean;
}

export interface CompileMarkingPolicyParams {
  customText?: string;
  priorCustomText?: string;
  cachedProfile?: Partial<UserInstructionProfile> | null;
  fileRoles?: Record<string, 'student_work' | 'mark_scheme' | 'question_paper'>;
  forceUseUploadedScheme?: boolean;
  allowGenericSubjectMarking?: boolean;
  bypassDuplicateQuestionGuard?: boolean;
  bypassPreCheckPause?: boolean;
}

function mergeFocusAreas(
  ...lists: Array<string[] | undefined>
): string[] | undefined {
  const merged = new Set<string>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const clean = String(item || '').trim();
      if (clean) merged.add(clean);
    }
  }
  return merged.size > 0 ? Array.from(merged) : undefined;
}

export function mergeInstructionHistory(incoming: string, prior: string): string {
  const inc = String(incoming || '').trim();
  const pri = String(prior || '').trim();
  if (!inc) return pri;
  if (!pri) return inc;
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
  const priorPrimary = pri.replace(/\s*\(Earlier session instruction:[\s\S]*$/i, '').trim();
  if (norm(pri).includes(norm(inc))) return pri;
  if (priorPrimary && norm(inc).includes(norm(priorPrimary))) return inc;
  if (!priorPrimary || norm(priorPrimary) === norm(inc)) return inc;
  return `${inc}\n(Earlier session instruction: ${priorPrimary})`;
}

/**
 * Stage 0: Compiles raw request instructions, prior session instructions, cached profile,
 * file role overrides, and control flags into a single immutable `MarkingPolicy`.
 *
 * Precedence: incoming explicit instructions ALWAYS override conflicting prior instructions
 * (e.g., incoming "lenient" beats earlier "strict", incoming "concise" beats earlier "detailed").
 */
export function compileMarkingPolicy(params: CompileMarkingPolicyParams): MarkingPolicy {
  const rawIncoming = String(params.customText || '').trim();
  const rawPrior = String(params.priorCustomText || '').trim();

  const incomingIsPlaceholder = isSystemGeneratedCustomText(rawIncoming);
  const priorIsPlaceholder = isSystemGeneratedCustomText(rawPrior);

  const effectiveIncoming = incomingIsPlaceholder ? '' : rawIncoming;
  const effectivePrior = priorIsPlaceholder ? '' : rawPrior;

  const cached = params.cachedProfile || {};
  const priorDet = effectivePrior ? extractDeterministicInstructionProfile(effectivePrior) : {};
  const incomingDet = effectiveIncoming ? extractDeterministicInstructionProfile(effectiveIncoming) : {};

  const rawIncomingScope = rawIncoming ? parseMarkingScope(rawIncoming) : null;
  const incomingScope = effectiveIncoming ? parseMarkingScope(effectiveIncoming) : rawIncomingScope;
  const priorScope = effectivePrior ? parseMarkingScope(effectivePrior) : null;
  const scope: MarkingScope | null = incomingScope || priorScope || cached.scope || null;

  const focusAreas = mergeFocusAreas(cached.focusAreas, priorDet.focusAreas, incomingDet.focusAreas);

  const sanitizedInstruction = mergeInstructionHistory(effectiveIncoming, effectivePrior);

  const profile: UserInstructionProfile = {
    ...cached,
    ...priorDet,
    ...incomingDet,
    ...(focusAreas ? { focusAreas } : {}),
    ...(sanitizedInstruction ? { sanitizedRawInstruction: sanitizedInstruction } : {}),
    scope,
  };

  return Object.freeze({
    rawCustomText: rawIncoming,
    sanitizedInstruction,
    isSystemPlaceholder: incomingIsPlaceholder,
    scope,
    profile: Object.freeze(profile),
    fileRolesByKey: Object.freeze({ ...(params.fileRoles || {}) }),
    forceUseUploadedScheme: Boolean(params.forceUseUploadedScheme),
    allowGenericSubjectMarking: Boolean(params.allowGenericSubjectMarking),
    bypassDuplicateQuestionGuard: Boolean(params.bypassDuplicateQuestionGuard),
    bypassPreCheckPause: Boolean(params.bypassPreCheckPause),
  });
}

/**
 * Produces a new immutable `MarkingPolicy` after Stage 1B LLM intent resolution refines
 * scope and/or structured instruction profile fields.
 */
export function refineMarkingPolicyWithIntent(
  policy: MarkingPolicy,
  intent: { scope?: MarkingScope | null; profile?: Partial<UserInstructionProfile> | null }
): MarkingPolicy {
  const nextScope = intent.scope || policy.scope || null;
  const incomingProfile = intent.profile || {};
  const fromLlmIntent = Boolean((incomingProfile as any)._fromLlmIntent);
  const focusAreas = fromLlmIntent
    ? (Array.isArray(incomingProfile.focusAreas) && incomingProfile.focusAreas.length > 0
        ? Array.from(new Set(incomingProfile.focusAreas.map((s) => String(s || '').trim()).filter(Boolean)))
        : undefined)
    : mergeFocusAreas(policy.profile.focusAreas, incomingProfile.focusAreas);

  const { focusAreas: _ignoredPrevFocus, ...policyProfileRest } = policy.profile;
  const mergedProfile: UserInstructionProfile = {
    ...incomingProfile,
    ...policyProfileRest,
    strictness: policy.profile.strictness || incomingProfile.strictness,
    responseLanguage: policy.profile.responseLanguage || incomingProfile.responseLanguage,
    detailLevel: policy.profile.detailLevel || incomingProfile.detailLevel,
    ignoreTeacherMarkings: policy.profile.ignoreTeacherMarkings || incomingProfile.ignoreTeacherMarkings,
    customRubricText: policy.profile.customRubricText || incomingProfile.customRubricText,
    ...(incomingProfile.gradingInstructions || policy.profile.gradingInstructions
      ? { gradingInstructions: incomingProfile.gradingInstructions || policy.profile.gradingInstructions }
      : {}),
    ...(incomingProfile.pastedReferenceMaterial || policy.profile.pastedReferenceMaterial
      ? { pastedReferenceMaterial: incomingProfile.pastedReferenceMaterial || policy.profile.pastedReferenceMaterial }
      : {}),
    ...(incomingProfile.requestedExamBoard || policy.profile.requestedExamBoard
      ? { requestedExamBoard: incomingProfile.requestedExamBoard || policy.profile.requestedExamBoard }
      : {}),
    ...(focusAreas ? { focusAreas } : {}),
    ...(policy.sanitizedInstruction ? { sanitizedRawInstruction: policy.sanitizedInstruction } : {}),
    scope: nextScope,
  };

  return Object.freeze({
    ...policy,
    scope: nextScope,
    profile: Object.freeze(mergedProfile),
  });
}

export type IncomingFileRole = 'student_work' | 'mark_scheme' | 'question_paper';

/**
 * Guards against unrefreshed pre-`c7892d21` cached clients auto-stamping EVERY attached file
 * (often defaulting skipped files to `'student_work'`).
 * When `fileRolesManual` is false on a multi-file upload (`fileCount >= 2`) and every index `'0'..String(fileCount - 1)`
 * is populated, strips all `'student_work'` entries (keeping explicit `'mark_scheme'` / `'question_paper'` hints)
 * so Pre-Flight & Helium mark-scheme detection is never suppressed.
 */
export function sanitizeIncomingFileRoles(params: {
  rawFileRoles: unknown;
  fileRolesManual: boolean;
  fileCount: number;
}): {
  fileRoles?: Record<string, IncomingFileRole>;
  strippedLegacyStudentDefaults: number;
} {
  if (!params.rawFileRoles) {
    return { fileRoles: undefined, strippedLegacyStudentDefaults: 0 };
  }
  let parsedRoles: unknown = params.rawFileRoles;
  if (typeof parsedRoles === 'string') {
    parsedRoles = JSON.parse(parsedRoles);
  }
  if (!parsedRoles || typeof parsedRoles !== 'object' || Array.isArray(parsedRoles)) {
    return { fileRoles: undefined, strippedLegacyStudentDefaults: 0 };
  }

  const normalized: Record<string, IncomingFileRole> = {};
  for (const [k, v] of Object.entries(parsedRoles as Record<string, unknown>)) {
    if (v === 'student_work' || v === 'mark_scheme' || v === 'question_paper') {
      normalized[String(k)] = v;
    }
  }
  if (Object.keys(normalized).length === 0) {
    return { fileRoles: undefined, strippedLegacyStudentDefaults: 0 };
  }

  let coversAllIndices = params.fileCount >= 2;
  if (coversAllIndices) {
    for (let i = 0; i < params.fileCount; i++) {
      if (!(String(i) in normalized)) {
        coversAllIndices = false;
        break;
      }
    }
  }

  if (!params.fileRolesManual && coversAllIndices) {
    const kept: Record<string, IncomingFileRole> = {};
    let stripped = 0;
    for (const [k, v] of Object.entries(normalized)) {
      if (v === 'student_work') {
        stripped++;
      } else {
        kept[k] = v;
      }
    }
    return {
      fileRoles: Object.keys(kept).length > 0 ? kept : undefined,
      strippedLegacyStudentDefaults: stripped,
    };
  }

  return { fileRoles: normalized, strippedLegacyStudentDefaults: 0 };
}
