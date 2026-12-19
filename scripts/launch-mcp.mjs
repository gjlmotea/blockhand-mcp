#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { ensureBuild, staleBuildReason } from './lib/ensure-build.mjs';
import { MIN_NODE_MAJOR, nodeVersionSupported } from './lib/mcp-registration.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const RUNTIME_URL = new URL('../dist/index.js', import.meta.url);
const RUNTIME_PATH = fileURLToPath(RUNTIME_URL);

function buildIfMissing() {
  try {
    ensureBuild(ROOT, { stale: () => staleBuildReason(ROOT) });
    return true;
  } catch (error) {
    fail('Could not build the server', error);
    return false;
  }
}

/**
 * Checks for a newer BlockHand in the background and applies it (scripts/self-update.mjs), so a
 * machine never keeps running an old copy because nobody remembered to pull. It never delays the
 * start: this session runs the build that is on disk now, and the next start, or the shared hub
 * once no game is connected, picks up the new one.
 */
function startBackgroundUpdate() {
  if (process.env.BLOCKHAND_AUTO_UPDATE === '0') return;
  try {
    spawn(process.execPath, [fileURLToPath(new URL('./self-update.mjs', import.meta.url))], {
      cwd: ROOT,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: process.env,
    }).unref();
  } catch {
    // An update check is never a reason not to start.
  }
}

function fail(message, error) {
  const detail = error instanceof Error ? `: ${error.message}` : '';
  process.stderr.write(`[blockhand-launcher] ${message}${detail}\n`);
  process.exitCode = 1;
}

if (!nodeVersionSupported(process.versions.node)) {
  fail(
    `Node ${MIN_NODE_MAJOR} or newer is required; this is ${process.versions.node}. Register BlockHand with a newer Node.`,
  );
} else if (!buildIfMissing()) {
  // fail() already explained why
} else if (!existsSync(RUNTIME_PATH)) {
  fail(`Build output not found: ${RUNTIME_PATH}. Run corepack pnpm install and corepack pnpm run build on this machine first.`);
} else {
  startBackgroundUpdate();
  try {
    const runtime = await import(RUNTIME_URL.href);
    if (typeof runtime.main !== 'function') {
      fail('The build output does not export main(); rebuild it.');
    } else {
      try {
        await runtime.main();
      } catch (error) {
        if (typeof runtime.reportFatal === 'function') runtime.reportFatal(error);
        else fail('MCP server failed to start', error);
      }
    }
  } catch (error) {
    fail('Could not load the MCP build output', error);
  }
}
