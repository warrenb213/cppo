import { clip } from './transcripts';

export type ReviewMode = 'off' | 'on' | 'hold' | 'fix';
export interface TaskReview {
  mode: Exclude<ReviewMode, 'off'>;
  reviewer?: string;
  provider?: string;
  sameProvider?: boolean;
  verdict?: 'clean' | 'issues' | 'unclear';
  text?: string;
  error?: string;
  notes?: string[];
  ms: number;
  at: number;
}
export interface ReviewRound extends TaskReview {
  round: number;
  high: number;
  medium: number;
  low: number;
  fix?: boolean;
  answer?: string;
}
export interface PreviousReviewRound {
  round: number;
  reviewer?: string;
  findings: string;
  answer: string;
}

export const REVIEW_FIX_INSTRUCTION = "A reviewer from another provider found these issues in your change. For each high or medium finding, either fix it or, if it is wrong, dispute it with a one-line reason — don't change code just to satisfy a wrong finding. Low findings are optional. Keep the intended change. End your report with a section `## Findings` listing each finding by number: `fixed`, `disputed — <reason>`, or `not addressed — <reason>`.";

export function findingCounts(text = ''): { high: number; medium: number; low: number } {
  const counts = { high: 0, medium: 0, low: 0 };
  for (const line of text.split(/\r?\n/)) {
    const severity = line.replace(/[*`_]/g, '').match(/^\s*\d+\.\s*\[(high|medium|low)\]/i)?.[1].toLowerCase() as keyof typeof counts | undefined;
    if (severity) counts[severity]++;
  }
  return counts;
}

export function needsReviewFix(review: TaskReview | undefined, rounds: number, limit: number, cancelling = false): boolean {
  if (!review || review.mode !== 'fix' || review.error || review.verdict !== 'issues' || cancelling || rounds >= limit) return false;
  const counts = findingCounts(review.text);
  return counts.high + counts.medium > 0;
}

export function reviewFixPrompt(task: string, findings: string): string {
  return `${task}\n\nReviewer's findings:\n${clip(findings, 8 * 1024)}\n\n${REVIEW_FIX_INSTRUCTION}`;
}

export function findingsAnswer(report = ''): string {
  const section = report.match(/^##[ \t]+Findings[ \t]*\r?\n([\s\S]*)/im)?.[1];
  return clip(section === undefined ? report : `## Findings\n${section.split(/^#{1,2}[ \t]+/m, 1)[0].trim()}`, 8 * 1024);
}

export function previousReviews(rounds: ReviewRound[] = []): PreviousReviewRound[] {
  return rounds.filter((r) => r.fix).map((r) => ({ round: r.round, reviewer: r.reviewer,
    findings: clip(r.text ?? '', 8 * 1024), answer: r.answer ?? '(no worker answer)' }));
}

export function reviewHistory(rounds: ReviewRound[] = []): string {
  if (!rounds.length) return '';
  return 'Review rounds: ' + rounds.map((r) => {
    const outcome = r.error ? 'could not review' : r.verdict === 'clean' ? 'clean' : r.verdict === 'issues'
      ? `found ${r.high + r.medium + r.low} (${r.high} high, ${r.medium} medium, ${r.low} low)` : 'unclear';
    return `${r.round}) ${r.reviewer ?? 'reviewer'} ${outcome}${r.fix ? ' → fix round' : ''}`;
  }).join('; ') + '.';
}
