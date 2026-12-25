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

  const incomingScope = effectiveIncoming ? parseMarkingScope(effectiveIncoming) : null;
  const priorScope = effectivePrior ? parseMarkingScope(effectivePrior) : null;
  const scope: MarkingScope | null = incomingScope || priorScope || cached.scope || null;

  const focusAreas = mergeFocusAreas(cached.focusAreas, priorDet.focusAreas, incomingDet.focusAreas);

  const sanitizedInstruction = effectiveIncoming
    ? (effectivePrior && effectivePrior !== effectiveIncoming
        ? `${effectiveIncoming}\n(Earlier session instruction: ${effectivePrior})`
        : effectiveIncoming)
    : effectivePrior;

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
  const focusAreas = mergeFocusAreas(policy.profile.focusAreas, incomingProfile.focusAreas);

  const mergedProfile: UserInstructionProfile = {
    ...incomingProfile,
    ...policy.profile,
    strictness: policy.profile.strictness || incomingProfile.strictness,
    responseLanguage: policy.profile.responseLanguage || incomingProfile.responseLanguage,
    detailLevel: policy.profile.detailLevel || incomingProfile.detailLevel,
    ignoreTeacherMarkings: policy.profile.ignoreTeacherMarkings || incomingProfile.ignoreTeacherMarkings,
    customRubricText: policy.profile.customRubricText || incomingProfile.customRubricText,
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
