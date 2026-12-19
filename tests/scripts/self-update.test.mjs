import { posix, win32 } from 'node:path';

import { describe, expect, it } from 'vitest';

import { CHECK_INTERVAL_MS, checkedRecently, corepackScript, runUpdate } from '../../scripts/lib/self-update.mjs';

const ROOT = '/work/blockhand';

/** A fake git: answers by the first arguments, records every call. */
function fakeGit({
  toplevel = ROOT,
  upstream = 'origin/main',
  dirty = '',
  fetchOk = true,
  head = 'aaa',
  target = 'bbb',
  ancestor = true,
  changedDeps = '',
  mergeOk = true,
} = {}) {
  const calls = [];
  let current = head;
  const git = (args) => {
    calls.push(args.join(' '));
    const [command] = args;
    const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
    const no = (stderr = 'no') => ({ status: 1, stdout: '', stderr });
    if (command === 'rev-parse' && args[1] === '--show-toplevel') return toplevel === null ? no('not a repo') : ok(toplevel);
    if (command === 'rev-parse' && args.includes('--symbolic-full-name')) return upstream === null ? no('no upstream') : ok(upstream);
    if (command === 'rev-parse' && args[1] === 'HEAD') return ok(current);
    if (command === 'rev-parse' && args[1] === '@{u}') return ok(target);
    if (command === 'status') return ok(dirty);
    if (command === 'fetch') return fetchOk ? ok() : no('offline');
    if (command === 'merge-base') return ancestor ? ok() : no();
    if (command === 'diff') return ok(changedDeps);
    if (command === 'merge') {
      if (!mergeOk) return no('not possible to fast-forward');
      current = target;
      return ok();
    }
    return no(`unexpected git ${args.join(' ')}`);
  };
  return { git, calls };
}

function run(gitOptions, extra = {}) {
  const { git, calls } = fakeGit(gitOptions);
  const events = { installs: 0, builds: 0 };
  const result = runUpdate(ROOT, {
    git,
    isStandaloneClone: (top) => top === ROOT,
    install: () => {
      events.installs++;
      return extra.installResult ?? { ok: true, detail: 'exit 0' };
    },
    build: () => {
      events.builds++;
      if (extra.buildThrows) throw new Error('tsc failed');
      return { built: true };
    },
    ...extra.options,
  });
  return { result, calls, events };
}

describe('runUpdate', () => {
  it('fast-forwards, rebuilds, and leaves dependencies alone when the lockfile did not change', () => {
    const { result, calls, events } = run({});
    expect(result).toMatchObject({ outcome: 'updated', from: 'aaa', to: 'bbb' });
    expect(calls).toContain('merge --ff-only --quiet @{u}');
    expect(events).toEqual({ installs: 0, builds: 1 });
  });

  it('reinstalls dependencies before building when the lockfile or package.json changed', () => {
    const { result, events } = run({ changedDeps: 'pnpm-lock.yaml' });
    expect(result.outcome).toBe('updated');
    expect(result.detail).toMatch(/reinstalled/u);
    expect(events).toEqual({ installs: 1, builds: 1 });
  });

  it('never touches a checkout whose tracked files have local changes', () => {
    const { result, calls } = run({ dirty: ' M src/index.ts' });
    expect(result.outcome).toBe('skipped');
    expect(calls.some((call) => call.startsWith('fetch') || call.startsWith('merge'))).toBe(false);
  });

  it('does not fast-forward over local commits', () => {
    const { result, calls } = run({ ancestor: false });
    expect(result.outcome).toBe('skipped');
    expect(calls.some((call) => call.startsWith('merge '))).toBe(false);
  });

  it('skips a copy inside a larger repository, a registry install, and a branch with no upstream', () => {
    expect(run({ toplevel: '/work' }).result.outcome).toBe('skipped');
    expect(run({ toplevel: null }).result.outcome).toBe('skipped');
    expect(run({ upstream: null }).result.outcome).toBe('skipped');
  });

  it('reports up to date without merging, but still repairs a stale build', () => {
    const { result, calls, events } = run({ target: 'aaa' });
    expect(result.outcome).toBe('current');
    expect(calls.some((call) => call.startsWith('merge '))).toBe(false);
    expect(events.builds).toBe(1);
  });

  it('reports a failed fetch or install as failed instead of pretending', () => {
    expect(run({ fetchOk: false }).result.outcome).toBe('failed');
    const install = run({ changedDeps: 'package.json' }, { installResult: { ok: false, detail: 'exit 1' } });
    expect(install.result.outcome).toBe('failed');
    expect(install.events.builds).toBe(0);
    expect(run({}, { buildThrows: true }).result.outcome).toBe('failed');
  });
});

describe('checkedRecently', () => {
  const at = (checkedAt) => () => JSON.stringify({ checkedAt });
  it('rate limits to one check per interval', () => {
    expect(checkedRecently('x', 1_000_000, at(1_000_000 - 1000))).toBe(true);
    expect(checkedRecently('x', 1_000_000 + CHECK_INTERVAL_MS, at(1_000_000 - 1))).toBe(false);
  });
  it('checks again when the state file is missing, unreadable, or from the future', () => {
    expect(checkedRecently('x', 1000, () => {
      throw new Error('ENOENT');
    })).toBe(false);
    expect(checkedRecently('x', 1000, () => 'not json')).toBe(false);
    expect(checkedRecently('x', 1000, at(5000))).toBe(false);
  });
});

describe('corepackScript', () => {
  it('finds corepack next to Node on Windows and POSIX layouts', () => {
    const winNode = 'C:\\nvm\\v24\\node.exe';
    const winScript = win32.join('C:\\nvm\\v24', 'node_modules', 'corepack', 'dist', 'corepack.js');
    expect(corepackScript(winNode, (path) => path === winScript)).toBe(winScript);
    const posixNode = '/opt/node/bin/node';
    const posixScript = posix.join('/opt/node/bin', '..', 'lib', 'node_modules', 'corepack', 'dist', 'corepack.js');
    expect(corepackScript(posixNode, (path) => path === posixScript)).toBe(posixScript);
    expect(corepackScript(posixNode, () => false)).toBeNull();
  });
});
