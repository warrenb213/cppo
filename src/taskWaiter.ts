import type { AgentTasks } from './agentTasks';
import { setMaxListeners } from 'events';
import { distantReset } from './handoff';

export function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\"'\"'") + "'";
}

export function waiterWrapper(execPath: string, script: string, endpoint: string): string {
  return `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${shellQuote(execPath)} ${shellQuote(script)} --endpoint ${shellQuote(endpoint)} "$@"\n`;
}

export class WaitRequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

type WaitTasks = Pick<AgentTasks, 'view' | 'beginWaiter' | 'wait' | 'waitPlan'>;

/** Use the MCP waits, but release the other waits as soon as any:true is satisfied. */
export async function waitForTasks(agents: WaitTasks, body: unknown, signal: AbortSignal) {
  const args = body as { ids?: unknown; any?: unknown } | null;
  if (!args || !Array.isArray(args.ids) || !args.ids.length || args.ids.some((id) => typeof id !== 'string' || !id) ||
      (args.any !== undefined && typeof args.any !== 'boolean')) throw new WaitRequestError(400, 'Pass ids as a nonempty list of task, plan or review ids, and optional any as a boolean.');
  const ids = [...new Set(args.ids as string[])];
  for (const id of ids) if (!agents.view(id)) throw new WaitRequestError(404, `Unknown task, plan or review ${id}.`);
  const close = agents.beginWaiter(ids);
  const controller = new AbortController();
  setMaxListeners(0, controller.signal);
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  try {
    const waits = ids.map(async (id) => {
      // Polls and disconnected clients do not deliver results to the lead.
      const result = await (id.startsWith('p') ? agents.waitPlan(id, 240, controller.signal, false) : agents.wait(id, 240, controller.signal, false));
      const view = agents.view(id);
      const done = !!view && (distantReset(view) || (view.status !== 'running' && view.status !== 'queued'));
      return { id, done, text: result.text };
    });
    if (args.any) await Promise.race(waits);
    else await Promise.all(waits);
    controller.abort();
    const results = await Promise.all(waits);
    return { done: args.any ? results.some((r) => r.done) : results.every((r) => r.done), results };
  } finally {
    controller.abort();
    signal.removeEventListener('abort', abort);
    close();
  }
}
