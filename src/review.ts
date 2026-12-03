// Diff views: single-file diffs from the tree and multi-file "changes" editors for
// comparing worktrees, reviewing a branch, and inspecting snapshots.
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import * as g from './git';
import { WorktreeInfo } from './model';
import { gitUri } from './uris';

interface Change {
  /** Path relative to the worktree/repo root. */
  file: string;
  left: vscode.Uri;
  right: vscode.Uri;
}

/** Opens VS Code's multi-file diff editor, or a file picker on versions that lack it. */
export async function openChanges(title: string, labelRoot: string, changes: Change[]): Promise<void> {
  if (!changes.length) {
    vscode.window.showInformationMessage(`${title}: no differences.`);
    return;
  }
  changes.sort((a, b) => a.file.localeCompare(b.file));
  const resources = changes.map((c) => [vscode.Uri.file(path.join(labelRoot, c.file)), c.left, c.right]);
  try {
    await vscode.commands.executeCommand('vscode.changes', title, resources);
  } catch {
    const pick = await vscode.window.showQuickPick(
      changes.map((c) => ({ label: path.basename(c.file), description: path.dirname(c.file), c })),
      { placeHolder: `${title} — ${changes.length} files` },
    );
    if (pick) await vscode.commands.executeCommand('vscode.diff', pick.c.left, pick.c.right, `${pick.c.file} — ${title}`);
  }
}

function fileOrEmpty(root: string, rel: string): vscode.Uri {
  const abs = path.join(root, rel);
  return fs.existsSync(abs) ? vscode.Uri.file(abs) : gitUri(root, rel, undefined);
}

function dirtyPaths(s: g.WorktreeStatus): string[] {
  return [...s.staged, ...s.unstaged, ...s.untracked, ...s.conflicts].map((c) => c.path);
}

function identical(a: string, b: string): boolean {
  try {
    const sa = fs.statSync(a);
    const sb = fs.statSync(b);
    if (sa.size !== sb.size) return false;
    if (sa.size > 5 * 1024 * 1024) return false;
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
}

/** Working tree of `a` vs working tree of `b`, including uncommitted changes on both sides. */
export async function compareWorktrees(a: WorktreeInfo, b: WorktreeInfo): Promise<void> {
  const [sa, sb] = await Promise.all([g.getStatus(a.wt.path), g.getStatus(b.wt.path)]);
  const files = new Set([...dirtyPaths(sa), ...dirtyPaths(sb)]);
  if (a.wt.head && b.wt.head && a.wt.head !== b.wt.head) {
    for (const f of await g.diffNames(a.wt.path, a.wt.head, b.wt.head)) files.add(f);
  }
  const changes: Change[] = [];
  for (const f of files) {
    const pa = path.join(a.wt.path, f);
    const pb = path.join(b.wt.path, f);
    if (!fs.existsSync(pa) && !fs.existsSync(pb)) continue;
    if (identical(pa, pb)) continue;
    changes.push({ file: f, left: fileOrEmpty(a.wt.path, f), right: fileOrEmpty(b.wt.path, f) });
  }
  await openChanges(`${a.name} ↔ ${b.name}`, b.wt.path, changes);
}

/** `ref` vs the working tree of `w` (tracked changes plus untracked files). */
export async function compareWithRef(w: WorktreeInfo, ref: string, title: string): Promise<void> {
  const [tracked, status] = await Promise.all([g.diffNames(w.wt.path, ref), g.getStatus(w.wt.path)]);
  const files = new Set([...tracked, ...status.untracked.map((c) => c.path)]);
  const changes: Change[] = [...files].map((f) => ({ file: f, left: gitUri(w.wt.path, f, ref), right: fileOrEmpty(w.wt.path, f) }));
  await openChanges(title, w.wt.path, changes);
}

/** Everything this worktree would contribute: commits since it forked from the base branch plus uncommitted work. */
export async function reviewWorktree(w: WorktreeInfo): Promise<void> {
  const base = w.repo.base;
  let ref: string | undefined;
  let what: string;
  if (base && w.wt.branch !== base) {
    ref = await g.mergeBase(w.wt.path, base, 'HEAD');
    what = `vs ${base}`;
  } else if (w.status?.upstream) {
    ref = '@{upstream}';
    what = `vs ${w.status.upstream}`;
  } else {
    ref = 'HEAD';
    what = 'uncommitted';
  }
  await compareWithRef(w, ref ?? 'HEAD', `Review ${w.name} (${what})`);
}

export async function viewSnapshot(cwd: string, snap: g.Snapshot, base?: string): Promise<void> {
  const from = snap.parent ?? (base ? await g.mergeBase(cwd, base, snap.sha) : undefined) ?? `${snap.sha}^`;
  const files = await g.diffNames(cwd, from, snap.sha);
  const changes: Change[] = files.map((f) => ({ file: f, left: gitUri(cwd, f, from), right: gitUri(cwd, f, snap.sha) }));
  await openChanges(`Snapshot: ${snap.subject.replace(/^\[worktree\]\s*/, '')} (${snap.relativeDate})`, cwd, changes);
}

export async function diffFileBetween(a: WorktreeInfo, b: WorktreeInfo, file: string): Promise<void> {
  await vscode.commands.executeCommand('vscode.diff', fileOrEmpty(a.wt.path, file), fileOrEmpty(b.wt.path, file), `${path.basename(file)} (${a.name} ↔ ${b.name})`);
}

export async function diffFileWithBase(w: WorktreeInfo, file: string): Promise<void> {
  const base = w.repo.base!;
  await vscode.commands.executeCommand('vscode.diff', gitUri(w.wt.path, file, base), fileOrEmpty(w.wt.path, file), `${path.basename(file)} (${base} ↔ ${w.name})`);
}
