// Builds the server before the launcher starts it, when the build output is missing.
//
// dist/ is not in git, so a clean checkout, a `git clean -X`, or anything else that removes
// ignored files leaves the registered launcher with nothing to start, and the MCP client only
// reports "connection closed". Rebuilding here turns that into a slower first start instead.
//
// A missing build is always repaired: dist/index.js gone, or the build stamp gone (a build that
// stopped half-way). A build that is older than the source (its stamp hash no longer matches the
// inputs, for example after a git pull) is rebuilt when the caller asks for it: the launcher and
// the background updater do. A running session is not affected, because every module is loaded
// when it starts; the shared hub notices the new build on disk and retires itself once no game is
// connected (src/hub/hub-server.ts). One student machine ran an eight-week-old build because only
// a missing build used to count.
//
// Everything the build prints goes to stderr. stdout belongs to the MCP protocol.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { STAMP, buildInputs } from './build-inputs.mjs';

const LOCK_WAIT_MS = 180_000;
const LOCK_STALE_MS = 300_000;
const LOCK_POLL_MS = 500;

/** Why the build needs to be made, or null when it is complete. */
export function missingBuildReason(root, exists = existsSync) {
  if (!exists(join(root, 'dist', 'index.js'))) return 'dist/index.js is missing';
  if (!exists(join(root, STAMP))) return `${STAMP} is missing (an earlier build did not finish)`;
  return null;
}

/** Why the build no longer matches the source, or null when it does (or cannot be told). */
export function staleBuildReason(root, { read = (path) => readFileSync(path, 'utf8'), inputs = buildInputs } = {}) {
  let recorded;
  try {
    recorded = JSON.parse(read(join(root, STAMP))).hash;
  } catch {
    return null; // no stamp: missingBuildReason reports that case
  }
  let current;
  try {
    current = inputs(root).hash;
  } catch {
    return null;
  }
  return typeof recorded === 'string' && recorded !== current ? 'the build is older than the source' : null;
}

/** The three steps of `pnpm run build`, run with this Node so no pnpm is needed on PATH. */
export function buildSteps(root) {
  return [
    [join(root, 'scripts', 'build-stamp.mjs'), '--before'],
    [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', join(root, 'tsconfig.build.json')],
    [join(root, 'scripts', 'build-stamp.mjs')],
  ];
}

function defaultRun(args, root) {
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    // The child's stdout goes to our stderr too: build-stamp.mjs prints a summary line there.
    stdio: ['ignore', 2, 2],
    windowsHide: true,
  });
  if (result.error) return { ok: false, detail: result.error.message };
  return { ok: result.status === 0, detail: `exit ${String(result.status ?? result.signal)}` };
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Makes sure the build exists. Returns { built: boolean } or throws with a message for the
 * person reading the MCP client's log.
 *
 * Several AI sessions often start at the same time, so only one of them builds: the others
 * wait on a lock directory and then use what it built.
 */
export function ensureBuild(root, options = {}) {
  const {
    exists = existsSync,
    run = defaultRun,
    log = (line) => process.stderr.write(`[blockhand-launcher] ${line}\n`),
    sleep = sleepSync,
    now = Date.now,
    lockAge = (path) => now() - statSync(path).mtimeMs,
    makeLock = (path) => mkdirSync(path),
    removeLock = (path) => rmdirSync(path),
    makeCacheDir = (path) => mkdirSync(path, { recursive: true }),
    stale = () => null,
  } = options;

  const needed = () => missingBuildReason(root, exists) ?? stale();
  const cacheDir = join(root, 'node_modules', '.cache');
  const lock = join(cacheDir, 'blockhand-build.lock');
  if (needed() === null && !exists(lock)) return { built: false };

  const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  if (!exists(tsc)) {
    throw new Error(
      `the build is missing and dependencies are not installed (${tsc} not found). Run corepack pnpm install in ${root}, then start the MCP server again.`,
    );
  }

  makeCacheDir(cacheDir);
  const deadline = now() + LOCK_WAIT_MS;
  let announcedWait = false;
  for (;;) {
    try {
      makeLock(lock);
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    let age;
    try {
      age = lockAge(lock);
    } catch {
      continue; // released between the two calls; try to take it
    }
    if (age > LOCK_STALE_MS) {
      log('removing a build lock left by a process that did not finish');
      try {
        removeLock(lock);
      } catch {
        // someone else removed it first
      }
      continue;
    }
    if (now() > deadline) throw new Error(`another process has been building for too long (lock: ${lock})`);
    if (!announcedWait) {
      log('another process is building the server; waiting for it');
      announcedWait = true;
    }
    sleep(LOCK_POLL_MS);
  }

  try {
    // Another process may have finished the build while this one waited for the lock.
    const reason = needed();
    if (reason === null) return { built: false };
    log(`building the server first: ${reason}`);
    for (const step of buildSteps(root)) {
      const result = run(step, root);
      if (!result.ok) {
        throw new Error(`build step failed (${result.detail}): node ${step.join(' ')}. Run corepack pnpm run build in ${root} to see why.`);
      }
    }
    const after = missingBuildReason(root, exists);
    if (after !== null) throw new Error(`the build finished but ${after}`);
    log('build finished');
    return { built: true };
  } finally {
    try {
      removeLock(lock);
    } catch {
      // already gone
    }
  }
}
