import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { RuntimeConfig } from '../composition.js';

export const SHARED_WS_PORT = 19131;
const DEFAULT_CONTROL_PORT = 19132;

export interface HubSettings {
  readonly enabled: boolean;
  readonly controlPort: number;
  readonly stateDir: string;
  readonly idleMs: number;
  readonly attachTimeoutMs: number;
}

export interface HubState {
  readonly pid: number;
  readonly controlPort: number;
  readonly wsPort: number;
  readonly token: string;
  readonly build: string;
  readonly startedAt: string;
}

export interface HubHealth {
  readonly ok: boolean;
  readonly pid: number;
  readonly build: string;
  readonly version: string;
  readonly wsPort: number;
  readonly connected: boolean;
  readonly sessions: number;
  readonly writer: string | null;
}

function readInt(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isNaN(parsed) || parsed < min || parsed > max ? fallback : parsed;
}

export function readHubSettings(config: RuntimeConfig, env: NodeJS.ProcessEnv = process.env): HubSettings {
  const flag = env['MINECRAFT_EDU_HUB'];
  const stateDir = env['MINECRAFT_EDU_HUB_DIR']?.trim();
  return {
    // A custom WebSocket port (doctor and smoke use 0) asks for an isolated standalone bridge.
    enabled: flag === '1' || (flag !== '0' && config.port === SHARED_WS_PORT),
    controlPort: readInt(env, 'MINECRAFT_EDU_HUB_PORT', DEFAULT_CONTROL_PORT, 0, 65_535),
    stateDir: stateDir === undefined || stateDir === '' ? join(homedir(), '.blockhand') : stateDir,
    idleMs: readInt(env, 'MINECRAFT_EDU_HUB_IDLE_MS', 10 * 60_000, 1_000, 24 * 3_600_000),
    attachTimeoutMs: readInt(env, 'MINECRAFT_EDU_HUB_ATTACH_MS', 8_000, 500, 60_000),
  };
}

/**
 * Identifies the build on disk. Preferred: the fingerprint of the inputs it was built from
 * (dist/.build-inputs.json, written by scripts/build-stamp.mjs), so an identical rebuild keeps
 * its id and does not needlessly replace a running hub, and different content never shares one.
 * Without a stamp, this module's mtime (tsc rewrites every output on each build).
 */
export function buildId(version: string): string {
  const here = fileURLToPath(import.meta.url);
  try {
    const stamp = JSON.parse(readFileSync(join(dirname(here), '..', '.build-inputs.json'), 'utf8')) as { hash?: unknown };
    if (typeof stamp.hash === 'string' && /^[0-9a-f]{64}$/.test(stamp.hash)) return `${version}+${stamp.hash.slice(0, 16)}`;
  } catch {
    // No stamp (a source run, or a build from before stamps existed): fall back below.
  }
  return `${version}+${String(Math.trunc(statSync(here).mtimeMs))}`;
}

/** The version part of a build id (`0.1.3+hash` -> `0.1.3`). */
export function versionOfBuild(build: string): string {
  return build.split('+')[0] ?? '';
}

/** Compares dotted numeric versions; anything unparsable counts as 0. */
export function compareVersions(a: string, b: string): number {
  const parts = (value: string): number[] => value.split('-')[0]!.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const left = parts(a);
  const right = parts(b);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

/**
 * The build id of what is on disk now, read fresh (not the one this process loaded), or null
 * while there is no complete build (a build in progress removes the stamp first). The shared hub
 * compares it with its own to notice an update that landed while it was running.
 */
export function diskBuildId(read: (path: string) => string = (path) => readFileSync(path, 'utf8')): string | null {
  const distDir = join(dirname(fileURLToPath(import.meta.url)), '..');
  try {
    const stamp = JSON.parse(read(join(distDir, '.build-inputs.json'))) as { hash?: unknown };
    const pkg = JSON.parse(read(join(distDir, '..', 'package.json'))) as { version?: unknown };
    if (typeof stamp.hash !== 'string' || !/^[0-9a-f]{64}$/.test(stamp.hash) || typeof pkg.version !== 'string') return null;
    return `${pkg.version}+${stamp.hash.slice(0, 16)}`;
  } catch {
    return null;
  }
}

/** True when the build on disk should replace a running hub: different, and not an older version. */
export function shouldRetireFor(running: string, onDisk: string | null): boolean {
  return onDisk !== null && onDisk !== running && compareVersions(versionOfBuild(onDisk), versionOfBuild(running)) >= 0;
}

export function newToken(): string {
  return randomBytes(24).toString('hex');
}

export function tokenMatches(expected: string, authorization: string | undefined): boolean {
  const given = Buffer.from(authorization?.startsWith('Bearer ') ? authorization.slice(7) : '');
  const wanted = Buffer.from(expected);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

const stateFile = (dir: string): string => join(dir, 'hub.json');
export const hubLogFile = (dir: string): string => join(dir, 'hub.log');

export function writeHubState(dir: string, state: HubState): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temporary = `${stateFile(dir)}.${String(process.pid)}.tmp`;
  writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
  renameSync(temporary, stateFile(dir));
}

export function readHubState(dir: string): HubState | null {
  try {
    const parsed = JSON.parse(readFileSync(stateFile(dir), 'utf8')) as Partial<HubState>;
    if (typeof parsed.token !== 'string' || typeof parsed.controlPort !== 'number' || typeof parsed.pid !== 'number') {
      return null;
    }
    return parsed as HubState;
  } catch {
    return null;
  }
}

/** Only removes the file this hub wrote; a newer hub may already have replaced it. */
export function removeHubState(dir: string, token: string): void {
  if (readHubState(dir)?.token === token) rmSync(stateFile(dir), { force: true });
}

export async function fetchHealth(state: HubState, timeoutMs = 1_500): Promise<HubHealth | null> {
  try {
    const response = await fetch(`http://127.0.0.1:${String(state.controlPort)}/health`, {
      headers: { authorization: `Bearer ${state.token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const health = (await response.json()) as HubHealth;
    return health.pid === state.pid ? health : null;
  } catch {
    return null;
  }
}

/**
 * 對話開著就定期報到，讓中樞不會因為「沒人呼叫工具」而關掉共用埠。
 * false 代表中樞已經不在，或已被別的中樞取代（token 對不上）。
 */
export async function sendKeepalive(state: HubState, timeoutMs = 3_000): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${String(state.controlPort)}/keepalive`, {
      method: 'POST',
      headers: { authorization: `Bearer ${state.token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/** Header a session sends with /shutdown so the hub can refuse a request from an older copy. */
export const BUILD_HEADER = 'x-blockhand-build';

export async function requestHubShutdown(state: HubState, requesterBuild?: string): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${String(state.controlPort)}/shutdown`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${state.token}`,
        ...(requesterBuild === undefined ? {} : { [BUILD_HEADER]: requesterBuild }),
      },
      signal: AbortSignal.timeout(1_500),
    });
    return response.ok;
  } catch {
    return false;
  }
}
