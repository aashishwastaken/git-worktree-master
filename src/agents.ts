// Detects AI coding agents (and other VS Code windows) working in each worktree.
// Free of `vscode` imports so it can be unit tested.
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export const DEFAULT_AGENT_NAMES = [
  'claude',
  'codex',
  'aider',
  'gemini',
  'cursor-agent',
  'opencode',
  'goose',
  'amp',
  'copilot',
  'crush',
  'qwen',
  'cline',
  'kiro-cli',
  'droid',
];

export interface AgentProcess {
  pid: number;
  name: string;
  cwd: string;
}

/**
 * Picks the agent name out of a process command line. Interpreted agents run as
 * `node /path/to/claude` or `python /path/bin/aider`, so the first two args are checked.
 */
export function matchAgent(argv: string[], names: string[]): string | undefined {
  for (const arg of argv.slice(0, 2)) {
    if (!arg || arg.startsWith('-')) continue;
    const base = path.basename(arg).replace(/\.(exe|cmd|js|mjs|cjs|py)$/i, '').toLowerCase();
    if (names.includes(base)) return base;
  }
  return undefined;
}

function scanLinuxProcs(names: string[]): AgentProcess[] {
  const result: AgentProcess[] = [];
  let pids: string[];
  try {
    pids = fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p));
  } catch {
    return result;
  }
  for (const pid of pids) {
    try {
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
      const name = matchAgent(argv, names);
      if (!name) continue;
      result.push({ pid: Number(pid), name, cwd: fs.readlinkSync(`/proc/${pid}/cwd`) });
    } catch {
      // Process exited, or belongs to another user.
    }
  }
  return result;
}

function exec(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve) => execFile(cmd, args, { timeout: 10_000, maxBuffer: 16 * 1024 * 1024 }, (_e, out) => resolve(out ?? '')));
}

async function scanMacProcs(names: string[]): Promise<AgentProcess[]> {
  const ps = await exec('ps', ['-axo', 'pid=,args=']);
  const candidates: { pid: number; name: string }[] = [];
  for (const line of ps.split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const name = matchAgent(m[2].split(/\s+/), names);
    if (name) candidates.push({ pid: Number(m[1]), name });
  }
  if (!candidates.length) return [];
  const out = await exec('lsof', ['-a', '-d', 'cwd', '-Fn', '-p', candidates.map((c) => c.pid).join(',')]);
  const cwds = new Map<number, string>();
  let pid = 0;
  for (const line of out.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n') && pid) cwds.set(pid, line.slice(1));
  }
  return candidates.filter((c) => cwds.has(c.pid)).map((c) => ({ ...c, cwd: cwds.get(c.pid)! }));
}

/** Running agent processes with their working directories (Linux and macOS; empty elsewhere). */
export async function findAgentProcesses(names: string[] = DEFAULT_AGENT_NAMES): Promise<AgentProcess[]> {
  if (process.platform === 'linux') return scanLinuxProcs(names);
  if (process.platform === 'darwin') return scanMacProcs(names);
  return [];
}

// ---------------------------------------------------------------------------
// Cross-window presence: each VS Code window writes a small heartbeat file listing
// its folders into a directory shared by all windows (the extension's global storage).

export interface WindowPresence {
  id: string;
  pid: number;
  folders: string[];
  updated: number;
}

const STALE_MS = 90_000;

export function writePresence(dir: string, p: WindowPresence): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${safeName(p.id)}.json`), JSON.stringify(p));
}

export function removePresence(dir: string, id: string): void {
  fs.rmSync(path.join(dir, `${safeName(id)}.json`), { force: true });
}

export function readPresence(dir: string, now = Date.now()): WindowPresence[] {
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const result: WindowPresence[] = [];
  for (const f of files) {
    try {
      const p = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as WindowPresence;
      if (now - p.updated > STALE_MS || !isAlive(p.pid)) {
        fs.rmSync(path.join(dir, f), { force: true });
        continue;
      }
      result.push(p);
    } catch {
      // Partially written or unreadable; skip.
    }
  }
  return result;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function safeName(id: string): string {
  return id.replace(/[^\w.-]/g, '_');
}

// ---------------------------------------------------------------------------

/**
 * Most recent modification time in a worktree, from cheap signals: its index and HEAD
 * reflog (commits, staging, checkouts) plus the given changed files (edits).
 */
export function lastActivity(worktreePath: string, gitDir: string | undefined, changedFiles: string[]): number | undefined {
  let latest = 0;
  const consider = (p: string) => {
    try {
      latest = Math.max(latest, fs.statSync(p).mtimeMs);
    } catch {
      // deleted file
    }
  };
  if (gitDir) {
    consider(path.join(gitDir, 'index'));
    consider(path.join(gitDir, 'logs', 'HEAD'));
  }
  for (const f of changedFiles.slice(0, 300)) consider(path.join(worktreePath, f));
  return latest || undefined;
}

/** Agent names typically used for worktrees created by tools, based on their location. */
export function worktreeOrigin(p: string): string | undefined {
  const s = p.split(path.sep).join('/');
  if (s.includes('/.claude/worktrees/')) return 'Claude Code';
  if (s.includes('/.cursor/worktrees/')) return 'Cursor';
  if (s.includes('/.codex/worktrees/')) return 'Codex';
  if (s.includes('/conductor/workspaces/') || s.includes('/.conductor/')) return 'Conductor';
  if (s.includes('/.copilot/') || s.includes('/copilot-worktrees/')) return 'Copilot';
  return undefined;
}
