import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { defaultSaveLocations, listWorlds, type InventoryFs } from '../../src/application/world-inventory.js';

const NOW = Date.parse('2026-12-19T12:00:00Z');

/** A tiny in-memory file tree: paths ending in "/" are folders; values are file contents. */
function fakeFs(files: Record<string, { text?: string; mtime?: number; size?: number }>): InventoryFs {
  const entries = new Map<string, { text?: string; mtime?: number; size?: number }>();
  for (const [path, value] of Object.entries(files)) {
    entries.set(path, value);
    let parent = path;
    while (parent.includes('/')) {
      parent = parent.slice(0, parent.lastIndexOf('/'));
      if (parent !== '' && !entries.has(`${parent}/`)) entries.set(`${parent}/`, {});
    }
  }
  const isDir = (path: string): boolean => entries.has(`${path}/`);
  return {
    readdir: (path) => {
      if (!isDir(path)) throw new Error(`ENOENT ${path}`);
      const names = new Set<string>();
      for (const key of entries.keys()) {
        if (key.startsWith(`${path}/`)) {
          const rest = key.slice(path.length + 1).replace(/\/$/u, '');
          if (rest !== '') names.add(rest.split('/')[0]!);
        }
      }
      return [...names];
    },
    readText: (path) => {
      const entry = entries.get(path);
      if (entry?.text === undefined) throw new Error(`ENOENT ${path}`);
      return entry.text;
    },
    stat: (path) => {
      if (isDir(path)) return { isDirectory: true, size: 0, mtimeMs: 0 };
      const entry = entries.get(path);
      if (entry === undefined) throw new Error(`ENOENT ${path}`);
      return { isDirectory: false, size: entry.size ?? 10, mtimeMs: entry.mtime ?? 0 };
    },
  };
}

const STORE = { label: 'store', comMojang: '/a/com.mojang' };
const DESKTOP = { label: 'desktop', comMojang: '/b/com.mojang' };
const W = (root: string, id: string, file: string): string => join(root, 'minecraftWorlds', id, file);

describe('listWorlds', () => {
  const fs = fakeFs({
    [W(STORE.comMojang, 'AAA=', 'levelname.txt')]: { text: 'Harbor\n' },
    [W(STORE.comMojang, 'AAA=', 'level.dat')]: { mtime: NOW - 60_000, size: 100 },
    [W(STORE.comMojang, 'AAA=', 'db/000001.ldb')]: { mtime: NOW - 30_000, size: 900 },
    [W(STORE.comMojang, 'AAA=', 'world_behavior_packs.json')]: {
      text: JSON.stringify([{ pack_id: 'BEEF-1', version: [1, 0, 0] }, { pack_id: 'cafe-2', version: [0, 1, 0] }]),
    },
    [W(STORE.comMojang, 'AAA=', 'behavior_packs/ball/manifest.json')]: {
      text: '\uFEFF{"header":{"name":"Ball","uuid":"beef-1","version":[1,0,0]}}',
    },
    [join(STORE.comMojang, 'development_behavior_packs', 'cafe', 'manifest.json')]: { text: '{"header":{"uuid":"cafe-2"}}' },
    [W(STORE.comMojang, 'BBB=', 'levelname.txt')]: { text: 'Old farm' },
    [W(STORE.comMojang, 'BBB=', 'level.dat')]: { mtime: NOW - 86_400_000 },
    [W(DESKTOP.comMojang, 'AAA=', 'levelname.txt')]: { text: 'Something else' },
    [W(DESKTOP.comMojang, 'AAA=', 'level.dat')]: { mtime: NOW - 7 * 86_400_000 },
  });

  it('lists every save location, newest world first, with name, size and last write', () => {
    const inventory = listWorlds({ locations: [STORE, DESKTOP], fs, now: NOW });
    expect(inventory.locations.map((location) => [location.label, location.exists, location.worlds])).toEqual([
      ['store', true, 2],
      ['desktop', true, 1],
    ]);
    expect(inventory.worlds.map((world) => world.name)).toEqual(['Harbor', 'Old farm', 'Something else']);
    expect(inventory.worlds[0]).toMatchObject({ sizeBytes: 1000, lastWriteAt: new Date(NOW - 30_000).toISOString(), writtenRecently: true });
  });

  it('tells embedded packs from packs that only live in the development folder', () => {
    const harbor = listWorlds({ locations: [STORE], fs, now: NOW }).worlds[0]!;
    expect(harbor.behaviorPacks).toEqual([
      { uuid: 'beef-1', version: [1, 0, 0], embedded: true, inDevelopmentFolder: false },
      { uuid: 'cafe-2', version: [0, 1, 0], embedded: false, inDevelopmentFolder: true },
    ]);
    expect(harbor.embeddedPacks).toEqual([{ kind: 'behavior', folder: 'ball', name: 'Ball', uuid: 'beef-1', version: [1, 0, 0] }]);
  });

  it('flags the same folder id holding different worlds in two save locations', () => {
    const inventory = listWorlds({ locations: [STORE, DESKTOP], fs, now: NOW });
    expect(inventory.worlds.find((world) => world.name === 'Harbor')!.sameIdDifferentNameIn).toEqual(['desktop']);
  });

  it('names the likely open world only when exactly one was written recently', () => {
    expect(listWorlds({ locations: [STORE, DESKTOP], fs, now: NOW }).likelyOpen).toBe('Harbor (AAA=, store)');
    expect(listWorlds({ locations: [STORE, DESKTOP], fs, now: NOW + 3_600_000 }).likelyOpen).toBeNull();
  });

  it('filters by name and survives a missing save location', () => {
    const inventory = listWorlds({ locations: [STORE, { label: 'gone', comMojang: '/nowhere' }], fs, now: NOW, nameContains: 'farm' });
    expect(inventory.worlds.map((world) => world.name)).toEqual(['Old farm']);
    expect(inventory.locations[1]).toMatchObject({ exists: false, worlds: 0 });
  });
});

describe('defaultSaveLocations', () => {
  it('covers both Windows save folders, the macOS folder, and an override', () => {
    const windows = defaultSaveLocations('win32', { LOCALAPPDATA: 'L', APPDATA: 'R' }, 'H');
    expect(windows.map((location) => location.comMojang)).toEqual([
      join('L', 'Packages', 'Microsoft.MinecraftEducationEdition_8wekyb3d8bbwe', 'LocalState', 'games', 'com.mojang'),
      join('R', 'Minecraft Education Edition', 'games', 'com.mojang'),
    ]);
    expect(defaultSaveLocations('darwin', {}, '/Users/x')[0]!.comMojang).toBe(
      join('/Users/x', 'Library', 'Application Support', 'minecraftpe', 'games', 'com.mojang'),
    );
    expect(defaultSaveLocations('darwin', { MINECRAFT_EDU_COM_MOJANG: '/custom' }, '/Users/x')).toEqual([{ label: 'configured 1', comMojang: '/custom' }]);
  });
});
