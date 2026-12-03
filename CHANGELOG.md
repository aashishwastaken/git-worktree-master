# Changelog

## 0.2.0

First public release as **Git Worktree Master**.

- Worktrees view: uncommitted changes, commits not in the base branch, upstream ahead/behind, file and commit diffs.
- Create (new/local/remote branch, GitHub PR, detached), open, switch (status bar), remove, lock, move, prune.
- AI agent awareness: detects Claude Code, Codex, Aider, Gemini CLI and other agents per worktree, shows working/idle, notifies when an agent goes idle, Start Agent with a task prompt.
- GitHub PR status and checks per branch (via `gh`).
- Conflict radar: predicted conflicts with the base branch and file overlaps between worktrees.
- Compare two worktrees, or review all of a worktree's changes, in a multi-file diff.
- Labels and notes per worktree, shared across windows.
- Safe removal: snapshots of uncommitted work, ignored files at risk, and unmerged branch tips; restore from the Snapshots node.
- Clean up merged/stale worktrees, disk usage, per-worktree env file with unique ports, `.worktreeinclude` support, symlinked files.
- Orphaned folder detection and re-attach for worktrees that lost their git link.
- Offers to exclude nested worktrees (e.g. `.claude/worktrees`) from Explorer and Search.
