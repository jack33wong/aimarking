/**
 * EvalEnvironment - Centralized isolation & hard budget guardrails for live LLM evaluations.
 *
 * Ensures that localhost evaluation runs sharing a Firestore project with production:
 * 1. Never overwrite production `markingSchemes` or `fullExamPapers` catalog collections.
 * 2. Read/write parse & classification caches under an isolated `CACHE_NAMESPACE` (e.g. `eval_*`).
 * 3. Can force true cold-start runs via `EVAL_COLD_CACHE=true`.
 * 4. Hard-stop before exceeding `EVAL_BUDGET_USD` (e.g. `$2.00`).
 */

export class EvalBudgetExceededError extends Error {
  public readonly isEvalBudgetExceeded = true;
  public readonly spentUsd: number;
  public readonly budgetUsd: number;

  constructor(spentUsd: number, budgetUsd: number, estimatedNextCallUsd: number = 0) {
    super(
      `EVAL_BUDGET_EXCEEDED: Live LLM spend ($${spentUsd.toFixed(4)}` +
        (estimatedNextCallUsd > 0 ? ` + est $${estimatedNextCallUsd.toFixed(4)}` : '') +
        `) reached hard cap of $${budgetUsd.toFixed(2)} (EVAL_BUDGET_USD). Aborting safely.`
    );
    this.name = 'EvalBudgetExceededError';
    this.spentUsd = spentUsd;
    this.budgetUsd = budgetUsd;
  }
}

let cumulativeEvalSpendUsd = 0;
let cumulativeEvalCalls = 0;

export function getCacheNamespace(): string {
  const raw = String(process.env.CACHE_NAMESPACE || '').trim();
  if (!raw) return '';
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_');
}

export function resolveCacheCollection(baseCollection: string): string {
  const ns = getCacheNamespace();
  return ns ? `${ns}_${baseCollection}` : baseCollection;
}

export function namespaceMemoryKey(key: string): string {
  const ns = getCacheNamespace();
  return ns ? `${ns}:${key}` : key;
}

export function isEvalColdCache(): boolean {
  return process.env.EVAL_COLD_CACHE === 'true';
}

export function isEvalReadOnlyCatalog(): boolean {
  return Boolean(getCacheNamespace()) || process.env.EVAL_READONLY_CATALOG === 'true';
}

export function getEvalBudgetLimitUsd(): number | null {
  const raw = process.env.EVAL_BUDGET_USD;
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function assertWithinEvalBudget(estimatedNextCallUsd: number = 0): void {
  const limit = getEvalBudgetLimitUsd();
  if (limit === null) return;
  const safeEst = Math.max(0, Number(estimatedNextCallUsd) || 0);
  if (cumulativeEvalSpendUsd >= limit || cumulativeEvalSpendUsd + safeEst > limit) {
    throw new EvalBudgetExceededError(cumulativeEvalSpendUsd, limit, safeEst);
  }
}

export function recordEvalSpend(costUsd: number, phase?: string, modelName?: string): void {
  const safeCost = Math.max(0, Number(costUsd) || 0);
  cumulativeEvalSpendUsd += safeCost;
  cumulativeEvalCalls += 1;
  const limit = getEvalBudgetLimitUsd();
  if (limit !== null) {
    console.log(
      `💰 [EVAL-BUDGET] Call #${cumulativeEvalCalls} (${phase || 'other'}${modelName ? ` / ${modelName}` : ''}): +$${safeCost.toFixed(6)} | Total=$${cumulativeEvalSpendUsd.toFixed(6)} / $${limit.toFixed(2)}`
    );
  }
}

export function getEvalSpendUsd(): number {
  return cumulativeEvalSpendUsd;
}

export function getEvalCallCount(): number {
  return cumulativeEvalCalls;
}

export function resetEvalSpend(): void {
  cumulativeEvalSpendUsd = 0;
  cumulativeEvalCalls = 0;
}
