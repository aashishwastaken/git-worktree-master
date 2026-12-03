import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { WebviewContext } from './cards';
import * as g from './git';
import { LABEL_COLORS, LabelColor } from './meta';
import { Model, RepoInfo, WorktreeInfo } from './model';
import * as review from './review';
import { excludeNestedWorktrees, ignoredAtRisk, prepareWorktree, safeRemove, writeEnvFile } from './setup';
import { BaseConflictNode, CommitFileNode, CommitNode, FileNode, isStale, Node, OrphanNode, OverlapFileNode, RepoNode, SnapshotNode, WorktreeNode } from './tree';
import { gitUri } from './uris';
import { config, errorMessage, expandHome, formatBytes, isInside, plural, shellQuote, slugify } from './util';

type OpenMode = 'newWindow' | 'currentWindow' | 'addToWorkspace' | 'none';

export class Commands {
  constructor(private readonly model: Model) {}

  register(): vscode.Disposable[] {
    const cmd = (id: string, fn: (...args: any[]) => unknown) =>
      vscode.commands.registerCommand(`worktreeMaster.${id}`, async (...args: any[]) => {
        try {
          await fn.apply(this, [this.resolveArg(args[0]), ...args.slice(1)]);
        } catch (e) {
          vscode.window.showErrorMessage(`Worktrees: ${errorMessage(e)}`);
        }
      });
    return [
      cmd('useCardView', () => setViewStyle('cards')),
      cmd('useListView', () => setViewStyle('list')),
      cmd('refresh', () => {
        this.model.invalidatePullRequests();
        return this.model.refresh(true);
      }),
      cmd('create', this.create),
      cmd('openInNewWindow', (n?: Node) => this.open(n, 'newWindow')),
      cmd('openInCurrentWindow', (n?: Node) => this.open(n, 'currentWindow')),
      cmd('addToWorkspace', (n?: Node) => this.open(n, 'addToWorkspace')),
      cmd('switch', this.switchWorktree),
      cmd('remove', this.remove),
      cmd('lock', this.lock),
      cmd('unlock', this.unlock),
      cmd('move', this.move),
      cmd('prune', this.prune),
      cmd('cleanup', this.cleanup),
      cmd('openTerminal', this.openTerminal),
      cmd('startAgent', this.startAgent),
      cmd('revealInOS', async (n?: Node) => {
        const w = await this.pickWorktree(n, 'Reveal which worktree?');
        if (w) await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(w.wt.path));
      }),
      cmd('copyPath', async (n?: Node) => {
        const w = await this.pickWorktree(n, 'Copy the path of which worktree?');
        if (w) await vscode.env.clipboard.writeText(w.wt.path);
      }),
      cmd('copyBranchName', async (n?: Node) => {
        const w = await this.pickWorktree(n, 'Copy the branch of which worktree?');
        if (w?.wt.branch) await vscode.env.clipboard.writeText(w.wt.branch);
      }),
      cmd('pull', (n?: Node) => this.runInTerminal(n, 'git pull')),
      cmd('push', this.push),
      cmd('fetch', this.fetchAll),

      // Notes & labels
      cmd('setLabel', this.setLabel),
      cmd('editNote', this.editNote),
      cmd('clearLabelAndNote', this.clearMeta),

      // Review & compare
      cmd('review', async (n?: Node) => {
        const w = await this.pickWorktree(n, 'Review the changes of which worktree?', (w) => !w.missing);
        if (w) await review.reviewWorktree(w);
      }),
      cmd('compareWith', this.compareWith),
      cmd('openChange', this.openChange),
      cmd('openFile', this.openFile),
      cmd('openCommitChange', this.openCommitChange),
      cmd('openBaseConflict', (n: BaseConflictNode) => review.diffFileWithBase(n.info, n.file)),
      cmd('openOverlapFile', (n: OverlapFileNode) => review.diffFileBetween(n.info, n.other, n.file)),
      cmd('copyCommitSha', async (n: CommitNode) => vscode.env.clipboard.writeText(n.commit.sha)),
      cmd('viewCommit', this.viewCommit),

      // Pull requests
      cmd('openPullRequest', async (n?: Node) => {
        const w = await this.pickWorktree(n, 'Open the pull request of which worktree?', (w) => !!w.pr);
        if (w?.pr) await vscode.env.openExternal(vscode.Uri.parse(w.pr.url));
      }),
      cmd('createPullRequest', async (n?: Node) => {
        const w = await this.pickWorktree(n, 'Create a pull request for which worktree?', (w) => !w.missing && !!w.wt.branch && !w.pr);
        if (w) openTerminal(w).sendText(`${shellQuote(config<string>('github.ghPath') || 'gh')} pr create --web`);
      }),

      // Snapshots
      cmd('snapshot', this.takeSnapshot),
      cmd('viewSnapshot', (n: SnapshotNode) => review.viewSnapshot(n.repo.cwd, n.snapshot, n.repo.base)),
      cmd('restoreSnapshot', this.restoreSnapshot),
      cmd('deleteSnapshot', this.deleteSnapshot),

      // Housekeeping
      cmd('reattach', this.reattach),
      cmd('openOrphan', (n: OrphanNode) => openPath(n.orphan.path, 'newWindow', path.basename(n.orphan.path))),
      cmd('diskUsage', this.diskUsage),
      cmd('writeEnvFile', this.regenerateEnv),
      cmd('excludeNested', async () => {
        const n = await excludeNestedWorktrees(this.model);
        vscode.window.showInformationMessage(n ? `Excluded ${plural(n, 'nested worktree folder')} from Explorer, Search and file watching.` : 'No nested worktrees to exclude.');
      }),
    ];
  }

  /** Turns the context object sent by the card view (or its right-click menu) into a tree node. */
  private resolveArg(arg: unknown): unknown {
    const c = arg as WebviewContext | undefined;
    if (!c || typeof c !== 'object' || !('webviewSection' in c)) return arg;
    const repo = this.model.repos.find((r) => r.commonDir === c.repo);
    switch (c.webviewSection) {
      case 'worktree': {
        const w = c.path ? this.model.findByPath(c.path) : undefined;
        return w && new WorktreeNode(w);
      }
      case 'file': {
        const w = c.path ? this.model.findByPath(c.path) : undefined;
        const change = w && c.group ? w.status?.[c.group].find((f) => f.path === c.file) : undefined;
        return w && change && new FileNode(w, change);
      }
      case 'snapshot': {
        const snap = repo?.snapshots.find((s) => s.ref === c.ref);
        return repo && snap && new SnapshotNode(repo, snap);
      }
      case 'orphan': {
        const orphan = repo?.orphans.find((o) => o.path === c.path);
        return repo && orphan && new OrphanNode(repo, orphan);
      }
      case 'repo':
        return repo && new RepoNode(repo);
    }
  }

  // -------------------------------------------------------------------------
  // Pickers

  private async pickRepo(node?: Node): Promise<RepoInfo | undefined> {
    if (node instanceof RepoNode) return node.repo;
    if (node && 'info' in node) return node.info.repo;
    if (node && 'repo' in node) return node.repo;
    if (!this.model.loaded) await this.model.refresh(false);
    const repos = this.model.repos;
    if (repos.length === 0) {
      vscode.window.showWarningMessage('No Git repository is open in this window.');
      return undefined;
    }
    if (repos.length === 1) return repos[0];
    // Prefer the repo of the active editor.
    const active = vscode.window.activeTextEditor?.document.uri;
    if (active?.scheme === 'file') {
      const w = this.model.worktreeFor(active.fsPath);
      if (w) return w.repo;
    }
    const pick = await vscode.window.showQuickPick(
      repos.map((r) => ({ label: r.name, description: r.mainPath, repo: r })),
      { placeHolder: 'Select a repository' },
    );
    return pick?.repo;
  }

  private async pickWorktree(node: Node | undefined, placeHolder: string, filter: (w: WorktreeInfo) => boolean = () => true): Promise<WorktreeInfo | undefined> {
    if (node instanceof WorktreeNode) return node.info;
    if (!this.model.loaded) await this.model.refresh(false);
    const candidates = this.model.allWorktrees().filter(filter);
    if (!candidates.length) {
      vscode.window.showInformationMessage('No matching worktrees.');
      return undefined;
    }
    const multiRepo = this.model.repos.length > 1;
    const pick = await vscode.window.showQuickPick(
      candidates.map((w) => ({
        label: `$(${w.wt.isMain ? 'repo' : 'git-branch'}) ${w.name}`,
        description: `${w.meta.label ? `[${w.meta.label}] ` : ''}${multiRepo ? `${w.repo.name} · ` : ''}${w.isOpen ? 'this window · ' : ''}${w.wt.path}`,
        detail: w.meta.note,
        w,
      })),
      { placeHolder, matchOnDescription: true, matchOnDetail: true },
    );
    return pick?.w;
  }

  // -------------------------------------------------------------------------
  // Create

  private async create(node?: Node): Promise<void> {
    const repo = await this.pickRepo(node);
    if (!repo) return;

    type Mode = 'new' | 'local' | 'remote' | 'pr' | 'detached';
    const mode = await vscode.window.showQuickPick<vscode.QuickPickItem & { mode: Mode }>(
      [
        { label: '$(add) New branch', description: 'Create a new branch in a new worktree', mode: 'new' },
        { label: '$(git-branch) Existing local branch', description: 'Check out a local branch in a new worktree', mode: 'local' },
        { label: '$(cloud-download) Remote branch', description: 'Fetch and check out a remote branch', mode: 'remote' },
        { label: '$(git-pull-request) GitHub pull request', description: 'Fetch pull/<n>/head into a new worktree', mode: 'pr' },
        { label: '$(git-commit) Detached HEAD', description: 'Check out a tag/commit without a branch', mode: 'detached' },
      ],
      { placeHolder: `New worktree for ${repo.name}` },
    );
    if (!mode) return;

    const opts = await this.collectCreateOptions(repo, mode.mode);
    if (!opts) return;

    const target = await this.askPath(repo, opts.dirName);
    if (!target) return;

    const task = await vscode.window.showInputBox({
      title: `What is "${opts.label}" for? (optional)`,
      prompt: 'Saved as the worktree\'s note, and offered as the prompt if you start an agent in it. Press Enter to skip.',
      placeHolder: 'e.g. Add rate limiting to the /login endpoint',
    });
    if (task === undefined) return;

    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Creating worktree ${opts.label}…` }, async () => {
      if (opts.before) await opts.before();
      await g.addWorktree(repo.cwd, { ...opts.add, path: target });
    });
    this.model.meta.update(target, { createdAt: Date.now(), note: task.trim() || undefined });

    await this.afterCreate(repo, target, opts.label, task.trim());
  }

  private async collectCreateOptions(
    repo: RepoInfo,
    mode: 'new' | 'local' | 'remote' | 'pr' | 'detached',
  ): Promise<{ label: string; dirName: string; add: Omit<g.AddWorktreeOptions, 'path'>; before?: () => Promise<void> } | undefined> {
    const branches = await g.listBranches(repo.cwd);
    const local = new Set(branches.filter((b) => !b.remote).map((b) => b.name));
    const checkedOut = new Map(this.model.allWorktrees().filter((w) => w.repo === repo && w.wt.branch).map((w) => [w.wt.branch!, w]));

    switch (mode) {
      case 'new': {
        const name = await vscode.window.showInputBox({
          title: 'New branch name',
          prompt: 'The branch to create for the new worktree',
          placeHolder: 'feature/my-change',
          validateInput: async (v) => {
            v = v.trim();
            if (!v) return undefined;
            if (local.has(v)) return `Branch "${v}" already exists — use "Existing local branch" instead`;
            if (!(await g.isValidBranchName(repo.cwd, v))) return `"${v}" is not a valid branch name`;
            return undefined;
          },
        });
        if (!name?.trim()) return undefined;
        const base = await this.pickRef(repo, branches, `Create "${name.trim()}" from…`);
        if (!base) return undefined;
        return { label: name.trim(), dirName: name.trim(), add: { newBranch: name.trim(), ref: base } };
      }
      case 'local': {
        const items = branches
          .filter((b) => !b.remote)
          .map((b) => {
            const owner = checkedOut.get(b.name);
            return {
              label: b.name,
              description: owner ? `$(warning) checked out in ${owner.folderName}` : b.relativeDate,
              detail: b.subject,
              b,
              owner,
            };
          })
          .sort((a, b) => Number(!!a.owner) - Number(!!b.owner));
        const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Branch to check out', matchOnDetail: true });
        if (!pick) return undefined;
        if (pick.owner) {
          vscode.window.showWarningMessage(`"${pick.b.name}" is already checked out in ${pick.owner.wt.path}. A branch can only be checked out in one worktree.`);
          return undefined;
        }
        return { label: pick.b.name, dirName: pick.b.name, add: { ref: pick.b.name } };
      }
      case 'remote': {
        await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Fetching…' }, () => g.fetch(repo.cwd, ['--all', '--prune']));
        const remotes = (await g.listBranches(repo.cwd)).filter((b) => b.remote);
        const pick = await vscode.window.showQuickPick(
          remotes.map((b) => ({ label: b.name, description: b.relativeDate, detail: b.subject, b })),
          { placeHolder: 'Remote branch to check out', matchOnDetail: true },
        );
        if (!pick) return undefined;
        const localName = pick.b.name.slice(pick.b.name.indexOf('/') + 1);
        if (local.has(localName)) {
          const owner = checkedOut.get(localName);
          if (owner) {
            vscode.window.showWarningMessage(`Local branch "${localName}" is already checked out in ${owner.wt.path}.`);
            return undefined;
          }
          return { label: localName, dirName: localName, add: { ref: localName } };
        }
        return { label: localName, dirName: localName, add: { newBranch: localName, ref: pick.b.name, track: true } };
      }
      case 'pr': {
        const remotes = await g.listRemotes(repo.cwd);
        const remote = remotes.includes('origin') ? 'origin' : remotes[0];
        if (!remote) throw new Error('This repository has no remotes.');
        const num = await vscode.window.showInputBox({
          title: 'Pull request number',
          placeHolder: '123',
          validateInput: (v) => (/^\d+$/.test(v.trim()) || !v.trim() ? undefined : 'Enter a number'),
        });
        if (!num?.trim()) return undefined;
        const n = num.trim();
        const branch = `pr-${n}`;
        if (checkedOut.has(branch)) {
          vscode.window.showWarningMessage(`"${branch}" is already checked out in ${checkedOut.get(branch)!.wt.path}.`);
          return undefined;
        }
        return {
          label: branch,
          dirName: branch,
          add: { ref: branch },
          // `+` so re-running updates an existing pr-<n> branch after a force-push.
          before: () => g.fetch(repo.cwd, [remote, `+pull/${n}/head:${branch}`]),
        };
      }
      case 'detached': {
        const ref = await this.pickRef(repo, branches, 'Tag, branch or commit to check out (detached)');
        if (!ref) return undefined;
        return { label: ref, dirName: ref, add: { ref, detach: true } };
      }
    }
  }

  private async pickRef(repo: RepoInfo, branches: g.Branch[], placeHolder: string): Promise<string | undefined> {
    type Item = vscode.QuickPickItem & { ref?: string };
    const items: Item[] = [];
    if (repo.base) items.push({ label: `$(star-full) ${repo.base}`, description: 'base branch', ref: repo.base });
    items.push({ label: '$(target) HEAD', description: 'the commit checked out in this window', ref: 'HEAD' });
    items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
    for (const b of branches) {
      if (b.name === repo.base) continue;
      items.push({ label: `$(${b.remote ? 'cloud' : 'git-branch'}) ${b.name}`, description: b.relativeDate, detail: b.subject, ref: b.name });
    }

    return new Promise((resolve) => {
      const qp = vscode.window.createQuickPick<Item>();
      qp.items = items;
      qp.placeholder = `${placeHolder} (or type any tag/SHA)`;
      qp.matchOnDetail = true;
      // Let the user type any ref (a tag or SHA) that isn't in the list.
      qp.onDidChangeValue((v) => {
        const typed = v.trim();
        const custom: Item[] = typed && !items.some((i) => i.ref === typed) ? [{ label: `$(edit) ${typed}`, description: 'use this ref', ref: typed, alwaysShow: true }] : [];
        qp.items = [...custom, ...items];
      });
      let done = false;
      qp.onDidAccept(async () => {
        const ref = qp.selectedItems[0]?.ref;
        if (!ref) return;
        if (!(await g.refExists(repo.cwd, ref))) {
          vscode.window.showWarningMessage(`Unknown ref "${ref}"`);
          return;
        }
        done = true;
        resolve(ref);
        qp.hide();
      });
      qp.onDidHide(() => {
        if (!done) resolve(undefined);
        qp.dispose();
      });
      qp.show();
    });
  }

  private defaultPath(repo: RepoInfo, dirName: string): string {
    const template = config<string>('pathTemplate') || '${repoParent}/${repoName}.${branch}';
    const vars: Record<string, string> = {
      repoParent: path.dirname(repo.mainPath),
      repoRoot: repo.mainPath,
      repoName: repo.name,
      branch: slugify(dirName),
    };
    const p = expandHome(template.replace(/\$\{(\w+)\}/g, (m, k: string) => vars[k] ?? m));
    return path.resolve(repo.mainPath, p);
  }

  private async askPath(repo: RepoInfo, dirName: string): Promise<string | undefined> {
    let suggested = this.defaultPath(repo, dirName);
    for (let i = 2; fs.existsSync(suggested); i++) suggested = this.defaultPath(repo, `${dirName}-${i}`);
    const value = await vscode.window.showInputBox({
      title: 'Worktree location',
      prompt: 'Folder to create the worktree in (set "worktreeMaster.pathTemplate" to change the default)',
      value: suggested,
      valueSelection: [suggested.length - path.basename(suggested).length, suggested.length],
      validateInput: (v) => {
        const p = path.resolve(repo.mainPath, expandHome(v.trim()));
        if (!v.trim()) return 'Enter a folder';
        if (fs.existsSync(p) && fs.readdirSync(p).length > 0) return 'That folder already exists and is not empty';
        return undefined;
      },
    });
    return value?.trim() ? path.resolve(repo.mainPath, expandHome(value.trim())) : undefined;
  }

  private async afterCreate(repo: RepoInfo, target: string, label: string, task: string): Promise<void> {
    const done = await prepareWorktree(this.model, repo, target, label);

    const post = config<string>('postCreateCommand')?.trim();
    if (post) {
      const term = vscode.window.createTerminal({ name: `worktree: ${label}`, cwd: target });
      term.show(true);
      term.sendText(post);
    }

    await this.model.refresh(true);
    const info = this.model.findByPath(target);

    const mode = config<'ask' | OpenMode | 'startAgent'>('openAfterCreate') ?? 'ask';
    const summary = `Created worktree "${label}".${done.length ? ` ${capitalize(done.join('; '))}.` : ''}`;
    let choice: OpenMode | 'startAgent' = mode === 'ask' ? 'none' : mode;
    if (mode === 'ask') {
      const agent = config<string>('agents.command')?.trim();
      const buttons = ['Open in New Window', 'Open Here', ...(agent && info ? ['Start Agent'] : []), 'Add to Workspace'];
      const picked = await vscode.window.showInformationMessage(summary, ...buttons);
      choice =
        picked === 'Open in New Window'
          ? 'newWindow'
          : picked === 'Open Here'
            ? 'currentWindow'
            : picked === 'Add to Workspace'
              ? 'addToWorkspace'
              : picked === 'Start Agent'
                ? 'startAgent'
                : 'none';
    } else {
      vscode.window.showInformationMessage(summary);
    }
    if (choice === 'startAgent') {
      if (info) await this.launchAgent(info, task);
    } else if (choice !== 'none') {
      await openPath(target, choice, label);
    }
  }

  // -------------------------------------------------------------------------
  // Open / switch / agents

  private async open(node: Node | undefined, mode: OpenMode): Promise<void> {
    const w = await this.pickWorktree(node, 'Open which worktree?', (w) => !w.missing);
    if (w) await openPath(w.wt.path, mode, w.name);
  }

  private async switchWorktree(): Promise<void> {
    await this.model.refresh(true);
    const newWindowButton: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('empty-window'), tooltip: 'Open in New Window' };
    const terminalButton: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('terminal'), tooltip: 'Open Terminal' };
    type Item = vscode.QuickPickItem & { w?: WorktreeInfo; create?: boolean };
    const multiRepo = this.model.repos.length > 1;
    const items: Item[] = [{ label: '$(add) Create New Worktree…', create: true, alwaysShow: true }];
    for (const w of this.model.allWorktrees().filter((w) => !w.missing)) {
      const changes = w.status ? g.changeCount(w.status) : 0;
      const bits = [
        w.meta.label && `[${w.meta.label}]`,
        w.agents.length && `${w.agents[0].name} running`,
        w.isOpen && 'this window',
        w.otherWindows && 'open in another window',
        changes && plural(changes, 'change'),
        w.aheadOfBase && w.wt.branch !== w.repo.base && `${w.aheadOfBase} ahead of ${w.repo.base}`,
        w.pr && `PR #${w.pr.number} ${w.pr.state.toLowerCase()}`,
        w.meta.note,
      ].filter(Boolean);
      items.push({
        label: `$(${w.agents.length ? 'hubot' : w.isOpen ? 'pass-filled' : w.wt.isMain ? 'repo' : 'git-branch'}) ${w.name}`,
        description: (multiRepo ? `${w.repo.name} · ` : '') + w.wt.path,
        detail: bits.join(' · ') || undefined,
        buttons: [newWindowButton, terminalButton],
        w,
      });
    }
    const qp = vscode.window.createQuickPick<Item>();
    qp.items = items;
    qp.placeholder = 'Switch to worktree (Enter opens here; use the buttons for a new window or terminal)';
    qp.matchOnDescription = true;
    qp.matchOnDetail = true;
    qp.onDidTriggerItemButton(async (e) => {
      qp.hide();
      if (!e.item.w) return;
      if (e.button === newWindowButton) await openPath(e.item.w.wt.path, 'newWindow', e.item.w.name);
      else openTerminal(e.item.w);
    });
    qp.onDidAccept(async () => {
      const item = qp.selectedItems[0];
      qp.hide();
      if (item?.create) await vscode.commands.executeCommand('worktreeMaster.create');
      else if (item?.w && !item.w.isOpen) await openPath(item.w.wt.path, 'currentWindow', item.w.name);
    });
    qp.onDidHide(() => qp.dispose());
    qp.show();
  }

  private async openTerminal(node?: Node): Promise<void> {
    const w = await this.pickWorktree(node, 'Open a terminal in which worktree?', (w) => !w.missing);
    if (w) openTerminal(w);
  }

  private async startAgent(node?: Node): Promise<void> {
    const w = await this.pickWorktree(node, 'Start an agent in which worktree?', (w) => !w.missing);
    if (!w) return;
    if (w.agents.length) {
      const go = await vscode.window.showWarningMessage(
        `${w.agents[0].name} is already running in "${w.name}". Two agents in one worktree will edit the same files.`,
        { modal: true },
        'Start Another Anyway',
      );
      if (!go) return;
    }
    const prompt = await vscode.window.showInputBox({
      title: `Start ${config<string>('agents.command') || 'agent'} in ${w.name}`,
      prompt: 'Initial prompt (optional). Defaults to the worktree note.',
      value: w.meta.note ?? '',
    });
    if (prompt === undefined) return;
    if (prompt.trim() && !w.meta.note) {
      this.model.meta.update(w.wt.path, { note: prompt.trim() });
      this.model.notifyMetaChanged();
    }
    await this.launchAgent(w, prompt.trim());
  }

  private async launchAgent(w: WorktreeInfo, prompt: string): Promise<void> {
    const command = config<string>('agents.command')?.trim();
    if (!command) {
      const open = await vscode.window.showWarningMessage('Set "worktreeMaster.agents.command" (e.g. claude, codex, aider) to start agents.', 'Open Settings');
      if (open) await vscode.commands.executeCommand('workbench.action.openSettings', 'worktreeMaster.agents.command');
      return;
    }
    const quoted = prompt ? shellQuote(prompt) : '';
    const line = command.includes('${prompt}') ? command.replace('${prompt}', quoted) : `${command}${quoted ? ` ${quoted}` : ''}`;
    const term = vscode.window.createTerminal({ name: `agent: ${w.name}`, cwd: w.wt.path, iconPath: new vscode.ThemeIcon('hubot') });
    term.show();
    term.sendText(line);
  }

  // -------------------------------------------------------------------------
  // Notes & labels

  private async setLabel(node?: Node): Promise<void> {
    const w = await this.pickWorktree(node, 'Label which worktree?');
    if (!w) return;
    const suggestions = ['wip', 'review', 'ready to merge', 'blocked', 'experiment', 'agent'];
    const used = new Set(this.model.allWorktrees().map((x) => x.meta.label).filter((l): l is string => !!l));
    const labels = [...new Set([...used, ...suggestions])];
    type Item = vscode.QuickPickItem & { value?: string };
    const base: Item[] = [
      ...labels.map((l) => ({ label: l, description: used.has(l) ? 'in use' : '', value: l })),
      { label: '', kind: vscode.QuickPickItemKind.Separator },
      { label: '$(close) Remove label', value: '' },
    ];
    const picked = await new Promise<string | undefined>((resolve) => {
      const qp = vscode.window.createQuickPick<Item>();
      qp.items = base;
      qp.placeholder = `Label for ${w.name} (pick one or type a new one)`;
      qp.onDidChangeValue((v) => {
        const typed = v.trim();
        qp.items = typed && !labels.includes(typed) ? [{ label: `$(tag) ${typed}`, description: 'new label', value: typed, alwaysShow: true }, ...base] : base;
      });
      let done = false;
      qp.onDidAccept(() => {
        done = true;
        resolve(qp.selectedItems[0]?.value);
        qp.hide();
      });
      qp.onDidHide(() => {
        if (!done) resolve(undefined);
        qp.dispose();
      });
      qp.show();
    });
    if (picked === undefined) return;
    const label = picked || undefined;
    let color: LabelColor | undefined = w.meta.color;
    if (label) {
      const c = await vscode.window.showQuickPick(
        [{ label: 'No color', color: undefined }, ...LABEL_COLORS.map((c) => ({ label: `$(circle-filled) ${c}`, color: c }))] as (vscode.QuickPickItem & { color?: LabelColor })[],
        { placeHolder: 'Color for the worktree icon' },
      );
      if (c) color = c.color;
    } else {
      color = undefined;
    }
    this.model.meta.update(w.wt.path, { label: label?.trim() || undefined, color });
    this.model.notifyMetaChanged();
  }

  private async editNote(node?: Node): Promise<void> {
    const w = await this.pickWorktree(node, 'Edit the note of which worktree?');
    if (!w) return;
    const note = await vscode.window.showInputBox({
      title: `Note for ${w.name}`,
      prompt: 'What this worktree is for, who/what is working in it, what is left to do… (empty to remove)',
      value: w.meta.note ?? '',
    });
    if (note === undefined) return;
    this.model.meta.update(w.wt.path, { note: note.trim() || undefined });
    this.model.notifyMetaChanged();
  }

  private async clearMeta(node?: Node): Promise<void> {
    const w = await this.pickWorktree(node, 'Clear the label and note of which worktree?', (w) => !!(w.meta.label || w.meta.note || w.meta.color));
    if (!w) return;
    this.model.meta.update(w.wt.path, { label: undefined, color: undefined, note: undefined });
    this.model.notifyMetaChanged();
  }

  // -------------------------------------------------------------------------
  // Compare

  private async compareWith(node?: Node): Promise<void> {
    const a = await this.pickWorktree(node, 'Compare which worktree?', (w) => !w.missing);
    if (!a) return;
    type Item = vscode.QuickPickItem & { w?: WorktreeInfo; ref?: string };
    const items: Item[] = [];
    for (const w of a.repo.worktrees) {
      if (w === a || w.missing) continue;
      const changes = w.status ? g.changeCount(w.status) : 0;
      items.push({
        label: `$(${w.agents.length ? 'hubot' : 'git-branch'}) ${w.name}`,
        description: `worktree${changes ? ` · ${plural(changes, 'uncommitted change')}` : ''}`,
        detail: w.meta.note,
        w,
      });
    }
    items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
    if (a.repo.base) items.push({ label: `$(star-full) ${a.repo.base}`, description: 'base branch (full diff, not just this branch\'s changes)', ref: a.repo.base });
    items.push({ label: '$(git-commit) HEAD', description: 'uncommitted changes only', ref: 'HEAD' });
    items.push({ label: '$(edit) Other branch, tag or commit…', ref: '' });
    const pick = await vscode.window.showQuickPick(items, { placeHolder: `Compare ${a.name} (working tree) with…`, matchOnDetail: true });
    if (!pick) return;
    if (pick.w) {
      // Left = the other side, right = the worktree we started from.
      await review.compareWorktrees(pick.w, a);
      return;
    }
    let ref = pick.ref;
    if (ref === '') {
      ref = (await vscode.window.showInputBox({ title: 'Ref to compare with', placeHolder: 'origin/main, v1.2.0, abc1234' }))?.trim();
      if (!ref) return;
      if (!(await g.refExists(a.wt.path, ref))) throw new Error(`Unknown ref "${ref}"`);
    }
    await review.compareWithRef(a, ref!, `${ref} ↔ ${a.name}`);
  }

  // -------------------------------------------------------------------------
  // Remove / cleanup

  private async remove(node?: Node): Promise<void> {
    const w = await this.pickWorktree(node, 'Remove which worktree?', (w) => !w.wt.isMain);
    if (!w) return;
    if (w.wt.isMain) {
      vscode.window.showWarningMessage('The main worktree cannot be removed.');
      return;
    }
    if (w.wt.locked) {
      const unlock = await vscode.window.showWarningMessage(
        `"${w.name}" is locked${w.wt.lockReason ? ` (${w.wt.lockReason})` : ''}. Unlock it first?`,
        { modal: true },
        'Unlock',
      );
      if (unlock !== 'Unlock') return;
      await g.unlockWorktree(w.repo.cwd, w.wt.path);
    }

    let status: g.WorktreeStatus | undefined;
    if (!w.missing) status = await g.getStatus(w.wt.path).catch(() => undefined);
    const changes = status ? g.changeCount(status) : 0;
    const ignored = await ignoredAtRisk(w);
    const snapshots = config<boolean>('snapshotBeforeRemove') !== false;

    const warnings: string[] = [];
    if (w.agents.length) warnings.push(`⚠ ${w.agents.map((a) => a.name).join(', ')} is still running in it.`);
    if (w.otherWindows) warnings.push(`It is open in ${plural(w.otherWindows, 'other VS Code window')}.`);
    if (w.isOpen) warnings.push('It is open in this window.');
    const atRisk = [changes && plural(changes, 'uncommitted change'), ignored.saveable.length && `ignored files (${preview(ignored.saveable)})`].filter(Boolean).join(' and ');
    if (atRisk) {
      warnings.push(snapshots ? `Its ${atRisk} will be saved as a snapshot you can restore later.` : `Its ${atRisk} will be permanently deleted.`);
    }
    if (ignored.tooBig.length) warnings.push(`Too big to snapshot, will be deleted: ${preview(ignored.tooBig)}.`);
    if (w.wt.branch) {
      if (status?.upstream && status.ahead) warnings.push(`Branch "${w.wt.branch}" has ${plural(status.ahead, 'unpushed commit')}.`);
      else if (!status?.upstream && w.aheadOfBase) warnings.push(`Branch "${w.wt.branch}" was never pushed and has ${plural(w.aheadOfBase, 'commit')} not in ${w.repo.base}.`);
      if (w.pr) warnings.push(`PR #${w.pr.number} is ${w.pr.state.toLowerCase()}.`);
      warnings.push('The branch is kept unless you choose to delete it; if it isn\'t merged, its tip is saved as a snapshot first.');
    }

    const actions = w.wt.branch ? ['Remove Worktree', 'Remove & Delete Branch'] : ['Remove Worktree'];
    const choice = await vscode.window.showWarningMessage(`Remove worktree "${w.name}"?`, { modal: true, detail: [w.wt.path, ...warnings].join('\n\n') }, ...actions);
    if (!choice) return;

    const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Removing ${w.name}…` }, () =>
      safeRemove(w, { deleteBranch: choice !== 'Remove Worktree', saveWork: !!atRisk, ignored, force: changes > 0 }),
    );
    this.model.meta.delete(w.wt.path);

    if (w.isOpen) {
      // Remove the dead folder(s) from this window.
      const folders = vscode.workspace.workspaceFolders ?? [];
      const idx = folders.findIndex((f) => isInside(f.uri.fsPath, w.wt.path));
      if (folders.length > 1 && idx >= 0) {
        vscode.workspace.updateWorkspaceFolders(idx, 1);
      } else {
        const main = w.repo.worktrees.find((x) => x.wt.isMain && !x.wt.bare);
        const go = main && (await vscode.window.showInformationMessage(`Removed "${w.name}". Open the main worktree in this window?`, 'Open Main Worktree'));
        if (go && main) await openPath(main.wt.path, 'currentWindow', main.name);
      }
    }
    await this.model.refresh(true);
    if (result.snapshot || result.branchSnapshot) {
      vscode.window.showInformationMessage(`Removed "${w.name}". Saved ${[result.snapshot && 'uncommitted work', result.branchSnapshot && 'the unmerged branch tip'].filter(Boolean).join(' and ')} under Snapshots.`);
    }
  }

  private async cleanup(node?: Node): Promise<void> {
    const repo = await this.pickRepo(node);
    if (!repo) return;
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Checking for merged and stale worktrees…' }, async () => {
      await g.fetch(repo.cwd, ['--prune']).catch(() => undefined);
      this.model.invalidatePullRequests();
      await this.model.refresh(true);
    });
    const fresh = this.model.repos.find((r) => r.commonDir === repo.commonDir) ?? repo;
    const recent = Date.now() - 3_600_000;

    type Item = vscode.QuickPickItem & { w: WorktreeInfo };
    const items: Item[] = [];
    for (const w of fresh.worktrees) {
      if (w.wt.isMain || w.wt.locked || w.isOpen || w.agents.length || w.otherWindows) continue;
      let reason: string | undefined;
      let picked = false;
      if (w.missing) {
        [reason, picked] = ['$(warning) folder is missing', true];
      } else if (!w.status || g.changeCount(w.status) > 0) {
        continue; // Dirty worktrees are never offered here; remove them individually.
      } else if (w.pr?.state === 'MERGED') {
        [reason, picked] = [`$(git-merge) PR #${w.pr.number} merged`, true];
      } else if (w.aheadOfBase === 0 && (w.meta.createdAt ?? 0) < recent) {
        [reason, picked] = [`$(check) no commits outside ${fresh.base}`, true];
      } else if (w.upstreamGone) {
        [reason, picked] = ['$(cloud) remote branch deleted (probably merged)', true];
      } else if (w.pr?.state === 'CLOSED') {
        reason = `$(git-pull-request-closed) PR #${w.pr.number} closed without merging`;
      } else if (isStale(w)) {
        reason = `$(history) no activity for ${Math.round((Date.now() - w.lastActivity!) / 86_400_000)} days`;
      }
      if (!reason) continue;
      const extra = w.aheadOfBase ? ` · ${plural(w.aheadOfBase, 'commit')} not in ${fresh.base} (tip will be snapshotted)` : '';
      items.push({ label: w.name, description: w.wt.path, detail: reason + extra + (w.meta.size ? ` · ${formatBytes(w.meta.size)}` : ''), picked, w });
    }
    if (!items.length) {
      vscode.window.showInformationMessage(
        `Nothing to clean up in ${fresh.name}. Worktrees that are open, have an agent running, are locked, or have uncommitted changes are never offered.`,
      );
      return;
    }
    const picks = await vscode.window.showQuickPick(items, {
      canPickMany: true,
      placeHolder: 'Select worktrees to remove (merged ones are preselected; dirty, open, locked and agent-busy worktrees are not listed)',
      matchOnDetail: true,
    });
    if (!picks?.length) return;
    const delBranches = await vscode.window.showWarningMessage(
      `Remove ${plural(picks.length, 'worktree')}?`,
      { modal: true, detail: `${picks.map((p) => p.w.wt.path).join('\n')}\n\nUnmerged branch tips and ignored files that can't be regenerated are saved as snapshots first.` },
      'Remove Worktrees & Branches',
      'Remove Worktrees Only',
    );
    if (!delBranches) return;

    const failures: string[] = [];
    let saved = 0;
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Removing worktrees…' }, async (progress) => {
      for (const { w } of picks) {
        progress.report({ message: w.name, increment: 100 / picks.length });
        try {
          const ignored = await ignoredAtRisk(w);
          const r = await safeRemove(w, { deleteBranch: delBranches === 'Remove Worktrees & Branches', saveWork: ignored.saveable.length > 0, ignored, force: false });
          if (r.snapshot || r.branchSnapshot) saved++;
          this.model.meta.delete(w.wt.path);
        } catch (e) {
          failures.push(`${w.name}: ${errorMessage(e)}`);
        }
      }
    });
    await this.model.refresh(true);
    const savedMsg = saved ? ` ${plural(saved, 'snapshot')} saved.` : '';
    if (failures.length) vscode.window.showErrorMessage(`Some worktrees could not be removed:\n${failures.join('\n')}`);
    else vscode.window.showInformationMessage(`Removed ${plural(picks.length, 'worktree')}.${savedMsg}`);
  }

  private async prune(node?: Node): Promise<void> {
    const repo = await this.pickRepo(node);
    if (!repo) return;
    const dry = (await g.pruneWorktrees(repo.cwd, true)).trim();
    if (!dry) {
      vscode.window.showInformationMessage('Nothing to prune — every worktree folder still exists.');
      return;
    }
    const ok = await vscode.window.showWarningMessage('Prune stale worktree records?', { modal: true, detail: dry }, 'Prune');
    if (ok !== 'Prune') return;
    await g.pruneWorktrees(repo.cwd, false);
    await this.model.refresh(true);
  }

  // -------------------------------------------------------------------------
  // Snapshots

  private async takeSnapshot(node?: Node): Promise<void> {
    const w = await this.pickWorktree(node, 'Snapshot the uncommitted work of which worktree?', (w) => !w.missing);
    if (!w) return;
    const ignored = await ignoredAtRisk(w);
    const sha = await g.snapshotWorktree(w.wt.path, w.name, ignored.saveable);
    await this.model.refresh();
    vscode.window.showInformationMessage(sha ? `Saved a snapshot of "${w.name}" (${sha.slice(0, 7)}). The worktree was not changed.` : `"${w.name}" has nothing to snapshot.`);
  }

  private async restoreSnapshot(node: SnapshotNode): Promise<void> {
    const { repo, snapshot } = node;
    const original = snapshot.ref.split('/').slice(-2, -1)[0].replace(/^branch-/, '');
    const local = new Set((await g.listBranches(repo.cwd)).filter((b) => !b.remote).map((b) => b.name));
    let suggestion = snapshot.kind === 'branch' ? original : `restored/${original}`;
    for (let i = 2; local.has(suggestion); i++) suggestion = `${snapshot.kind === 'branch' ? original : `restored/${original}`}-${i}`;
    const branch = await vscode.window.showInputBox({
      title: 'Restore snapshot as a new worktree',
      prompt: snapshot.kind === 'branch' ? 'Branch name to recreate' : 'New branch for the restored work (it will appear as uncommitted changes)',
      value: suggestion,
      validateInput: async (v) => (local.has(v.trim()) ? 'Branch already exists' : (await g.isValidBranchName(repo.cwd, v.trim())) ? undefined : 'Invalid branch name'),
    });
    if (!branch?.trim()) return;
    const target = await this.askPath(repo, branch.trim());
    if (!target) return;
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Restoring snapshot…' }, () => g.restoreSnapshot(repo.cwd, snapshot, target, branch.trim()));
    const keep = await vscode.window.showInformationMessage(`Restored into ${target}. Delete the snapshot?`, 'Delete Snapshot', 'Keep It');
    if (keep === 'Delete Snapshot') await g.deleteSnapshot(repo.cwd, snapshot.ref);
    await this.afterCreate(repo, target, branch.trim(), '');
  }

  private async deleteSnapshot(node: SnapshotNode): Promise<void> {
    const ok = await vscode.window.showWarningMessage(
      `Delete snapshot "${node.snapshot.subject.replace(/^\[worktree\]\s*/, '')}" (${node.snapshot.relativeDate})?`,
      { modal: true, detail: 'Its contents become unreachable and will eventually be garbage-collected by git.' },
      'Delete',
    );
    if (ok !== 'Delete') return;
    await g.deleteSnapshot(node.repo.cwd, node.snapshot.ref);
    await this.model.refresh();
  }

  // -------------------------------------------------------------------------
  // Housekeeping

  private async reattach(node?: OrphanNode): Promise<void> {
    let target = node;
    if (!target) {
      const all = this.model.repos.flatMap((r) => r.orphans.map((o) => new OrphanNode(r, o)));
      if (!all.length) {
        vscode.window.showInformationMessage('No orphaned worktree folders found.');
        return;
      }
      target = (await vscode.window.showQuickPick(all.map((n) => ({ label: path.basename(n.orphan.path), description: n.orphan.path, n })), { placeHolder: 'Re-attach which folder?' }))?.n;
      if (!target) return;
    }
    const { repo, orphan } = target;
    const folder = path.basename(orphan.path);
    if (orphan.record) {
      // Its worktree record still exists; only the .git file is broken, so restore the link as it was.
      await g.relinkWorktree(repo.cwd, orphan.path, orphan.record);
      await this.model.refresh(true);
      const w = this.model.findByPath(orphan.path);
      vscode.window.showInformationMessage(`Repaired ${folder}${w ? ` (on ${w.name})` : ''}. Its worktree record was intact, so nothing else changed.`);
      return;
    }
    const branches = await g.listBranches(repo.cwd);
    const checkedOut = new Set(repo.worktrees.map((w) => w.wt.branch).filter(Boolean));
    const local = new Set(branches.filter((b) => !b.remote).map((b) => b.name));

    // Rank branches by how many words they share with the folder name ("repo.swapped-roles" → "fix/accreditation-swapped-roles").
    const words = folder.replace(new RegExp(`^${repo.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[.-]?`), '').toLowerCase().split(/[^a-z0-9]+/).filter((x) => x.length > 1);
    const score = (name: string) => words.filter((w) => name.toLowerCase().includes(w)).length;
    type Item = vscode.QuickPickItem & { add?: Omit<g.AddWorktreeOptions, 'path'>; custom?: boolean };
    const items: Item[] = branches
      .filter((b) => !(b.remote ? local.has(b.name.slice(b.name.indexOf('/') + 1)) : checkedOut.has(b.name)))
      .map((b) => ({ b, s: score(b.name) }))
      .sort((x, y) => y.s - x.s)
      .map(({ b, s }) => {
        const localName = b.name.slice(b.name.indexOf('/') + 1);
        return {
          label: `$(${b.remote ? 'cloud' : 'git-branch'}) ${b.name}`,
          description: `${s ? '$(star-full) matches folder name · ' : ''}${b.relativeDate}`,
          detail: b.subject,
          add: b.remote ? { newBranch: localName, ref: b.name, track: true } : { ref: b.name },
        };
      });
    items.push({ label: '$(git-commit) Detached at a commit or tag…', custom: true, alwaysShow: true });
    const pick = await vscode.window.showQuickPick(items, {
      placeHolder: `Re-attach ${folder} to which branch? Its files are kept; git will show their differences from that branch as changes.`,
      matchOnDetail: true,
    });
    if (!pick) return;
    let add = pick.add;
    if (pick.custom) {
      const ref = (await vscode.window.showInputBox({ title: 'Commit, tag or ref', placeHolder: 'origin/main, v1.2.0, abc1234' }))?.trim();
      if (!ref) return;
      if (!(await g.refExists(repo.cwd, ref))) throw new Error(`Unknown ref "${ref}"`);
      add = { ref, detach: true };
    }
    if (!add) return;
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Re-attaching ${folder}…` }, () => g.reattachWorktree(repo.cwd, orphan.path, add!));
    await this.model.refresh(true);
    const status = await g.getStatus(orphan.path);
    const n = g.changeCount(status);
    const choice = await vscode.window.showInformationMessage(
      `Re-attached ${folder} to ${add.newBranch ?? add.ref}. ${n ? `Git sees ${plural(n, 'change')} against it — review before committing or removing.` : 'Its files match that branch exactly.'}`,
      'Review Changes',
    );
    const w = this.model.findByPath(orphan.path);
    if (choice && w) await review.reviewWorktree(w);
  }

  private async diskUsage(node?: Node): Promise<void> {
    const repo = await this.pickRepo(node);
    if (!repo) return;
    const targets = repo.worktrees.filter((w) => !w.missing);
    const sizes: { w: WorktreeInfo; size: number }[] = [];
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Measuring worktrees…', cancellable: true }, async (progress, token) => {
      for (const w of targets) {
        if (token.isCancellationRequested) break;
        progress.report({ message: w.folderName, increment: 100 / targets.length });
        const size = await g.diskUsage(w.wt.path);
        this.model.meta.update(w.wt.path, { size, sizeAt: Date.now() });
        sizes.push({ w, size });
      }
    });
    this.model.notifyMetaChanged();
    const linked = sizes.filter((s) => !s.w.wt.isMain);
    const total = linked.reduce((n, s) => n + s.size, 0);
    const largest = [...linked].sort((a, b) => b.size - a.size).slice(0, 3).map((s) => `${s.w.name} ${formatBytes(s.size)}`);
    const choice = await vscode.window.showInformationMessage(
      `Linked worktrees use ${formatBytes(total)}${largest.length ? ` (largest: ${largest.join(', ')})` : ''}. Sizes are now shown in the Worktrees view.`,
      'Clean Up…',
    );
    if (choice) await this.cleanup(new RepoNode(repo));
  }

  private async regenerateEnv(node?: Node): Promise<void> {
    if (!config<string>('env.file')?.trim()) {
      const open = await vscode.window.showWarningMessage('Set "worktreeMaster.env.file" (e.g. .env.worktree) first.', 'Open Settings');
      if (open) await vscode.commands.executeCommand('workbench.action.openSettings', 'worktreeMaster.env');
      return;
    }
    const w = await this.pickWorktree(node, 'Write the env file for which worktree?', (w) => !w.missing);
    if (!w) return;
    const file = await writeEnvFile(this.model, w.repo, w.wt.path, w.wt.branch ?? w.folderName);
    this.model.notifyMetaChanged();
    if (file) await vscode.window.showTextDocument(vscode.Uri.file(path.join(w.wt.path, file)), { preview: true });
  }

  // -------------------------------------------------------------------------
  // Lock / move

  private async lock(node?: Node): Promise<void> {
    const w = await this.pickWorktree(node, 'Lock which worktree?', (w) => !w.wt.isMain && !w.wt.locked);
    if (!w) return;
    const reason = await vscode.window.showInputBox({ title: `Lock ${w.name}`, prompt: 'Optional reason (locked worktrees are protected from remove/prune)' });
    if (reason === undefined) return;
    await g.lockWorktree(w.repo.cwd, w.wt.path, reason.trim() || undefined);
    await this.model.refresh();
  }

  private async unlock(node?: Node): Promise<void> {
    const w = await this.pickWorktree(node, 'Unlock which worktree?', (w) => w.wt.locked);
    if (!w) return;
    await g.unlockWorktree(w.repo.cwd, w.wt.path);
    await this.model.refresh();
  }

  private async move(node?: Node): Promise<void> {
    const w = await this.pickWorktree(node, 'Move which worktree?', (w) => !w.wt.isMain && !w.missing);
    if (!w) return;
    if (w.isOpen || w.agents.length) {
      vscode.window.showWarningMessage(`"${w.name}" is in use (${w.isOpen ? 'open in this window' : `${w.agents[0].name} is running`}). Close it before moving it.`);
      return;
    }
    const to = await vscode.window.showInputBox({
      title: `Move ${w.name}`,
      value: w.wt.path,
      valueSelection: [w.wt.path.length - w.folderName.length, w.wt.path.length],
      validateInput: (v) => (fs.existsSync(path.resolve(expandHome(v.trim()))) ? 'That path already exists' : undefined),
    });
    if (!to?.trim()) return;
    const dest = path.resolve(expandHome(to.trim()));
    await g.moveWorktree(w.repo.cwd, w.wt.path, dest);
    this.model.meta.move(w.wt.path, dest);
    await this.model.refresh();
  }

  // -------------------------------------------------------------------------
  // Remote operations (run in a terminal so credential prompts work)

  private async runInTerminal(node: Node | undefined, command: string): Promise<void> {
    const w = await this.pickWorktree(node, `Run "${command}" in which worktree?`, (w) => !w.missing);
    if (!w) return;
    const term = openTerminal(w);
    term.sendText(command);
  }

  private async push(node?: Node): Promise<void> {
    const w = await this.pickWorktree(node, 'Push which worktree?', (w) => !w.missing && !!w.wt.branch);
    if (!w?.wt.branch) return;
    const status = await g.getStatus(w.wt.path);
    let command = 'git push';
    if (!status.upstream) {
      const remotes = await g.listRemotes(w.repo.cwd);
      const remote = remotes.includes('origin') ? 'origin' : remotes[0];
      if (!remote) throw new Error('This repository has no remotes.');
      command = `git push -u ${remote} ${shellQuote(w.wt.branch)}`;
    }
    openTerminal(w).sendText(command);
  }

  private async fetchAll(node?: Node): Promise<void> {
    const repo = await this.pickRepo(node);
    if (!repo) return;
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Fetching ${repo.name}…` }, () => g.fetch(repo.cwd, ['--all', '--prune']));
    this.model.invalidatePullRequests();
    await this.model.refresh(true);
  }

  // -------------------------------------------------------------------------
  // Diffs

  private async openChange(node: FileNode): Promise<void> {
    const { info, change } = node;
    const cwd = info.wt.path;
    const abs = vscode.Uri.file(path.join(cwd, change.path));
    const name = path.basename(change.path);
    switch (change.group) {
      case 'untracked':
      case 'conflicts':
        await vscode.commands.executeCommand('vscode.open', abs);
        return;
      case 'staged': {
        const left = gitUri(cwd, change.origPath ?? change.path, change.status === 'A' ? undefined : 'HEAD');
        const right = gitUri(cwd, change.path, change.status === 'D' ? undefined : '');
        await vscode.commands.executeCommand('vscode.diff', left, right, `${name} (Staged) — ${info.name}`);
        return;
      }
      case 'unstaged': {
        const left = gitUri(cwd, change.path, '');
        const right = change.status === 'D' ? gitUri(cwd, change.path, undefined) : abs;
        await vscode.commands.executeCommand('vscode.diff', left, right, `${name} (Working Tree) — ${info.name}`);
        return;
      }
    }
  }

  private async openFile(node: FileNode | CommitFileNode): Promise<void> {
    const rel = node instanceof FileNode ? node.change.path : node.file.path;
    const abs = path.join(node.info.wt.path, rel);
    if (!fs.existsSync(abs)) {
      vscode.window.showWarningMessage(`${rel} doesn't exist in the working tree.`);
      return;
    }
    await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(abs));
  }

  private async openCommitChange(node: CommitFileNode): Promise<void> {
    const { info, commit, file } = node;
    const cwd = info.wt.path;
    const left = gitUri(cwd, file.origPath ?? file.path, file.status === 'A' ? undefined : `${commit.sha}^`);
    const right = gitUri(cwd, file.path, file.status === 'D' ? undefined : commit.sha);
    await vscode.commands.executeCommand('vscode.diff', left, right, `${path.basename(file.path)} (${commit.shortSha}) — ${info.name}`);
  }

  private async viewCommit(node: CommitNode): Promise<void> {
    const message = await g.commitMessage(node.info.wt.path, node.commit.sha);
    const doc = await vscode.workspace.openTextDocument({
      content: `commit ${node.commit.sha}\nAuthor: ${node.commit.author}\nDate:   ${node.commit.date}\n\n${message}\n`,
      language: 'git-commit',
    });
    await vscode.window.showTextDocument(doc, { preview: true });
  }
}

// ---------------------------------------------------------------------------

async function setViewStyle(style: 'list' | 'cards'): Promise<void> {
  await vscode.workspace.getConfiguration('worktreeMaster').update('viewStyle', style, vscode.ConfigurationTarget.Global);
}

export async function openPath(p: string, mode: OpenMode, name: string): Promise<void> {
  const uri = vscode.Uri.file(p);
  switch (mode) {
    case 'newWindow':
      await vscode.commands.executeCommand('vscode.openFolder', uri, { forceNewWindow: true });
      break;
    case 'currentWindow':
      await vscode.commands.executeCommand('vscode.openFolder', uri, { forceReuseWindow: true });
      break;
    case 'addToWorkspace': {
      const folders = vscode.workspace.workspaceFolders ?? [];
      if (folders.some((f) => f.uri.fsPath === p)) return;
      vscode.workspace.updateWorkspaceFolders(folders.length, 0, { uri, name });
      break;
    }
  }
}

export function openTerminal(w: WorktreeInfo): vscode.Terminal {
  const name = `wt: ${w.name}`;
  const existing = vscode.window.terminals.find((t) => t.name === name && t.exitStatus === undefined);
  const term = existing ?? vscode.window.createTerminal({ name, cwd: w.wt.path, iconPath: new vscode.ThemeIcon('git-branch') });
  term.show();
  return term;
}

function preview(items: string[], n = 4): string {
  return items.slice(0, n).join(', ') + (items.length > n ? `, +${items.length - n} more` : '');
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
