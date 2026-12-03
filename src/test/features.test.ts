import * as assert from 'assert';
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { after, before, test } from 'node:test';
import * as agents from '../agents';
import * as g from '../git';
import * as gh from '../github';
import { MetaStore, renderEnvFile } from '../meta';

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
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wtm-feat-')));
  main = path.join(root, 'repo');
  fs.mkdirSync(main);
  sh(main, 'init', '-b', 'main');
  write(path.join(main, 'shared.txt'), 'line1\nline2\nline3\n');
  write(path.join(main, 'other.txt'), 'other\n');
  write(path.join(main, '.gitignore'), '.env\nnode_modules/\nnotes.md\n');
  sh(main, 'add', '.');
  sh(main, 'commit', '-m', 'initial');
});

after(() => fs.rmSync(root, { recursive: true, force: true }));

test('predicts conflicts with the base branch and lists changed files', async () => {
  const wt = path.join(root, 'repo.agent-a');
  await g.addWorktree(main, { path: wt, newBranch: 'agent-a', ref: 'main' });
  write(path.join(wt, 'shared.txt'), 'line1\nAGENT A\nline3\n');
  sh(wt, 'commit', '-am', 'agent a');

  // No conflict yet: main hasn't moved.
  assert.deepStrictEqual(await g.predictConflicts(wt, 'HEAD', 'main'), []);
  assert.deepStrictEqual(await g.diffNames(wt, 'main...HEAD'), ['shared.txt']);

  write(path.join(main, 'shared.txt'), 'line1\nMAIN\nline3\n');
  write(path.join(main, 'other.txt'), 'other changed\n');
  sh(main, 'commit', '-am', 'main moves');
  assert.deepStrictEqual(await g.predictConflicts(wt, 'HEAD', 'main'), ['shared.txt']);
  // The worktree itself was not touched.
  assert.strictEqual(fs.readFileSync(path.join(wt, 'shared.txt'), 'utf8'), 'line1\nAGENT A\nline3\n');
  assert.strictEqual(sh(wt, 'status', '--porcelain'), '');
});

test('snapshots uncommitted, untracked and selected ignored files without touching the worktree, then restores them', async () => {
  const wt = path.join(root, 'repo.snap');
  await g.addWorktree(main, { path: wt, newBranch: 'snap', ref: 'main' });
  write(path.join(wt, 'other.txt'), 'edited\n');
  sh(wt, 'add', 'other.txt');
  write(path.join(wt, 'new file.txt'), 'brand new\n');
  fs.rmSync(path.join(wt, 'shared.txt'));
  write(path.join(wt, '.env'), 'SECRET=1\n');
  write(path.join(wt, 'node_modules', 'x', 'index.js'), 'x\n');
  write(path.join(wt, 'notes.md'), 'todo\n');
  const statusBefore = sh(wt, 'status', '--porcelain');

  const ignored = await g.ignoredEntries(wt);
  assert.deepStrictEqual(ignored.sort(), ['.env', 'node_modules/', 'notes.md']);

  const sha = await g.snapshotWorktree(wt, 'snap', ['.env', 'notes.md']);
  assert.ok(sha);
  assert.strictEqual(sh(wt, 'status', '--porcelain'), statusBefore, 'snapshot must not change the index or files');

  const snaps = await g.listSnapshots(main);
  assert.strictEqual(snaps.length, 1);
  assert.strictEqual(snaps[0].kind, 'worktree');
  assert.strictEqual(snaps[0].parent, sh(wt, 'rev-parse', 'HEAD').trim());
  assert.match(snaps[0].subject, /snap/);
  assert.deepStrictEqual((await g.diffNames(main, snaps[0].parent!, snaps[0].sha)).sort(), ['.env', 'new file.txt', 'notes.md', 'other.txt', 'shared.txt']);

  // Nothing to save on a clean worktree.
  const clean = path.join(root, 'repo.clean');
  await g.addWorktree(main, { path: clean, newBranch: 'clean', ref: 'main' });
  assert.strictEqual(await g.snapshotWorktree(clean, 'clean'), undefined);

  await g.removeWorktree(main, wt, true);
  const restored = path.join(root, 'repo.restored');
  await g.restoreSnapshot(main, snaps[0], restored, 'restored/snap');
  assert.strictEqual(fs.readFileSync(path.join(restored, 'other.txt'), 'utf8'), 'edited\n');
  assert.strictEqual(fs.readFileSync(path.join(restored, 'new file.txt'), 'utf8'), 'brand new\n');
  assert.strictEqual(fs.readFileSync(path.join(restored, '.env'), 'utf8'), 'SECRET=1\n');
  assert.ok(!fs.existsSync(path.join(restored, 'shared.txt')));
  assert.ok(!fs.existsSync(path.join(restored, 'node_modules')));
  // Restored as uncommitted changes on top of the original HEAD.
  assert.strictEqual(sh(restored, 'rev-parse', 'HEAD').trim(), snaps[0].parent);

  await g.deleteSnapshot(main, snaps[0].ref);
  assert.strictEqual((await g.listSnapshots(main)).length, 0);
});

test('branch tip snapshots keep force-deleted commits reachable', async () => {
  const wt = path.join(root, 'repo.doomed');
  await g.addWorktree(main, { path: wt, newBranch: 'doomed', ref: 'main' });
  write(path.join(wt, 'doomed.txt'), 'x\n');
  sh(wt, 'add', '.');
  sh(wt, 'commit', '-m', 'unmerged work');
  const tip = sh(wt, 'rev-parse', 'HEAD').trim();
  await g.removeWorktree(main, wt, false);
  await assert.rejects(g.deleteBranch(main, 'doomed', false));
  await g.snapshotBranch(main, 'doomed');
  await g.deleteBranch(main, 'doomed', true);
  const snap = (await g.listSnapshots(main)).find((s) => s.kind === 'branch')!;
  assert.strictEqual(snap.sha, tip);
  assert.strictEqual(snap.parent, undefined);
  const back = path.join(root, 'repo.back');
  await g.restoreSnapshot(main, snap, back, 'doomed');
  assert.strictEqual(sh(back, 'rev-parse', 'HEAD').trim(), tip);
});

test('.worktreeinclude matching', async () => {
  write(path.join(main, '.env'), 'A=1\n');
  write(path.join(main, 'notes.md'), 'n\n');
  write(path.join(main, 'node_modules', 'm', 'i.js'), 'm\n');
  write(path.join(main, '.worktreeinclude'), '.env\n');
  assert.deepStrictEqual(await g.untrackedMatching(main, path.join(main, '.worktreeinclude')), ['.env']);
});

test('disk usage counts bytes', async () => {
  const dir = path.join(root, 'du');
  write(path.join(dir, 'a'), 'x'.repeat(10_000));
  assert.ok((await g.diskUsage(dir)) >= 10_000);
});

test('detects agent processes and their working directory', { skip: process.platform !== 'linux' }, async () => {
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const fake = path.join(bin, 'claude');
  fs.symlinkSync(fs.realpathSync(execFileSync('which', ['sleep'], { encoding: 'utf8' }).trim()), fake);
  const wt = path.join(root, 'repo.agent-a');
  const child = spawn(fake, ['30'], { cwd: wt, stdio: 'ignore' });
  try {
    await new Promise((r) => setTimeout(r, 200));
    const found = (await agents.findAgentProcesses(['claude'])).find((a) => a.pid === child.pid);
    assert.ok(found, 'fake claude process should be found');
    assert.strictEqual(found.name, 'claude');
    assert.strictEqual(found.cwd, wt);
  } finally {
    child.kill();
  }
});

test('matchAgent handles interpreters and ignores flags', () => {
  const names = agents.DEFAULT_AGENT_NAMES;
  assert.strictEqual(agents.matchAgent(['/usr/bin/node', '/home/u/.npm/bin/claude', '--resume'], names), 'claude');
  assert.strictEqual(agents.matchAgent(['python3', '/home/u/.local/bin/aider'], names), 'aider');
  assert.strictEqual(agents.matchAgent(['codex.exe'], names), 'codex');
  assert.strictEqual(agents.matchAgent(['node', '--inspect', 'server.js'], names), undefined);
  assert.strictEqual(agents.matchAgent(['/usr/bin/bash'], names), undefined);
});

test('window presence: write, read, expire', () => {
  const dir = path.join(root, 'presence');
  agents.writePresence(dir, { id: 'w1', pid: process.pid, folders: ['/a'], updated: Date.now() });
  agents.writePresence(dir, { id: 'old', pid: process.pid, folders: ['/b'], updated: Date.now() - 10 * 60_000 });
  agents.writePresence(dir, { id: 'dead', pid: 999_999_999, folders: ['/c'], updated: Date.now() });
  assert.deepStrictEqual(agents.readPresence(dir).map((p) => p.id), ['w1']);
  assert.ok(!fs.existsSync(path.join(dir, 'old.json')), 'stale entries are cleaned up');
  agents.removePresence(dir, 'w1');
  assert.deepStrictEqual(agents.readPresence(dir), []);
});

test('worktree origin detection', () => {
  assert.strictEqual(agents.worktreeOrigin('/r/repo/.claude/worktrees/fix-bug'), 'Claude Code');
  assert.strictEqual(agents.worktreeOrigin('/home/u/.cursor/worktrees/repo/abc'), 'Cursor');
  assert.strictEqual(agents.worktreeOrigin('/home/u/code/repo.feature'), undefined);
});

test('metadata store: labels, notes, slots, cross-instance reload', () => {
  const file = path.join(root, 'meta', 'worktrees.json');
  const a = new MetaStore(file);
  a.update('/r/one', { label: 'review', color: 'blue', note: 'fix login' });
  assert.strictEqual(a.allocateSlot('/r/one', ['/r/one', '/r/two']), 1);
  assert.strictEqual(a.allocateSlot('/r/two', ['/r/one', '/r/two']), 2);
  assert.strictEqual(a.allocateSlot('/r/one', ['/r/one', '/r/two']), 1, 'slots are stable');

  const b = new MetaStore(file);
  assert.deepStrictEqual(b.get('/r/one'), { label: 'review', color: 'blue', note: 'fix login', slot: 1 });
  b.update('/r/one', { note: undefined });
  b.move('/r/two', '/r/three');
  a.reload();
  assert.strictEqual(a.get('/r/one').note, undefined);
  assert.strictEqual(a.get('/r/three').slot, 2);
  // Freed slot 2 is not reused while /r/three holds it; slot 3 goes to the next.
  assert.strictEqual(a.allocateSlot('/r/four', ['/r/one', '/r/three', '/r/four']), 3);
  a.delete('/r/one');
  assert.strictEqual(a.allocateSlot('/r/five', ['/r/three', '/r/four', '/r/five']), 1);
});

test('env file gives each slot unique ports and project names', () => {
  const out = renderEnvFile({ repoName: 'My Repo', branchSlug: 'feature-x', slot: 2, ports: { PORT: 3000, DB_PORT: 5432 }, portStep: 10 });
  assert.match(out, /^WORKTREE_SLOT=2$/m);
  assert.match(out, /^WORKTREE_PORT_OFFSET=20$/m);
  assert.match(out, /^COMPOSE_PROJECT_NAME=my-repo-feature-x$/m);
  assert.match(out, /^PORT=3020$/m);
  assert.match(out, /^DB_PORT=5452$/m);
});

test('GitHub PR parsing, check summaries and branch index', () => {
  const json = JSON.stringify([
    {
      number: 7, title: 'Old attempt', state: 'CLOSED', isDraft: false, url: 'u7', headRefName: 'feat', updatedAt: '2026-01-01T00:00:00Z',
      statusCheckRollup: [],
    },
    {
      number: 9, title: 'Feat', state: 'OPEN', isDraft: false, url: 'u9', headRefName: 'feat', reviewDecision: 'APPROVED', updatedAt: '2025-01-01T00:00:00Z',
      statusCheckRollup: [
        { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' },
        { __typename: 'CheckRun', status: 'IN_PROGRESS', conclusion: '' },
        { __typename: 'StatusContext', state: 'SUCCESS' },
      ],
    },
    {
      number: 10, title: 'Broken', state: 'OPEN', isDraft: true, url: 'u10', headRefName: 'broken', updatedAt: '2026-01-01T00:00:00Z',
      statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }, { status: 'COMPLETED', conclusion: 'SUCCESS' }],
    },
    { number: 11, title: 'Done', state: 'MERGED', isDraft: false, url: 'u11', headRefName: 'done', updatedAt: '2026-01-01T00:00:00Z', statusCheckRollup: null },
  ]);
  const byBranch = gh.indexByBranch(gh.parsePrList(json));
  assert.strictEqual(byBranch.get('feat')!.number, 9, 'open PR wins over a newer closed one');
  assert.strictEqual(byBranch.get('feat')!.checks, 'pending');
  assert.strictEqual(byBranch.get('feat')!.checksSummary, '1 pending, 2 passing');
  assert.strictEqual(gh.prBadge(byBranch.get('feat')!), '#9 ⋯ approved');
  assert.strictEqual(byBranch.get('broken')!.checks, 'failing');
  assert.strictEqual(gh.prBadge(byBranch.get('broken')!), '#10 draft ✗');
  assert.strictEqual(gh.prBadge(byBranch.get('done')!), '#11 merged');
  assert.strictEqual(byBranch.get('done')!.checks, 'none');
});

test('lastActivity uses index, HEAD reflog and changed files', () => {
  const wt = path.join(root, 'repo.agent-a');
  const gitDir = g.gitDirOf(wt)!;
  assert.ok(gitDir.includes(path.join('.git', 'worktrees')));
  const future = Date.now() / 1000 + 100;
  write(path.join(wt, 'touched.txt'), 'x');
  fs.utimesSync(path.join(wt, 'touched.txt'), future, future);
  const t = agents.lastActivity(wt, gitDir, ['touched.txt'])!;
  assert.ok(Math.abs(t - future * 1000) < 1000);
});

test('orphaned worktrees are detected and re-attached without touching their files', async () => {
  const commonDir = path.join(main, '.git');
  const lost = path.join(root, 'repo.lost');
  const broken = path.join(root, 'repo.broken');
  await g.addWorktree(main, { path: lost, newBranch: 'lost', ref: 'main' });
  await g.addWorktree(main, { path: broken, newBranch: 'broken', ref: 'main' });
  write(path.join(lost, 'other.txt'), 'work in progress\n');
  write(path.join(lost, 'brand-new.txt'), 'new\n');
  // Simulate what happened in the wild: the record vanishes, or the .git file is truncated.
  fs.rmSync(path.join(commonDir, 'worktrees', 'repo.lost'), { recursive: true });
  fs.writeFileSync(path.join(broken, '.git'), '');
  await g.pruneWorktrees(main, false);
  assert.ok(!(await g.listWorktrees(main)).some((w) => w.path === lost));
  await assert.rejects(g.getRepoForFolder(lost));

  assert.strictEqual(g.orphanOwner(path.join(lost, 'sub')), main);
  assert.strictEqual(g.orphanOwner(main), undefined);
  const orphans = g.findOrphanedWorktrees(commonDir, 'repo', [root]);
  assert.deepStrictEqual(
    orphans.map((o) => [path.basename(o.path), o.reason]),
    [
      ['repo.broken', 'broken-link'],
      ['repo.lost', 'missing-record'],
    ],
  );
  assert.strictEqual(orphans[0].record, path.join(commonDir, 'worktrees', 'repo.broken'), 'the surviving record is found');
  assert.strictEqual(orphans[1].record, undefined);

  const before = fs.readFileSync(path.join(lost, 'other.txt'), 'utf8');
  await g.reattachWorktree(main, lost, { ref: 'lost' });
  assert.strictEqual(fs.readFileSync(path.join(lost, 'other.txt'), 'utf8'), before);
  const wt = (await g.listWorktrees(main)).find((w) => w.path === lost);
  assert.strictEqual(wt?.branch, 'lost');
  const s = await g.getStatus(lost);
  assert.deepStrictEqual(s.unstaged.map((c) => c.path), ['other.txt']);
  assert.deepStrictEqual(s.untracked.map((c) => c.path), ['brand-new.txt']);
  assert.deepStrictEqual(s.staged, []);
  assert.ok(!g.findOrphanedWorktrees(commonDir, 'repo', [root]).some((o) => o.path === lost));
  assert.ok(!fs.readdirSync(os.tmpdir()).some((n) => n.startsWith('wtm-reattach-')), 'temp dirs cleaned up');

  // Re-attaching to a branch that is checked out elsewhere fails and leaves the folder as it was.
  const brokenBefore = fs.readFileSync(path.join(broken, '.git'), 'utf8');
  await assert.rejects(g.reattachWorktree(main, broken, { ref: 'lost' }));
  assert.strictEqual(fs.readFileSync(path.join(broken, '.git'), 'utf8'), brokenBefore);
  // A broken .git file with a surviving record is relinked in place.
  write(path.join(broken, 'other.txt'), 'edited while broken\n');
  await g.relinkWorktree(main, broken, orphans[0].record!);
  assert.strictEqual((await g.getRepoForFolder(broken)).toplevel, broken);
  assert.deepStrictEqual((await g.getStatus(broken)).unstaged.map((c) => c.path), ['other.txt']);
  assert.strictEqual(g.findOrphanedWorktrees(commonDir, 'repo', [root]).length, 0);
});

test('removing a worktree with a missing folder only drops that record', async () => {
  const a = path.join(root, 'repo.gone-a');
  const b = path.join(root, 'repo.gone-b');
  await g.addWorktree(main, { path: a, newBranch: 'gone-a', ref: 'main' });
  await g.addWorktree(main, { path: b, newBranch: 'gone-b', ref: 'main' });
  fs.rmSync(a, { recursive: true });
  fs.rmSync(b, { recursive: true });
  await g.removeWorktree(main, a, true);
  const paths = (await g.listWorktrees(main)).map((w) => w.path);
  assert.ok(!paths.includes(a));
  assert.ok(paths.includes(b));
});
