// Preparing new worktrees (copied files, symlinks, env file) and removing old ones safely.
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import * as g from './git';
import { renderEnvFile } from './meta';
import { Model, RepoInfo, WorktreeInfo } from './model';
import { config, slugify } from './util';

/**
 * Copies files that git doesn't track (like .env) from the main worktree into a new one.
 * Patterns are paths relative to the repo root; `*` and `?` are supported in the last segment.
 */
export async function copyFiles(from: string, to: string, patterns: string[]): Promise<string[]> {
  const copied: string[] = [];
  for (const pattern of patterns) {
    const dir = path.dirname(pattern);
    const base = path.basename(pattern);
    let names: string[];
    if (/[*?]/.test(base)) {
      const re = globToRegExp(base);
      try {
        names = fs.readdirSync(path.join(from, dir)).filter((n) => re.test(n));
      } catch {
        names = [];
      }
    } else {
      names = [base];
    }
    for (const n of names) {
      const rel = path.join(dir, n);
      if (await copyEntry(from, to, rel)) copied.push(rel);
    }
  }
  return copied;
}

async function copyEntry(from: string, to: string, rel: string): Promise<boolean> {
  const src = path.join(from, rel);
  const dst = path.join(to, rel);
  if (!fs.existsSync(src) || fs.existsSync(dst)) return false;
  await fs.promises.mkdir(path.dirname(dst), { recursive: true });
  await fs.promises.cp(src, dst, { recursive: true });
  return true;
}

function globToRegExp(glob: string): RegExp {
  return new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
}

/** Copies the untracked entries matched by `.worktreeinclude` (same convention as Claude Code). */
async function copyWorktreeInclude(main: string, target: string): Promise<string[]> {
  const file = path.join(main, '.worktreeinclude');
  if (!fs.existsSync(file)) return [];
  const copied: string[] = [];
  for (const entry of await g.untrackedMatching(main, file)) {
    const rel = entry.replace(/\/$/, '');
    if (await copyEntry(main, target, rel)) copied.push(rel);
  }
  return copied;
}

function symlinkEntries(main: string, target: string, rels: string[]): string[] {
  const linked: string[] = [];
  for (const rel of rels) {
    const src = path.join(main, rel);
    const dst = path.join(target, rel);
    if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.symlinkSync(src, dst, process.platform === 'win32' && fs.statSync(src).isDirectory() ? 'junction' : undefined);
    linked.push(rel);
  }
  return linked;
}

/** Writes the per-worktree env file (unique ports/names) and keeps git from seeing it. */
export async function writeEnvFile(model: Model, repo: RepoInfo, worktreePath: string, branch: string): Promise<string | undefined> {
  const file = config<string>('env.file')?.trim();
  if (!file) return undefined;
  const siblings = repo.worktrees.map((w) => w.wt.path).concat(worktreePath);
  const slot = model.meta.allocateSlot(worktreePath, siblings);
  const content = renderEnvFile({
    repoName: repo.name,
    branchSlug: slugify(branch),
    slot,
    ports: config<Record<string, number>>('env.ports') ?? {},
    portStep: config<number>('env.portStep') ?? 10,
  });
  await fs.promises.writeFile(path.join(worktreePath, file), content);
  // Shared by all worktrees of the repo, so this keeps it out of every `git status` / `git add -A`.
  const exclude = path.join(repo.commonDir, 'info', 'exclude');
  const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
  if (!current.split('\n').includes(`/${file}`)) {
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    fs.appendFileSync(exclude, `${current && !current.endsWith('\n') ? '\n' : ''}/${file}\n`);
  }
  return file;
}

/** Everything that makes a fresh worktree usable. Returns a human summary of what was done. */
export async function prepareWorktree(model: Model, repo: RepoInfo, target: string, branch: string): Promise<string[]> {
  const done: string[] = [];
  const copied = [...(await copyFiles(repo.mainPath, target, config<string[]>('copyFiles') ?? [])), ...(await copyWorktreeInclude(repo.mainPath, target))];
  if (copied.length) done.push(`copied ${copied.join(', ')}`);
  const linked = symlinkEntries(repo.mainPath, target, config<string[]>('symlinkFiles') ?? []);
  if (linked.length) done.push(`linked ${linked.join(', ')}`);
  const env = await writeEnvFile(model, repo, target, branch);
  if (env) done.push(`wrote ${env} (slot ${model.meta.get(target).slot})`);
  return done;
}

// ---------------------------------------------------------------------------
// Safe removal

const DEFAULT_REGENERABLE = [
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '*.pyc',
  'dist',
  'build',
  'out',
  'target',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  '.parcel-cache',
  'coverage',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.gradle',
  '.DS_Store',
  '*.log',
  '*.tsbuildinfo',
];

const MAX_SNAPSHOT_ENTRY_BYTES = 20 * 1024 * 1024;

export interface IgnoredRisk {
  /** Ignored entries that would be lost and are small enough to put in a snapshot. */
  saveable: string[];
  /** Ignored entries that would be lost but are too big to snapshot. */
  tooBig: string[];
}

/**
 * `git worktree remove` silently deletes ignored files. Most are rebuildable (node_modules),
 * but some are not (.env edits, scratch notes, local databases). This finds the latter.
 */
export async function ignoredAtRisk(w: WorktreeInfo): Promise<IgnoredRisk> {
  const regenerable = (config<string[]>('regenerablePaths') ?? DEFAULT_REGENERABLE).map(globToRegExp);
  const envFile = config<string>('env.file')?.trim();
  const result: IgnoredRisk = { saveable: [], tooBig: [] };
  if (w.missing) return result;
  for (const entry of await g.ignoredEntries(w.wt.path)) {
    const rel = entry.replace(/\/$/, '');
    if (rel.split('/').some((seg) => regenerable.some((re) => re.test(seg)))) continue;
    if (envFile && rel === envFile) continue;
    const abs = path.join(w.wt.path, rel);
    const st = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink()) continue;
    // Unchanged copies of the main worktree's files (e.g. a copied .env) aren't at risk.
    if (st.isFile() && !w.wt.isMain && sameFile(abs, path.join(w.repo.mainPath, rel))) continue;
    const size = st.isFile() ? st.size : await g.diskUsage(abs);
    (size <= MAX_SNAPSHOT_ENTRY_BYTES ? result.saveable : result.tooBig).push(rel);
  }
  return result;
}

function sameFile(a: string, b: string): boolean {
  try {
    const sa = fs.statSync(a);
    const sb = fs.statSync(b);
    return sa.size === sb.size && fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
}

export interface RemoveOptions {
  deleteBranch: boolean;
  /** Uncommitted/ignored work to put in a snapshot first (when snapshots are enabled). */
  saveWork: boolean;
  ignored: IgnoredRisk;
  force: boolean;
}

export interface RemoveResult {
  snapshot?: string;
  branchSnapshot?: string;
  branchDeleted: boolean;
}

export async function safeRemove(w: WorktreeInfo, o: RemoveOptions): Promise<RemoveResult> {
  const result: RemoveResult = { branchDeleted: false };
  const cwd = w.repo.cwd;
  if (o.saveWork && !w.missing && config<boolean>('snapshotBeforeRemove') !== false) {
    result.snapshot = await g.snapshotWorktree(w.wt.path, w.name, o.ignored.saveable);
  }
  // For a missing folder this just drops its record (unlike `prune`, which drops every missing one).
  await g.removeWorktree(cwd, w.wt.path, o.force || w.missing);

  if (o.deleteBranch && w.wt.branch) {
    try {
      await g.deleteBranch(cwd, w.wt.branch, false);
    } catch {
      // Not merged as far as git can tell (e.g. squash-merged). Keep the tip reachable, then force.
      result.branchSnapshot = await g.snapshotBranch(cwd, w.wt.branch);
      await g.deleteBranch(cwd, w.wt.branch, true);
    }
    result.branchDeleted = true;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Nested worktrees (e.g. .claude/worktrees/*) clutter Explorer, Search and file watching.

/** Exclude patterns, per workspace folder, for linked worktrees nested inside it that aren't excluded yet. */
export function nestedWorktreeExcludes(model: Model): Map<vscode.WorkspaceFolder, string[]> {
  const result = new Map<vscode.WorkspaceFolder, string[]>();
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const excluded = vscode.workspace.getConfiguration('files', folder.uri).get<Record<string, boolean>>('exclude') ?? {};
    const patterns = new Set<string>();
    for (const w of model.allWorktrees()) {
      if (w.wt.isMain) continue;
      const rel = path.relative(folder.uri.fsPath, w.wt.path);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      // Exclude the container (".claude/worktrees") so future worktrees are covered too.
      const parent = path.dirname(rel);
      const container = parent !== '.' && (path.basename(parent) === 'worktrees' || path.basename(parent).startsWith('.')) ? parent : rel;
      const pattern = container.split(path.sep).join('/');
      if (!excluded[pattern] && !excluded[`**/${pattern}`]) patterns.add(pattern);
    }
    if (patterns.size) result.set(folder, [...patterns]);
  }
  return result;
}

export async function excludeNestedWorktrees(model: Model): Promise<number> {
  let count = 0;
  for (const [folder, patterns] of nestedWorktreeExcludes(model)) {
    for (const key of ['files.exclude', 'search.exclude', 'files.watcherExclude']) {
      const [section, prop] = key.split('.');
      const cfg = vscode.workspace.getConfiguration(section, folder.uri);
      const current = cfg.inspect<Record<string, boolean>>(prop)?.workspaceFolderValue ?? {};
      const next = { ...current };
      for (const p of patterns) next[key === 'files.watcherExclude' ? `**/${p}/**` : p] = true;
      await cfg.update(prop, next, vscode.ConfigurationTarget.WorkspaceFolder);
    }
    count += patterns.length;
  }
  return count;
}
