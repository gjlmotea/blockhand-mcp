import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

/**
 * Lists the worlds Minecraft Education keeps on this computer, read from disk; the game is not
 * asked and does not need to be connected.
 *
 * Over the bridge there is no command that names the open world, and AIs kept guessing: one
 * teleported a player to coordinates from the previous world and dropped them from the sky, one
 * looked for a world on the wrong computer, one said a world lacked packs because it only looked at
 * the global pack folders. This answers those questions directly: every save location (Windows
 * keeps two, the Microsoft Store edition's LocalState and the desktop edition's Roaming folder,
 * and the same folder id can hold different worlds in each), each world's name, last write, the
 * packs it registers and the packs it carries inside its folder, and which world was written in
 * the last few minutes (the one most likely open).
 */

export interface PackRef {
  readonly uuid: string;
  readonly version: readonly number[] | null;
  /** The pack is inside the world folder, so it travels with an exported .mcworld. */
  readonly embedded: boolean;
  /** A development pack with this uuid is installed on this computer. */
  readonly inDevelopmentFolder: boolean;
}

export interface EmbeddedPack {
  readonly kind: 'behavior' | 'resource';
  readonly folder: string;
  readonly name: string | null;
  readonly uuid: string | null;
  readonly version: readonly number[] | null;
}

export interface WorldEntry {
  readonly location: string;
  readonly folderId: string;
  readonly path: string;
  readonly name: string | null;
  readonly lastWriteAt: string | null;
  readonly sizeBytes: number;
  readonly writtenRecently: boolean;
  readonly behaviorPacks: readonly PackRef[];
  readonly resourcePacks: readonly PackRef[];
  readonly embeddedPacks: readonly EmbeddedPack[];
  /** Another save location has a world with this folder id but a different name. */
  readonly sameIdDifferentNameIn: readonly string[];
}

export interface SaveLocation {
  readonly label: string;
  readonly comMojang: string;
}

export interface WorldInventory {
  readonly locations: ReadonlyArray<SaveLocation & { readonly exists: boolean; readonly worlds: number }>;
  readonly worlds: readonly WorldEntry[];
  readonly likelyOpen: string | null;
  readonly note: string;
}

export interface InventoryFs {
  readonly readdir: (path: string) => string[];
  readonly readText: (path: string) => string;
  readonly stat: (path: string) => { readonly isDirectory: boolean; readonly size: number; readonly mtimeMs: number };
}

const RECENT_MS = 3 * 60_000;

export const nodeInventoryFs: InventoryFs = {
  readdir: (path) => readdirSync(path),
  readText: (path) => readFileSync(path, 'utf8'),
  stat: (path) => {
    const info = statSync(path);
    return { isDirectory: info.isDirectory(), size: info.size, mtimeMs: info.mtimeMs };
  },
};

/** Where Minecraft Education keeps its com.mojang folder on this platform. */
export function defaultSaveLocations(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): SaveLocation[] {
  const override = env.MINECRAFT_EDU_COM_MOJANG?.trim();
  if (override) {
    return override.split(delimiter).filter(Boolean).map((path, index) => ({ label: `configured ${String(index + 1)}`, comMojang: path }));
  }
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
    const roaming = env.APPDATA ?? join(home, 'AppData', 'Roaming');
    return [
      {
        label: 'Microsoft Store edition (LocalState)',
        comMojang: join(local, 'Packages', 'Microsoft.MinecraftEducationEdition_8wekyb3d8bbwe', 'LocalState', 'games', 'com.mojang'),
      },
      { label: 'desktop edition (Roaming)', comMojang: join(roaming, 'Minecraft Education Edition', 'games', 'com.mojang') },
    ];
  }
  if (platform === 'darwin') {
    return [{ label: 'macOS', comMojang: join(home, 'Library', 'Application Support', 'minecraftpe', 'games', 'com.mojang') }];
  }
  return [];
}

function tryRead<T>(work: () => T): T | null {
  try {
    return work();
  } catch {
    return null;
  }
}

function parseJson(text: string | null): unknown {
  if (text === null) return null;
  // Pack manifests sometimes carry a byte order mark or // comments.
  const cleaned = text.replace(/^\uFEFF/u, '').replace(/^\s*\/\/.*$/gmu, '');
  return tryRead(() => JSON.parse(cleaned) as unknown);
}

function versionOf(value: unknown): number[] | null {
  return Array.isArray(value) && value.every((part) => typeof part === 'number') ? (value as number[]) : null;
}

function readManifest(fs: InventoryFs, folder: string): { name: string | null; uuid: string | null; version: number[] | null } {
  const manifest = parseJson(tryRead(() => fs.readText(join(folder, 'manifest.json')))) as
    | { header?: { name?: unknown; uuid?: unknown; version?: unknown } }
    | null;
  const header = manifest?.header;
  return {
    name: typeof header?.name === 'string' ? header.name : null,
    uuid: typeof header?.uuid === 'string' ? header.uuid.toLowerCase() : null,
    version: versionOf(header?.version),
  };
}

function subfolders(fs: InventoryFs, path: string): string[] {
  return (tryRead(() => fs.readdir(path)) ?? []).filter((name) => tryRead(() => fs.stat(join(path, name)).isDirectory) === true);
}

function developmentUuids(fs: InventoryFs, comMojang: string, kind: 'behavior' | 'resource'): Set<string> {
  const base = join(comMojang, `development_${kind}_packs`);
  const found = new Set<string>();
  for (const folder of subfolders(fs, base)) {
    const uuid = readManifest(fs, join(base, folder)).uuid;
    if (uuid !== null) found.add(uuid);
  }
  return found;
}

function readWorld(fs: InventoryFs, location: SaveLocation, folderId: string, development: Record<'behavior' | 'resource', Set<string>>, now: number) {
  const path = join(location.comMojang, 'minecraftWorlds', folderId);
  const name = tryRead(() => fs.readText(join(path, 'levelname.txt')).trim()) || null;
  let newest = 0;
  let size = 0;
  for (const file of ['level.dat', ...(tryRead(() => fs.readdir(join(path, 'db')))?.map((entry) => join('db', entry)) ?? [])]) {
    const info = tryRead(() => fs.stat(join(path, file)));
    if (info === null || info.isDirectory) continue;
    size += info.size;
    newest = Math.max(newest, info.mtimeMs);
  }
  const embedded: EmbeddedPack[] = [];
  for (const kind of ['behavior', 'resource'] as const) {
    const base = join(path, `${kind}_packs`);
    for (const folder of subfolders(fs, base)) embedded.push({ kind, folder, ...readManifest(fs, join(base, folder)) });
  }
  const registered = (kind: 'behavior' | 'resource'): PackRef[] => {
    const list = parseJson(tryRead(() => fs.readText(join(path, `world_${kind}_packs.json`))));
    if (!Array.isArray(list)) return [];
    return list.flatMap((entry: { pack_id?: unknown; version?: unknown }) => {
      if (typeof entry?.pack_id !== 'string') return [];
      const uuid = entry.pack_id.toLowerCase();
      return [
        {
          uuid,
          version: versionOf(entry.version),
          embedded: embedded.some((pack) => pack.kind === kind && pack.uuid === uuid),
          inDevelopmentFolder: development[kind].has(uuid),
        },
      ];
    });
  };
  return {
    location: location.label,
    folderId,
    path,
    name,
    lastWriteAt: newest > 0 ? new Date(newest).toISOString() : null,
    sizeBytes: size,
    writtenRecently: newest > 0 && now - newest < RECENT_MS,
    behaviorPacks: registered('behavior'),
    resourcePacks: registered('resource'),
    embeddedPacks: embedded,
    newest,
  };
}

export function listWorlds(
  options: { readonly locations?: readonly SaveLocation[]; readonly fs?: InventoryFs; readonly now?: number; readonly limit?: number; readonly nameContains?: string } = {},
): WorldInventory {
  const fs = options.fs ?? nodeInventoryFs;
  const now = options.now ?? Date.now();
  const locations = options.locations ?? defaultSaveLocations();
  const summary: Array<SaveLocation & { exists: boolean; worlds: number }> = [];
  const all: Array<ReturnType<typeof readWorld>> = [];
  for (const location of locations) {
    const worldsDir = join(location.comMojang, 'minecraftWorlds');
    const exists = tryRead(() => fs.stat(worldsDir).isDirectory) === true;
    const folders = exists ? subfolders(fs, worldsDir) : [];
    summary.push({ ...location, exists, worlds: folders.length });
    const development = { behavior: developmentUuids(fs, location.comMojang, 'behavior'), resource: developmentUuids(fs, location.comMojang, 'resource') };
    for (const folderId of folders) all.push(readWorld(fs, location, folderId, development, now));
  }
  all.sort((a, b) => b.newest - a.newest);
  const filter = options.nameContains?.toLowerCase();
  const worlds: WorldEntry[] = all
    .filter((world) => filter === undefined || (world.name ?? '').toLowerCase().includes(filter) || world.folderId.toLowerCase().includes(filter))
    .slice(0, options.limit ?? 50)
    .map(({ newest: _newest, ...world }) => ({
      ...world,
      sameIdDifferentNameIn: all
        .filter((other) => other.folderId === world.folderId && other.location !== world.location && other.name !== world.name)
        .map((other) => other.location),
    }));
  const recent = all.filter((world) => world.writtenRecently);
  const likelyOpen = recent.length === 1 ? `${recent[0]!.name ?? recent[0]!.folderId} (${recent[0]!.folderId}, ${recent[0]!.location})` : null;
  return {
    locations: summary,
    worlds,
    likelyOpen,
    note:
      'Read from disk; the game was not asked. writtenRecently means the world files changed in the last 3 minutes, which an open world usually does; ' +
      'likelyOpen is set only when exactly one world qualifies. A world joined on another computer (multiplayer) is saved only on the host and does not appear here. ' +
      'A pack listed in behaviorPacks/resourcePacks with embedded=false is not inside the world folder, so an exported .mcworld will not carry it.',
  };
}
