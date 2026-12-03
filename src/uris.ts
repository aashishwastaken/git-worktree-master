import * as path from 'path';
import * as vscode from 'vscode';
import * as g from './git';

/** Read-only documents for `git show <spec>`, used as the left/right side of diffs. */
export const GIT_SCHEME = 'worktree-git';
/** Tree item resource URIs, so changed files get a status badge and colour. */
export const FILE_SCHEME = 'worktree-file';

interface GitQuery {
  cwd: string;
  /** e.g. `HEAD:src/a.ts`, `:src/a.ts` (index), or `` for an empty document. */
  spec: string;
}

export function gitUri(cwd: string, relPath: string, ref: string | undefined): vscode.Uri {
  const spec = ref === undefined ? '' : `${ref}:${relPath.split(path.sep).join('/')}`;
  // Keep the real file path so the editor picks the right language.
  return vscode.Uri.from({ scheme: GIT_SCHEME, path: vscode.Uri.file(path.join(cwd, relPath)).path, query: JSON.stringify({ cwd, spec } satisfies GitQuery) });
}

export class GitContentProvider implements vscode.TextDocumentContentProvider {
  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const { cwd, spec } = JSON.parse(uri.query) as GitQuery;
    if (!spec) return '';
    try {
      return await g.show(cwd, spec);
    } catch {
      // File didn't exist at that revision (added/deleted file).
      return '';
    }
  }
}

export function fileUri(absPath: string, status: string): vscode.Uri {
  return vscode.Uri.from({ scheme: FILE_SCHEME, path: vscode.Uri.file(absPath).path, query: status });
}

const STATUS: Record<string, { color: string; tooltip: string }> = {
  M: { color: 'gitDecoration.modifiedResourceForeground', tooltip: 'Modified' },
  T: { color: 'gitDecoration.modifiedResourceForeground', tooltip: 'Type changed' },
  A: { color: 'gitDecoration.addedResourceForeground', tooltip: 'Added' },
  D: { color: 'gitDecoration.deletedResourceForeground', tooltip: 'Deleted' },
  R: { color: 'gitDecoration.renamedResourceForeground', tooltip: 'Renamed' },
  C: { color: 'gitDecoration.renamedResourceForeground', tooltip: 'Copied' },
  U: { color: 'gitDecoration.conflictingResourceForeground', tooltip: 'Conflict' },
  '?': { color: 'gitDecoration.untrackedResourceForeground', tooltip: 'Untracked' },
};

export class StatusDecorationProvider implements vscode.FileDecorationProvider {
  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== FILE_SCHEME) return undefined;
    const s = STATUS[uri.query];
    if (!s) return undefined;
    // Same badges as the built-in Git view: U = untracked, ! = conflict.
    const badge = uri.query === '?' ? 'U' : uri.query === 'U' ? '!' : uri.query;
    return new vscode.FileDecoration(badge, s.tooltip, new vscode.ThemeColor(s.color));
  }
}

export function statusText(status: string): string {
  return STATUS[status]?.tooltip ?? status;
}
