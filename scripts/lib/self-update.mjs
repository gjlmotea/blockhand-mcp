// Keeps a git checkout of BlockHand on the newest published version without anyone pulling.
//
// Machines that run BlockHand from a clone of the public repository used to stay on whatever was
// cloned: one classroom machine ran a build eight weeks old while three fixes sat upstream. The
// launcher starts this in the background on every start (at most once per CHECK_INTERVAL_MS):
// fetch, fast-forward only, reinstall dependencies when the lockfile changed, rebuild. It never
// touches local work: a checkout with changes to tracked files, a branch with no upstream, or a
// history that has diverged is left alone and the reason is logged. Untracked files (local helper
// scripts) are kept as they are. A copy inside a larger repository (a monorepo working tree) or a
// copy installed from the package registry is not a standalone clone and is skipped: those update
// the way they were installed.
//
// The new build takes effect at the next start; the shared hub retires itself once no game is
// connected and a newer build is on disk, so long-running sessions move over too.

import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';

import { ensureBuild, staleBuildReason } from './ensure-build.mjs';

export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const LOCK_STALE_MS = 15 * 60 * 1000;
const GIT_TIMEOUT_MS = 60_000;
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;
const DEPENDENCY_FILES = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'];

export function stateDirectory(env = process.env) {
  return env.MINECRAFT_EDU_HUB_DIR && env.MINECRAFT_EDU_HUB_DIR.trim() !== ''
    ? env.MINECRAFT_EDU_HUB_DIR
    : join(homedir(), '.blockhand');
}

function defaultGit(root, args) {
  const result = spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return { status: result.error ? -1 : result.status, stdout: (result.stdout ?? '').trim(), stderr: (result.stderr ?? '').trim() };
}

/** corepack ships inside Node; find its script next to this Node so no PATH setup is needed. */
export function corepackScript(execPath = process.execPath, exists = existsSync) {
  const api = /^(?:[a-z]:[\\/]|\\\\)/iu.test(execPath) ? win32 : posix;
  const bin = api.dirname(execPath);
  const candidates = [
    api.join(bin, 'node_modules', 'corepack', 'dist', 'corepack.js'), // Windows layout
    api.join(bin, '..', 'lib', 'node_modules', 'corepack', 'dist', 'corepack.js'), // POSIX layout
  ];
  return candidates.find((path) => exists(path)) ?? null;
}

function defaultInstall(root, log) {
  const script = corepackScript();
  if (script === null) return { ok: false, detail: 'corepack was not found next to this Node' };
  const packageManager = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).packageManager ?? 'pnpm';
  log(`installing dependencies with ${String(packageManager)}`);
  const result = spawnSync(process.execPath, [script, packageManager, 'install', '--frozen-lockfile'], {
    cwd: root,
    encoding: 'utf8',
    timeout: INSTALL_TIMEOUT_MS,
    windowsHide: true,
    env: { ...process.env, COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' },
  });
  if (result.error) return { ok: false, detail: result.error.message };
  return { ok: result.status === 0, detail: `exit ${String(result.status)}: ${(result.stderr ?? '').trim().slice(-400)}` };
}

function samePath(a, b) {
  try {
    const left = realpathSync(a);
    const right = realpathSync(b);
    return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
  } catch {
    return false;
  }
}

/**
 * Runs one update check. Returns { outcome, detail, from?, to? }; outcome is one of
 * updated, current, skipped, failed. Every dependency can be replaced for tests.
 */
export function runUpdate(root, options = {}) {
  const {
    git = (args) => defaultGit(root, args),
    install = (log) => defaultInstall(root, log),
    build = () => ensureBuild(root, { stale: () => staleBuildReason(root), log }),
    isStandaloneClone = (toplevel) => samePath(toplevel, root),
    log = () => {},
  } = options;

  const top = git(['rev-parse', '--show-toplevel']);
  if (top.status !== 0) return { outcome: 'skipped', detail: 'not a git checkout (a copy from the package registry updates through the registry)' };
  if (!isStandaloneClone(top.stdout)) {
    return { outcome: 'skipped', detail: 'part of a larger repository; that repository decides when to update' };
  }
  const upstream = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  if (upstream.status !== 0 || upstream.stdout === '') return { outcome: 'skipped', detail: 'the current branch has no upstream' };
  const dirty = git(['status', '--porcelain', '--untracked-files=no']);
  if (dirty.status !== 0) return { outcome: 'failed', detail: `git status failed: ${dirty.stderr}` };
  if (dirty.stdout !== '') return { outcome: 'skipped', detail: 'tracked files have local changes; not touching them' };

  const fetched = git(['fetch', '--quiet']);
  if (fetched.status !== 0) return { outcome: 'failed', detail: `git fetch failed: ${fetched.stderr || 'timed out or offline'}` };
  const head = git(['rev-parse', 'HEAD']).stdout;
  const target = git(['rev-parse', '@{u}']).stdout;
  if (head === '' || target === '') return { outcome: 'failed', detail: 'could not resolve HEAD or its upstream' };
  if (head === target) {
    const rebuilt = build();
    return { outcome: 'current', detail: rebuilt.built ? 'already up to date; rebuilt a stale build' : 'already up to date', from: head, to: head };
  }
  if (git(['merge-base', '--is-ancestor', 'HEAD', '@{u}']).status !== 0) {
    return { outcome: 'skipped', detail: 'local commits that are not upstream; not fast-forwarding' };
  }
  const changed = git(['diff', '--name-only', 'HEAD', '@{u}', '--', ...DEPENDENCY_FILES]);
  const dependenciesChanged = changed.status === 0 && changed.stdout !== '';
  const merged = git(['merge', '--ff-only', '--quiet', '@{u}']);
  if (merged.status !== 0) return { outcome: 'failed', detail: `fast-forward failed: ${merged.stderr}`, from: head };
  log(`fast-forwarded ${head.slice(0, 10)} -> ${target.slice(0, 10)}`);

  if (dependenciesChanged) {
    const installed = install(log);
    if (!installed.ok) return { outcome: 'failed', detail: `updated the source but installing dependencies failed (${installed.detail})`, from: head, to: target };
  }
  try {
    build();
  } catch (error) {
    return { outcome: 'failed', detail: `updated the source but the build failed: ${error instanceof Error ? error.message : String(error)}`, from: head, to: target };
  }
  return { outcome: 'updated', detail: dependenciesChanged ? 'updated, reinstalled dependencies and rebuilt' : 'updated and rebuilt', from: head, to: target };
}

/** True when the last check is recent enough to skip this one. */
export function checkedRecently(statePath, now = Date.now(), read = (path) => readFileSync(path, 'utf8')) {
  try {
    const last = JSON.parse(read(statePath)).checkedAt;
    return typeof last === 'number' && now - last >= 0 && now - last < CHECK_INTERVAL_MS;
  } catch {
    return false;
  }
}

/** The background entry point: rate limit, single instance, log to the hub state directory. */
export function updateInBackground(root, { force = false, env = process.env } = {}) {
  if (env.BLOCKHAND_AUTO_UPDATE === '0') return null;
  const dir = stateDirectory(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const statePath = join(dir, 'update.json');
  const logPath = join(dir, 'update.log');
  const lock = join(dir, 'update.lock');
  if (!force && checkedRecently(statePath)) return null;
  try {
    mkdirSync(lock);
  } catch {
    try {
      if (Date.now() - statSync(lock).mtimeMs < LOCK_STALE_MS) return null;
      rmdirSync(lock);
      mkdirSync(lock);
    } catch {
      return null;
    }
  }
  const log = (line) => {
    try {
      appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`);
    } catch {
      // logging is best effort
    }
  };
  try {
    const result = runUpdate(root, { log });
    log(`${result.outcome}: ${result.detail}`);
    writeFileSync(statePath, `${JSON.stringify({ checkedAt: Date.now(), ...result }, null, 2)}\n`);
    return result;
  } catch (error) {
    log(`failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  } finally {
    try {
      rmdirSync(lock);
    } catch {
      // already gone
    }
  }
}
