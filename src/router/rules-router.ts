import type { RouterContext, RouteAttempt, RouteDecision } from './types.js';
import { resolveModel } from '../models/registry.js';

export class RulesRouter {
  route(ctx: RouterContext): RouteDecision | null {
    const rules = ctx.config.routing?.rules;
    if (!rules || rules.length === 0) return null;

    for (const rule of rules) {
      if (rule.when === '*' || this.matches(rule.when, ctx)) {
        const candidates = [rule.use, ...(rule.fallbacks ?? [])];
        const attempts: RouteAttempt[] = [];
        const seen = new Set<string>();

        for (const candidate of candidates) {
          const resolved = resolveModel(candidate, ctx.config);
          const providerName = resolved.providerName || candidate.split('/')[0] || '';
          if (!ctx.providers.has(providerName)) continue;
          if (ctx.openCircuits?.includes(providerName)) continue;
          const key = `${providerName}\u0000${resolved.model}`;
          if (seen.has(key)) continue;
          seen.add(key);
          attempts.push({ providerName, model: resolved.model });
        }

        const [primary, ...fallbacks] = attempts;
        if (primary) {
          return {
            providerName: primary.providerName,
            model: primary.model,
            reason: `matched routing rule -> ${rule.use}${rule.use === primary.model ? '' : ` resolved to ${primary.model}`}`,
            fallbacks,
            ...(rule.maxEstimatedCost !== undefined ? { maxEstimatedCost: rule.maxEstimatedCost } : {}),
          };
        }
      }
    }

    return null;
  }

  private matches(conditions: Record<string, unknown>, ctx: RouterContext): boolean {
    for (const [key, expected] of Object.entries(conditions)) {
      const actual = this.readConditionValue(key, ctx);

      if (typeof expected === 'object' && expected !== null && !Array.isArray(expected)) {
        if (!this.matchesOperator(actual, expected as Record<string, unknown>)) return false;
        continue;
      }

      if (actual !== expected) return false;
    }

    return true;
  }

  private readConditionValue(key: string, ctx: RouterContext): unknown {
    if (key === 'model') return ctx.request.model;
    if (key === 'userId') return ctx.request.userId;
    if (key === 'hasTools') return Boolean(ctx.request.tools?.length);
    if (key === 'messageCount') return ctx.request.messages.length;
    if (key === 'containsPII') return Boolean(ctx.request.metadata?.containsPII);
    if (key === 'taskType') return ctx.request.metadata?.taskType;
    return ctx.request.metadata?.[key];
  }

  private matchesOperator(actual: unknown, operators: Record<string, unknown>): boolean {
    for (const [op, expected] of Object.entries(operators)) {
      if (op === 'gt' && !(Number(actual) > Number(expected))) return false;
      if (op === 'gte' && !(Number(actual) >= Number(expected))) return false;
      if (op === 'lt' && !(Number(actual) < Number(expected))) return false;
      if (op === 'lte' && !(Number(actual) <= Number(expected))) return false;
      if (op === 'eq' && actual !== expected) return false;
      if (op === 'in' && Array.isArray(expected) && !expected.includes(actual)) return false;
    }

    return true;
  }
}
