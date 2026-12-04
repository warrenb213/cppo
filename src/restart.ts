import * as vscode from 'vscode';
import { log } from './log';

/** Also in package.json: a command link in a hover only works for a command VS Code knows. */
export const RESTART_COMMAND = 'cppo.restartExtensionHost';

/** VS Code's own commands, in order of preference: restart the extensions, else the whole window. */
const RESTARTS = ['workbench.action.restartExtensionHost', 'workbench.action.reloadWindow'];

/**
 * Restarts this window's extensions — the way out when CPPO (or Claude Code)
 * is in a state only a restart clears. That used to mean finding VS Code's own
 * "Developer: Restart Extension Host"; and when CPPO failed to activate, its
 * commands weren't there to help. So this one is registered in every mode,
 * including the fallbacks, and asks first: it touches every extension here.
 *
 * Agent tasks run as processes of their own (agentTasks.ts) and survive the
 * restart; the new host adopts them from their logs. An open Claude Code chat
 * reconnects once its extension is back.
 */
export async function restartExtensionHost(): Promise<void> {
  let known: readonly string[] = [];
  try {
    known = await vscode.commands.getCommands(true);
  } catch (err) {
    log(`restart: could not list VS Code's commands (${(err as Error).message})`);
  }
  const command = RESTARTS.find((c) => known.includes(c));
  if (!command) {
    void vscode.window.showErrorMessage(
      'CPPO: this VS Code has no command to restart its extensions. Run "Developer: Reload Window" from the Command Palette instead.'
    );
    return;
  }
  const wholeWindow = command === 'workbench.action.reloadWindow';
  const button = wholeWindow ? 'Reload Window' : 'Restart Extension';
  const pick = await vscode.window.showWarningMessage(
    // The fallback reloads the whole window, so it says so: its terminals restart too.
    (wholeWindow ? 'This VS Code has no "restart the extension host". Reload the window to restart its extensions?' : "Restart this window's extensions?") +
      '\n\n' +
      '• Every extension in this window restarts — Claude Code too: an open chat reconnects.\n' +
      (wholeWindow ? '• Terminals close and reopen.\n' : '') +
      '• Agent tasks keep running; CPPO takes charge of them again once it is back.\n' +
      "• Nothing is lost: open editors, unsaved changes and CPPO's settings stay as they are.",
    { modal: true },
    button
  );
  if (pick !== button) return;
  log(`restart: ${command} (asked for from the CPPO command)`);
  await vscode.commands.executeCommand(command);
}
