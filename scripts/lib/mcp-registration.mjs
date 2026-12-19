import { posix, win32 } from 'node:path';

export const MCP_NAME = 'minecraft-edu';
/**
 * The Node release this project is developed and tested on (the workspace .nvmrc). Only the
 * installer and doctor mention it; nothing refuses to run on another supported release.
 */
export const REQUIRED_NODE_VERSION = '24.22.3';

/**
 * The oldest Node major the server runs on, same as package.json engines. The launcher used to
 * demand the exact baseline above, so every Node upgrade silently broke every registration that
 * still pointed at the previous patch release, and AI sessions lost the tools without knowing why.
 */
export const MIN_NODE_MAJOR = 22;

export function nodeVersionSupported(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/u.exec(String(version ?? '').trim());
  return match !== null && Number(match[1]) >= MIN_NODE_MAJOR;
}

export const REQUIRED_ENV = Object.freeze({
  MINECRAFT_EDU_WS_HOST: '127.0.0.1',
  MINECRAFT_EDU_WS_PORT: '19131',
  MINECRAFT_EDU_WS_PORT_FALLBACK: '1',
});

const ALLOWED_ENV_NAMES = new Set([
  ...Object.keys(REQUIRED_ENV),
  'MINECRAFT_EDU_COMMAND_TIMEOUT_MS',
  'MINECRAFT_EDU_EVENT_BUFFER',
  'MINECRAFT_EDU_MAX_BUILD_BLOCKS',
  'MINECRAFT_EDU_UNDO_ENABLED',
  'MINECRAFT_EDU_UNDO_MAX_BLOCKS',
  'MINECRAFT_EDU_STEP_DELAY_MS',
  'MINECRAFT_EDU_DEBUG_FRAMES',
  'MINECRAFT_EDU_ENCRYPTION',
]);

function pathApi(value) {
  return /^(?:[a-z]:[\\/]|\\\\)/i.test(value) ? win32 : posix;
}

export function normalizeComparablePath(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const api = pathApi(value);
  const normalized = api.normalize(value.trim()).replace(/[\\/]+$/, '');
  return api === win32 ? normalized.toLowerCase() : normalized;
}

export function samePath(left, right) {
  const normalizedLeft = normalizeComparablePath(left);
  const normalizedRight = normalizeComparablePath(right);
  return normalizedLeft !== null && normalizedLeft === normalizedRight;
}

export function isNodeCommand(command) {
  if (typeof command !== 'string' || command.trim() === '') return false;
  const basename = pathApi(command).basename(command).toLowerCase();
  return basename === 'node' || basename === 'node.exe';
}

export function isAbsolutePortablePath(value) {
  return typeof value === 'string' && value.trim() !== '' && pathApi(value).isAbsolute(value);
}

export function isBlockHandEntryPath(value) {
  const normalized = normalizeComparablePath(value)?.replaceAll('\\', '/');
  if (normalized === undefined || normalized === null) return false;
  return (
    normalized.endsWith('/minecraft-edu/dist/index.js') ||
    normalized.endsWith('/minecraft-edu/scripts/launch-mcp.mjs')
  );
}

export function createDesiredRegistration({ nodePath, launcherPath }) {
  return {
    name: MCP_NAME,
    enabled: true,
    transport: {
      type: 'stdio',
      command: nodePath,
      args: [launcherPath],
      env: { ...REQUIRED_ENV },
    },
  };
}

function requiredEnvironmentMatches(environment) {
  if (
    environment !== null &&
    environment !== undefined &&
    (typeof environment !== 'object' || Array.isArray(environment))
  ) {
    return false;
  }
  const configured = environment ?? {};
  if (Object.keys(configured).some((key) => !ALLOWED_ENV_NAMES.has(key))) return false;
  return Object.entries(REQUIRED_ENV).every(
    ([key, value]) => configured[key] === undefined || configured[key] === value,
  );
}

function describeDifferences(entry, desired, currentPaths, registeredNodeUsable) {
  const differences = [];
  const transport = entry?.transport;
  if (entry?.enabled === false) differences.push('entry is disabled');
  if (transport?.type !== 'stdio') return [...differences, 'transport is not stdio'];
  if (!isNodeCommand(transport.command)) differences.push('command is not a Node executable');
  if (!isAbsolutePortablePath(transport.command)) differences.push('Node command is not an absolute path');
  if (!registeredNodeUsable) differences.push(`registered Node does not exist, cannot run, or is older than Node ${MIN_NODE_MAJOR}`);

  const args = Array.isArray(transport.args) ? transport.args : [];
  if (args.length !== 1) {
    differences.push(`expected 1 arg, got ${String(args.length)}`);
  } else if (
    !samePath(args[0], currentPaths.launcherPath) &&
    !samePath(args[0], currentPaths.distPath)
  ) {
    differences.push(`entry points somewhere else: ${String(args[0])}`);
  }

  if (!requiredEnvironmentMatches(transport.env)) {
    differences.push('loopback/port environment differs from the BlockHand baseline');
  }

  if (!samePath(transport.command, desired.transport.command)) {
    differences.push('Node path differs from the Node running this installer');
  }
  return differences;
}

/**
 * 分類既有 Codex entry。這個函式只判斷，不做任何設定寫入。
 *
 * `compatible` 特別接受同一工作樹的舊 `node dist/index.js` 形狀，避免為了
 * 換 launcher 而 remove/add，進而遺失使用者既有 timeout 或 tool policy。
 */
export function classifyRegistration(
  entry,
  desired,
  currentPaths,
  { registeredNodeUsable = false } = {},
) {
  if (entry === null || entry === undefined) {
    return { kind: 'missing', differences: [] };
  }

  const transport = entry.transport;
  const args = Array.isArray(transport?.args) ? transport.args : [];
  const entryPath = args.length === 1 && typeof args[0] === 'string' ? args[0] : null;
  const enabled = entry.enabled !== false;
  const currentEntry =
    entryPath !== null &&
    (samePath(entryPath, currentPaths.launcherPath) || samePath(entryPath, currentPaths.distPath));
  const validBase =
    transport?.type === 'stdio' &&
    isNodeCommand(transport.command) &&
    isAbsolutePortablePath(transport.command) &&
    registeredNodeUsable &&
    args.length === 1 &&
    enabled &&
    requiredEnvironmentMatches(transport.env);

  if (
    validBase &&
    samePath(transport.command, desired.transport.command) &&
    samePath(entryPath, currentPaths.launcherPath)
  ) {
    return { kind: 'exact', differences: [] };
  }

  if (validBase && currentEntry) {
    return {
      kind: 'compatible',
      differences: describeDifferences(entry, desired, currentPaths, registeredNodeUsable),
    };
  }

  return {
    kind: entryPath !== null && isBlockHandEntryPath(entryPath) ? 'blockhand-mismatch' : 'foreign',
    differences: describeDifferences(entry, desired, currentPaths, registeredNodeUsable),
  };
}
