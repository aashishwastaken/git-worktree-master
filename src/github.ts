// Pull request status via the GitHub CLI (`gh`). Free of `vscode` imports.
import { execFile } from 'child_process';

export type ChecksState = 'passing' | 'failing' | 'pending' | 'none';

export interface PullRequest {
  number: number;
  title: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft: boolean;
  url: string;
  headRefName: string;
  reviewDecision?: string;
  checks: ChecksState;
  checksSummary: string;
  updatedAt: string;
}

interface RawCheck {
  __typename?: string;
  status?: string;
  conclusion?: string;
  state?: string;
}

interface RawPr extends Omit<PullRequest, 'checks' | 'checksSummary'> {
  statusCheckRollup?: RawCheck[] | null;
}

export function summarizeChecks(rollup: RawCheck[] | null | undefined): { checks: ChecksState; summary: string } {
  if (!rollup?.length) return { checks: 'none', summary: 'No checks' };
  let pass = 0;
  let fail = 0;
  let pending = 0;
  for (const c of rollup) {
    // CheckRun has status/conclusion; StatusContext has state.
    const v = (c.conclusion || c.state || '').toUpperCase();
    if (c.status && c.status !== 'COMPLETED') pending++;
    else if (['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(v)) fail++;
    else if (v === 'PENDING' || v === 'EXPECTED' || v === '') pending++;
    else pass++;
  }
  const checks: ChecksState = fail ? 'failing' : pending ? 'pending' : 'passing';
  const parts = [fail && `${fail} failing`, pending && `${pending} pending`, pass && `${pass} passing`].filter(Boolean);
  return { checks, summary: parts.join(', ') };
}

/** PRs keyed by head branch; open PRs win over closed/merged ones, then most recently updated. */
export function indexByBranch(prs: PullRequest[]): Map<string, PullRequest> {
  const rank = (p: PullRequest) => (p.state === 'OPEN' ? 2 : p.state === 'MERGED' ? 1 : 0);
  const map = new Map<string, PullRequest>();
  for (const pr of prs) {
    const cur = map.get(pr.headRefName);
    if (!cur || rank(pr) > rank(cur) || (rank(pr) === rank(cur) && pr.updatedAt > cur.updatedAt)) map.set(pr.headRefName, pr);
  }
  return map;
}

export function parsePrList(json: string): PullRequest[] {
  return (JSON.parse(json) as RawPr[]).map(({ statusCheckRollup, ...pr }) => {
    const { checks, summary } = summarizeChecks(statusCheckRollup);
    return { ...pr, checks, checksSummary: summary };
  });
}

export function fetchPullRequests(cwd: string, ghPath = 'gh'): Promise<PullRequest[]> {
  const fields = 'number,title,state,isDraft,url,headRefName,reviewDecision,statusCheckRollup,updatedAt';
  return new Promise((resolve, reject) => {
    execFile(
      ghPath,
      ['pr', 'list', '--state', 'all', '--limit', '200', '--json', fields],
      { cwd, timeout: 30_000, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } },
      (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || err.message).trim()));
        else {
          try {
            resolve(parsePrList(stdout));
          } catch (e) {
            reject(e);
          }
        }
      },
    );
  });
}

export function prBadge(pr: PullRequest): string {
  if (pr.state === 'MERGED') return `#${pr.number} merged`;
  if (pr.state === 'CLOSED') return `#${pr.number} closed`;
  const checks = pr.checks === 'passing' ? ' ✓' : pr.checks === 'failing' ? ' ✗' : pr.checks === 'pending' ? ' ⋯' : '';
  const review = pr.reviewDecision === 'APPROVED' ? ' approved' : pr.reviewDecision === 'CHANGES_REQUESTED' ? ' changes requested' : '';
  return `#${pr.number}${pr.isDraft ? ' draft' : ''}${checks}${review}`;
}
