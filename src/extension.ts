import * as path from 'path';
import * as vscode from 'vscode';
import { DEFAULT_AGENT_NAMES, findAgentProcesses, readPresence, removePresence, writePresence } from './agents';
import { CARDS_VIEW_ID, CardsViewProvider } from './cards';
import { Commands, openTerminal } from './commands';
import * as g from './git';
import { MetaStore } from './meta';
import { Model, WorktreeInfo } from './model';
import { reviewWorktree } from './review';
import { excludeNestedWorktrees, nestedWorktreeExcludes } from './setup';
import { agentState, AgentState, WorktreeTreeProvider } from './tree';
import { FILE_SCHEME, GIT_SCHEME, GitContentProvider, StatusDecorationProvider } from './uris';
import { config, plural, SECTION } from './util';

export function activate(context: vscode.ExtensionContext): void {
  g.setGitPath(gitPathSetting());

  const storage = context.globalStorageUri.fsPath;
  const meta = new MetaStore(path.join(storage, 'worktrees.json'));
  const presenceDir = path.join(storage, 'windows');
  const windowId = vscode.env.sessionId;

  let treeView: vscode.TreeView<unknown> | undefined;
  let cards: CardsViewProvider | undefined;
  // Only one of the two views (list or cards) is shown, per the viewStyle setting.
  const anyViewVisible = () => !!treeView?.visible || !!cards?.visible;
  const model = new Model(anyViewVisible, meta, windowId);
  const provider = new WorktreeTreeProvider(model);
  treeView = vscode.window.createTreeView('worktreeMaster.worktrees', { treeDataProvider: provider, showCollapseAll: true });
  cards = new CardsViewProvider(context.extensionUri, model);
  const statusBar = vscode.window.createStatusBarItem('worktreeMaster.status', vscode.StatusBarAlignment.Left, 50);
  statusBar.name = 'Git Worktree';
  statusBar.command = 'worktreeMaster.switch';

  const refreshSoon = debounce(() => model.refresh(), 750);

  // Watch the shared git dir: HEAD/index/refs of every worktree live under it, so
  // commits, checkouts, staging and worktree add/remove in *other* windows show up here.
  const watchers = new GitDirWatchers(refreshSoon);

  // Unstaged edits in other worktrees don't touch the git dir, so also poll while the view is visible.
  const poller = new Poller(
    () => config<number>('autoRefreshInterval') ?? 30,
    () => {
      if (anyViewVisible() && vscode.window.state.focused) model.refresh(true);
    },
  );

  const activity = new ActivityMonitor(model, presenceDir, windowId);

  context.subscriptions.push(
    model,
    treeView,
    statusBar,
    watchers,
    poller,
    activity,
    cards,
    vscode.window.registerWebviewViewProvider(CARDS_VIEW_ID, cards, { webviewOptions: { retainContextWhenHidden: false } }),
    ...new Commands(model).register(),
    vscode.workspace.registerTextDocumentContentProvider(GIT_SCHEME, new GitContentProvider()),
    vscode.window.registerFileDecorationProvider(new StatusDecorationProvider()),

    model.onDidChange(() => {
      watchers.ensure(model);
      updateStatusBar(statusBar, model);
      updateViewState(treeView!, cards!, model);
      activity.checkIdle();
      suggestExcludingNested(context, model);
    }),
    treeView.onDidChangeVisibility((e) => e.visible && model.refresh(true)),
    vscode.window.onDidChangeWindowState((e) => e.focused && refreshSoon()),
    vscode.workspace.onDidSaveTextDocument(refreshSoon),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      watchers.reset(model);
      activity.heartbeat();
      model.refresh();
    }),
    vscode.window.onDidChangeActiveTextEditor(() => updateStatusBar(statusBar, model)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('git.path')) g.setGitPath(gitPathSetting());
      if (e.affectsConfiguration(SECTION)) {
        poller.restart();
        activity.restart();
        model.refresh();
      }
    }),
  );

  poller.restart();
  activity.restart();
  model.refresh();
}

export function deactivate(): void {}

function gitPathSetting(): string | undefined {
  const p = vscode.workspace.getConfiguration('git').get<string | string[]>('path');
  return Array.isArray(p) ? p[0] : p || undefined;
}

function updateViewState(view: vscode.TreeView<unknown>, cards: CardsViewProvider, model: Model): void {
  const state = !vscode.workspace.workspaceFolders?.length ? 'noFolder' : model.repos.length === 0 ? 'noRepo' : 'ok';
  vscode.commands.executeCommand('setContext', 'worktreeMaster.state', state);
  const all = model.allWorktrees();
  const count = all.filter((w) => !w.wt.isMain).length;
  view.description = model.repos.length === 1 ? model.repos[0].name : undefined;
  view.message = count === 0 && model.repos.length ? 'Only the main worktree exists. Use + to create one.' : undefined;
  // Badge = agents that stopped changing files, i.e. probably done or waiting for you.
  const idle = all.filter((w) => agentState(w) === 'idle').length;
  view.badge = idle ? { value: idle, tooltip: `${plural(idle, 'agent')} idle (done or waiting for input)` } : undefined;
  cards.badge = view.badge;
}

function updateStatusBar(item: vscode.StatusBarItem, model: Model): void {
  if (!config<boolean>('showStatusBar') || model.repos.length === 0) {
    item.hide();
    return;
  }
  const active = vscode.window.activeTextEditor?.document.uri;
  let current: WorktreeInfo | undefined = active?.scheme === 'file' ? model.worktreeFor(active.fsPath) : undefined;
  current ??= model.allWorktrees().find((w) => w.isOpen);
  const repo = current?.repo ?? model.repos[0];
  const total = repo.worktrees.length;
  const agents = repo.worktrees.reduce((n, w) => n + w.agents.length, 0);
  item.text = `$(repo-forked) ${current ? current.folderName : repo.name}${total > 1 ? ` (${total})` : ''}${agents ? ` $(hubot) ${agents}` : ''}`;
  const md = new vscode.MarkdownString(undefined, true);
  md.appendMarkdown(`**Worktrees of ${repo.name}** — click to switch\n\n`);
  for (const w of repo.worktrees) {
    const changes = w.status ? g.changeCount(w.status) : 0;
    const mark = w === current ? '$(arrow-right)' : w.agents.length ? '$(hubot)' : w.isOpen ? '$(window)' : '$(blank)';
    const bits = [w.folderName, w.meta.label && `[${w.meta.label}]`, changes && plural(changes, 'change'), w.agents.length && `${w.agents[0].name} ${agentState(w)}`].filter(Boolean);
    md.appendMarkdown(`${mark} \`${w.name}\` — ${bits.join(' · ')}\n\n`);
  }
  item.tooltip = md;
  item.show();
}

let nestedPromptShown = false;
const NESTED_DISMISSED = 'worktreeMaster.nestedExcludeDismissed';

/** Nested worktrees (e.g. .claude/worktrees/*) duplicate search results and slow file watching. Offer once. */
function suggestExcludingNested(context: vscode.ExtensionContext, model: Model): void {
  if (nestedPromptShown || context.workspaceState.get(NESTED_DISMISSED)) return;
  const nested = nestedWorktreeExcludes(model);
  if (!nested.size) return;
  nestedPromptShown = true;
  const patterns = [...nested.values()].flat();
  vscode.window
    .showInformationMessage(
      `${plural(patterns.length, 'worktree folder')} (${patterns.slice(0, 2).join(', ')}) ${patterns.length === 1 ? 'is' : 'are'} nested inside this workspace, which duplicates search results and file watching. Exclude ${patterns.length === 1 ? 'it' : 'them'}?`,
      'Exclude',
      "Don't Ask Again",
    )
    .then(async (choice) => {
      if (choice === 'Exclude') await excludeNestedWorktrees(model);
      else if (choice) await context.workspaceState.update(NESTED_DISMISSED, true);
    });
}

/**
 * Polls for agent processes and other VS Code windows, keeps this window's own presence
 * heartbeat fresh, and notifies when an agent goes quiet.
 */
class ActivityMonitor implements vscode.Disposable {
  private timer?: NodeJS.Timeout;
  private busy = false;
  private readonly states = new Map<string, AgentState | undefined>();

  constructor(
    private readonly model: Model,
    private readonly presenceDir: string,
    private readonly windowId: string,
  ) {}

  restart(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    const seconds = Math.max(3, config<number>('agents.pollSeconds') ?? 10);
    this.heartbeat();
    this.tick();
    this.timer = setInterval(() => this.tick(), seconds * 1000);
  }

  heartbeat(): void {
    try {
      const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath);
      writePresence(this.presenceDir, { id: this.windowId, pid: process.pid, folders, updated: Date.now() });
    } catch {
      // Storage not writable; presence is best-effort.
    }
  }

  private async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      this.heartbeat();
      const detect = config<boolean>('agents.detect') !== false;
      const names = config<string[]>('agents.processNames') ?? DEFAULT_AGENT_NAMES;
      const agents = detect ? await findAgentProcesses(names) : [];
      const presence = readPresence(this.presenceDir);
      const changed = this.model.setActivity(agents, presence) || this.model.touchActivity();
      // active/idle depends on the clock, so it can flip without any data changing.
      if (!changed && this.model.allWorktrees().some((w) => agentState(w) !== this.states.get(w.wt.path))) this.model.notifyMetaChanged();
    } finally {
      this.busy = false;
    }
  }

  /** Fires the "agent went idle" notification on an active → idle transition. */
  checkIdle(): void {
    const notify = config<boolean>('agents.notifyWhenIdle') !== false;
    for (const w of this.model.allWorktrees()) {
      const now = agentState(w);
      const before = this.states.get(w.wt.path);
      this.states.set(w.wt.path, now);
      if (notify && before === 'active' && now === 'idle') {
        const name = w.agents[0]?.name ?? 'Agent';
        vscode.window
          .showInformationMessage(`${name} in "${w.name}" has stopped changing files. It may be finished or waiting for your input.`, 'Review Changes', 'Open Terminal', 'Open Window')
          .then((choice) => {
            if (choice === 'Review Changes') reviewWorktree(w);
            else if (choice === 'Open Terminal') openTerminal(w);
            else if (choice === 'Open Window') vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(w.wt.path), { forceNewWindow: true });
          });
      }
    }
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    try {
      removePresence(this.presenceDir, this.windowId);
    } catch {
      // ignore
    }
  }
}

class GitDirWatchers implements vscode.Disposable {
  private watchers = new Map<string, vscode.FileSystemWatcher>();

  constructor(private readonly onChange: () => void) {}

  ensure(model: Model): void {
    for (const repo of model.repos) {
      if (this.watchers.has(repo.commonDir)) continue;
      const pattern = new vscode.RelativePattern(
        vscode.Uri.file(repo.commonDir),
        '{HEAD,index,packed-refs,refs/heads/**,refs/worktree-snapshots/**,worktrees/*/HEAD,worktrees/*/index,worktrees/*/locked}',
      );
      const w = vscode.workspace.createFileSystemWatcher(pattern);
      w.onDidChange(this.onChange);
      w.onDidCreate(this.onChange);
      w.onDidDelete(this.onChange);
      this.watchers.set(repo.commonDir, w);
    }
  }

  reset(model: Model): void {
    this.dispose();
    this.ensure(model);
  }

  dispose(): void {
    for (const w of this.watchers.values()) w.dispose();
    this.watchers.clear();
  }
}

class Poller implements vscode.Disposable {
  private timer?: NodeJS.Timeout;
  constructor(
    private readonly seconds: () => number,
    private readonly tick: () => void,
  ) {}

  restart(): void {
    this.dispose();
    const seconds = this.seconds();
    if (seconds > 0) this.timer = setInterval(this.tick, Math.max(5, seconds) * 1000);
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}

function debounce(fn: () => void, ms: number): () => void {
  let t: NodeJS.Timeout | undefined;
  return () => {
    if (t) clearTimeout(t);
    t = setTimeout(fn, ms);
  };
}
