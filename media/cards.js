// @ts-check
// Renders the Worktrees card view from state posted by the extension (src/cards.ts).
(function () {
  // @ts-ignore acquireVsCodeApi is injected by VS Code
  const vscode = acquireVsCodeApi();
  const root = /** @type {HTMLElement} */ (document.getElementById('root'));
  const filterInput = /** @type {HTMLInputElement} */ (document.getElementById('filter'));

  const saved = vscode.getState() || {};
  /** @type {Set<string>} ids of expanded <details> */
  const open = new Set(saved.open || []);
  filterInput.value = saved.filter || '';
  /** @type {any} */
  let state;

  const persist = () => vscode.setState({ open: [...open], filter: filterInput.value });

  /** @param {string} command @param {any} [context] */
  const run = (command, context) => vscode.postMessage({ type: 'run', command, context });

  // --- tiny DOM helpers ----------------------------------------------------

  /**
   * @param {string} tag
   * @param {Record<string, any>} [props]
   * @param {(Node | string | null | undefined | false)[]} [children]
   */
  function h(tag, props = {}, children = []) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'onclick') el.addEventListener('click', v);
      else if (k === 'context') el.setAttribute('data-vscode-context', JSON.stringify(v));
      else el.setAttribute(k, String(v));
    }
    for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
    return el;
  }
  /** @param {string} name @param {string} [extra] */
  const icon = (name, extra = '') => h('i', { class: `codicon codicon-${name} ${extra}`, 'aria-hidden': 'true' });

  /** @param {string} text @param {string} [cls] @param {string} [iconName] @param {string} [title] */
  const chip = (text, cls = '', iconName, title) => h('span', { class: `chip ${cls}`, title }, [iconName ? icon(iconName) : null, text]);

  /** @param {string} iconName @param {string} title @param {() => void} onclick @param {string} [cls] */
  const iconBtn = (iconName, title, onclick, cls = '') =>
    h('button', { class: `icon-btn ${cls}`, title, 'aria-label': title, onclick: (/** @type {Event} */ e) => (e.stopPropagation(), onclick()) }, [icon(iconName)]);

  // --- worktree card -------------------------------------------------------

  /** @param {any} w */
  function tone(w) {
    if (w.color) return w.color;
    if (w.missing) return 'orange';
    if (w.conflictsWithBase.length) return 'red';
    if (w.agentState === 'active') return 'blue';
    if (w.agentState === 'idle') return 'yellow';
    if (w.pr && w.pr.state === 'MERGED') return 'purple';
    if (w.changeCount) return 'orange';
    if (w.isOpen || w.changeCount === 0) return 'green';
    return 'muted';
  }

  /** @param {any} w */
  function avatarIcon(w) {
    if (w.missing) return ['warning'];
    if (w.agentState === 'active') return ['sync', 'codicon-modifier-spin'];
    if (w.agentState === 'idle') return ['hubot'];
    if (w.locked) return ['lock'];
    if (w.isMain) return ['repo'];
    if (w.detached) return ['git-commit'];
    return ['git-branch'];
  }

  /** @param {any} pr */
  function prChip(pr, context) {
    const cls = pr.state === 'MERGED' ? 'purple' : pr.state === 'CLOSED' ? '' : pr.checks === 'failing' ? 'red' : pr.checks === 'pending' ? 'yellow' : 'green';
    const iconName = pr.state === 'MERGED' ? 'git-merge' : pr.state === 'CLOSED' ? 'git-pull-request-closed' : pr.isDraft ? 'git-pull-request-draft' : 'git-pull-request';
    return h('button', { class: `chip ${cls}`, title: `${pr.title}\nChecks: ${pr.summary}\nClick to open`, onclick: () => run('openPullRequest', context) }, [icon(iconName), pr.badge]);
  }

  /** @param {any} w @param {any} repo */
  function card(w, repo) {
    const context = {
      webviewSection: 'worktree',
      path: w.path,
      isMain: w.isMain,
      isOpen: w.isOpen,
      locked: w.locked,
      missing: w.missing,
      hasPr: !!w.pr,
      hasBranch: w.hasBranch,
      hasMeta: !!(w.label || w.note || w.color),
    };
    const [av, avExtra] = avatarIcon(w);

    const sub = [w.folderName !== w.name ? w.folderName : null, w.isMain ? 'main worktree' : null, w.origin ? `by ${w.origin}` : null, w.lastActivity ? `active ${w.lastActivity}` : null]
      .filter(Boolean)
      .join(' · ');

    const chips = [];
    if (w.label) chips.push(chip(w.label, 'label', 'tag'));
    for (const a of w.agents) {
      const working = w.agentState === 'active';
      chips.push(h('span', { class: `chip ${working ? 'blue' : 'yellow'}`, title: `${a.name} (pid ${a.pid}) ${working ? 'is changing files' : 'has not changed files recently: done or waiting for input'}` }, [working ? h('span', { class: 'pulse' }) : icon('hubot'), `${a.name} ${working ? 'working' : 'idle'}`]));
    }
    if (w.isOpen) chips.push(chip('this window', 'green', 'window'));
    if (w.otherWindows) chips.push(chip(w.otherWindows === 1 ? 'other window' : `${w.otherWindows} windows`, '', 'multiple-windows'));
    if (w.changeCount) chips.push(chip(`${w.changeCount} changed`, 'orange', 'edit', changeTitle(w.counts)));
    if (w.aheadOfBase) chips.push(chip(`+${w.aheadOfBase}`, 'blue', 'git-commit', w.commitsLabel));
    if (w.upstream && (w.ahead || w.behind)) chips.push(chip(`↑${w.ahead} ↓${w.behind}`, '', 'cloud', w.upstream));
    if (w.pr) chips.push(prChip(w.pr, context));
    else if (w.upstreamGone) chips.push(chip('upstream gone', '', 'cloud'));
    if (w.stale) chips.push(chip('stale', '', 'history'));
    if (w.size) chips.push(chip(w.size, '', 'database'));

    const warnings = [];
    if (w.missing) warnings.push(h('div', { class: 'warn' }, [icon('warning'), h('span', {}, ['Folder is missing. Prune or remove it.'])]));
    if (w.conflictsWithBase.length)
      warnings.push(h('div', { class: 'warn', title: w.conflictsWithBase.join('\n') }, [icon('warning'), h('span', {}, [`${w.conflictsWithBase.length} file${w.conflictsWithBase.length === 1 ? '' : 's'} will conflict with ${repo.base}`])]));
    for (const o of w.overlaps) warnings.push(h('div', { class: 'warn' }, [icon('git-compare'), h('span', {}, [`Also changed in ${o.name} (${o.files} file${o.files === 1 ? '' : 's'})`])]));
    if (w.error) warnings.push(h('div', { class: 'error' }, [w.error]));

    // Left buttons drop off (whole, not clipped) when the card is narrow; everything is
    // still in the ⋯ menu. Remove and ⋯ on the right always stay visible.
    const moreBtn = iconBtn('ellipsis', 'More actions', () => openMenu(cardEl, moreBtn));
    const actions = h('div', { class: 'actions' }, [
      h('div', { class: 'actions-main' }, [
        !w.missing && iconBtn('empty-window', 'Open in new window', () => run('openInNewWindow', context)),
        !w.missing && !w.isOpen && iconBtn('folder-opened', 'Open in this window', () => run('openInCurrentWindow', context)),
        !w.missing && iconBtn('terminal', 'Open terminal', () => run('openTerminal', context)),
        !w.missing && iconBtn('hubot', 'Start agent…', () => run('startAgent', context)),
        !w.missing && iconBtn('diff-multiple', 'Review all changes', () => run('review', context)),
        !w.missing && iconBtn('git-compare', 'Compare with…', () => run('compareWith', context)),
        iconBtn('tag', 'Set label…', () => run('setLabel', context)),
        iconBtn('note', 'Edit note…', () => run('editNote', context)),
      ]),
      h('div', { class: 'actions-end' }, [!w.isMain && iconBtn('trash', 'Remove worktree…', () => run('remove', context), 'danger'), moreBtn]),
    ]);

    let filesEl = null;
    if (w.files.length) {
      const id = `files:${w.path}`;
      const details = /** @type {HTMLDetailsElement} */ (h('details', open.has(id) ? { open: '' } : {}, [
        h('summary', {}, [icon('chevron-right'), `${w.changeCount} uncommitted file${w.changeCount === 1 ? '' : 's'}`]),
        h(
          'ul',
          { class: 'files' },
          w.files
            .map((/** @type {any} */ f) => {
              const slash = f.path.lastIndexOf('/');
              return h('li', { title: `${f.path} (${f.group})`, onclick: () => run('openChange', { webviewSection: 'file', path: w.path, group: f.group, file: f.path }) }, [
                h('span', { class: `st st-${f.status}` }, [f.status === '?' ? 'U' : f.status === 'U' ? '!' : f.status]),
                h('span', { class: 'fname' }, [f.path.slice(slash + 1)]),
                slash > 0 ? h('span', { class: 'fdir' }, [f.path.slice(0, slash)]) : null,
              ]);
            })
            .concat(w.moreFiles ? [h('li', { class: 'muted' }, [`…and ${w.moreFiles} more`])] : []),
        ),
      ]));
      details.addEventListener('toggle', () => {
        details.open ? open.add(id) : open.delete(id);
        persist();
      });
      filesEl = details;
    }

    const cardEl = h(
      'article',
      {
        class: `card tone-${tone(w)}`,
        context,
        'data-search': [w.name, w.folderName, w.label, w.note, w.origin, ...w.agents.map((/** @type {any} */ a) => a.name), w.pr ? `#${w.pr.number} ${w.pr.title}` : ''].join(' ').toLowerCase(),
      },
      [
        h('div', { class: 'head' }, [
          h('div', { class: 'avatar' }, [icon(av, avExtra)]),
          h('div', { class: 'title' }, [h('div', { class: 'name', title: w.path }, [w.name]), h('div', { class: 'sub' }, [sub])]),
        ]),
        chips.length ? h('div', { class: 'chips' }, chips) : null,
        w.note ? h('div', { class: 'note', title: 'Click to edit', onclick: () => run('editNote', context) }, [icon('note'), h('span', {}, [w.note])]) : null,
        ...warnings,
        filesEl,
        w.lastCommit ? h('div', { class: 'sub', title: w.lastCommit.subject }, [`Last commit ${w.lastCommit.ago}: ${w.lastCommit.subject}`]) : null,
        w.changeCount === 0 && !w.aheadOfBase && !w.isMain ? h('div', { class: 'sub' }, ['Clean, nothing to merge']) : null,
        actions,
      ],
    );
    return cardEl;
  }

  /** @param {any} counts */
  function changeTitle(counts) {
    if (!counts) return undefined;
    return [
      counts.conflicts && `${counts.conflicts} conflicted`,
      counts.staged && `${counts.staged} staged`,
      counts.unstaged && `${counts.unstaged} modified`,
      counts.untracked && `${counts.untracked} untracked`,
    ]
      .filter(Boolean)
      .join(', ');
  }

  /** Opens VS Code's native context menu for a card (same items as right-click). */
  function openMenu(/** @type {HTMLElement} */ target, /** @type {HTMLElement} */ anchor) {
    const r = anchor.getBoundingClientRect();
    target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: r.left, clientY: r.bottom }));
  }

  // --- snapshots & orphans ----------------------------------------------------

  /** @param {any} repo */
  function orphanRows(repo) {
    return repo.orphans.map((/** @type {any} */ o) => {
      const context = { webviewSection: 'orphan', repo: repo.id, path: o.path };
      return h('div', { class: 'row orphan', context }, [
        icon('debug-disconnect'),
        h('div', { class: 'grow' }, [
          h('div', {}, [o.name]),
          h('div', { class: 'sub' }, [o.reason === 'missing-record' ? 'Worktree record missing; files intact' : o.repairable ? '.git file broken; record intact' : '.git file empty or broken']),
        ]),
        h('button', { class: 'text-btn', onclick: () => run('reattach', context) }, [icon('plug'), o.repairable ? 'Repair' : 'Re-attach']),
        iconBtn('empty-window', 'Open in new window', () => run('openOrphan', context)),
      ]);
    });
  }

  /** @param {any} repo */
  function snapshotRows(repo) {
    return repo.snapshots.map((/** @type {any} */ s) => {
      const context = { webviewSection: 'snapshot', repo: repo.id, ref: s.ref };
      return h('div', { class: 'row', context }, [
        icon(s.kind === 'branch' ? 'git-branch' : 'archive'),
        h('div', { class: 'grow' }, [h('div', {}, [s.title]), h('div', { class: 'sub' }, [`${s.kind === 'branch' ? 'Deleted branch tip' : 'Uncommitted work'} · ${s.ago}`])]),
        iconBtn('diff-multiple', 'View changes', () => run('viewSnapshot', context)),
        iconBtn('discard', 'Restore as new worktree…', () => run('restoreSnapshot', context)),
        iconBtn('trash', 'Delete snapshot…', () => run('deleteSnapshot', context), 'danger'),
      ]);
    });
  }

  // --- page --------------------------------------------------------------------

  function render() {
    if (!state) return;
    root.replaceChildren();
    if (state.empty) {
      root.append(h('p', { class: 'muted center' }, [state.empty]));
      return;
    }
    if (!state.loaded) {
      root.append(h('p', { class: 'muted center' }, ['Loading worktrees…']));
      return;
    }
    for (const repo of state.repos) {
      const repoContext = { webviewSection: 'repo', repo: repo.id };
      if (state.multiRepo) root.append(h('div', { class: 'repo-title', context: repoContext }, [icon('repo'), repo.name]));
      root.append(h('section', { class: 'cards' }, repo.worktrees.map((/** @type {any} */ w) => card(w, repo))));
      if (repo.worktrees.length === 1) {
        root.append(
          h('p', { class: 'muted center' }, [
            'Only the main worktree exists. ',
            h('button', { class: 'text-btn', onclick: () => run('create') }, [icon('add'), 'Create worktree']),
          ]),
        );
      }
      if (repo.orphans.length) {
        root.append(h('div', { class: 'section-title' }, [icon('debug-disconnect'), `Orphaned folders (${repo.orphans.length})`]));
        root.append(...orphanRows(repo));
      }
      if (repo.snapshots.length) {
        const id = `snapshots:${repo.id}`;
        const details = /** @type {HTMLDetailsElement} */ (h('details', open.has(id) ? { open: '' } : {}, [
          h('summary', { class: 'section-title' }, [icon('chevron-right'), icon('archive'), `Snapshots (${repo.snapshots.length})`]),
          ...snapshotRows(repo),
        ]));
        details.addEventListener('toggle', () => {
          details.open ? open.add(id) : open.delete(id);
          persist();
        });
        root.append(details);
      }
    }
    applyFilter();
  }

  function applyFilter() {
    const q = filterInput.value.trim().toLowerCase();
    for (const el of /** @type {NodeListOf<HTMLElement>} */ (root.querySelectorAll('article.card'))) {
      el.style.display = !q || (el.dataset.search || '').includes(q) ? '' : 'none';
    }
  }

  filterInput.addEventListener('input', () => {
    applyFilter();
    persist();
  });

  window.addEventListener('message', (e) => {
    if (e.data?.type === 'state') {
      state = e.data.state;
      render();
    }
  });
  vscode.postMessage({ type: 'ready' });
})();
