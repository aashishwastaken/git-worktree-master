import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { after, before, test } from 'node:test';
import * as g from '../git';

let root: string;
let main: string;

function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  });
}

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

before(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wtm-test-')));
  const origin = path.join(root, 'origin.git');
  sh(root, 'init', '--bare', '-b', 'main', origin);
  main = path.join(root, 'repo');
  sh(root, 'clone', origin, main);
  sh(main, 'checkout', '-b', 'main');
  write(path.join(main, 'a.txt'), 'a\n');
  write(path.join(main, 'dir with space', 'b.txt'), 'b\n');
  sh(main, 'add', '.');
  sh(main, 'commit', '-m', 'initial');
  sh(main, 'push', '-u', 'origin', 'main');
  sh(main, 'remote', 'set-head', 'origin', 'main');
});

after(() => fs.rmSync(root, { recursive: true, force: true }));

test('discovers repo from a linked worktree', async () => {
  const wt = path.join(root, 'repo.feature-x');
  await g.addWorktree(main, { path: wt, newBranch: 'feature/x', ref: 'origin/main' });
  const loc = await g.getRepoForFolder(path.join(wt, 'dir with space'));
  assert.strictEqual(loc.toplevel, wt);
  assert.strictEqual(loc.commonDir, path.join(main, '.git'));
  // --no-track: a new branch from origin/main must not track origin/main.
  assert.strictEqual((await g.getStatus(wt)).upstream, undefined);
});

test('lists worktrees with branch, lock and prunable state', async () => {
  const locked = path.join(root, 'repo.locked');
  await g.addWorktree(main, { path: locked, newBranch: 'locked-branch', ref: 'main' });
  await g.lockWorktree(main, locked, 'on a usb drive');
  const detached = path.join(root, 'repo detached');
  await g.addWorktree(main, { path: detached, ref: 'main', detach: true });
  const gone = path.join(root, 'repo.gone');
  await g.addWorktree(main, { path: gone, newBranch: 'gone', ref: 'main' });
  fs.rmSync(gone, { recursive: true });

  const list = await g.listWorktrees(main);
  const by = (p: string) => list.find((w) => w.path === p)!;
  assert.strictEqual(list[0].path, main);
  assert.ok(list[0].isMain);
  assert.strictEqual(list[0].branch, 'main');
  assert.strictEqual(by(path.join(root, 'repo.feature-x')).branch, 'feature/x');
  assert.ok(!by(path.join(root, 'repo.feature-x')).isMain);
  assert.deepStrictEqual([by(locked).locked, by(locked).lockReason], [true, 'on a usb drive']);
  assert.ok(by(detached).detached);
  assert.strictEqual(by(detached).branch, undefined);
  assert.ok(by(gone).prunable);

  assert.match(await g.pruneWorktrees(main, true), /repo\.gone|gone/);
  await g.pruneWorktrees(main, false);
  assert.ok(!(await g.listWorktrees(main)).some((w) => w.path === gone));

  await g.unlockWorktree(main, locked);
  await g.removeWorktree(main, locked, false);
  await g.deleteBranch(main, 'locked-branch', false);
});

test('status reports staged, unstaged, untracked, renames and paths with spaces', async () => {
  const wt = path.join(root, 'repo.feature-x');
  write(path.join(wt, 'a.txt'), 'a changed\n');
  sh(wt, 'add', 'a.txt');
  write(path.join(wt, 'a.txt'), 'a changed twice\n');
  sh(wt, 'mv', 'dir with space/b.txt', 'dir with space/renamed b.txt');
  write(path.join(wt, 'new dir', 'n.txt'), 'n\n');

  const s = await g.getStatus(wt);
  assert.deepStrictEqual(
    s.staged.map((c) => [c.status, c.path, c.origPath]).sort(),
    [
      ['M', 'a.txt', undefined],
      ['R', 'dir with space/renamed b.txt', 'dir with space/b.txt'],
    ],
  );
  assert.deepStrictEqual(s.unstaged.map((c) => [c.status, c.path]), [['M', 'a.txt']]);
  assert.deepStrictEqual(s.untracked.map((c) => c.path), ['new dir/n.txt']);
  assert.strictEqual(g.changeCount(s), 3);
});

test('commits, ahead/behind, commit files and show', async () => {
  const wt = path.join(root, 'repo.feature-x');
  sh(wt, 'add', '-A');
  sh(wt, 'commit', '-m', 'feature work');
  write(path.join(wt, 'c.txt'), 'c\n');
  sh(wt, 'add', 'c.txt');
  sh(wt, 'commit', '-m', 'add c');

  const base = await g.detectBaseBranch(main);
  assert.strictEqual(base, 'origin/main');
  assert.deepStrictEqual(await g.aheadBehind(wt, base!), { ahead: 2, behind: 0 });

  const commits = await g.listCommits(wt, `${base}..HEAD`);
  assert.deepStrictEqual(commits.map((c) => c.subject), ['add c', 'feature work']);
  assert.strictEqual(commits[0].shortSha.length >= 7, true);

  const files = await g.commitFiles(wt, commits[1].sha);
  assert.deepStrictEqual(
    files.map((f) => [f.status, f.path, f.origPath]).sort(),
    [
      ['A', 'new dir/n.txt', undefined],
      ['M', 'a.txt', undefined],
      ['R', 'dir with space/renamed b.txt', 'dir with space/b.txt'],
    ],
  );
  assert.strictEqual(await g.show(wt, `${commits[1].sha}^:a.txt`), 'a\n');
  assert.strictEqual(await g.show(wt, 'HEAD:a.txt'), 'a changed twice\n');
  assert.strictEqual((await g.lastCommit(wt))?.subject, 'add c');
});

test('upstream ahead/behind and gone upstream', async () => {
  const wt = path.join(root, 'repo.feature-x');
  sh(wt, 'push', '-u', 'origin', 'feature/x');
  write(path.join(wt, 'd.txt'), 'd\n');
  sh(wt, 'add', 'd.txt');
  sh(wt, 'commit', '-m', 'unpushed');
  let s = await g.getStatus(wt);
  assert.strictEqual(s.upstream, 'origin/feature/x');
  assert.deepStrictEqual([s.ahead, s.behind], [1, 0]);
  assert.strictEqual((await g.revList(wt, '@{upstream}..HEAD')).length, 1);

  sh(main, 'push', 'origin', '--delete', 'feature/x');
  sh(main, 'fetch', '--prune');
  const branches = await g.listBranches(main);
  assert.ok(branches.find((b) => b.name === 'feature/x')!.upstreamGone);
  assert.ok(!branches.some((b) => b.name.endsWith('/HEAD')));
  s = await g.getStatus(wt);
  assert.strictEqual(s.upstream, 'origin/feature/x');
});

test('conflicted merge shows up as conflict', async () => {
  const wt = path.join(root, 'repo.conflict2');
  await g.addWorktree(main, { path: wt, newBranch: 'conflict2', ref: 'main' });
  write(path.join(wt, 'a.txt'), 'other side\n');
  sh(wt, 'commit', '-am', 'other side');
  assert.throws(() => sh(wt, 'merge', 'feature/x', '--no-edit'));
  const s = await g.getStatus(wt);
  assert.deepStrictEqual(s.conflicts.map((c) => c.path), ['a.txt']);
  // A dirty worktree needs --force to remove.
  await assert.rejects(g.removeWorktree(main, wt, false));
  await g.removeWorktree(main, wt, true);
});

test('branch name validation and ref existence', async () => {
  assert.ok(await g.isValidBranchName(main, 'feature/ok'));
  assert.ok(!(await g.isValidBranchName(main, 'bad..name')));
  assert.ok(await g.refExists(main, 'main'));
  assert.ok(!(await g.refExists(main, 'nope')));
});
