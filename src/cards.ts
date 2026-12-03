// Card layout for the Worktrees view: a webview that renders the same model as the tree,
// with colours, icons and inline actions. Buttons and the right-click menu run the same
// commands as the tree, passing a small context object that Commands resolves to a node.
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import * as g from './git';
import { prBadge } from './github';
import { Model, RepoInfo, WorktreeInfo } from './model';
import { agentState, commitRange, isStale } from './tree';
import { config, formatBytes, timeAgo } from './util';

export const CARDS_VIEW_ID = 'worktreeMaster.cards';

/** Commands the webview may run. Anything else it sends is ignored. */
const ALLOWED = new Set([
  'create',
  'switch',
  'refresh',
  'cleanup',
  'diskUsage',
  'useListView',
  'openInNewWindow',
  'openInCurrentWindow',
  'openTerminal',
  'startAgent',
  'review',
  'compareWith',
  'openPullRequest',
  'createPullRequest',
  'setLabel',
  'editNote',
  'remove',
  'openChange',
  'reattach',
  'openOrphan',
  'viewSnapshot',
  'restoreSnapshot',
  'deleteSnapshot',
]);

export interface WebviewContext {
  webviewSection: 'worktree' | 'file' | 'snapshot' | 'orphan' | 'repo';
  path?: string;
  repo?: string;
  group?: g.ChangeGroup;
  file?: string;
  ref?: string;
}

export class CardsViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private view?: vscode.WebviewView;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly model: Model,
  ) {
    this.disposables.push(model.onDidChange(() => this.post()));
  }

  get visible(): boolean {
    return !!this.view?.visible;
  }

  set badge(badge: vscode.ViewBadge | undefined) {
    if (this.view) this.view.badge = badge;
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    this.disposables.push(
      view.webview.onDidReceiveMessage((m) => this.onMessage(m)),
      view.onDidChangeVisibility(() => view.visible && this.model.refresh(true)),
    );
    if (!this.model.loaded) this.model.refresh(true);
  }

  private onMessage(m: { type: string; command?: string; context?: WebviewContext }): void {
    if (m.type === 'ready') this.post();
    else if (m.type === 'run' && m.command && ALLOWED.has(m.command)) {
      vscode.commands.executeCommand(`worktreeMaster.${m.command}`, m.context);
    }
  }

  private post(): void {
    if (!this.view) return;
    const folders = vscode.workspace.workspaceFolders?.length ?? 0;
    this.view.webview.postMessage({
      type: 'state',
      state: {
        loaded: this.model.loaded,
        empty: !folders ? 'Open a folder that is inside a Git repository to manage its worktrees.' : this.model.loaded && !this.model.repos.length ? 'None of the folders open in this window are inside a Git repository.' : undefined,
        multiRepo: this.model.repos.length > 1,
        repos: this.model.repos.map(repoDto),
      },
    });
  }

  private html(webview: vscode.Webview, media: vscode.Uri): string {
    const nonce = crypto.randomBytes(16).toString('base64');
    const uri = (...p: string[]) => webview.asWebviewUri(vscode.Uri.joinPath(media, ...p));
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${uri('codicons', 'codicon.css')}" rel="stylesheet">
<link href="${uri('cards.css')}" rel="stylesheet">
<title>Worktrees</title>
</head>
<body data-vscode-context='{"preventDefaultContextMenuItems": true}'>
<div class="toolbar">
  <div class="search"><i class="codicon codicon-search"></i><input id="filter" type="text" placeholder="Filter by branch, label, note, agent…" aria-label="Filter worktrees"></div>
</div>
<main id="root" aria-live="polite"><p class="muted center">Loading worktrees…</p></main>
<script nonce="${nonce}" src="${uri('cards.js')}"></script>
</body>
</html>`;
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}

// ---------------------------------------------------------------------------
// Plain data for the webview (WorktreeInfo has cycles and VS Code objects).

function repoDto(repo: RepoInfo) {
  return {
    id: repo.commonDir,
    name: repo.name,
    base: repo.base,
    worktrees: repo.worktrees.map(worktreeDto),
    snapshots: repo.snapshots.map((s) => ({
      ref: s.ref,
      kind: s.kind,
      title: s.kind === 'branch' ? s.ref.split('/').slice(-2, -1)[0].replace(/^branch-/, '') : s.subject.replace(/^\[worktree\]\s*/, ''),
      ago: s.relativeDate,
    })),
    orphans: repo.orphans.map((o) => ({ path: o.path, name: o.path.split(/[\\/]/).pop(), reason: o.reason, repairable: !!o.record })),
  };
}

function worktreeDto(w: WorktreeInfo) {
  const s = w.status;
  const state = agentState(w);
  const files = s ? [...s.conflicts, ...s.staged, ...s.unstaged, ...s.untracked] : [];
  const range = commitRange(w);
  return {
    path: w.wt.path,
    name: w.name,
    folderName: w.folderName,
    isMain: w.wt.isMain,
    isOpen: w.isOpen,
    missing: w.missing,
    locked: w.wt.locked,
    detached: w.wt.detached,
    hasBranch: !!w.wt.branch,
    label: w.meta.label,
    color: w.meta.color,
    note: w.meta.note,
    origin: w.origin,
    agents: w.agents.map((a) => ({ name: a.name, pid: a.pid })),
    agentState: state,
    otherWindows: w.otherWindows,
    changeCount: s ? g.changeCount(s) : undefined,
    counts: s ? { conflicts: s.conflicts.length, staged: s.staged.length, unstaged: s.unstaged.length, untracked: s.untracked.length } : undefined,
    files: files.slice(0, 200).map((c) => ({ group: c.group, path: c.path, status: c.status })),
    moreFiles: Math.max(0, files.length - 200),
    upstream: s?.upstream,
    ahead: s?.ahead ?? 0,
    behind: s?.behind ?? 0,
    aheadOfBase: w.wt.branch !== w.repo.base ? w.aheadOfBase : undefined,
    commitsLabel: range?.label,
    pr: w.pr ? { number: w.pr.number, title: w.pr.title, state: w.pr.state, isDraft: w.pr.isDraft, checks: w.pr.checks, badge: prBadge(w.pr), summary: w.pr.checksSummary } : undefined,
    upstreamGone: w.upstreamGone,
    conflictsWithBase: w.conflictsWithBase ?? [],
    overlaps: w.overlaps.map((o) => ({ name: o.other.name, files: o.files.length })),
    stale: isStale(w),
    lastActivity: w.lastActivity ? timeAgo(w.lastActivity) : undefined,
    lastCommit: w.lastCommit ? { subject: w.lastCommit.subject, ago: w.lastCommit.relativeDate } : undefined,
    size: w.meta.size !== undefined && config<boolean>('showDiskUsage') ? formatBytes(w.meta.size) : undefined,
    error: w.error,
  };
}
