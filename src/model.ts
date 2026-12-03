import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { AgentProcess, lastActivity, WindowPresence, worktreeOrigin } from './agents';
import * as g from './git';
import { fetchPullRequests, indexByBranch, PullRequest } from './github';
import { MetaStore, WorktreeMeta } from './meta';
import { config, isInside, samePath } from './util';

export interface RepoInfo {
  /** A path inside the repo to run repo-level git commands from. */
  cwd: string;
  commonDir: string;
  /** Path of the main worktree (or the bare repo). */
  mainPath: string;
  name: string;
  base?: string;
  worktrees: WorktreeInfo[];
  snapshots: g.Snapshot[];
  /** Folders that used to be worktrees of this repo but lost their git link. */
  orphans: g.OrphanedWorktree[];
  prError?: string;
  error?: string;
}

export interface Overlap {
  other: WorktreeInfo;
  files: string[];
}

export interface WorktreeInfo {
  repo: RepoInfo;
  wt: g.Worktree;
  /** Branch name, or `(detached abc1234)`. */
  name: string;
  folderName: string;
  /** One of this window's workspace folders lives in this worktree. */
  isOpen: boolean;
  missing: boolean;
  meta: WorktreeMeta;
  /** "Claude Code", "Cursor", ... when the path looks tool-created. */
  origin?: string;
  gitDir?: string;
  status?: g.WorktreeStatus;
  lastCommit?: g.Commit;
  /** Commits on HEAD that are not in the repo's base branch. */
  aheadOfBase?: number;
  behindBase?: number;
  upstreamGone?: boolean;
  /** Files this branch changed relative to the merge-base with the base branch. */
  changedVsBase?: string[];
  /** Files that would conflict when merging the base branch in. */
  conflictsWithBase?: string[];
  /** Other worktrees touching the same files (committed or not). */
  overlaps: Overlap[];
  lastActivity?: number;
  pr?: PullRequest;
  agents: AgentProcess[];
  /** Number of other VS Code windows with this worktree open. */
  otherWindows: number;
  error?: string;
}

export function worktreeLabel(wt: g.Worktree): string {
  if (wt.branch) return wt.branch;
  return wt.head ? `(detached ${wt.head.slice(0, 7)})` : '(unknown)';
}

/** Files a worktree touches: committed relative to base plus uncommitted. */
export function touchedFiles(w: WorktreeInfo): Set<string> {
  const files = new Set(w.changedVsBase ?? []);
  if (w.status) for (const c of [...w.status.staged, ...w.status.unstaged, ...w.status.untracked, ...w.status.conflicts]) files.add(c.path);
  return files;
}

const PR_TTL_MS = 120_000;

/**
 * Holds the worktrees of every repository open in this window. Loads are
 * serialized and coalesced, so callers can call `refresh()` as often as they like.
 */
export class Model implements vscode.Disposable {
  private _repos: RepoInfo[] = [];
  private _loaded = false;
  private current: Promise<void> = Promise.resolve();
  private queued?: Promise<void>;
  private queuedDetailed = false;
  private readonly prCache = new Map<string, { at: number; prs?: Map<string, PullRequest>; error?: string }>();
  private agents: AgentProcess[] = [];
  private presence: WindowPresence[] = [];
  private readonly _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChange = this._onDidChange.event;

  /** `wantDetails`: whether loads should include per-worktree status (expensive). */
  constructor(
    private readonly wantDetails: () => boolean,
    readonly meta: MetaStore,
    private readonly windowId: string,
  ) {}

  get repos(): readonly RepoInfo[] {
    return this._repos;
  }

  get loaded(): boolean {
    return this._loaded;
  }

  allWorktrees(): WorktreeInfo[] {
    return this._repos.flatMap((r) => r.worktrees);
  }

  /** The worktree that owns `fsPath` (deepest match, so nested worktrees win). */
  worktreeFor(fsPath: string): WorktreeInfo | undefined {
    let best: WorktreeInfo | undefined;
    for (const w of this.allWorktrees()) {
      if (isInside(fsPath, w.wt.path) && (!best || w.wt.path.length > best.wt.path.length)) best = w;
    }
    return best;
  }

  findByPath(p: string): WorktreeInfo | undefined {
    return this.allWorktrees().find((w) => samePath(w.wt.path, p));
  }

  /** Forget cached PR data so the next detailed load asks GitHub again. */
  invalidatePullRequests(): void {
    this.prCache.clear();
  }

  refresh(detailed = this.wantDetails()): Promise<void> {
    if (this.queued) {
      this.queuedDetailed ||= detailed;
      return this.queued;
    }
    this.queuedDetailed = detailed;
    const p = this.current.then(() => {
      this.queued = undefined;
      return this.load(this.queuedDetailed);
    });
    this.queued = p;
    this.current = p.catch(() => undefined);
    return p;
  }

  /** Updates agent/window presence without reloading git state. Fires a change only if something moved. */
  setActivity(agents: AgentProcess[], presence: WindowPresence[]): boolean {
    this.agents = agents;
    this.presence = presence;
    let changed = false;
    for (const repo of this._repos) {
      const before = repo.worktrees.map((w) => `${w.agents.map((a) => a.pid).join(',')}/${w.otherWindows}`).join('|');
      this.assignActivity(repo);
      const after = repo.worktrees.map((w) => `${w.agents.map((a) => a.pid).join(',')}/${w.otherWindows}`).join('|');
      changed ||= before !== after;
    }
    if (changed) this._onDidChange.fire();
    return changed;
  }

  /** Re-reads file activity (cheap stat calls) for worktrees with a running agent. */
  touchActivity(): boolean {
    let changed = false;
    for (const w of this.allWorktrees()) {
      if (!w.agents.length || w.missing) continue;
      const files = w.status ? [...w.status.staged, ...w.status.unstaged, ...w.status.untracked].map((c) => c.path) : [];
      const t = lastActivity(w.wt.path, w.gitDir, files);
      if (t && t !== w.lastActivity) {
        w.lastActivity = t;
        changed = true;
      }
    }
    if (changed) this._onDidChange.fire();
    return changed;
  }

  notifyMetaChanged(): void {
    for (const w of this.allWorktrees()) w.meta = this.meta.get(w.wt.path);
    this._onDidChange.fire();
  }

  private assignActivity(repo: RepoInfo): void {
    const owner = (p: string): WorktreeInfo | undefined => {
      let best: WorktreeInfo | undefined;
      for (const w of repo.worktrees) if (isInside(p, w.wt.path) && (!best || w.wt.path.length > best.wt.path.length)) best = w;
      return best;
    };
    for (const w of repo.worktrees) {
      w.agents = [];
      w.otherWindows = 0;
    }
    for (const a of this.agents) owner(a.cwd)?.agents.push(a);
    for (const p of this.presence) {
      if (p.id === this.windowId) continue;
      const owners = new Set(p.folders.map(owner).filter((w): w is WorktreeInfo => !!w));
      for (const w of owners) w.otherWindows++;
    }
  }

  private async load(detailed: boolean): Promise<void> {
    this.meta.reload();
    const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath);
    const byCommonDir = new Map<string, string>();
    await Promise.all(
      folders.map(async (folder) => {
        // An orphaned worktree isn't a repo any more; show it under the repo it came from.
        for (const candidate of [folder, g.orphanOwner(folder)]) {
          if (!candidate) continue;
          try {
            const loc = await g.getRepoForFolder(candidate);
            const key = process.platform === 'win32' ? loc.commonDir.toLowerCase() : loc.commonDir;
            if (!byCommonDir.has(key)) byCommonDir.set(key, loc.toplevel);
            break;
          } catch {
            // not a git repo
          }
        }
      }),
    );

    const previous = new Map(this.allWorktrees().map((w) => [w.wt.path, w]));
    const repos = await Promise.all([...byCommonDir.entries()].map(([commonDir, cwd]) => this.loadRepo(commonDir, cwd, folders, detailed, previous)));
    repos.sort((a, b) => a.name.localeCompare(b.name));
    this._repos = repos;
    this._loaded = true;
    this._onDidChange.fire();
  }

  private async loadRepo(commonDir: string, cwd: string, folders: string[], detailed: boolean, previous: Map<string, WorktreeInfo>): Promise<RepoInfo> {
    const repo: RepoInfo = { cwd, commonDir, mainPath: cwd, name: path.basename(cwd), worktrees: [], snapshots: [], orphans: [] };
    let list: g.Worktree[];
    try {
      list = await g.listWorktrees(cwd);
    } catch (e) {
      repo.error = String((e as Error).message);
      return repo;
    }
    if (list.length) repo.mainPath = list[0].path;
    repo.name = path.basename(repo.mainPath).replace(/\.git$/, '');
    [repo.base, repo.snapshots] = await Promise.all([g.detectBaseBranch(cwd, config<string>('baseBranch') || undefined), g.listSnapshots(cwd)]);

    repo.worktrees = list
      .filter((w) => !w.bare)
      .map((wt) => ({
        repo,
        wt,
        name: worktreeLabel(wt),
        folderName: path.basename(wt.path),
        isOpen: false,
        missing: wt.prunable || !fs.existsSync(wt.path),
        meta: this.meta.get(wt.path),
        origin: worktreeOrigin(wt.path),
        gitDir: g.gitDirOf(wt.path),
        overlaps: [],
        agents: [],
        otherWindows: 0,
      }));

    const searchDirs = new Set([path.dirname(repo.mainPath), path.join(repo.mainPath, '.claude', 'worktrees'), path.join(repo.mainPath, '.worktrees')]);
    for (const w of repo.worktrees) if (!w.wt.isMain) searchDirs.add(path.dirname(w.wt.path));
    repo.orphans = g.findOrphanedWorktrees(commonDir, repo.name, [...searchDirs], folders);

    // A workspace folder belongs to the deepest worktree containing it.
    for (const folder of folders) {
      let owner: WorktreeInfo | undefined;
      for (const w of repo.worktrees) {
        if (isInside(folder, w.wt.path) && (!owner || w.wt.path.length > owner.wt.path.length)) owner = w;
      }
      if (owner) owner.isOpen = true;
    }

    if (detailed) {
      const gone = new Set<string>();
      const [branches, prs] = await Promise.all([g.listBranches(cwd).catch(() => []), this.pullRequests(repo)]);
      for (const b of branches) if (!b.remote && b.upstreamGone) gone.add(b.name);
      await Promise.all(repo.worktrees.map((w) => this.loadDetails(w, gone)));
      for (const w of repo.worktrees) w.pr = w.wt.branch ? prs?.get(w.wt.branch) : undefined;
      computeOverlaps(repo.worktrees);
    } else {
      // Keep the last known details so a quick refresh doesn't blank the view.
      for (const w of repo.worktrees) {
        const prev = previous.get(w.wt.path);
        if (prev && prev.wt.head === w.wt.head) {
          const { status, lastCommit, aheadOfBase, behindBase, upstreamGone, changedVsBase, conflictsWithBase, lastActivity, pr } = prev;
          Object.assign(w, { status, lastCommit, aheadOfBase, behindBase, upstreamGone, changedVsBase, conflictsWithBase, lastActivity, pr });
        }
      }
      computeOverlaps(repo.worktrees);
    }
    this.assignActivity(repo);

    const byActivity = config<string>('sortBy') === 'activity';
    repo.worktrees.sort((a, b) => {
      if (a.wt.isMain !== b.wt.isMain) return a.wt.isMain ? -1 : 1;
      if (a.isOpen !== b.isOpen) return a.isOpen ? -1 : 1;
      if (byActivity && (a.lastActivity ?? 0) !== (b.lastActivity ?? 0)) return (b.lastActivity ?? 0) - (a.lastActivity ?? 0);
      return a.name.localeCompare(b.name);
    });
    return repo;
  }

  private async pullRequests(repo: RepoInfo): Promise<Map<string, PullRequest> | undefined> {
    if (!config<boolean>('github.enabled')) return undefined;
    const cached = this.prCache.get(repo.commonDir);
    if (cached && Date.now() - cached.at < PR_TTL_MS) {
      repo.prError = cached.error;
      return cached.prs;
    }
    try {
      const prs = indexByBranch(await fetchPullRequests(repo.cwd, config<string>('github.ghPath') || 'gh'));
      this.prCache.set(repo.commonDir, { at: Date.now(), prs });
      return prs;
    } catch (e) {
      // Not a GitHub repo, gh not installed/authenticated, offline... Don't retry for a while.
      const error = String((e as Error).message).split('\n')[0];
      this.prCache.set(repo.commonDir, { at: Date.now(), error });
      repo.prError = error;
      return undefined;
    }
  }

  private async loadDetails(w: WorktreeInfo, goneBranches: Set<string>): Promise<void> {
    if (w.missing) return;
    const base = w.repo.base;
    try {
      const [status, last, ab] = await Promise.all([
        g.getStatus(w.wt.path),
        g.lastCommit(w.wt.path),
        base && w.wt.head ? g.aheadBehind(w.wt.path, base) : Promise.resolve(undefined),
      ]);
      w.status = status;
      w.lastCommit = last;
      w.aheadOfBase = ab?.ahead;
      w.behindBase = ab?.behind;
      w.upstreamGone = !!w.wt.branch && goneBranches.has(w.wt.branch);
      if (base && ab?.ahead) {
        const [changed, conflicts] = await Promise.all([
          g.diffNames(w.wt.path, `${base}...HEAD`).catch(() => undefined),
          // A conflict is only possible when both sides have moved.
          ab.behind ? g.predictConflicts(w.wt.path, 'HEAD', base) : Promise.resolve([]),
        ]);
        w.changedVsBase = changed;
        w.conflictsWithBase = conflicts;
      }
      const dirty = [...status.staged, ...status.unstaged, ...status.untracked].map((c) => c.path);
      w.lastActivity = Math.max(lastActivity(w.wt.path, w.gitDir, dirty) ?? 0, last ? Date.parse(last.date) : 0) || undefined;
    } catch (e) {
      w.error = String((e as Error).message);
    }
  }

  dispose(): void {
    this._onDidChange.dispose();
  }
}

function computeOverlaps(worktrees: WorktreeInfo[]): void {
  const touched = worktrees.map((w) => ({ w, files: w.missing ? new Set<string>() : touchedFiles(w) }));
  for (const { w } of touched) w.overlaps = [];
  for (let i = 0; i < touched.length; i++) {
    for (let j = i + 1; j < touched.length; j++) {
      const a = touched[i];
      const b = touched[j];
      const files = [...a.files].filter((f) => b.files.has(f));
      if (!files.length) continue;
      a.w.overlaps.push({ other: b.w, files });
      b.w.overlaps.push({ other: a.w, files });
    }
  }
}
