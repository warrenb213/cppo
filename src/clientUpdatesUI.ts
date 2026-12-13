import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { codexBinary } from './codex';
import { agyBinary } from './agy';
import { log } from './log';
import {
  CLIENTS, ClientKind, ClientVersion, ClientVersionCache, chooseUpdateCommand, lockedUpdateScript, updateAvailable,
} from './clientUpdates';

interface Deps {
  kinds(): ClientKind[];
  running(kind: ClientKind): Promise<boolean>;
  refreshModels(kind: ClientKind): Promise<void>;
  changed(): void;
}

/** Optional UI adapter; background failures never interrupt activation or model lookups. */
export class ClientUpdates implements vscode.Disposable {
  private readonly cache: ClientVersionCache;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly pending = new Map<ClientKind, Promise<void>>();
  private readonly lastCheck = new Map<ClientKind, number>();
  private readonly updating = new Set<ClientKind>();
  private readonly binaries = new Map<ClientKind, string>();
  private abort = new AbortController();
  private disposed = false;

  constructor(private readonly root: string, private readonly deps: Deps) {
    this.cache = new ClientVersionCache(path.join(root, 'client-versions.json'), log);
    this.disposables.push(vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('cppo.clientUpdates.check')) return;
      this.lastCheck.clear();
      if (!this.enabled()) this.abort.abort();
      else if (this.abort.signal.aborted) this.abort = new AbortController();
      this.deps.changed();
      this.checkDue();
    }));
    const timer = setInterval(() => this.checkDue(), 60 * 60 * 1000);
    this.disposables.push(new vscode.Disposable(() => clearInterval(timer)));
  }

  private enabled(): boolean {
    return !this.disposed && vscode.workspace.getConfiguration('cppo').get<boolean>('clientUpdates.check', true);
  }

  private binary(kind: ClientKind): Promise<string | undefined> {
    return kind === 'codex' ? codexBinary() : agyBinary();
  }

  private version(kind: ClientKind): ClientVersion {
    const bin = this.binaries.get(kind);
    if (!bin) return {};
    try { return this.cache.version(kind, fs.realpathSync(bin)); }
    catch { return {}; }
  }

  detail(kind: ClientKind): string | undefined {
    if (!this.enabled()) return undefined;
    const v = this.version(kind);
    return v.installed ? `${CLIENTS[kind].name} ${v.installed}${updateAvailable(v) ? ` · ${v.latest} available` : ''}` : undefined;
  }

  available(kind: ClientKind): boolean {
    return this.enabled() && updateAvailable(this.version(kind));
  }

  checkDue(): void {
    if (!this.enabled()) return;
    for (const kind of this.deps.kinds()) {
      if (Date.now() - (this.lastCheck.get(kind) ?? 0) >= 60 * 60 * 1000) void this.check(kind);
    }
  }

  async check(kind: ClientKind, force = false): Promise<void> {
    if (!this.enabled()) return;
    const pending = this.pending.get(kind);
    if (pending) {
      await pending;
      // A manual refresh must still bypass a daily request already in flight.
      if (force && this.enabled()) return this.check(kind, true);
      return;
    }
    this.lastCheck.set(kind, Date.now());
    const run = (async () => {
      try {
        const bin = await this.binary(kind);
        if (!this.enabled()) return;
        if (!bin) {
          this.binaries.delete(kind);
          this.deps.changed();
          return;
        }
        this.binaries.set(kind, bin);
        const realPath = await fs.promises.realpath(bin);
        const reading = await this.cache.check(kind, realPath, force, this.abort.signal);
        this.deps.changed();
        if (this.enabled() && updateAvailable(reading)) {
          const v = await this.cache.claimNotice(kind, realPath, reading.latest);
          if (v) void this.notice(kind, v).catch((err) => log(`client versions: notice failed — ${err}`));
        }
      } catch (err) { log(`client versions: ${CLIENTS[kind].name} check failed — ${err}`); }
    })();
    this.pending.set(kind, run);
    try { await run; }
    finally { this.pending.delete(kind); }
  }

  private async notice(kind: ClientKind, v: ClientVersion): Promise<void> {
    if (!this.enabled()) return;
    const pick = await vscode.window.showInformationMessage(
      `${CLIENTS[kind].name} ${v.latest} is available (you have ${v.installed}). Providers offer some models only to newer versions.`,
      'Update now', "What's new", 'Skip this version'
    );
    if (!this.enabled()) return;
    if (pick === 'Update now') await this.update(kind);
    else if (pick === "What's new") await vscode.env.openExternal(vscode.Uri.parse(CLIENTS[kind].notes));
    else if (pick === 'Skip this version') await this.cache.skip(kind, v.latest!);
  }

  /** The refresh result is immediate. The background check owns the release notice. */
  modelRefreshResult(kind: ClientKind, result: string): void {
    const v = this.version(kind);
    if (!this.enabled() || !updateAvailable(v)) {
      void vscode.window.showInformationMessage(result);
      return;
    }
    const line = `${CLIENTS[kind].name} ${v.latest} is available (you have ${v.installed}).`;
    void vscode.window.showInformationMessage(`${result}\n${line}`, 'Update now').then((pick) => {
      if (pick === 'Update now') void this.update(kind);
    });
  }

  async update(kind: ClientKind): Promise<void> {
    if (!this.enabled()) return;
    if (this.updating.has(kind)) {
      this.alreadyUpdating(kind);
      return;
    }
    this.updating.add(kind);
    let launched = false;
    let sessionDir: string | undefined;
    try {
      const bin = await this.binary(kind);
      if (!bin) {
        void vscode.window.showErrorMessage(`CPPO couldn't find the ${CLIENTS[kind].name} CLI on this host, so it can't update it.`);
        return;
      }
      this.binaries.set(kind, bin);
      const realPath = await fs.promises.realpath(bin);
      const v = this.cache.version(kind, realPath);
      if (!updateAvailable(v)) return;
      // The installation may have been updated externally since the notice.
      v.installed = await this.cache.rereadInstalled(kind, realPath);
      this.deps.changed();
      if (!updateAvailable(v)) {
        void vscode.window.showInformationMessage(`${CLIENTS[kind].name} is already ${v.installed}.`);
        return;
      }
      const chosen = chooseUpdateCommand(kind, bin, realPath, v.latest!);
      if (!chosen) {
        // Bundled extension binaries must be updated by their owner, not an unrelated npm.
        const bundled = /\/(?:\.vscode[^/]*|\.vscode-server[^/]*)\/extensions\/|\/extensions\/openai\./.test(realPath);
        void vscode.window.showInformationMessage(
          bundled
            ? 'Codex is bundled with the OpenAI VS Code extension. Update that extension to update this client; opening the Codex releases page.'
            : `Codex is installed as a binary at ${realPath}. CPPO cannot identify its package manager; update it using its original installer. Opening the Codex releases page.`
        );
        await vscode.env.openExternal(vscode.Uri.parse(CLIENTS[kind].notes));
        return;
      }
      if (await this.deps.running(kind)) {
        const pick = await vscode.window.showWarningMessage(
          `${CLIENTS[kind].name} agent tasks are running on this host. Running tasks keep their current process. Continue with the update?`,
          { modal: true }, 'Continue'
        );
        if (pick !== 'Continue') return;
      }
      if (!this.enabled()) return;
      sessionDir = await fs.promises.mkdtemp(path.join(this.root, 'client-update-'));
      const statusFile = path.join(sessionDir, 'exit-status');
      await fs.promises.writeFile(statusFile, '', { mode: 0o600 });
      // Keep the real terminal and its diagnostics open after the updater exits. Its
      // private status file gives VS Code 1.85 the command's exit code before shell close.
      const script = lockedUpdateScript(this.root, realPath, chosen.command, statusFile, { bin, latest: v.latest! });
      const terminal = vscode.window.createTerminal({
        name: `CPPO: Update ${CLIENTS[kind].name}`,
        cwd: os.homedir(),
        shellPath: '/bin/bash',
        shellArgs: ['-c', script],
      });
      launched = true;
      terminal.show();
      let complete = false;
      let polling = false;
      let announced = false;
      const finish = async (code?: number | 'busy' | 'lock-error' | 'launch-failed'): Promise<void> => {
        if (complete || this.disposed) return;
        complete = true;
        close.dispose();
        stop.dispose();
        await fs.promises.rm(sessionDir!, { recursive: true, force: true }).catch((err) => log(`client versions: clearing update status failed — ${err}`));
        try {
          if (code === 'busy') {
            this.alreadyUpdating(kind);
            return;
          }
          if (code === 'launch-failed') {
            // The terminal closed without the script writing any status: the update never started.
            void vscode.window.showErrorMessage(`The ${CLIENTS[kind].name} update didn't start: its terminal closed before running. Try Update now again.`);
            return;
          }
          if (code === 'lock-error') {
            void vscode.window.showErrorMessage(`CPPO could not reserve the ${CLIENTS[kind].name} update. See the update terminal for details.`);
            return;
          }
          let installed: string | undefined;
          try {
            installed = await this.cache.rereadInstalled(kind, bin);
            this.deps.changed();
          } catch (err) { log(`client versions: verifying update failed — ${err}`); }
          let refreshed = true;
          try { await this.deps.refreshModels(kind); }
          catch (err) { refreshed = false; log(`client versions: refreshing models after update failed — ${err}`); }
          void vscode.window.showInformationMessage(
            (installed ? `${CLIENTS[kind].name} ${installed !== v.installed ? `is now ${installed}` : `is still ${installed}`}.` : `${CLIENTS[kind].name} update command finished.`) +
            (code !== undefined && code !== 0 ? ` Update command exited with status ${code}; see its terminal output.` : '') +
            (refreshed ? ' Provider model lists refreshed.' : ' Refresh the provider model list to try again.')
          );
        } catch (err) { log(`client versions: verifying update failed — ${err}`); }
        finally { this.updating.delete(kind); }
      };
      const readStatus = async (): Promise<number | 'running' | 'busy' | 'lock-error' | undefined> => {
        const value = (await fs.promises.readFile(statusFile, 'utf8')).trim();
        if (value === 'running' || value === 'busy' || value === 'lock-error') return value;
        return /^\d{1,3}$/.test(value) && Number(value) <= 255 ? Number(value) : undefined;
      };
      const poll = async (showRunning = false): Promise<void> => {
        if (complete || polling || this.disposed) return;
        polling = true;
        try {
          const status = await readStatus();
          if (status !== undefined && status !== 'running') await finish(status);
          else if (showRunning) void vscode.window.showInformationMessage(`${CLIENTS[kind].name} update is still running. CPPO will refresh models when it finishes.`);
          else if (status === 'running' && !announced) {
            announced = true;
            void vscode.window.showInformationMessage(
              `Updating ${CLIENTS[kind].name} in the terminal. CPPO will re-read its version and refresh provider models when the command finishes.`, 'Done'
            ).then((pick) => { if (pick === 'Done') void poll(true); });
          }
        } catch (err) {
          if (!complete) log(`client versions: reading update status failed — ${err}`);
        } finally { polling = false; }
      };
      const timer = setInterval(() => void poll(), 1000);
      const stop = new vscode.Disposable(() => clearInterval(timer));
      const close = vscode.window.onDidCloseTerminal((t) => {
        if (t === terminal && !complete) void readStatus().catch(() => undefined).then(
          (status) => finish(status === 'running' ? t.exitStatus?.code : status ?? 'launch-failed')
        );
      });
      this.disposables.push(close, stop);
      void poll();
    } catch (err) {
      this.updating.delete(kind);
      log(`client versions: update failed — ${err}`);
      void vscode.window.showErrorMessage(`CPPO couldn't start the ${CLIENTS[kind].name} update: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (!launched) {
        this.updating.delete(kind);
        if (sessionDir) await fs.promises.rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  private alreadyUpdating(kind: ClientKind): void {
    void vscode.window.showInformationMessage(`A ${CLIENTS[kind].name} update is already running.`);
  }

  dispose(): void {
    this.disposed = true;
    this.abort.abort();
    for (const disposable of this.disposables) disposable.dispose();
  }
}
