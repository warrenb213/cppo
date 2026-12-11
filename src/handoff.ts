import * as fs from 'fs';

export interface TaskView {
  id: string;
  worker: string;
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  minutes: number;
  turns: number;
  lastAction?: string;
  files: number;
  applied: boolean;
  waitUntil?: number;
  waitReason?: string;
  managedBy?: number;
  deliveredAt?: number;
  waiterSeenAt?: number;
  waiterActive?: boolean;
}

export const TASK_ID = '[tpr][a-z0-9]{9,}';

/** Only tool results tell us what this session started and actually read. */
export function sessionTasks(transcript: string): { started: string[]; read: Set<string> } {
  const started = new Set<string>();
  const read = new Set<string>();
  for (const line of transcript.split('\n')) {
    try {
      const ev = JSON.parse(line);
      if (ev?.type !== 'user' || !Array.isArray(ev.message?.content)) continue;
      for (const block of ev.message.content) {
        if (block?.type !== 'tool_result') continue;
        const texts = typeof block.content === 'string' ? [block.content] : Array.isArray(block.content)
          ? block.content.filter((b: { type?: string; text?: unknown }) => b?.type === 'text' && typeof b.text === 'string').map((b: { text: string }) => b.text) : [];
        for (const value of texts) {
          // Claude Code saves oversized results to a file and keeps a preview after this header.
          const text = value.trimStart().replace(/^<persisted-output>[\s\S]*?\nPreview \(first [^)\n]*\):[ \t]*\n/, '').trimStart();
          const start = text.match(new RegExp(`^(?:Started|Queued) (?:task|plan|review) (${TASK_ID})\\b`));
          if (start) started.add(start[1]);
          const finished = text.match(new RegExp(`^(?:(?:Task|Plan|Review) (${TASK_ID}): (?:done|failed|cancelled)\\b|Applied (?:task|plan|review) (${TASK_ID})\\b|Cancelled (?:task |plan )?(${TASK_ID})\\b|(?:Task|Plan|Review) (${TASK_ID}) was already applied\\b)`));
          if (finished) read.add(finished[1] ?? finished[2] ?? finished[3] ?? finished[4]);
          if (/^(?:Applied the chain |Applied tasks |Nothing to apply: )/.test(text)) {
            for (const id of text.match(new RegExp(`\\b${TASK_ID}\\b`, 'g')) ?? []) read.add(id);
          }
        }
      }
    } catch {
      /* Partial or unrelated transcript lines don't prevent a stop. */
    }
  }
  return { started: [...started], read };
}

export function readTranscriptTail(file: string, maxBytes = 16 * 1024 * 1024): string {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - Math.max(0, Math.floor(maxBytes)));
    const buffer = Buffer.alloc(size - start);
    let bytes = 0;
    while (bytes < buffer.length) {
      const n = fs.readSync(fd, buffer, bytes, buffer.length - bytes, start + bytes);
      if (!n) break;
      bytes += n;
    }
    const text = buffer.subarray(0, bytes).toString('utf-8');
    return start ? text.slice(text.indexOf('\n') < 0 ? text.length : text.indexOf('\n') + 1) : text;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* best effort */ }
    }
  }
}

/** Reset waits within ten minutes follow the ordinary queued-task wait/Stop behavior. */
export function distantReset(t: Pick<TaskView, 'status' | 'waitUntil'>, now = Date.now()): boolean {
  return t.status === 'queued' && typeof t.waitUntil === 'number' && t.waitUntil > now + 10 * 60_000;
}

export function decideStop(o: { transcript: string; task: (id: string) => TaskView | undefined; blocksInARow: number; maxBlocks?: number; waiterPath?: string }): { block: boolean; reason?: string } {
  if (o.blocksInARow >= (o.maxBlocks ?? 60)) return { block: false };
  const session = sessionTasks(o.transcript);
  const tasks = session.started.map(o.task).filter((t): t is TaskView => Boolean(t))
    .filter((t) => !distantReset(t));
  const running = tasks.filter((t) => (t.status === 'running' || t.status === 'queued') &&
    !t.waiterActive && !(t.waiterSeenAt && Date.now() - t.waiterSeenAt < 300_000));
  if (running.length) {
    const describe = (t: TaskView) => `${t.id.startsWith('r') ? 'Review' : t.id.startsWith('p') ? 'Plan' : 'Agent task'} ${t.id}${t.id.startsWith('p') || t.id.startsWith('r') ? '' : ` on ${t.worker}`} is ${t.status === 'queued' ? 'queued' : 'still running'} (${t.minutes} min, ${t.turns} turns; last: ${t.lastAction ?? '—'}${t.managedBy ? `; managed by another extension host (pid ${t.managedBy})` : ''}).`;
    return {
      block: true,
      reason: running.slice(0, 5).map(describe).join('\n') + (running.length > 5 ? `\n…and ${running.length - 5} more.` : '') +
        `\nRun ${o.waiterPath ?? 'cppo-wait'} ${running.map((t) => t.id).join(' ')} in the background (Bash run_in_background) to be woken when they finish; you can keep working or end your turn. Or call ${running[0].id.startsWith('r') ? 'wait_review with review_id' : running[0].id.startsWith('p') ? 'wait_plan with plan_id' : 'wait_task with task_id'} "${running[0].id}" and keep waiting, then review the result and apply or report it.`,
    };
  }
  // A waiter still connected is about to deliver the result: don't race it.
  const unread = tasks.find((t) => t.status !== 'running' && t.status !== 'queued' && !t.deliveredAt && !t.waiterActive && !session.read.has(t.id));
  if (unread) return {
    block: true,
    reason: `${unread.id.startsWith('r') ? 'Review' : unread.id.startsWith('p') ? 'Plan' : 'Agent task'} ${unread.id}${unread.id.startsWith('p') || unread.id.startsWith('r') ? '' : ` on ${unread.worker}`} has finished but you haven't read its result. Call ${unread.id.startsWith('r') ? 'wait_review with review_id' : unread.id.startsWith('p') ? 'wait_plan with plan_id' : 'wait_task with task_id'} "${unread.id}" to get its ${unread.id.startsWith('r') ? 'findings and report them to the user.' : 'report and diff, review it, then apply it with apply_task_changes or tell the user why not.'}`,
  };
  return { block: false };
}
