// Thin wrapper around the git CLI. Deliberately free of `vscode` imports so it
// can be unit tested with plain node.
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let gitPath = 'git';
export function setGitPath(p: string | undefined | null): void {
  gitPath = p || 'git';
}

export class GitError extends Error {
  constructor(message: string, readonly args: string[], readonly exitCode?: number, readonly stdout = '') {
    super(message);
  }
}

export interface RunOptions {
  timeoutMs?: number;
  env?: Record<string, string>;
}

function run(cwd: string, args: string[], opts: RunOptions = {}): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      gitPath,
      ['-c', 'core.quotepath=false', '-c', 'color.ui=false', ...args],
      {
        cwd,
        maxBuffer: 64 * 1024 * 1024,
        timeout: opts.timeoutMs ?? 60_000,
        // Never block on a credential prompt, and never take optional locks
        // (status would otherwise rewrite the index of worktrees we only look at).
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', ...opts.env },
      },
      (err, stdout, stderr) => {
        if (err) {
          const code = typeof (err as NodeJS.ErrnoException).code === 'number' ? Number((err as NodeJS.ErrnoException).code) : undefined;
          reject(new GitError((stderr || err.message).trim(), args, code, stdout));
        } else {
          resolve({ stdout, stderr });
        }
      },
    );
  });
}

export async function git(cwd: string, args: string[], opts?: RunOptions): Promise<string> {
  return (await run(cwd, args, opts)).stdout;
}

async function tryGit(cwd: string, args: string[]): Promise<string | undefined> {
  try {
    return await git(cwd, args);
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Repository discovery

export interface RepoLocation {
  toplevel: string;
  commonDir: string;
}

export async function getRepoForFolder(folder: string): Promise<RepoLocation> {
  const out = await git(folder, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir']);
  const [toplevel, commonDir] = out.split('\n').map((s) => s.trim());
  return { toplevel: path.resolve(toplevel), commonDir: path.resolve(folder, commonDir) };
}

// ---------------------------------------------------------------------------
// Worktree list

export interface Worktree {
  path: string;
  head?: string;
  /** Short branch name, undefined when detached. */
  branch?: string;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  lockReason?: string;
  prunable: boolean;
  prunableReason?: string;
  isMain: boolean;
}

/** Parses `git worktree list --porcelain -z`. */
export function parseWorktreeList(out: string): Worktree[] {
  const result: Worktree[] = [];
  let cur: Worktree | undefined;
  for (const field of out.split('\0')) {
    if (!field) {
      if (cur) result.push(cur);
      cur = undefined;
      continue;
    }
    const sp = field.indexOf(' ');
    const key = sp < 0 ? field : field.slice(0, sp);
    const val = sp < 0 ? '' : field.slice(sp + 1);
    if (key === 'worktree') {
      if (cur) result.push(cur);
      cur = { path: path.resolve(val), detached: false, bare: false, locked: false, prunable: false, isMain: result.length === 0 };
      continue;
    }
    if (!cur) continue;
    switch (key) {
      case 'HEAD': cur.head = val; break;
      case 'branch': cur.branch = val.replace(/^refs\/heads\//, ''); break;
      case 'detached': cur.detached = true; break;
      case 'bare': cur.bare = true; break;
      case 'locked': cur.locked = true; cur.lockReason = val || undefined; break;
      case 'prunable': cur.prunable = true; cur.prunableReason = val || undefined; break;
    }
  }
  if (cur) result.push(cur);
  return result;
}

export async function listWorktrees(cwd: string): Promise<Worktree[]> {
  return parseWorktreeList(await git(cwd, ['worktree', 'list', '--porcelain', '-z']));
}

// ---------------------------------------------------------------------------
// Status

export type ChangeGroup = 'staged' | 'unstaged' | 'untracked' | 'conflicts';

export interface FileChange {
  /** Path relative to the worktree root. */
  path: string;
  origPath?: string;
  /** Single letter: M A D R C T U ? */
  status: string;
  group: ChangeGroup;
}

export interface WorktreeStatus {
  oid?: string;
  upstream?: string;
  ahead: number;
  behind: number;
  staged: FileChange[];
  unstaged: FileChange[];
  untracked: FileChange[];
  conflicts: FileChange[];
}

export function changeCount(s: WorktreeStatus): number {
  // A file that is both staged and modified counts once.
  const files = new Set<string>();
  for (const c of [...s.staged, ...s.unstaged, ...s.untracked, ...s.conflicts]) files.add(c.path);
  return files.size;
}

/** Splits off the first `n` space-separated fields; the remainder (a path that may contain spaces) is the last element. */
function splitFields(s: string, n: number): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < n; i++) {
    const sp = s.indexOf(' ', start);
    if (sp < 0) break;
    out.push(s.slice(start, sp));
    start = sp + 1;
  }
  out.push(s.slice(start));
  return out;
}

/** Parses `git status --porcelain=v2 --branch -z`. */
export function parseStatusV2(out: string): WorktreeStatus {
  const st: WorktreeStatus = { ahead: 0, behind: 0, staged: [], unstaged: [], untracked: [], conflicts: [] };
  const tokens = out.split('\0');
  const add = (xy: string, p: string, origPath?: string) => {
    if (xy[0] !== '.') st.staged.push({ path: p, origPath, status: xy[0], group: 'staged' });
    if (xy[1] !== '.') st.unstaged.push({ path: p, status: xy[1], group: 'unstaged' });
  };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t) continue;
    switch (t[0]) {
      case '#': {
        const [, key, ...rest] = t.split(' ');
        if (key === 'branch.oid' && rest[0] !== '(initial)') st.oid = rest[0];
        else if (key === 'branch.upstream') st.upstream = rest.join(' ');
        else if (key === 'branch.ab') {
          st.ahead = Math.abs(parseInt(rest[0], 10)) || 0;
          st.behind = Math.abs(parseInt(rest[1], 10)) || 0;
        }
        break;
      }
      case '1': {
        const f = splitFields(t, 8);
        add(f[1], f[8]);
        break;
      }
      case '2': {
        const f = splitFields(t, 9);
        add(f[1], f[9], tokens[++i]);
        break;
      }
      case 'u': {
        const f = splitFields(t, 10);
        st.conflicts.push({ path: f[10], status: 'U', group: 'conflicts' });
        break;
      }
      case '?':
        st.untracked.push({ path: t.slice(2), status: '?', group: 'untracked' });
        break;
    }
  }
  return st;
}

export async function getStatus(worktreePath: string): Promise<WorktreeStatus> {
  return parseStatusV2(await git(worktreePath, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all']));
}

// ---------------------------------------------------------------------------
// Commits

export interface Commit {
  sha: string;
  shortSha: string;
  author: string;
  relativeDate: string;
  date: string;
  subject: string;
}

const COMMIT_FORMAT = '%H%x1f%h%x1f%an%x1f%ar%x1f%aI%x1f%s';

export function parseCommits(out: string): Commit[] {
  return out
    .split('\0')
    .map((r) => r.replace(/^\n/, ''))
    .filter(Boolean)
    .map((r) => {
      const [sha, shortSha, author, relativeDate, date, subject] = r.split('\x1f');
      return { sha, shortSha, author, relativeDate, date, subject };
    });
}

export async function listCommits(cwd: string, range: string, max = 100): Promise<Commit[]> {
  return parseCommits(await git(cwd, ['log', '-z', `--format=${COMMIT_FORMAT}`, `--max-count=${max}`, range, '--']));
}

export async function lastCommit(cwd: string): Promise<Commit | undefined> {
  const out = await tryGit(cwd, ['log', '-z', '-1', `--format=${COMMIT_FORMAT}`, 'HEAD', '--']);
  return out ? parseCommits(out)[0] : undefined;
}

export async function commitMessage(cwd: string, sha: string): Promise<string> {
  return (await git(cwd, ['log', '-1', '--format=%B', sha, '--'])).trim();
}

export interface CommitFile {
  status: string;
  path: string;
  origPath?: string;
}

/** Parses `git diff-tree -r -z --name-status`. */
export function parseNameStatus(out: string): CommitFile[] {
  const tokens = out.split('\0').filter((t) => t !== '');
  const files: CommitFile[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const status = tokens[i];
    if (status[0] === 'R' || status[0] === 'C') {
      files.push({ status: status[0], origPath: tokens[i + 1], path: tokens[i + 2] });
      i += 2;
    } else {
      files.push({ status: status[0], path: tokens[i + 1] });
      i += 1;
    }
  }
  return files;
}

export async function commitFiles(cwd: string, sha: string): Promise<CommitFile[]> {
  return parseNameStatus(await git(cwd, ['diff-tree', '--no-commit-id', '-r', '-z', '--root', '-M', '--name-status', sha]));
}

/** Returns [behind, ahead] of `ref` relative to `base`. */
export async function aheadBehind(cwd: string, base: string, ref = 'HEAD'): Promise<{ ahead: number; behind: number } | undefined> {
  const out = await tryGit(cwd, ['rev-list', '--left-right', '--count', `${base}...${ref}`, '--']);
  if (!out) return undefined;
  const [behind, ahead] = out.trim().split(/\s+/).map((n) => parseInt(n, 10));
  return { ahead: ahead || 0, behind: behind || 0 };
}

export async function revList(cwd: string, range: string): Promise<string[]> {
  const out = await tryGit(cwd, ['rev-list', range, '--']);
  return out ? out.split('\n').filter(Boolean) : [];
}

// ---------------------------------------------------------------------------
// Refs

export async function refExists(cwd: string, ref: string): Promise<boolean> {
  return (await tryGit(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])) !== undefined;
}

export async function detectBaseBranch(cwd: string, configured?: string): Promise<string | undefined> {
  if (configured) return (await refExists(cwd, configured)) ? configured : undefined;
  const originHead = (await tryGit(cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']))?.trim();
  if (originHead) return originHead;
  for (const candidate of ['origin/main', 'origin/master', 'main', 'master', 'develop']) {
    if (await refExists(cwd, candidate)) return candidate;
  }
  return undefined;
}

export interface Branch {
  name: string;
  remote: boolean;
  relativeDate: string;
  subject: string;
  upstream?: string;
  upstreamGone: boolean;
}

export async function listBranches(cwd: string): Promise<Branch[]> {
  const out = await git(cwd, [
    'for-each-ref',
    '--sort=-committerdate',
    '--format=%(refname)%00%(refname:short)%00%(committerdate:relative)%00%(subject)%00%(upstream:short)%00%(upstream:track)',
    'refs/heads',
    'refs/remotes',
  ]);
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('\0'))
    .filter(([ref]) => !ref.endsWith('/HEAD'))
    .map(([ref, name, relativeDate, subject, upstream, track]) => ({
      name,
      remote: ref.startsWith('refs/remotes/'),
      relativeDate,
      subject,
      upstream: upstream || undefined,
      upstreamGone: track === '[gone]',
    }));
}

export async function listRemotes(cwd: string): Promise<string[]> {
  return (await git(cwd, ['remote'])).split('\n').filter(Boolean);
}

export async function isValidBranchName(cwd: string, name: string): Promise<boolean> {
  return (await tryGit(cwd, ['check-ref-format', '--branch', name])) !== undefined;
}

// ---------------------------------------------------------------------------
// Mutations

export interface AddWorktreeOptions {
  path: string;
  /** Existing branch/commit to check out, or start point for `newBranch`. */
  ref?: string;
  newBranch?: string;
  track?: boolean;
  detach?: boolean;
}

export async function addWorktree(cwd: string, o: AddWorktreeOptions): Promise<void> {
  const args = ['worktree', 'add'];
  if (o.newBranch) args.push(o.track ? '--track' : '--no-track', '-b', o.newBranch);
  if (o.detach) args.push('--detach');
  args.push(o.path);
  if (o.ref) args.push(o.ref);
  await git(cwd, args, { timeoutMs: 300_000 });
}

export async function removeWorktree(cwd: string, worktreePath: string, force: boolean): Promise<void> {
  await git(cwd, ['worktree', 'remove', ...(force ? ['--force'] : []), worktreePath], { timeoutMs: 300_000 });
}

export async function deleteBranch(cwd: string, branch: string, force: boolean): Promise<void> {
  await git(cwd, ['branch', force ? '-D' : '-d', branch]);
}

export async function lockWorktree(cwd: string, worktreePath: string, reason?: string): Promise<void> {
  await git(cwd, ['worktree', 'lock', ...(reason ? ['--reason', reason] : []), worktreePath]);
}

export async function unlockWorktree(cwd: string, worktreePath: string): Promise<void> {
  await git(cwd, ['worktree', 'unlock', worktreePath]);
}

export async function moveWorktree(cwd: string, from: string, to: string): Promise<void> {
  await git(cwd, ['worktree', 'move', from, to]);
}

/** Returns git's report of what was (or would be) pruned, which it writes to stderr. */
export async function pruneWorktrees(cwd: string, dryRun: boolean): Promise<string> {
  const { stdout, stderr } = await run(cwd, ['worktree', 'prune', '--verbose', ...(dryRun ? ['--dry-run'] : [])]);
  return stdout + stderr;
}

export async function fetch(cwd: string, args: string[] = ['--prune']): Promise<void> {
  await git(cwd, ['fetch', ...args], { timeoutMs: 300_000 });
}

export async function show(cwd: string, spec: string): Promise<string> {
  return git(cwd, ['show', spec]);
}

export async function mergeBase(cwd: string, a: string, b: string): Promise<string | undefined> {
  return (await tryGit(cwd, ['merge-base', a, b]))?.trim() || undefined;
}

/** Paths that differ between two commits (or a commit and the working tree when `to` is omitted). */
export async function diffNames(cwd: string, from: string, to?: string): Promise<string[]> {
  const out = await git(cwd, ['diff', '--name-only', '-z', '--no-renames', from, ...(to ? [to] : []), '--']);
  return out.split('\0').filter(Boolean);
}

/**
 * Predicts conflicts from merging `ours` and `theirs` without touching any worktree
 * (`git merge-tree --write-tree`, git 2.38+). Returns conflicted paths, or undefined
 * when git is too old or the merge can't be computed.
 */
export async function predictConflicts(cwd: string, ours: string, theirs: string): Promise<string[] | undefined> {
  try {
    await git(cwd, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', ours, theirs]);
    return [];
  } catch (e) {
    if (!(e instanceof GitError) || e.exitCode !== 1 || !e.stdout) return undefined;
    // Output: <tree oid> NUL <path> NUL <path> ...
    const [, ...paths] = e.stdout.split('\0').filter(Boolean);
    return [...new Set(paths)];
  }
}

/** The worktree's private git dir (`.git/worktrees/<name>` for linked worktrees). */
export function gitDirOf(worktreePath: string): string | undefined {
  const dotGit = path.join(worktreePath, '.git');
  try {
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) return dotGit;
    const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
    return m ? path.resolve(worktreePath, m[1].trim()) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Untracked-and-ignored entries in a worktree (dirs collapsed to `dir/`). These are
 * deleted silently by `git worktree remove`.
 */
export async function ignoredEntries(worktreePath: string): Promise<string[]> {
  const out = await tryGit(worktreePath, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']);
  return out ? out.split('\0').filter(Boolean) : [];
}

/** Untracked entries matching a gitignore-style pattern file (used for `.worktreeinclude`). */
export async function untrackedMatching(cwd: string, patternFile: string): Promise<string[]> {
  const out = await tryGit(cwd, ['ls-files', '--others', '--ignored', `--exclude-from=${patternFile}`, '--directory', '-z']);
  return out ? out.split('\0').filter(Boolean) : [];
}

// ---------------------------------------------------------------------------
// Snapshots: a safety net stored under refs/worktree-snapshots/, never pushed by default.

export const SNAPSHOT_PREFIX = 'refs/worktree-snapshots/';

export interface Snapshot {
  ref: string;
  sha: string;
  /** Parent commit (the HEAD the snapshot was taken on top of); undefined for branch-tip snapshots. */
  parent?: string;
  date: string;
  relativeDate: string;
  subject: string;
  kind: 'worktree' | 'branch';
}

/**
 * Records the full working state of a worktree (tracked changes, untracked files and any
 * `extraPaths`, even if ignored) as a commit on top of HEAD, without touching the
 * worktree or its index. Returns undefined if there is nothing to save.
 */
export async function snapshotWorktree(worktreePath: string, label: string, extraPaths: string[] = []): Promise<string | undefined> {
  const gitDir = gitDirOf(worktreePath);
  if (!gitDir) throw new Error(`Can't find the git dir of ${worktreePath}`);
  const tmpIndex = path.join(os.tmpdir(), `wtm-index-${process.pid}-${Date.now()}`);
  try {
    if (fs.existsSync(path.join(gitDir, 'index'))) fs.copyFileSync(path.join(gitDir, 'index'), tmpIndex);
    const env = { GIT_INDEX_FILE: tmpIndex };
    await git(worktreePath, ['add', '-A', '--', '.'], { env });
    if (extraPaths.length) await git(worktreePath, ['add', '-f', '--', ...extraPaths], { env });
    const tree = (await git(worktreePath, ['write-tree'], { env })).trim();
    const head = (await tryGit(worktreePath, ['rev-parse', '--verify', '--quiet', 'HEAD']))?.trim();
    if (head && (await git(worktreePath, ['rev-parse', `${head}^{tree}`])).trim() === tree) return undefined;
    const sha = (await git(worktreePath, ['commit-tree', tree, ...(head ? ['-p', head] : []), '-m', `[worktree] ${label}`], { env: await identityFallback(worktreePath) })).trim();
    await saveSnapshotRef(worktreePath, label, sha);
    return sha;
  } finally {
    fs.rmSync(tmpIndex, { force: true });
  }
}

/**
 * Snapshots are commits, which need an author. If git has no identity configured, use a
 * neutral one instead of failing (a failed snapshot would block removing the worktree).
 */
async function identityFallback(cwd: string): Promise<Record<string, string> | undefined> {
  if (await tryGit(cwd, ['var', 'GIT_COMMITTER_IDENT'])) return undefined;
  const name = 'Git Worktree AI Master';
  const email = 'worktree-master@localhost';
  return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
}

/** Keeps a branch tip reachable before the branch is deleted. */
export async function snapshotBranch(cwd: string, branch: string): Promise<string> {
  const sha = (await git(cwd, ['rev-parse', '--verify', `refs/heads/${branch}`])).trim();
  await saveSnapshotRef(cwd, `branch ${branch}`, sha, 'branch');
  return sha;
}

async function saveSnapshotRef(cwd: string, label: string, sha: string, kind: 'worktree' | 'branch' = 'worktree'): Promise<void> {
  const slug = label.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'snapshot';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  await git(cwd, ['update-ref', '-m', `worktree-master: ${label}`, `${SNAPSHOT_PREFIX}${kind}/${slug}/${stamp}`, sha]);
}

export async function listSnapshots(cwd: string): Promise<Snapshot[]> {
  const out = await tryGit(cwd, [
    'for-each-ref',
    '--sort=-refname',
    '--format=%(refname)%00%(objectname)%00%(parent)%00%(creatordate:iso-strict)%00%(creatordate:relative)%00%(subject)',
    SNAPSHOT_PREFIX,
  ]);
  if (!out) return [];
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [ref, sha, parent, date, relativeDate, subject] = line.split('\0');
      const kind: Snapshot['kind'] = ref.startsWith(`${SNAPSHOT_PREFIX}branch/`) ? 'branch' : 'worktree';
      return { ref, sha, parent: kind === 'worktree' ? parent.split(' ')[0] || undefined : undefined, date, relativeDate, subject, kind };
    })
    .sort((a, b) => b.date.localeCompare(a.date));
}

export async function deleteSnapshot(cwd: string, ref: string): Promise<void> {
  await git(cwd, ['update-ref', '-d', ref]);
}

/** Recreates a worktree snapshot: a new branch at the snapshot's parent with its contents as uncommitted changes. */
export async function restoreSnapshot(cwd: string, snap: Snapshot, worktreePath: string, branch: string): Promise<void> {
  if (snap.kind === 'branch' || !snap.parent) {
    await addWorktree(cwd, { path: worktreePath, newBranch: branch, ref: snap.sha });
    return;
  }
  await addWorktree(cwd, { path: worktreePath, newBranch: branch, ref: snap.parent });
  await git(worktreePath, ['restore', `--source=${snap.sha}`, '--worktree', '--', '.']);
}

/** Total size of a directory in bytes (uses `du` where available). */
export async function diskUsage(dir: string): Promise<number> {
  if (process.platform !== 'win32') {
    const out = await new Promise<string>((resolve, reject) =>
      execFile('du', ['-sk', dir], { timeout: 120_000, maxBuffer: 1024 * 1024 }, (err, stdout) => (err && !stdout ? reject(err) : resolve(stdout))),
    ).catch(() => undefined);
    const kb = out ? parseInt(out.split(/\s/)[0], 10) : NaN;
    if (!isNaN(kb)) return kb * 1024;
  }
  let total = 0;
  const walk = async (d: string): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) total += (await fs.promises.stat(p).catch(() => undefined))?.size ?? 0;
    }
  };
  await walk(dir);
  return total;
}

// ---------------------------------------------------------------------------
// Orphaned worktrees: folders whose `.git` link points to a worktree record that no
// longer exists (deleted .git/worktrees, an over-eager prune, a truncated .git file).
// Git ignores them entirely, so an enclosing repo sees every file inside as untracked.

export interface OrphanedWorktree {
  path: string;
  reason: 'missing-record' | 'broken-link';
  /** Where the `.git` file points, when it says. */
  gitdir?: string;
  /** For a broken link: the worktree record that still points at this folder (fixable in place). */
  record?: string;
}

/** Maps each worktree record's target (`<worktree>/.git`) to the record dir. */
function worktreeRecords(worktreesDir: string): Map<string, string> {
  const map = new Map<string, string>();
  try {
    for (const name of fs.readdirSync(worktreesDir)) {
      try {
        const target = fs.readFileSync(path.join(worktreesDir, name, 'gitdir'), 'utf8').trim();
        map.set(path.resolve(target), path.join(worktreesDir, name));
      } catch {
        // incomplete record
      }
    }
  } catch {
    // no linked worktrees
  }
  return map;
}

/** If `folder` is (inside) a worktree whose record is gone, returns the main repo that owned it. */
export function orphanOwner(folder: string): string | undefined {
  for (let dir = path.resolve(folder); ; dir = path.dirname(dir)) {
    const dotGit = path.join(dir, '.git');
    const st = fs.statSync(dotGit, { throwIfNoEntry: false });
    if (st?.isDirectory()) return undefined;
    if (st?.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
      if (!m) return undefined;
      const gitdir = path.resolve(dir, m[1].trim());
      const worktreesDir = path.dirname(gitdir);
      if (fs.existsSync(gitdir) || path.basename(worktreesDir) !== 'worktrees') return undefined;
      const commonDir = path.dirname(worktreesDir);
      return fs.existsSync(path.join(commonDir, 'HEAD')) && path.basename(commonDir) === '.git' ? path.dirname(commonDir) : undefined;
    }
    if (path.dirname(dir) === dir) return undefined;
  }
}

/**
 * Looks for orphaned worktrees of the repo at `commonDir` among the subfolders of `searchDirs`
 * (and the `extra` folders themselves). Folders with an empty/garbled `.git` file are only
 * attributed to this repo when their name starts with `<repoName>.` or `<repoName>-`.
 */
export function findOrphanedWorktrees(commonDir: string, repoName: string, searchDirs: string[], extra: string[] = []): OrphanedWorktree[] {
  const worktreesDir = path.join(path.resolve(commonDir), 'worktrees');
  const candidates = new Set(extra.map((p) => path.resolve(p)));
  for (const dir of searchDirs) {
    try {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) candidates.add(path.join(dir, e.name));
    } catch {
      // missing dir
    }
  }
  const records = worktreeRecords(worktreesDir);
  const result: OrphanedWorktree[] = [];
  for (const dir of candidates) {
    const dotGit = path.join(dir, '.git');
    const st = fs.statSync(dotGit, { throwIfNoEntry: false });
    if (!st?.isFile()) continue;
    const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
    if (m) {
      const gitdir = path.resolve(dir, m[1].trim());
      if (path.dirname(gitdir) === worktreesDir && !fs.existsSync(gitdir)) result.push({ path: dir, reason: 'missing-record', gitdir });
    } else {
      const record = records.get(path.resolve(dotGit));
      const base = path.basename(dir);
      if (record || base.startsWith(`${repoName}.`) || base.startsWith(`${repoName}-`)) result.push({ path: dir, reason: 'broken-link', record });
    }
  }
  return result.sort((a, b) => a.path.localeCompare(b.path));
}

/** Fixes a worktree whose `.git` file was emptied/garbled while its record survived. */
export async function relinkWorktree(cwd: string, worktreePath: string, record: string): Promise<void> {
  fs.writeFileSync(path.join(worktreePath, '.git'), `gitdir: ${record}\n`);
  await git(cwd, ['worktree', 'repair', worktreePath]);
}

/**
 * Reconnects an orphaned folder to the repo as a worktree on `ref`, without touching its files:
 * creates a fresh worktree record (via a throwaway --no-checkout worktree), points the folder
 * at it, and loads HEAD into its index. Afterwards `git status` shows the folder's real changes.
 */
export async function reattachWorktree(cwd: string, orphanPath: string, o: Omit<AddWorktreeOptions, 'path'>): Promise<void> {
  const tmpParent = fs.mkdtempSync(path.join(os.tmpdir(), 'wtm-reattach-'));
  // Same basename so the new record gets a familiar name under .git/worktrees/.
  const tmp = path.join(tmpParent, path.basename(orphanPath));
  const dotGit = path.join(orphanPath, '.git');
  const original = fs.existsSync(dotGit) ? fs.readFileSync(dotGit) : undefined;
  let added = false;
  let linked = false;
  try {
    const args = ['worktree', 'add', '--no-checkout'];
    if (o.newBranch) args.push(o.track ? '--track' : '--no-track', '-b', o.newBranch);
    if (o.detach) args.push('--detach');
    args.push(tmp);
    if (o.ref) args.push(o.ref);
    await git(cwd, args);
    added = true;
    fs.writeFileSync(dotGit, fs.readFileSync(path.join(tmp, '.git')));
    await git(cwd, ['worktree', 'repair', orphanPath]);
    linked = true;
    // Index <- HEAD; working files are left exactly as they are.
    await git(orphanPath, ['reset', '--quiet']);
  } catch (e) {
    if (!linked) {
      if (original !== undefined) fs.writeFileSync(dotGit, original);
      if (added) await git(cwd, ['worktree', 'remove', '--force', tmp]).catch(() => undefined);
    }
    throw e;
  } finally {
    fs.rmSync(tmpParent, { recursive: true, force: true });
  }
}
