import type { Effort } from './roles';

export interface PlanStep {
  key: string; task: string; role?: string; worker?: string; after?: string[]; context?: string;
  effort?: Effort; team?: boolean; minutes?: number; max_turns?: number; checks?: boolean;
  taskId?: string; error?: string;
}

/** Validate the complete graph before a snapshot or worker is created. */
export function planSteps(value: unknown): PlanStep[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 12) throw new Error('A plan needs 1–12 steps.');
  const keys = new Set<string>();
  const steps: PlanStep[] = value.map((s) => {
    if (!s || typeof s !== 'object' || typeof s.key !== 'string' || !/^[a-z0-9-]{1,24}$/.test(s.key)) throw new Error('Step keys must be 1–24 lowercase letters, digits or hyphens.');
    if (keys.has(s.key)) throw new Error(`Duplicate step key: ${s.key}.`);
    keys.add(s.key);
    if (typeof s.task !== 'string' || !s.task.trim()) throw new Error(`Step ${s.key} needs a task.`);
    if (!(typeof s.role === 'string' && s.role.trim()) && !(typeof s.worker === 'string' && s.worker.trim())) throw new Error(`Step ${s.key} needs a role or worker.`);
    if (s.after !== undefined && (!Array.isArray(s.after) || s.after.length > 6 || s.after.some((k: unknown) => typeof k !== 'string') || new Set(s.after).size !== s.after.length)) throw new Error(`Step ${s.key}: after needs up to 6 different step keys.`);
    return { key: s.key, task: s.task.trim(), role: typeof s.role === 'string' ? s.role : undefined,
      worker: typeof s.worker === 'string' ? s.worker : undefined, after: s.after,
      context: typeof s.context === 'string' ? s.context : undefined, effort: s.effort,
      team: s.team === true, minutes: s.minutes, max_turns: s.max_turns, checks: s.checks !== false };
  });
  const visiting = new Set<string>();
  const done = new Set<string>();
  const visit = (step: PlanStep) => {
    if (visiting.has(step.key)) throw new Error(`Plan cycle at ${step.key}.`);
    if (done.has(step.key)) return;
    visiting.add(step.key);
    for (const key of step.after ?? []) {
      const pred = steps.find((s) => s.key === key);
      if (!pred) throw new Error(`Step ${step.key}: unknown after key ${key}.`);
      visit(pred);
    }
    visiting.delete(step.key);
    done.add(step.key);
  };
  steps.forEach(visit);
  return steps;
}
