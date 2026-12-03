import * as path from 'path';
import * as vscode from 'vscode';
import * as g from './git';
import { prBadge } from './github';
import { LabelColor } from './meta';
import { Model, Overlap, RepoInfo, WorktreeInfo } from './model';
import { fileUri, statusText } from './uris';
import { config, errorMessage, formatBytes, plural, timeAgo } from './util';

export class RepoNode {
  readonly kind = 'repo';
  constructor(readonly repo: RepoInfo) {}
}
export class WorktreeNode {
  readonly kind = 'worktree';
  constructor(readonly info: WorktreeInfo) {}
}
export type GroupKind = g.ChangeGroup | 'commits' | 'radar';
export class GroupNode {
  readonly kind = 'group';
  constructor(readonly info: WorktreeInfo, readonly group: GroupKind) {}
}
export class FileNode {
  readonly kind = 'file';
  constructor(readonly info: WorktreeInfo, readonly change: g.FileChange) {}
}
export class CommitNode {
  readonly kind = 'commit';
  constructor(readonly info: WorktreeInfo, readonly commit: g.Commit, readonly unpushed: boolean) {}
}
export class CommitFileNode {
  readonly kind = 'commitFile';
  constructor(readonly info: WorktreeInfo, readonly commit: g.Commit, readonly file: g.CommitFile) {}
}
/** A file that would conflict with the base branch. */
export class BaseConflictNode {
  readonly kind = 'baseConflict';
  constructor(readonly info: WorktreeInfo, readonly file: string) {}
}
export class OverlapNode {
  readonly kind = 'overlap';
  constructor(readonly info: WorktreeInfo, readonly overlap: Overlap) {}
}
export class OverlapFileNode {
  readonly kind = 'overlapFile';
  constructor(readonly info: WorktreeInfo, readonly other: WorktreeInfo, readonly file: string) {}
}
export class SnapshotsNode {
  readonly kind = 'snapshots';
  constructor(readonly repo: RepoInfo) {}
}
export class SnapshotNode {
  readonly kind = 'snapshot';
  constructor(readonly repo: RepoInfo, readonly snapshot: g.Snapshot) {}
}
export class OrphansNode {
  readonly kind = 'orphans';
  constructor(readonly repo: RepoInfo) {}
}
export class OrphanNode {
  readonly kind = 'orphan';
  constructor(readonly repo: RepoInfo, readonly orphan: g.OrphanedWorktree) {}
}
export class InfoNode {
  readonly kind = 'info';
  constructor(
    readonly label: string,
    readonly icon = 'info',
    readonly tooltip?: string | vscode.MarkdownString,
    readonly command?: vscode.Command,
    readonly contextValue = 'info',
    readonly description?: string,
  ) {}
}

export type Node =
  | RepoNode
  | WorktreeNode
  | GroupNode
  | FileNode
  | CommitNode
  | CommitFileNode
  | BaseConflictNode
  | OverlapNode
  | OverlapFileNode
  | SnapshotsNode
  | SnapshotNode
  | OrphansNode
  | OrphanNode
  | InfoNode;

const GROUP_LABELS: Record<g.ChangeGroup, string> = {
  conflicts: 'Merge Conflicts',
  staged: 'Staged Changes',
  unstaged: 'Changes',
  untracked: 'Untracked',
};

const LABEL_THEME_COLORS: Record<LabelColor, string> = {
  red: 'charts.red',
  orange: 'charts.orange',
  yellow: 'charts.yellow',
  green: 'charts.green',
  blue: 'charts.blue',
  purple: 'charts.purple',
};

/** What the "commits" group compares against: the base branch, or the upstream when there is no base. */
export function commitRange(info: WorktreeInfo): { range: string; label: string } | undefined {
  if (info.repo.base && info.aheadOfBase !== undefined && info.wt.branch !== info.repo.base) {
    return { range: `${info.repo.base}..HEAD`, label: `Commits not in ${info.repo.base}` };
  }
  if (info.status?.upstream) return { range: '@{upstream}..HEAD', label: 'Unpushed Commits' };
  return undefined;
}

function commitCount(info: WorktreeInfo): number {
  const r = commitRange(info);
  if (!r) return 0;
  return r.range.startsWith('@') ? info.status?.ahead ?? 0 : info.aheadOfBase ?? 0;
}

export type AgentState = 'active' | 'idle';

/** An agent is "active" if the worktree changed recently, otherwise "idle" (thinking, or waiting for you). */
export function agentState(info: WorktreeInfo, now = Date.now()): AgentState | undefined {
  if (!info.agents.length) return undefined;
  const activeMs = (config<number>('agents.activeSeconds') ?? 60) * 1000;
  return info.lastActivity && now - info.lastActivity < activeMs ? 'active' : 'idle';
}

export function isStale(info: WorktreeInfo, now = Date.now()): boolean {
  const days = config<number>('staleAfterDays') ?? 14;
  return days > 0 && !info.wt.isMain && !info.agents.length && !!info.lastActivity && now - info.lastActivity > days * 86_400_000;
}

function hasRadar(info: WorktreeInfo): boolean {
  return !!info.conflictsWithBase?.length || info.overlaps.length > 0;
}

export class WorktreeTreeProvider implements vscode.TreeDataProvider<Node> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<Node | undefined | void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  constructor(private readonly model: Model) {
    model.onDidChange(() => this._onDidChangeTreeData.fire());
  }

  getTreeItem(node: Node): vscode.TreeItem {
    switch (node.kind) {
      case 'repo':
        return this.repoItem(node.repo);
      case 'worktree':
        return this.worktreeItem(node.info);
      case 'group':
        return this.groupItem(node);
      case 'file':
        return this.fileItem(node);
      case 'commit':
        return this.commitItem(node);
      case 'commitFile':
        return this.commitFileItem(node);
      case 'baseConflict': {
        const item = new vscode.TreeItem(fileUri(path.join(node.info.wt.path, node.file), 'U'));
        item.label = path.basename(node.file);
        item.description = `conflicts with ${node.info.repo.base}${dirOf(node.file)}`;
        item.tooltip = `${node.file}\nChanged on both this branch and ${node.info.repo.base}; merging/rebasing will conflict.\nClick to compare.`;
        item.command = { command: 'worktreeMaster.openBaseConflict', title: 'Compare', arguments: [node] };
        item.contextValue = 'baseConflict';
        return item;
      }
      case 'overlap': {
        const { other, files } = node.overlap;
        const item = new vscode.TreeItem(`Also changed in ${other.name}`, vscode.TreeItemCollapsibleState.Collapsed);
        item.id = `wt:${node.info.wt.path}:overlap:${other.wt.path}`;
        item.iconPath = new vscode.ThemeIcon('git-compare', new vscode.ThemeColor('list.warningForeground'));
        item.description = plural(files.length, 'file');
        item.tooltip = `${node.info.name} and ${other.name} both modify:\n${files.slice(0, 20).join('\n')}${files.length > 20 ? '\n…' : ''}\n\nWhichever merges second will likely need conflict resolution.`;
        item.contextValue = 'overlap';
        return item;
      }
      case 'overlapFile': {
        const item = new vscode.TreeItem(fileUri(path.join(node.info.wt.path, node.file), 'M'));
        item.id = `wt:${node.info.wt.path}:overlap:${node.other.wt.path}:${node.file}`;
        item.label = path.basename(node.file);
        item.description = dirOf(node.file).replace(/^ · /, '');
        item.tooltip = `${node.file}\nClick to compare ${node.info.name} ↔ ${node.other.name}`;
        item.command = { command: 'worktreeMaster.openOverlapFile', title: 'Compare', arguments: [node] };
        item.contextValue = 'overlapFile';
        return item;
      }
      case 'snapshots': {
        const item = new vscode.TreeItem('Snapshots', vscode.TreeItemCollapsibleState.Collapsed);
        item.id = `repo:${node.repo.commonDir}:snapshots`;
        item.iconPath = new vscode.ThemeIcon('archive');
        item.description = `${node.repo.snapshots.length} · recoverable work`;
        item.tooltip = 'Uncommitted work and deleted branch tips saved automatically before worktrees/branches were removed. Stored as local refs under refs/worktree-snapshots/ (not pushed).';
        item.contextValue = 'snapshots';
        return item;
      }
      case 'snapshot':
        return this.snapshotItem(node);
      case 'orphans': {
        const item = new vscode.TreeItem('Orphaned Folders', vscode.TreeItemCollapsibleState.Expanded);
        item.id = `repo:${node.repo.commonDir}:orphans`;
        item.iconPath = new vscode.ThemeIcon('debug-disconnect', new vscode.ThemeColor('list.warningForeground'));
        item.description = `${node.repo.orphans.length} · lost their git link`;
        item.tooltip = new vscode.MarkdownString(
          `These folders were worktrees of **${escapeMd(node.repo.name)}**, but their worktree record in \`.git/worktrees\` is gone (or their \`.git\` file is broken). ` +
            'Git ignores them: their changes are invisible, and any repo that contains them sees every file as untracked.\n\n' +
            'Right-click → **Re-attach** to reconnect a folder to a branch without touching its files.',
        );
        item.contextValue = 'orphans';
        return item;
      }
      case 'orphan': {
        const o = node.orphan;
        const item = new vscode.TreeItem(path.basename(o.path));
        item.id = `orphan:${o.path}`;
        item.iconPath = new vscode.ThemeIcon('debug-disconnect');
        item.description = o.reason === 'missing-record' ? 'worktree record missing' : o.record ? '.git file broken · record intact, repairable' : '.git file empty or broken';
        item.tooltip = `${o.path}\n${o.gitdir ? `.git points to ${o.gitdir} (does not exist)` : '.git file has no gitdir'}\n\nFiles are intact. Re-attach to make git track it again.`;
        item.contextValue = 'orphan';
        return item;
      }
      case 'info': {
        const item = new vscode.TreeItem(node.label);
        item.iconPath = new vscode.ThemeIcon(node.icon);
        item.tooltip = node.tooltip;
        item.command = node.command;
        item.description = node.description;
        item.contextValue = node.contextValue;
        return item;
      }
    }
  }

  async getChildren(node?: Node): Promise<Node[]> {
    if (!node) {
      if (!this.model.loaded) await this.model.refresh(true);
      const repos = this.model.repos;
      if (repos.length === 1) return this.repoChildren(repos[0]);
      return repos.map((r) => new RepoNode(r));
    }
    switch (node.kind) {
      case 'repo':
        return this.repoChildren(node.repo);
      case 'worktree':
        return this.worktreeChildren(node.info);
      case 'group':
        return this.groupChildren(node);
      case 'commit':
        try {
          return (await g.commitFiles(node.info.wt.path, node.commit.sha)).map((f) => new CommitFileNode(node.info, node.commit, f));
        } catch (e) {
          return [new InfoNode(errorMessage(e), 'error')];
        }
      case 'overlap':
        return node.overlap.files.map((f) => new OverlapFileNode(node.info, node.overlap.other, f));
      case 'snapshots':
        return node.repo.snapshots.map((s) => new SnapshotNode(node.repo, s));
      case 'orphans':
        return node.repo.orphans.map((o) => new OrphanNode(node.repo, o));
      default:
        return [];
    }
  }

  private repoChildren(repo: RepoInfo): Node[] {
    if (repo.error) return [new InfoNode(repo.error, 'error')];
    const nodes: Node[] = repo.worktrees.map((w) => new WorktreeNode(w));
    if (repo.orphans.length) nodes.push(new OrphansNode(repo));
    if (repo.snapshots.length) nodes.push(new SnapshotsNode(repo));
    return nodes;
  }

  private worktreeChildren(info: WorktreeInfo): Node[] {
    if (info.missing) {
      return [new InfoNode('Folder is missing — run "Prune Missing Worktrees" to clean up', 'warning', info.wt.prunableReason)];
    }
    if (info.error) return [new InfoNode(info.error, 'error')];
    const nodes: Node[] = [];
    const meta = info.meta;
    if (meta.note) {
      nodes.push(new InfoNode(meta.note.split('\n')[0], 'note', meta.note, { command: 'worktreeMaster.editNote', title: 'Edit Note', arguments: [new WorktreeNode(info)] }, 'note'));
    }
    for (const a of info.agents) {
      const state = agentState(info);
      const since = info.lastActivity ? `last change ${timeAgo(info.lastActivity)}` : 'no changes yet';
      nodes.push(
        new InfoNode(
          `${a.name} ${state === 'active' ? 'working' : 'idle'}`,
          state === 'active' ? 'loading~spin' : 'hubot',
          `${a.name} (pid ${a.pid}) is running in ${a.cwd}\n${since}${state === 'idle' ? '\nIdle = no file changes recently. It may be thinking or waiting for your input.' : ''}`,
          undefined,
          'agent',
          `pid ${a.pid} · ${since}`,
        ),
      );
    }
    if (info.pr) {
      const pr = info.pr;
      const md = new vscode.MarkdownString(undefined, true);
      md.appendMarkdown(`**#${pr.number} ${escapeMd(pr.title)}**\n\n${pr.state}${pr.isDraft ? ' (draft)' : ''} · checks: ${pr.checksSummary}${pr.reviewDecision ? ` · review: ${pr.reviewDecision.toLowerCase().replace(/_/g, ' ')}` : ''}\n\n${pr.url}`);
      const icon = pr.state === 'MERGED' ? 'git-merge' : pr.state === 'CLOSED' ? 'git-pull-request-closed' : pr.isDraft ? 'git-pull-request-draft' : 'git-pull-request';
      nodes.push(new InfoNode(`${prBadge(pr)}  ${pr.title}`, icon, md, { command: 'vscode.open', title: 'Open PR', arguments: [vscode.Uri.parse(pr.url)] }, 'pr'));
    }
    const s = info.status;
    if (!s) {
      nodes.push(new InfoNode('Loading…', 'loading~spin'));
      return nodes;
    }
    if (hasRadar(info)) nodes.push(new GroupNode(info, 'radar'));
    for (const group of ['conflicts', 'staged', 'unstaged', 'untracked'] as const) {
      if (s[group].length) nodes.push(new GroupNode(info, group));
    }
    if (commitCount(info) > 0) nodes.push(new GroupNode(info, 'commits'));
    if (!g.changeCount(s) && commitCount(info) === 0) {
      const base = info.repo.base && info.wt.branch !== info.repo.base ? `, nothing ahead of ${info.repo.base}` : '';
      nodes.push(new InfoNode(`Clean — no uncommitted changes${base}`, 'check'));
    }
    return nodes;
  }

  private async groupChildren(node: GroupNode): Promise<Node[]> {
    const { info, group } = node;
    if (group === 'radar') {
      return [...(info.conflictsWithBase ?? []).map((f) => new BaseConflictNode(info, f)), ...info.overlaps.map((o) => new OverlapNode(info, o))];
    }
    if (group !== 'commits') {
      const limit = config<number>('maxFilesPerGroup') ?? 500;
      const changes = info.status?.[group] ?? [];
      const nodes: Node[] = changes.slice(0, limit).map((c) => new FileNode(info, c));
      if (changes.length > limit) nodes.push(new InfoNode(`…and ${changes.length - limit} more`, 'ellipsis'));
      return nodes;
    }
    const r = commitRange(info);
    if (!r) return [];
    try {
      const limit = config<number>('maxCommits') ?? 100;
      const [commits, unpushed] = await Promise.all([
        g.listCommits(info.wt.path, r.range, limit),
        info.status?.upstream ? g.revList(info.wt.path, '@{upstream}..HEAD') : Promise.resolve(undefined),
      ]);
      const unpushedSet = new Set(unpushed ?? []);
      // Without an upstream nothing has been pushed (at least not from this branch).
      const nodes: Node[] = commits.map((c) => new CommitNode(info, c, unpushed ? unpushedSet.has(c.sha) : true));
      const total = commitCount(info);
      if (total > commits.length) nodes.push(new InfoNode(`…and ${total - commits.length} more`, 'ellipsis'));
      return nodes;
    } catch (e) {
      return [new InfoNode(errorMessage(e), 'error')];
    }
  }

  // -------------------------------------------------------------------------

  private repoItem(repo: RepoInfo): vscode.TreeItem {
    const item = new vscode.TreeItem(repo.name, vscode.TreeItemCollapsibleState.Expanded);
    item.id = `repo:${repo.commonDir}`;
    item.iconPath = new vscode.ThemeIcon('repo');
    item.description = plural(repo.worktrees.length, 'worktree');
    item.tooltip = `${repo.mainPath}${repo.base ? `\nBase branch: ${repo.base}` : ''}`;
    item.contextValue = 'repo';
    return item;
  }

  private worktreeItem(info: WorktreeInfo): vscode.TreeItem {
    const { wt, status, meta } = info;
    const item = new vscode.TreeItem(info.name, vscode.TreeItemCollapsibleState.Collapsed);
    item.id = `wt:${wt.path}`;

    const changes = status ? g.changeCount(status) : 0;
    const state = agentState(info);
    const parts: string[] = [];
    if (meta.label) parts.push(`[${meta.label}]`);
    if (state) parts.push(`${info.agents[0].name} ${state === 'active' ? 'working' : 'idle'}`);
    if (info.isOpen) parts.push('this window');
    if (info.otherWindows) parts.push(info.otherWindows === 1 ? 'open in another window' : `open in ${info.otherWindows} windows`);
    if (info.folderName !== info.name && !info.folderName.endsWith(info.name.replace(/\//g, '-'))) parts.push(info.folderName);
    if (changes) parts.push(`✎${changes}`);
    if (info.aheadOfBase && wt.branch !== info.repo.base) parts.push(`+${info.aheadOfBase}`);
    if (status?.upstream && (status.ahead || status.behind)) parts.push(`↑${status.ahead} ↓${status.behind}`);
    if (info.pr) parts.push(prBadge(info.pr));
    else if (info.upstreamGone) parts.push('upstream gone');
    if (info.conflictsWithBase?.length) parts.push(`⚠ conflicts with ${info.repo.base}`);
    else if (info.overlaps.length) parts.push(`⚠ overlaps ${info.overlaps.length === 1 ? info.overlaps[0].other.name : `${info.overlaps.length} worktrees`}`);
    if (isStale(info)) parts.push(`stale ${timeAgo(info.lastActivity!)}`);
    if (meta.size !== undefined && config<boolean>('showDiskUsage')) parts.push(formatBytes(meta.size));
    item.description = parts.join(' · ');

    let icon = wt.isMain ? 'repo' : wt.detached ? 'git-commit' : 'git-branch';
    if (wt.locked) icon = 'lock';
    if (state === 'active') icon = 'loading~spin';
    else if (state === 'idle') icon = 'hubot';
    if (info.missing) icon = 'warning';
    const color = info.missing
      ? 'list.warningForeground'
      : meta.color
        ? LABEL_THEME_COLORS[meta.color]
        : info.isOpen
          ? 'charts.green'
          : changes
            ? 'gitDecoration.modifiedResourceForeground'
            : undefined;
    item.iconPath = new vscode.ThemeIcon(icon, color ? new vscode.ThemeColor(color) : undefined);
    item.tooltip = worktreeTooltip(info);

    const flags = [
      wt.isMain ? 'wt-main' : 'wt-linked',
      info.isOpen ? 'wt-open' : 'wt-closed',
      wt.locked ? 'wt-locked' : 'wt-unlocked',
      info.missing ? 'wt-missing' : 'wt-present',
      wt.branch ? 'wt-branch' : 'wt-detached',
      info.pr ? 'wt-pr' : 'wt-nopr',
      meta.label || meta.color || meta.note ? 'wt-meta' : 'wt-nometa',
    ];
    item.contextValue = `worktree ${flags.join(' ')}`;
    return item;
  }

  private groupItem(node: GroupNode): vscode.TreeItem {
    const { info, group } = node;
    if (group === 'radar') {
      const base = info.conflictsWithBase?.length ?? 0;
      const item = new vscode.TreeItem('Conflict Radar', vscode.TreeItemCollapsibleState.Expanded);
      item.id = `wt:${info.wt.path}:radar`;
      item.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('list.warningForeground'));
      item.description = [base && `${plural(base, 'file')} conflict with ${info.repo.base}`, info.overlaps.length && `overlaps ${plural(info.overlaps.length, 'worktree')}`]
        .filter(Boolean)
        .join(' · ');
      item.tooltip = 'Problems to expect when this branch is merged: files that conflict with the base branch (predicted with git merge-tree) and files other worktrees also modify.';
      item.contextValue = 'group-radar';
      return item;
    }
    if (group === 'commits') {
      const r = commitRange(info)!;
      const item = new vscode.TreeItem(r.label, vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `wt:${info.wt.path}:commits`;
      item.iconPath = new vscode.ThemeIcon('git-commit');
      const unpushed = info.status?.upstream ? info.status.ahead : undefined;
      item.description = `${commitCount(info)}${unpushed ? ` · ${unpushed} unpushed` : ''}${info.status?.upstream ? '' : ' · no upstream'}`;
      item.contextValue = 'group-commits';
      return item;
    }
    const files = info.status?.[group] ?? [];
    const item = new vscode.TreeItem(GROUP_LABELS[group], group === 'untracked' ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded);
    item.id = `wt:${info.wt.path}:${group}`;
    item.description = String(files.length);
    item.iconPath = new vscode.ThemeIcon(group === 'conflicts' ? 'warning' : group === 'staged' ? 'diff-added' : group === 'untracked' ? 'question' : 'diff-modified');
    item.contextValue = `group-${group}`;
    return item;
  }

  private fileItem(node: FileNode): vscode.TreeItem {
    const { info, change } = node;
    const abs = path.join(info.wt.path, change.path);
    const item = new vscode.TreeItem(fileUri(abs, change.status));
    item.id = `wt:${info.wt.path}:${change.group}:${change.path}`;
    item.label = path.basename(change.path);
    const dir = path.dirname(change.path);
    item.description = dir === '.' ? '' : dir;
    item.tooltip = `${change.path}${change.origPath ? ` ← ${change.origPath}` : ''}\n${statusText(change.status)} (${GROUP_LABELS[change.group]})`;
    item.command = { command: 'worktreeMaster.openChange', title: 'Open Changes', arguments: [node] };
    item.contextValue = change.status === 'D' ? 'file file-deleted' : 'file';
    return item;
  }

  private commitItem(node: CommitNode): vscode.TreeItem {
    const { commit } = node;
    const item = new vscode.TreeItem(commit.subject, vscode.TreeItemCollapsibleState.Collapsed);
    item.id = `wt:${node.info.wt.path}:commit:${commit.sha}`;
    item.description = `${commit.shortSha} · ${commit.author}, ${commit.relativeDate}`;
    item.iconPath = new vscode.ThemeIcon(node.unpushed ? 'cloud-upload' : 'git-commit');
    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown(`**${escapeMd(commit.subject)}**\n\n`);
    md.appendMarkdown(`$(git-commit) \`${commit.shortSha}\` · ${escapeMd(commit.author)} · ${new Date(commit.date).toLocaleString()} (${commit.relativeDate})\n\n`);
    md.appendMarkdown(node.unpushed ? '$(cloud-upload) Not pushed' : '$(cloud) Pushed');
    item.tooltip = md;
    item.contextValue = 'commit';
    return item;
  }

  private commitFileItem(node: CommitFileNode): vscode.TreeItem {
    const { info, commit, file } = node;
    const item = new vscode.TreeItem(fileUri(path.join(info.wt.path, file.path), file.status));
    item.id = `wt:${info.wt.path}:commit:${commit.sha}:${file.path}`;
    item.label = path.basename(file.path);
    const dir = path.dirname(file.path);
    item.description = dir === '.' ? '' : dir;
    item.tooltip = `${file.path}${file.origPath ? ` ← ${file.origPath}` : ''}\n${statusText(file.status)} in ${commit.shortSha}`;
    item.command = { command: 'worktreeMaster.openCommitChange', title: 'Open Changes', arguments: [node] };
    item.contextValue = 'commitFile';
    return item;
  }

  private snapshotItem(node: SnapshotNode): vscode.TreeItem {
    const s = node.snapshot;
    const label = s.subject.replace(/^\[worktree\]\s*/, '') || s.ref.split('/').slice(-2, -1)[0];
    const item = new vscode.TreeItem(s.kind === 'branch' ? s.ref.split('/').slice(-2, -1)[0].replace(/^branch-/, '') : label);
    item.id = s.ref;
    item.iconPath = new vscode.ThemeIcon(s.kind === 'branch' ? 'git-branch' : 'archive');
    item.description = `${s.kind === 'branch' ? 'deleted branch tip' : 'uncommitted work'} · ${s.relativeDate}`;
    item.tooltip = `${s.ref}\n${s.sha}\n${s.date}\n\nRight-click to restore it as a new worktree, view its changes, or delete it.`;
    item.contextValue = `snapshot snapshot-${s.kind}`;
    item.command = { command: 'worktreeMaster.viewSnapshot', title: 'View Snapshot', arguments: [node] };
    return item;
  }
}

function dirOf(file: string): string {
  const dir = path.dirname(file);
  return dir === '.' ? '' : ` · ${dir}`;
}

function escapeMd(s: string): string {
  return s.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');
}

function worktreeTooltip(info: WorktreeInfo): vscode.MarkdownString {
  const { wt, status, meta } = info;
  const md = new vscode.MarkdownString(undefined, true);
  md.appendMarkdown(`**${escapeMd(info.name)}**${meta.label ? ` \\[${escapeMd(meta.label)}\\]` : ''}${wt.isMain ? ' (main worktree)' : ''}${info.isOpen ? ' — open in this window' : ''}\n\n`);
  md.appendMarkdown(`$(folder) \`${wt.path}\`${info.origin ? ` · created by ${info.origin}` : ''}\n\n`);
  if (meta.note) md.appendMarkdown(`$(note) ${escapeMd(meta.note)}\n\n`);
  for (const a of info.agents) md.appendMarkdown(`$(hubot) ${a.name} running (pid ${a.pid})${info.lastActivity ? `, last change ${timeAgo(info.lastActivity)}` : ''}\n\n`);
  if (info.otherWindows) md.appendMarkdown(`$(window) Open in ${plural(info.otherWindows, 'other window')}\n\n`);
  if (info.missing) md.appendMarkdown(`$(warning) Folder is missing${wt.prunableReason ? `: ${escapeMd(wt.prunableReason)}` : ''}\n\n`);
  if (wt.locked) md.appendMarkdown(`$(lock) Locked${wt.lockReason ? `: ${escapeMd(wt.lockReason)}` : ''}\n\n`);
  if (status) {
    const counts = [
      status.conflicts.length && `${status.conflicts.length} conflicted`,
      status.staged.length && `${status.staged.length} staged`,
      status.unstaged.length && `${status.unstaged.length} modified`,
      status.untracked.length && `${status.untracked.length} untracked`,
    ].filter(Boolean);
    md.appendMarkdown(`$(edit) ${counts.length ? counts.join(', ') : 'No uncommitted changes'}\n\n`);
    if (status.upstream) {
      md.appendMarkdown(`$(cloud) \`${status.upstream}\`: ${status.ahead} ahead, ${status.behind} behind${info.upstreamGone ? ' — **deleted on remote**' : ''}\n\n`);
    } else if (wt.branch) {
      md.appendMarkdown('$(cloud) No upstream (branch not published)\n\n');
    }
    if (info.repo.base && info.aheadOfBase !== undefined && wt.branch !== info.repo.base) {
      md.appendMarkdown(`$(git-compare) vs \`${info.repo.base}\`: ${info.aheadOfBase} ahead, ${info.behindBase ?? 0} behind\n\n`);
    }
  }
  if (info.pr) md.appendMarkdown(`$(git-pull-request) [#${info.pr.number}](${info.pr.url}) ${escapeMd(info.pr.title)} — ${info.pr.state.toLowerCase()}, checks: ${info.pr.checksSummary}\n\n`);
  if (info.conflictsWithBase?.length) md.appendMarkdown(`$(warning) ${plural(info.conflictsWithBase.length, 'file')} will conflict with \`${info.repo.base}\`\n\n`);
  for (const o of info.overlaps) md.appendMarkdown(`$(warning) Overlaps \`${escapeMd(o.other.name)}\` on ${plural(o.files.length, 'file')}\n\n`);
  if (meta.slot !== undefined) md.appendMarkdown(`$(plug) Port slot ${meta.slot}\n\n`);
  if (meta.size !== undefined) md.appendMarkdown(`$(database) ${formatBytes(meta.size)} on disk\n\n`);
  if (info.lastCommit) {
    const c = info.lastCommit;
    md.appendMarkdown(`$(git-commit) \`${c.shortSha}\` ${escapeMd(c.subject)} — ${escapeMd(c.author)}, ${c.relativeDate}\n\n`);
  }
  if (info.lastActivity) md.appendMarkdown(`$(history) Last activity ${timeAgo(info.lastActivity)}`);
  return md;
}
