import * as vscode from 'vscode';
import * as crypto from 'crypto';
import type { DelegateServer, Worker } from './delegate';
import type { ModelOffer, ProviderManager } from './providers';
import { candidates, CATALOG, clampEffort, defaultPolicy, EFFORTS, effectivePolicy, RolePolicy, roleDef, ROLES_FORMAT, successor, workerEfforts } from './roles';
import { log } from './log';
import { roleStatsLine, formatRate } from './workerStats';

/**
 * The orchestration panel: what's configured (accounts, providers, workers,
 * plan usage) and the roles — each one's fallback chain, effort and on/off —
 * with who would serve each right now. Edits preview live and save per account
 * and host (providers.saveRolePolicy); the workers server reads them on every
 * call (delegate.ts → roles.ts).
 */

interface Deps {
  providers: ProviderManager;
  workers: DelegateServer;
  account: () => { email?: string; login: string };
}

type FromPage =
  | { type: 'ready' }
  | { type: 'preview'; policy: RolePolicy }
  | { type: 'save'; policy: RolePolicy }
  | { type: 'reset' }
  | { type: 'refresh' }
  | { type: 'command'; id: string };

export class OrchestrationPanel {
  private static current: OrchestrationPanel | undefined;

  static show(deps: Deps): void {
    if (OrchestrationPanel.current) {
      OrchestrationPanel.current.panel.reveal();
      void OrchestrationPanel.current.post();
      return;
    }
    const panel = vscode.window.createWebviewPanel('cppo.orchestration', 'Orchestration — CPPO', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [],
    });
    OrchestrationPanel.current = new OrchestrationPanel(panel, deps);
  }

  private readonly disposables: vscode.Disposable[] = [];
  private factsRead = false;

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly deps: Deps
  ) {
    const nonce = crypto.randomBytes(16).toString('base64');
    panel.webview.html = html(nonce, panel.webview.cspSource);
    this.disposables.push(
      panel.webview.onDidReceiveMessage((m: FromPage) => void this.onMessage(m)),
      deps.providers.onDidChange.event(() => void this.post()),
      deps.workers.onDidConsult.event((c) => { if (c.ms !== undefined) void this.post(); }),
      panel.onDidDispose(() => this.dispose())
    );
  }

  private async onMessage(m: FromPage): Promise<void> {
    try {
      if (m.type === 'ready' || m.type === 'refresh') await this.post(m.type === 'refresh');
      else if (m.type === 'preview') await this.post(false, sanitize(m.policy));
      else if (m.type === 'save') {
        const policy = sanitize(m.policy);
        // Models the roles use that aren't enabled yet (as workers, or for agent tasks): one confirmation.
        const ids: string[] = [];
        const agentIds: string[] = [];
        for (const r of policy.roles) {
          if (r.off) continue;
          const kind = roleDef(r.id)?.kind ?? 'answer';
          for (const e of r.chain) {
            ids.push(e.worker);
            if (kind !== 'answer') agentIds.push(e.worker);
          }
        }
        if (!(await this.deps.providers.enableOffers(ids, agentIds))) {
          void this.panel.webview.postMessage({ type: 'notSaved' });
          return;
        }
        await this.deps.providers.saveRolePolicy(policy);
        log('orchestration: roles saved');
        vscode.window.setStatusBarMessage('$(check) Roles saved — new calls use them', 4000);
        await this.post();
      } else if (m.type === 'reset') {
        await this.deps.providers.saveRolePolicy(undefined);
        await this.post();
      } else if (m.type === 'command') {
        const allowed = ['cppo.addProvider', 'cppo.editProvider', 'cppo.showUsage', 'cppo.showWorkerTranscripts'];
        if (allowed.includes(m.id)) await vscode.commands.executeCommand(m.id);
      }
    } catch (err) {
      vscode.window.showErrorMessage(`Orchestration: ${(err as Error).message}`);
    }
  }

  /** Sends the page its state; with `draft`, the preview shows that policy instead of the saved one. */
  private async post(refreshUsage = false, draft?: RolePolicy): Promise<void> {
    if (!this.factsRead) {
      this.factsRead = true;
      await this.deps.providers.ensureGoogleFacts().catch((err) => log(`orchestration: Google AI facts — ${(err as Error).message}`));
      await this.deps.providers.ensureCodexFacts().catch((err) => log(`orchestration: Codex facts — ${(err as Error).message}`));
    }
    const enabled = this.deps.providers.workers();
    const offers = this.deps.providers.offers();
    // Every model as the worker it would be once enabled: what roles may use, and what the preview shows.
    const all = offers.map(asWorker);
    const book = this.deps.workers.usage;
    if (refreshUsage || !draft) await this.deps.workers.refreshUsage(refreshUsage);
    const unavailable = await this.deps.workers.unavailable(all);
    const saved = this.deps.providers.rolePolicy();
    const base = defaultPolicy(enabled);
    const editor = effectivePolicy(saved, all);
    // Uncustomised roles use the enabled template. Retain gone custom entries in
    // the editor so they can be removed or replaced; calls still use effectivePolicy.
    const policy = draft ?? {
      ...editor,
      roles: CATALOG.map((def) => {
        const mine = saved?.roles.find((r) => r.id === def.id);
        return mine ? { ...editor.roles.find((r) => r.id === def.id)!, chain: mine.chain } : base.roles.find((r) => r.id === def.id)!;
      }),
    };
    // "Now served by" is what calls get: the saved roles over the ENABLED workers (a draft
    // over every model, since saving enables what it uses).
    const live = draft ?? (saved ? effectivePolicy(saved, enabled) : policy);
    const pool = draft ? all : enabled;
    const served: Record<string, { order: string[]; levels: string[]; skipped: string[]; fallback?: boolean }> = {};
    for (const def of CATALOG) {
      const r = candidates(live, def.id, pool, (p) => book.get(p), (w) => unavailable.get(w.id));
      served[def.id] = {
        order: r?.order.map((c) => c.worker.id) ?? [],
        levels: r?.order.map((c) => (c.worker.kind === 'codex' || c.worker.kind === 'google' ? clampEffort(c.effort, c.worker.efforts) : c.effort) ?? 'no level') ?? [],
        skipped: r?.skipped.map((s) => `${s.worker}: ${s.reason}`) ?? [],
        ...(live.roles.find((x) => x.id === def.id)?.fallback && { fallback: true }),
      };
    }
    const cards = this.deps.workers.scorecards();
    const stats: Record<string, Record<string, string>> = {};
    const workerIds = [...new Set([...all.map((w) => w.id), ...cards.map((c) => c.worker), ...policy.roles.flatMap((r) => r.chain.map((e) => e.worker))])];
    for (const def of CATALOG) stats[def.id] = Object.fromEntries(workerIds.map((id) => [id, roleStatsLine(cards, id, def.id)]));
    const scorecardRows = workerIds.map((worker) => {
      const c = cards.find((s) => s.worker === worker && !s.role);
      const r = (key: 'done' | 'applied' | 'checksFirst' | 'reviewClean' | 'reviewAfterFixes') => c ? formatRate(c[key]) : '—';
      return [worker, c?.tasks ?? 0, r('done'), r('applied'), r('checksFirst'), r('reviewClean'), r('reviewAfterFixes'),
        c?.medianMinutes === undefined ? '—' : String(Math.round(c.medianMinutes)), c?.consults.count ?? 0];
    });
    const offerIds = new Set(offers.map((o) => o.id));
    const successors: Record<string, string> = {};
    for (const role of policy.roles) for (const entry of role.chain) {
      if (offerIds.has(entry.worker)) continue;
      const next = successor(entry.worker, offers);
      if (next) successors[entry.worker] = next;
    }
    const providers = [...new Set(offers.map((o) => o.providerName))].map((name) => ({
      name, usage: book.get(name),
      plan: offers.some((o) => o.providerName === name && o.kind === 'google') ? 'Google AI plan' : undefined,
      client: this.deps.providers.clientVersion(offers.find((o) => o.providerName === name)!.providerId),
    }));
    void this.panel.webview.postMessage({
      type: 'state',
      account: this.deps.account(),
      providers,
      offers: offers.map((o) => ({ ...o, levels: workerEfforts(o), unavailable: unavailable.get(o.id) })),
      catalog: CATALOG.map(({ id, category, label, kind, purpose, effort }) => ({ id, category, label, kind, purpose, effort })),
      efforts: EFFORTS,
      policy,
      base,
      customRoles: saved?.roles.map((r) => r.id) ?? [],
      successors,
      // "Suggest": the template over every model the providers offer — saving enables what it uses.
      template: defaultPolicy(all),
      custom: Boolean(saved),
      draft: Boolean(draft),
      served, stats, scorecardRows,
    });
  }

  dispose(): void {
    OrchestrationPanel.current = undefined;
    for (const d of this.disposables) d.dispose();
    this.panel.dispose();
  }
}

/** A model as the worker it is, or would be once enabled (all its capabilities on). */
function asWorker(o: ModelOffer): Worker {
  return {
    id: o.id, providerId: o.providerId, providerName: o.providerName, model: o.model, baseUrl: '', auth: 'bearer', note: o.note,
    agent: o.can.agent, plan: o.plan, images: o.can.image, can: { vision: o.can.vision }, visionSource: o.visionSource, noShell: o.noShell, usageScope: o.usageScope, effort: o.effort, efforts: o.efforts,
    ...(o.kind && { kind: o.kind }), ...(o.preset && { preset: o.preset }),
  };
}

/** Only what a policy may hold: known roles, string worker ids, known efforts, thresholds 1–100. */
function sanitize(p: RolePolicy): RolePolicy {
  const ids = new Set(CATALOG.map((r) => r.id));
  const pct = (v: unknown, d: number) => (typeof v === 'number' && v >= 1 && v <= 100 ? Math.round(v) : d);
  return {
    v: ROLES_FORMAT,
    skip5hPct: pct(p?.skip5hPct, 95),
    skipWeeklyPct: pct(p?.skipWeeklyPct, 90),
    spreadLoad: p?.spreadLoad === true,
    roles: (Array.isArray(p?.roles) ? p.roles : [])
      .filter((r) => r && ids.has(r.id))
      .map((r) => ({
        id: r.id,
        ...(r.off && { off: true }),
        chain: (Array.isArray(r.chain) ? r.chain : [])
          .filter((e) => e && typeof e.worker === 'string')
          .slice(0, 8)
          .map((e) => ({ worker: e.worker, ...((e.effort === 'worker' || EFFORTS.includes(e.effort as never)) && { effort: e.effort }) })),
      })),
  };
}

function html(nonce: string, csp: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${csp} 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Orchestration</title>
<style nonce="${nonce}">
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 0 20px 40px; max-width: 1100px; }
  h1 { font-size: 1.4em; font-weight: 600; margin: 18px 0 4px; }
  h2 { font-size: 1.1em; font-weight: 600; margin: 26px 0 8px; border-bottom: 1px solid var(--vscode-panel-border); padding-bottom: 4px; }
  .muted { color: var(--vscode-descriptionForeground); }
  .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 10px; }
  .card { border: 1px solid var(--vscode-panel-border); border-radius: 4px; padding: 10px 12px; background: var(--vscode-sideBar-background, transparent); }
  .role { margin-bottom: 12px; }
  .role.off { opacity: 0.55; }
  .badge { font-size: 0.8em; padding: 1px 6px; border-radius: 8px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
  .bar { height: 6px; background: var(--vscode-progressBar-background); border-radius: 3px; }
  .track { height: 6px; background: var(--vscode-input-background); border-radius: 3px; width: 140px; overflow: hidden; }
  .warn { color: var(--vscode-editorWarning-foreground); }
  .err { color: var(--vscode-errorForeground); }
  table { border-collapse: collapse; width: 100%; }
  td { padding: 3px 4px; vertical-align: middle; }
  select, input { background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); padding: 2px 4px; font: inherit; }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 4px 10px; cursor: pointer; font: inherit; border-radius: 2px; }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  button.small { font-size: 0.85em; padding: 2px 6px; }
  button.icon { background: transparent; color: var(--vscode-foreground); padding: 2px 6px; }
  button:disabled { opacity: 0.4; cursor: default; }
  .served { margin-top: 6px; font-size: 0.92em; }
  .sticky { position: sticky; top: 0; background: var(--vscode-editor-background); padding: 10px 0; z-index: 1; border-bottom: 1px solid var(--vscode-panel-border); }
  a { color: var(--vscode-textLink-foreground); cursor: pointer; }
</style></head>
<body>
<h1>Orchestration</h1>
<div class="muted">Which models serve which kind of work, at what effort, and what takes over when one runs out. The lead asks by role; the extension picks.</div>
<div class="sticky row" id="actions"></div>
<h2>What's configured</h2>
<div id="inventory"></div>
<h2>Thresholds</h2>
<div id="thresholds"></div>
<div id="roles"></div>
<h2>Scorecards</h2>
<div class="muted">Last 30 days · task parts and consultations on this host. Samples below 5 show counts instead of percentages. Stats never change your chains.</div>
<div id="scorecards"></div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
let S = null, P = null, dirty = false, timer = null;
let custom = new Set();
const $ = (tag, attrs = {}, ...kids) => { const e = document.createElement(tag); for (const [k, v] of Object.entries(attrs)) { if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (v !== undefined && v !== false) e.setAttribute(k, v === true ? '' : v); } for (const c of kids.flat()) if (c != null) e.append(c.nodeType ? c : document.createTextNode(String(c))); return e; };
const clone = (x) => JSON.parse(JSON.stringify(x));
function changed(roleId) { if (roleId) custom.add(roleId); dirty = true; renderActions(); clearTimeout(timer); timer = setTimeout(() => vscode.postMessage({ type: 'preview', policy: P }), 250); renderRoles(); }
function until(ms) { const m = Math.max(0, Math.round((ms - Date.now()) / 60000)); return m < 90 ? m + ' min' : m < 2880 ? Math.round(m / 60) + ' h' : Math.round(m / 1440) + ' d'; }
function renderActions() {
  const a = document.getElementById('actions'); a.replaceChildren(
    $('button', { onclick: () => { clearTimeout(timer); vscode.postMessage({ type: 'save', policy: { ...P, roles: P.roles.filter((r) => custom.has(r.id)) } }); dirty = false; }, disabled: !dirty }, dirty ? 'Save roles' : 'Saved'),
    $('button', { class: 'secondary', title: 'Chains built from every model your providers offer, by what each can do — subscriptions first', onclick: () => { P = clone(S.template); custom = new Set(P.roles.filter((r) => JSON.stringify(r.chain) !== JSON.stringify(S.base.roles.find((b) => b.id === r.id).chain)).map((r) => r.id)); changed(); } }, 'Suggest from all models'),
    S && S.custom ? $('button', { class: 'secondary', onclick: () => { clearTimeout(timer); dirty = false; vscode.postMessage({ type: 'reset' }); } }, 'Forget my roles') : null,
    $('button', { class: 'secondary', onclick: () => vscode.postMessage({ type: 'refresh' }) }, 'Refresh usage'),
    $('span', { class: 'muted' }, S ? (S.custom ? 'Your roles' : 'Template — from the models enabled as workers, subscriptions first') + (dirty ? ' · unsaved changes (preview below is live; saving enables any model they need)' : '') : ''));
}
function renderInventory() {
  const inv = document.getElementById('inventory');
  const acct = $('div', { class: 'card' }, $('b', {}, S.account.email || 'No signed-in account'), $('div', { class: 'muted' }, 'This window leads on: ' + S.account.login));
  const caps = (o) => [
    ...[['answer', 'answers'], ['agent', 'agent tasks'], ['image', 'images']].filter(([k]) => o.can[k]).map(([, t]) => $('span', { class: 'badge' }, t)),
    o.can.vision ? $('span', { class: 'badge', title: 'Image support: ' + o.visionSource }, 'sees images · ' + o.visionSource)
      : o.visionSource === 'unchecked' ? $('span', { class: 'muted' }, 'images not checked yet') : null,
  ];
  const status = (o) => !o.enabled ? $('span', { class: 'muted' }, 'not enabled') : $('span', {}, o.agentEnabled ? 'worker + agent tasks' : 'worker');
  // The worker's own thinking level: direct calls and entries set to 'worker'.
  const level = (o) => o.effort ? $('span', { class: 'badge', title: "Its own thinking level — used when the lead names it, and by role entries set to “worker's level”. Change it under Edit or Remove a Provider → Workers" }, 'effort ' + o.effort) : null;
  const provs = S.providers.map((p) => $('div', { class: 'card' },
    $('div', { class: 'row' }, $('b', {}, p.name), (p.usage && p.usage.plan) || p.plan ? $('span', { class: 'badge' }, (p.usage && p.usage.plan) || p.plan) : null),
    p.client ? $('div', { class: 'muted' }, p.client) : null,
    $('table', {}, ...S.offers.filter((o) => o.providerName === p.name).map((o) => $('tr', { class: o.unavailable ? 'err' : '' }, $('td', {}, $('b', {}, o.model)), $('td', {}, ...caps(o)), $('td', {}, status(o), ' ', level(o), o.unavailable ? ' — ' + o.unavailable : '', ...o.limits.map((l) => $('div', { class: 'muted' }, l)))))),
    p.usage ? $('div', {}, ...p.usage.windows.map((x) => $('div', { class: 'row' }, $('span', { class: 'muted' }, x.label), $('div', { class: 'track' }, $('div', { class: 'bar', style: 'width:' + Math.min(100, x.usedPct) + '%' })), $('span', { class: x.usedPct >= 90 ? 'warn' : '' }, Math.round(x.usedPct) + '%'), x.resetsAt ? $('span', { class: 'muted' }, 'resets in ' + until(x.resetsAt)) : null)), $('div', { class: 'muted' }, p.usage.source)) : $('div', { class: 'muted' }, p.name === 'Anthropic login' ? "No usage report from Claude Code yet — it caches one as you use it (/usage)." : 'No plan usage reported.')));
  inv.replaceChildren($('div', { class: 'grid' }, acct, ...provs),
    S.offers.length ? null : $('p', {}, 'No providers yet. ', $('a', { onclick: () => vscode.postMessage({ type: 'command', id: 'cppo.editProvider' }) }, 'Enable workers'), ' on a provider, or ', $('a', { onclick: () => vscode.postMessage({ type: 'command', id: 'cppo.addProvider' }) }, 'add one'), '.'));
}
function renderThresholds() {
  const t = document.getElementById('thresholds');
  const num = (key, label) => $('label', { class: 'row' }, label, $('input', { type: 'number', min: 1, max: 100, value: P[key], style: 'width:60px', onchange: (e) => { P[key] = Math.min(100, Math.max(1, Number(e.target.value) || 100)); changed(); } }), '%');
  t.replaceChildren($('div', { class: 'row' }, 'Pass over an entry whose plan has used more than', num('skip5hPct', 'of a 5-hour window:'), num('skipWeeklyPct', 'or of a weekly window:')), $('div', { class: 'muted' }, 'Passed-over entries go to the back of the chain; when every entry is past its threshold, the least-used still serves. 100 = never pass over. Agent tasks wait for a known reset only when every candidate is blocked by exhausted quota or handoffAtPct.'), $('label', { class: 'row' }, $('input', { type: 'checkbox', checked: P.spreadLoad, onchange: (e) => { P.spreadLoad = e.target.checked; changed(); } }), 'Spread load — prefer the least-full plan below the thresholds (chain order breaks ties)'));
}
function renderRoles() {
  const root = document.getElementById('roles'); const out = [];
  let cat = '';
  for (const def of S.catalog) {
    if (def.category !== cat) { cat = def.category; out.push($('h2', {}, cat)); }
    const role = P.roles.find((r) => r.id === def.id) || (P.roles.push({ id: def.id, chain: [] }), P.roles[P.roles.length - 1]);
    const eligible = S.offers.filter((o) => o.can[def.kind === 'image' ? 'image' : def.kind] && (def.id !== 'visual-review' || o.can.vision));
    const pending = (o) => !o.enabled || (def.kind !== 'answer' && !o.agentEnabled);
    const label = (o, adding = false) => o.id + (o.plan ? '' : ' (per token)') + (pending(o) ? (adding ? ' — enabled on save' : ' — not enabled: calls skip it until you Save (Save enables it)') : '');
    const rows = role.chain.map((e, i) => {
      const o = S.offers.find((x) => x.id === e.worker);
      const levels = o ? o.levels : [];
      const explicit = e.effort && e.effort !== 'worker';
      let runs = e.effort === 'worker' ? (o && o.effort) : (e.effort || def.effort);
      if (runs && levels.length) {
        let clamped;
        for (let n = S.efforts.indexOf(runs); n >= 0; n--) if (levels.includes(S.efforts[n])) { clamped = S.efforts[n]; break; }
        runs = clamped || levels[0];
      }
      const replacement = !o && S.successors[e.worker];
      const next = replacement && S.offers.find((x) => x.id === replacement);
      return $('tr', {},
        $('td', { class: 'muted' }, String(i + 1) + '.'),
        $('td', {}, $('select', { onchange: (ev) => { e.worker = ev.target.value; changed(def.id); } }, ...eligible.map((x) => $('option', { value: x.id, selected: x.id === e.worker }, label(x))), eligible.some((x) => x.id === e.worker) ? null : $('option', { value: e.worker, selected: true }, o ? label(o) + ' — cannot serve this role' : e.worker + ' (gone — remove it)')),
          next ? $('button', { class: 'secondary', onclick: () => { e.worker = replacement; changed(def.id); } }, 'Replace with ' + next.model) : null,
          $('div', { class: 'muted', style: 'font-size:0.9em' }, (S.stats[def.id] || {})[e.worker] || 'No history in 30 days')),
        $('td', {}, $('select', { onchange: (ev) => { e.effort = ev.target.value || undefined; changed(def.id); } },
          $('option', { value: '', selected: !e.effort }, 'role level (' + def.effort + ')'),
          $('option', { value: 'worker', selected: e.effort === 'worker' }, "worker's level (" + ((o && o.effort) || 'none set') + ')'),
          ...levels.map((x) => $('option', { value: x, selected: x === e.effort }, x)),
          explicit && !levels.includes(e.effort) ? $('option', { value: e.effort, selected: true }, e.effort + ' (not supported)') : null),
          ' ', $('span', { class: 'muted' }, 'runs at ' + (runs || 'no level'))),
        $('td', {}, $('button', { class: 'icon', title: 'Up', disabled: i === 0, onclick: () => { role.chain.splice(i - 1, 0, role.chain.splice(i, 1)[0]); changed(def.id); } }, '↑'), $('button', { class: 'icon', title: 'Down', disabled: i === role.chain.length - 1, onclick: () => { role.chain.splice(i + 1, 0, role.chain.splice(i, 1)[0]); changed(def.id); } }, '↓'), $('button', { class: 'icon', title: 'Remove', onclick: () => { role.chain.splice(i, 1); changed(def.id); } }, '✕')));
    });
    const unused = eligible.filter((o) => !role.chain.some((e) => e.worker === o.id));
    const served = S.served[def.id] || { order: [], levels: [], skipped: [] };
    const serving = served.order.map((id, i) => { const o = S.offers.find((x) => x.id === id); return (o ? o.model : id.slice(id.indexOf('/') + 1)) + ' (' + served.levels[i] + ')' + (((S.stats[def.id] || {})[id] || '').includes('⚠ weak record') ? ' ⚠ weak record' : ''); });
    out.push($('div', { class: 'card role' + (role.off ? ' off' : '') },
      $('div', { class: 'row' }, $('b', {}, def.label), $('code', { class: 'muted' }, def.id), $('span', { class: 'badge' }, def.kind === 'answer' ? 'delegate' : def.kind === 'image' ? 'start_task · images' : 'start_task'),
        def.id === 'visual-review' ? $('span', { class: 'badge' }, 'sees images') : null,
        $('span', { class: 'badge' }, custom.has(def.id) ? 'Custom' : 'Template'),
        custom.has(def.id) ? $('button', { class: 'secondary small', onclick: () => { role.chain = clone(S.base.roles.find((r) => r.id === def.id).chain); delete role.off; custom.delete(def.id); changed(); } }, 'Use template') : null,
        $('label', { class: 'row', style: 'margin-left:auto' }, $('input', { type: 'checkbox', checked: !role.off, onchange: (ev) => { if (ev.target.checked) delete role.off; else role.off = true; changed(def.id); } }), 'on')),
      $('div', { class: 'muted' }, def.purpose),
      role.chain.length ? $('table', {}, rows) : $('div', { class: 'warn' }, eligible.length ? 'No models in the chain yet — add one below.' : def.kind === 'image' ? 'None of your providers can generate images (OpenAI Codex on a ChatGPT plan or Google AI can).' : def.kind === 'agent' ? 'None of your providers can run agent tasks.' : 'No providers yet.'),
      unused.length ? $('div', { class: 'row' }, $('select', { id: 'add-' + def.id }, ...unused.map((o) => $('option', { value: o.id }, label(o, true)))), $('button', { class: 'secondary', onclick: () => { role.chain.push({ worker: document.getElementById('add-' + def.id).value }); changed(def.id); } }, role.chain.length ? 'Add fallback' : 'Add model')) : null,
      role.off ? null : $('div', { class: 'served' }, serving.length ? [dirty ? 'Once saved, served by ' : 'Now served by ', $('b', {}, serving[0]), serving.length > 1 ? ', then ' + serving.slice(1).join(' → ') : ''] : $('span', { class: 'err' }, 'Nothing can serve this right now.'), served.fallback && !dirty ? $('div', { class: 'warn' }, "None of this role's saved models is enabled as a worker any more, so it uses the template chain. Edit it and Save, or Use template.") : null, ...served.skipped.map((s) => $('div', { class: 'muted' }, 'Passed over — ' + s)))));
  }
  root.replaceChildren(...out);
}
function renderScorecards() {
  const head = ['Worker', 'Tasks', 'Done', 'Applied', 'Checks first try', 'Review clean', 'Clean after fixes', 'Median minutes', 'Consultations'];
  document.getElementById('scorecards').replaceChildren($('table', {},
    $('thead', {}, $('tr', {}, ...head.map((h) => $('th', { style: 'text-align:left;padding:4px' }, h)))),
    $('tbody', {}, ...S.scorecardRows.map((row) => $('tr', {}, ...row.map((cell) => $('td', {}, cell)))))));
}
window.addEventListener('message', (ev) => {
  const m = ev.data;
  if (m.type === 'notSaved') { dirty = true; renderActions(); return; }
  if (m.type !== 'state') return;
  S = m; if (!m.draft) { P = clone(m.policy); custom = new Set(m.customRoles); dirty = false; }
  renderActions(); renderInventory(); renderThresholds(); renderRoles(); renderScorecards();
});
vscode.postMessage({ type: 'ready' });
</script></body></html>`;
}
