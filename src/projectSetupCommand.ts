import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import type { AgentTasks } from './agentTasks';
import type { DelegateServer } from './delegate';
import { clipBriefing, repoFile } from './briefing';
import { projectConfiguration, workspaceRepoRoot } from './projectRepo';
import { CheckCandidate, commandTools, detectProjectChecks, detectProjectScripts, detectReferenceFolders, projectBriefingPrompt, projectBriefingTemplate, projectSetupContext, splitOwnerQuestions } from './projectSetup';
import { availabilityDetail, checkCandidateTools, CheckedCandidate } from './projectSetupTools';
import { captureFile, recentCaptureRuns, referenceTarget } from './visualReferences';
import { keepReviewLessons } from './reviewLessons';
import { workingRoot } from './workdir';
import { log } from './log';
import { visualCheckConfig } from './taskVisualChecks';
import { discoverProjectMemory, projectMemoryContext } from './projectSetupMemory';

const CHECKS = 'Step 1 of 4: Checks';
const REVIEW = 'Step 2 of 4: Review mode';
const BRIEFING = 'Step 3 of 4: Project briefing';
const VISUAL = 'Step 4 of 4: Visual checks (optional)';
const checksPurpose = 'CPPO checks every task result in a fresh copy before you or the lead see it; failures go back to the worker.';

interface Project { label: string; description: string; repo: string; folder: vscode.WorkspaceFolder }

/** activeItems also preselects a single-choice pick (QuickPickItem.picked is for multi-select). */
function pick<T extends vscode.QuickPickItem>(items: T[], title: string, placeHolder: string, active = items[0]): Promise<T | undefined> {
  return new Promise((resolve) => {
    const picker = vscode.window.createQuickPick<T>();
    picker.title = title;
    picker.placeholder = placeHolder;
    picker.items = items;
    if (active) picker.activeItems = [active];
    let done = false;
    const finish = (value?: T) => {
      if (done) return;
      done = true;
      accepted.dispose();
      hidden.dispose();
      picker.dispose();
      resolve(value);
    };
    const accepted = picker.onDidAccept(() => finish(picker.selectedItems[0]));
    const hidden = picker.onDidHide(() => finish());
    picker.show();
  });
}

export class ProjectSetup {
  private running = false;
  private readonly offering = new Set<string>();

  constructor(private readonly context: vscode.ExtensionContext, private readonly agents: AgentTasks, private readonly workers: DelegateServer,
    private readonly memoryConfigDirs: () => string[] = () => []) {}

  private async projects(): Promise<Project[]> {
    const roots = new Map<string, Project>();
    const folders = vscode.workspace.workspaceFolders ?? [];
    const results = await Promise.allSettled(folders.map((folder) => workspaceRepoRoot(folder)));
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      if (result.status !== 'fulfilled' || roots.has(result.value)) continue;
      roots.set(result.value, { label: path.basename(result.value), description: result.value, repo: result.value, folder: folders[i] });
    }
    return [...roots.values()];
  }

  async run(preferredRepo?: string): Promise<void> {
    if (!vscode.workspace.isTrusted) throw new Error('Project setup is unavailable in Restricted Mode.');
    if (this.running) return;
    this.running = true;
    try {
      const intro = await vscode.window.showInformationMessage('Set up CPPO for this project', { modal: true,
        detail: '1. Checks — a build, type-check or test command CPPO runs on every agent task’s result, in a fresh copy, before you or the lead see it. If it fails, the worker gets the output and fixes it.\n\n' +
          '2. Review mode — whether another provider’s model reviews each change (a different model may be used if needed).\n' +
          'off: skip review.\non: review and report findings.\nhold: the lead must accept findings before applying.\nfix: send high and medium findings back to the worker, then review again.\n\n' +
          '3. Project briefing — a short .cppo/briefing.md every worker reads first, with project notes and conventions.\n\n' +
          '4. Visual checks (optional) — for projects that render images: compare captured pictures with reference pictures.',
      }, 'Continue', 'Cancel');
      if (intro !== 'Continue') return;
      const projects = await this.projects();
      if (!projects.length) throw new Error('Open a folder in a git repository to set up this project.');
      const project = preferredRepo ? projects.find((p) => p.repo === preferredRepo) : projects.length === 1 ? projects[0]
        : await pick(projects, CHECKS, 'Choose the repository whose task results CPPO should check');
      if (!project) return;
      const candidates = detectProjectChecks(project.repo);
      const cfg = projectConfiguration(project.repo);
      const checks = await this.chooseChecks(project.repo, candidates, cfg.get<string>('agentTasks.checks', ''));
      if (checks === undefined) return;
      await this.saveSetting(cfg, 'agentTasks.checks', checks);
      const modes = [
        { label: 'off', description: 'Skip cross-review of task results.' },
        { label: 'on', description: 'Review each finished change and report findings.' },
        { label: 'hold', description: 'Require the lead to accept findings before applying.' },
        { label: 'fix', description: 'Send high and medium findings back to the worker, then review again.' },
      ];
      const current = cfg.get<string>('agentTasks.review', 'off');
      const mode = await pick(modes, REVIEW, 'Choose whether another provider’s model reviews each change', modes.find((m) => m.label === current));
      if (!mode) return;
      await this.saveSetting(cfg, 'agentTasks.review', mode.label);
      try { if (!await this.briefing(project.repo, candidates, checks)) return; }
      catch (err) {
        log(`project setup briefing: ${(err as Error).message}`);
        await vscode.window.showWarningMessage(`CPPO: Could not prepare the project briefing: ${(err as Error).message}`);
      }
      await this.visualChecks(project, cfg);
    } finally { this.running = false; }
  }

  async saveCaptures(): Promise<void> {
    if (!vscode.workspace.isTrusted) throw new Error('Saving visual references is unavailable in Restricted Mode.');
    if (this.running) return;
    this.running = true;
    try {
      const title = 'CPPO: Save Captures as References';
      const projects = await this.projects();
      if (!projects.length) throw new Error('Open a folder in a git repository to save reference pictures.');
      const project = projects.length === 1 ? projects[0] : await pick(projects, title, 'Choose the project whose reference pictures to save');
      if (!project) return;
      const config = visualCheckConfig(projectConfiguration(project.repo).get<unknown>('agentTasks.visualChecks'));
      if (!config) {
        await vscode.window.showInformationMessage('CPPO: Run Set Up This Project to choose a reference pictures folder first.');
        return;
      }
      const runs = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'CPPO: Finding recent captures' },
        () => recentCaptureRuns(path.join(workingRoot(), 'agent-tasks'), project.repo));
      if (!runs.length) {
        await vscode.window.showInformationMessage('CPPO: No saved visual captures for this project. Run a task with visual checks first.');
        return;
      }
      const run = await pick(runs.map((run) => {
        const counts = new Map<string, number>();
        for (const pair of run.pairs) counts.set(pair.verdict, (counts.get(pair.verdict) ?? 0) + 1);
        return { label: `${run.kind === 'plan' ? 'Plan' : 'Task'} ${run.id}`, description: `${new Date(run.date).toLocaleString()} · ${run.pairs.length} images`,
          detail: `${[...counts].map(([verdict, count]) => `${count} ${verdict}`).join(', ')} — ${run.title}`, run };
      }), title, 'Choose recent captures to use as pictures of how the project should look');
      if (!run) return;
      const selected = await vscode.window.showQuickPick(run.run.pairs.map((pair) => ({
        label: pair.name, detail: `${pair.verdict} — ${pair.description || 'No review description'}`, picked: true, pair,
      })), { title, placeHolder: 'Select captures to save as reference pictures; all are selected to start', canPickMany: true });
      if (!selected?.length) return;
      const root = path.resolve(project.repo, config.references);
      const files: Array<{ name: string; source: string; target: string; stamp?: string }> = [];
      const stamp = async (file: string) => {
        try {
          const stat = await fs.promises.lstat(file);
          return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
        } catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw err; }
      };
      for (const item of selected) {
        const source = await captureFile(run.run.directory, item.pair.produced);
        if (!source) throw new Error(`Capture is no longer available: ${item.pair.name}`);
        const target = await referenceTarget(root, item.pair.name);
        files.push({ name: item.pair.name, source, target, stamp: await stamp(target) });
      }
      const confirm = await vscode.window.showInformationMessage(`CPPO: Save ${files.length} captures as references?`,
        { modal: true, detail: `${root}\n\n${files.map((file) => file.name).join('\n')}` }, 'Save references', 'Cancel');
      if (confirm !== 'Save references') return;
      const overwrites = files.filter((file) => file.stamp !== undefined);
      if (overwrites.length) {
        const overwrite = await vscode.window.showWarningMessage(`CPPO: Replace ${overwrites.length} existing reference pictures?`,
          { modal: true, detail: overwrites.map((file) => file.name).join('\n') }, 'Replace pictures', 'Cancel');
        if (overwrite !== 'Replace pictures') return;
      }
      // Do not replace files that changed while the user was choosing or confirming.
      for (const file of files) if (await stamp(file.target) !== file.stamp) throw new Error(`Reference changed while choosing captures: ${file.name}. Try again.`);
      for (const file of files) {
        const target = await referenceTarget(root, file.name, true);
        if (await stamp(target) !== file.stamp) throw new Error(`Reference changed while saving: ${file.name}. Try again.`);
        await fs.promises.copyFile(file.source, target, file.stamp === undefined ? fs.constants.COPYFILE_EXCL : 0);
      }
      await vscode.window.showInformationMessage(`CPPO: Saved ${files.length} reference pictures. Commit them so future tasks can compare against them.`);
    } finally { this.running = false; }
  }

  private async saveSetting(cfg: vscode.WorkspaceConfiguration, name: string, value: unknown): Promise<void> {
    // Preserve existing folder overrides, and keep multi-root settings with the selected folder.
    const folder = (vscode.workspace.workspaceFolders?.length ?? 0) > 1 || cfg.inspect(name)?.workspaceFolderValue !== undefined;
    await cfg.update(name, value, folder ? vscode.ConfigurationTarget.WorkspaceFolder : vscode.ConfigurationTarget.Workspace);
  }

  private async visualChecks(project: Project, cfg: vscode.WorkspaceConfiguration): Promise<void> {
    const current = visualCheckConfig(cfg.get<unknown>('agentTasks.visualChecks'));
    const detected = detectReferenceFolders(project.repo);
    const explanation = 'Reference pictures show how the project should look. Your capture command writes new pictures into $CPPO_VISUAL_OUT; CPPO matches pairs by file name. ' +
      (detected.hashesOnly ? 'This repository has golden hash files but no reference pictures. CPPO needs pictures, not hashes. Choose “Create .cppo/visual-references” and record captures later with CPPO: Save Captures as References.' :
        'Choose a suggested folder, or create an empty folder and record captures later with CPPO: Save Captures as References.');
    const intro = await vscode.window.showInformationMessage(VISUAL, { modal: true, detail: explanation }, 'Choose references', 'Skip visual checks');
    if (intro !== 'Choose references') return;
    const options = [
      ...(current ? [{ label: current.references, description: 'Current reference folder', detail: 'Pictures of how the project should look', references: current.references }] : []),
      ...detected.folders.filter((folder) => folder.path !== current?.references).map((folder) => ({
        label: `${folder.path} (${folder.count} ${folder.formats})`, description: 'Suggested reference pictures',
        detail: folder.samples.join(', '), references: folder.path,
      })),
      { label: 'Browse…', description: 'Choose another folder of reference pictures', references: undefined },
      { label: 'Create .cppo/visual-references (empty for now)', description: 'Save captures as references after a task runs', references: '.cppo/visual-references' },
      { label: 'Skip visual checks', description: 'Keep the current visual checks setting', references: '' },
    ];
    const folder = await pick(options, VISUAL, 'Choose pictures of how things should look; captured pictures are matched by file name');
    if (!folder || folder.references === '') return;
    let references = folder.references;
    if (references === undefined) {
      const folders = await vscode.window.showOpenDialog({ title: VISUAL + ': Reference pictures',
        canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
        defaultUri: vscode.Uri.file(path.resolve(project.repo, current?.references ?? '.')),
        openLabel: 'Use reference pictures' });
      if (!folders?.[0]) return;
      const rel = path.relative(project.repo, folders[0].fsPath);
      references = rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
        ? rel.split(path.sep).join('/') || '.' : folders[0].fsPath;
    }
    const scripts = detectProjectScripts(project.repo, 'capture');
    const commandChoice = await pick([
      ...(current?.command ? [{ label: 'Current capture command', description: current.command, detail: 'Must write pictures into $CPPO_VISUAL_OUT', command: current.command }] : []),
      ...scripts.map((script) => ({ label: script.command, description: script.reason, detail: script.detail, command: script.command })),
      { label: 'Enter a command…', description: 'Capture pictures after passing checks', detail: 'Must write images into $CPPO_VISUAL_OUT', command: undefined },
      { label: 'None (my checks command writes the images)', description: 'Checks write pictures into $CPPO_VISUAL_OUT', command: '' },
    ], VISUAL, 'Choose a capture command that writes images into $CPPO_VISUAL_OUT after passing checks');
    if (!commandChoice) return;
    let command = commandChoice.command;
    if (command !== '') {
      command = await vscode.window.showInputBox({ title: VISUAL, value: command ?? '',
        prompt: 'Capture pictures after passing checks. Write images into $CPPO_VISUAL_OUT (for example, --out "$CPPO_VISUAL_OUT").' });
      if (command === undefined) return;
    }
    const instructions = await vscode.window.showInputBox({ title: VISUAL,
      value: current?.instructions ?? '', prompt: 'Tell the visual reviewer what matters when comparing captures with reference pictures.',
      placeHolder: 'Ignore 1-level noise; flag missing geometry, lighting or colour changes' });
    if (instructions === undefined) return;
    if (folder.label.startsWith('Create .cppo/visual-references')) {
      const directory = path.join(project.repo, references);
      await fs.promises.mkdir(directory, { recursive: true });
      try { await fs.promises.writeFile(path.join(directory, '.gitkeep'), '', { flag: 'wx' }); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; }
    }
    await this.saveSetting(cfg, 'agentTasks.visualChecks', {
      ...(current ?? {}), references, command: command.trim(), instructions: instructions.trim(),
    });
  }

  private async availableChecks(repo: string, candidates: CheckCandidate[]): Promise<CheckedCandidate[]> {
    return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'CPPO: Finding check tools in your login shell' },
      () => checkCandidateTools(repo, candidates));
  }

  private async allowMissing(candidate: CheckedCandidate): Promise<boolean | undefined> {
    const missing = candidate.availability.filter((tool) => !tool.available);
    if (!missing.length) return true;
    const answer = await vscode.window.showWarningMessage('CPPO: This command needs tools that are missing.',
      { modal: true, detail: missing.map((tool) => tool.summary).join('\n') }, 'Pick another', 'Use anyway');
    return answer === 'Use anyway' ? true : answer === 'Pick another' ? false : undefined;
  }

  private async chooseChecks(repo: string, candidates: CheckCandidate[], current: string): Promise<string | undefined> {
    const checked = await this.availableChecks(repo, [
      ...(current.trim() ? [{ label: 'Current command', command: current, reason: 'Keep the configured checks', tools: candidates.find((candidate) => candidate.command === current)?.tools ?? commandTools(current) }] : []),
      ...candidates.filter((c) => c.command !== current),
    ]);
    while (true) {
      const items = [
        ...checked.map((c) => ({ label: (c.availability.some((tool) => !tool.available) ? '⚠ ' : '') + c.label,
          description: c.reason, detail: availabilityDetail(c), command: c.command, checked: c })),
        { label: 'Enter a command…', description: 'Use your own build or test command', detail: checksPurpose, command: undefined, checked: undefined },
        { label: 'No checks', description: 'Leave automatic project checks off', detail: checksPurpose, command: '', checked: undefined },
      ];
      const choice = await pick(items, CHECKS, checksPurpose);
      if (!choice) return undefined;
      if (choice.command === '') return '';
      if (choice.checked) {
        const allowed = await this.allowMissing(choice.checked);
        if (allowed === undefined) return undefined;
        if (!allowed) continue;
      }
      let command = choice.command ?? '';
      let approvedCommand = choice.checked ? choice.command : undefined;
      while (true) {
        const edited = await vscode.window.showInputBox({
          title: CHECKS, value: command,
          prompt: checksPurpose + ' Combine commands with &&.',
          validateInput: (value) => value.trim() ? undefined : 'Enter a command, or cancel and choose No checks.',
        });
        if (edited === undefined) return undefined;
        command = edited.trim();
        if (command !== approvedCommand) {
          const [candidate] = await this.availableChecks(repo, [{ label: 'Check command', command, reason: 'Your check command', tools: commandTools(command) }]);
          const allowed = await this.allowMissing(candidate);
          if (allowed === undefined) return undefined;
          if (!allowed) break;
          approvedCommand = command;
        }
        const action = await pick([
          { label: 'Run it once now', description: 'Try the command on HEAD plus your saved, uncommitted changes', run: true },
          { label: 'Save without running', description: 'Use this command for future task results', run: false },
        ], CHECKS, checksPurpose + ' Try the command before saving?');
        if (!action) return undefined;
        if (!action.run) return command;
        const trial = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
          title: 'CPPO: Running project checks', cancellable: true }, async (_progress, token) => ({
          result: await this.agents.tryProjectChecks(repo, command, token), cancelled: token.isCancellationRequested,
        }));
        const { result } = trial;
        const status = trial.cancelled ? 'cancelled' : result.passed ? 'passed' : result.timedOut ? 'timed out' : 'failed';
        const message = `CPPO: Project checks ${status} (${(result.ms / 1000).toFixed(1)} s).`;
        const detail = [command, result.snapshotNote, !result.passed ? result.error || `Exit code: ${result.exitCode ?? 'none'}` : '',
          !result.passed ? result.tail.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '') : ''].filter(Boolean).join('\n\n');
        const answer = result.passed
          ? await vscode.window.showInformationMessage(message, { modal: true, detail }, 'Keep command', 'Edit command', 'No checks')
          : await vscode.window.showWarningMessage(message, { modal: true, detail }, 'Keep command', 'Edit command', 'No checks');
        if (answer === 'Keep command') return command;
        if (answer === 'No checks') return '';
        if (answer !== 'Edit command') return undefined;
      }
    }
  }

  private async briefing(repo: string, candidates: CheckCandidate[], checks: string): Promise<boolean> {
    const target = path.join(repo, '.cppo', 'briefing.md');
    const existing = repoFile(repo, '.cppo/briefing.md');
    const original = existing ? fs.readFileSync(existing, 'utf8') : undefined;
    if (existing) {
      const choice = await pick([
        { label: 'Keep current briefing', description: '.cppo/briefing.md already exists', redraft: false },
        { label: 'Redraft', description: 'Ask a worker to draft updated project notes for review', redraft: true },
      ], BRIEFING, 'Every worker reads .cppo/briefing.md first; keep it or draft updated project notes');
      if (!choice) return false;
      if (!choice.redraft) return true;
    }
    if (!existing) {
      const choice = await pick([
        { label: 'Draft project briefing', description: 'Review and edit a worker’s draft before saving', draft: true },
        { label: 'Skip briefing', description: 'Add project notes later with Edit Project Briefing', draft: false },
      ], BRIEFING, 'Every worker reads .cppo/briefing.md first, for project notes and conventions');
      if (!choice) return false;
      if (!choice.draft) return true;
    }
    const agentWorkers = await this.workers.projectBriefingWorkers('agent');
    let explore = agentWorkers.length > 0;
    if (explore) {
      const choice = await pick([
        { label: 'Explore the repository (recommended)', description: 'An agent reads project docs and history; up to 20 minutes', explore: true },
        { label: 'Quick draft (one answer, about a minute)', description: 'Use bounded excerpts of project docs and history', explore: false },
      ], BRIEFING, 'Choose how a worker should learn about this project');
      if (!choice) return false;
      explore = choice.explore;
    }
    const quickWorkers = explore ? [] : await this.workers.projectBriefingWorkers('answer');
    const recipient = (explore ? agentWorkers[0] : quickWorkers[0])?.worker;
    const memoryFiles = discoverProjectMemory(repo, this.memoryConfigDirs());
    let notes = '';
    if (memoryFiles.length && recipient) {
      const include = await vscode.window.showInformationMessage(`Include your saved Claude Code notes for this project (${memoryFiles.length} files)?`,
        { modal: true, detail: `They often hold your decisions. They'll be sent to ${recipient.id} (${recipient.providerName}) to draft the briefing. ` +
          `If another worker is needed, notes may also be sent to these enabled workers/providers:\n${this.workers.projectBriefingRecipients().join('\n')}\n\nOnly project memory Markdown files are included (up to 32 KB): the index first, then rulings and decisions.` },
        'Don’t include', 'Include notes');
      if (include === 'Include notes') notes = projectMemoryContext(memoryFiles);
    }
    let draft: { worker: string; text: string } | undefined;
    if (explore) {
      const result = await this.exploreBriefing(repo, agentWorkers[0], checks, notes);
      if (result.cancelled) return false;
      draft = result.draft;
      if (!draft) void vscode.window.showInformationMessage('CPPO: Repository exploration did not produce a draft; trying a quick draft.');
    }
    if (!draft) {
      // Notes the user chose to include take priority; the repository extract yields room to stay under the consultation limit.
      const context = [clipBriefing(await projectSetupContext(repo, candidates, checks), Math.max(8 * 1024, 110_000 - notes.length)), notes].filter(Boolean).join('\n\n');
      draft = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
        title: 'CPPO: Drafting project briefing' }, (progress) => this.workers.draftProjectBriefing(
        projectBriefingPrompt + ' Return only the briefing, without a code fence or commentary.', context,
        (id) => progress.report({ message: `${id} is drafting the briefing` })));
    }
    let text = draft?.text ?? projectBriefingTemplate(candidates, checks);
    const lessonsBytes = Buffer.byteLength(keepReviewLessons('', original));
    // Questions for the owner are shown beside the draft and never saved: every worker reads the briefing.
    // Split them from the whole draft first, so clipping the briefing can't cut them off.
    const { briefing: withoutQuestions, questions } = splitOwnerQuestions(text.replace(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/i, '$1').trimEnd() + '\n');
    text = clipBriefing(withoutQuestions.trimEnd(), Math.max(0, 12 * 1024 - 1 - (lessonsBytes ? lessonsBytes + 2 : 0))) + '\n';
    // Lessons from reviews are records CPPO keeps, not notes for the worker to redraft.
    text = keepReviewLessons(text, original);
    if (!draft) void vscode.window.showInformationMessage('CPPO: No worker answered; a project briefing template is ready to edit.');
    const root = path.join(workingRoot(), 'project-setup');
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const dir = fs.mkdtempSync(path.join(root, 'briefing-'));
    const draftUri = vscode.Uri.file(path.join(dir, 'draft.md'));
    const emptyUri = vscode.Uri.file(path.join(dir, 'empty.md'));
    fs.writeFileSync(draftUri.fsPath, text, { mode: 0o600 });
    if (!existing) fs.writeFileSync(emptyUri.fsPath, '', { mode: 0o600 });
    const questionsUri = vscode.Uri.file(path.join(dir, 'open-questions.md'));
    // Only the preview opened for this draft is closed with it.
    const questionTabs = new Set<vscode.Tab>();
    if (questions) fs.writeFileSync(questionsUri.fsPath, `# Open questions from ${draft?.worker ?? 'the drafter'}\n\n` +
      'These are not saved in the briefing. Answer any that matter by adding the answer to the briefing (choose Edit first).\n\n' + questions + '\n', { mode: 0o600 });
    try {
      await vscode.commands.executeCommand('vscode.diff', existing ? vscode.Uri.file(existing) : emptyUri, draftUri,
        `Project briefing — ${draft?.worker ?? 'template'}`);
      if (questions) {
        const before = new Set(vscode.window.tabGroups.all.flatMap((g) => g.tabs));
        await vscode.commands.executeCommand('markdown.showPreviewToSide', questionsUri).then(undefined, () => undefined);
        for (const tab of vscode.window.tabGroups.all.flatMap((g) => g.tabs)) if (!before.has(tab) && tab.input instanceof vscode.TabInputWebview) questionTabs.add(tab);
      }
      const count = questions.split('\n').filter((line) => /^\s*(?:[-*]|\d+\.)\s/.test(line)).length;
      const answer = await vscode.window.showInformationMessage('CPPO: Use this project briefing?', { modal: true,
        detail: questions ? `The drafter also left ${count || 'some'} open question${count === 1 ? '' : 's'} for you, shown beside the draft. ` +
          'They are not saved. To answer one, choose Edit first and add the answer to the briefing.\n\n' + clipBriefing(questions, 2000) : undefined },
        'Accept', 'Edit first', 'Cancel');
      if (answer !== 'Accept' && answer !== 'Edit first') return false;
      const document = await vscode.workspace.openTextDocument(draftUri);
      if (answer === 'Edit first') {
        await vscode.window.showTextDocument(document);
        // A nonmodal confirmation leaves the editor usable while the user edits.
        const confirm = await vscode.window.showInformationMessage('CPPO: Edit the draft, then accept it.', 'Accept edited briefing', 'Cancel');
        if (confirm !== 'Accept edited briefing') return false;
      }
      if (!await document.save()) throw new Error('Could not save the briefing draft.');
      const now = repoFile(repo, '.cppo/briefing.md');
      if ((now ? fs.readFileSync(now, 'utf8') : undefined) !== original || vscode.workspace.textDocuments.some((d) => d.uri.fsPath === target && d.isDirty)) {
        throw new Error('The project briefing changed while drafting. Run setup again to review a fresh draft.');
      }
      this.writeBriefing(repo, document.getText());
      void vscode.window.showInformationMessage('CPPO: Saved .cppo/briefing.md.');
      return true;
    } finally {
      const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((tab) => {
        const input = tab.input;
        return input instanceof vscode.TabInputText ? input.uri.fsPath === draftUri.fsPath || input.uri.fsPath === questionsUri.fsPath
          : input instanceof vscode.TabInputTextDiff ? input.modified.fsPath === draftUri.fsPath
          : questionTabs.has(tab);
      });
      if (!tabs.length || await vscode.window.tabGroups.close(tabs)) fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  private async exploreBriefing(repo: string, candidate: Awaited<ReturnType<DelegateServer['projectBriefingWorkers']>>[number], checks: string, notes: string):
    Promise<{ cancelled: boolean; draft?: { worker: string; text: string } }> {
    return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
      title: 'CPPO: Drafting project briefing', cancellable: true }, async (progress, token) => {
      let id: string | undefined;
      const started = Date.now();
      const controller = new AbortController();
      let timedOut = false;
      const stop = () => { controller.abort(); if (id) this.agents.cancel(id); };
      const cancellation = token.onCancellationRequested(stop);
      const wall = setTimeout(() => { timedOut = true; stop(); }, 20 * 60_000);
      const report = () => progress.report({ message: `${(id && this.agents.view(id)?.worker) || candidate.worker.id} is exploring the repository — ${Math.floor((Date.now() - started) / 60_000)} min` });
      report();
      const timer = setInterval(report, 10_000);
      try {
        if (token.isCancellationRequested) return { cancelled: true };
        const task = 'Draft project briefing.\n\n' + projectBriefingPrompt + '\n\n' +
          'Only read and explore this repository: follow the README links, find roadmaps, parity plans, status ledgers, architecture and design notes, ' +
          'contributor/QA docs, and recent git history. Inspect the ledger and representative area documents, including their update rules and validation gates. ' +
          'Do not run builds, tests, installs, network requests or other project commands. Do not change any file except .cppo/briefing-draft.md. ' +
          'Write the Markdown draft to .cppo/briefing-draft.md in your scratch worktree (create .cppo if needed). ' +
          'Use your file editing tool to write it. Do not edit .cppo/briefing.md. Finish with a short report.';
        const aborted = new Promise<undefined>((resolve) => controller.signal.addEventListener('abort', () => resolve(undefined), { once: true }));
        const starting = this.agents.start(candidate.worker.id, task, {
          repo, role: 'implement', effort: candidate.effort, checks: false, review: false, minutes: 20, briefingDraft: true,
          context: [`Chosen check command (authoritative): ${clipBriefing(checks || '(no checks)', 1024)}`, notes].filter(Boolean).join('\n\n'),
        });
        // A cancelled snapshot/start may finish later; stop it even after the notification has closed.
        void starting.then((result) => { if (controller.signal.aborted) this.agents.cancel(result.id); }, () => {});
        const result = await Promise.race([starting, aborted]);
        if (!result) return { cancelled: token.isCancellationRequested };
        id = result.id;
        if (controller.signal.aborted) return { cancelled: token.isCancellationRequested };
        while (!controller.signal.aborted) {
          const view = this.agents.view(id);
          if (!view || view.waitUntil) break;
          if (view.status !== 'queued' && view.status !== 'running') {
            const text = await this.agents.readBriefingDraft(id);
            if (controller.signal.aborted || token.isCancellationRequested) return { cancelled: token.isCancellationRequested };
            return { cancelled: false, draft: text?.trim() ? { worker: view.worker, text } : undefined };
          }
          await this.agents.wait(id, 10, controller.signal, false);
        }
        return { cancelled: token.isCancellationRequested };
      } catch (err) {
        log(`project briefing exploration: ${(err as Error).message}`);
        return { cancelled: token.isCancellationRequested };
      } finally {
        clearInterval(timer);
        clearTimeout(wall);
        cancellation.dispose();
        if (timedOut) log('project briefing exploration timed out after 20 minutes; trying a quick draft.');
        // Cancel pending continuations and quota waits too; cancel is harmless for finished tasks.
        if (id) this.agents.cancel(id);
      }
    });
  }

  private writeBriefing(repo: string, text: string): void {
    const dir = path.join(repo, '.cppo');
    try { fs.mkdirSync(dir); } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; }
    const safeDir = repoFile(repo, '.cppo');
    if (!safeDir || !fs.statSync(safeDir).isDirectory()) throw new Error('.cppo must be a directory inside this repository.');
    const safe = repoFile(repo, '.cppo/briefing.md');
    if (safe && !fs.statSync(safe).isFile()) throw new Error('.cppo/briefing.md must be a file inside this repository.');
    fs.writeFileSync(safe ?? path.join(safeDir, 'briefing.md'), text, { flag: safe ? 'w' : 'wx', mode: 0o644 });
  }

  async maybeOffer(): Promise<void> {
    if (!vscode.workspace.isTrusted || !this.workers.hasWorkers() || this.running) return;
    for (const project of await this.projects()) {
      if (this.running || !vscode.workspace.isTrusted || !this.workers.hasWorkers()) return;
      if (projectConfiguration(project.repo).get<string>('agentTasks.checks', '').trim() || repoFile(project.repo, '.cppo/briefing.md')) continue;
      const identity = `${project.folder.uri.authority}\n${vscode.env.remoteName ?? 'local'}\n${project.repo}`;
      const key = 'cppo.projectSetup.offered.' + crypto.createHash('sha256').update(identity).digest('hex');
      if (this.offering.has(key) || this.context.globalState.get<boolean>(key, false)) continue;
      this.offering.add(key);
      try {
        // Not now and Don't ask again both dismiss this repo's one-time introduction.
        await this.context.globalState.update(key, true);
        const answer = await vscode.window.showInformationMessage('Set up CPPO for this project?',
          { detail: project.repo }, 'Set Up', 'Not now', 'Don\'t ask again');
        if (answer === 'Set Up') await this.run(project.repo);
      } finally { this.offering.delete(key); }
    }
  }

  offer(): void {
    void this.maybeOffer().catch((err) => {
      log(`project setup: ${(err as Error).message}`);
      void vscode.window.showErrorMessage(`CPPO: ${(err as Error).message}`);
    });
  }
}
