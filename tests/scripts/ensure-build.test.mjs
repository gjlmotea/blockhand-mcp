import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { buildSteps, ensureBuild, missingBuildReason } from '../../scripts/lib/ensure-build.mjs';

const ROOT = '/work/blockhand';
const ENTRY = join(ROOT, 'dist', 'index.js');
const STAMP = join(ROOT, 'dist', '.build-inputs.json');
const TSC = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
const LOCK = join(ROOT, 'node_modules', '.cache', 'blockhand-build.lock');

function fakeWorld({ files = [], lockHeld = false, lockAgeMs = 0, buildOk = true } = {}) {
  const present = new Set(files);
  let lock = lockHeld;
  let clock = 0;
  const steps = [];
  const logs = [];
  const options = {
    exists: (path) => present.has(path),
    run: (args) => {
      steps.push(args);
      if (!buildOk) return { ok: false, detail: 'exit 2' };
      if (args.length === 1) {
        present.add(ENTRY);
        present.add(STAMP);
      }
      return { ok: true, detail: 'exit 0' };
    },
    log: (line) => logs.push(line),
    sleep: (ms) => {
      clock += ms;
    },
    now: () => clock,
    lockAge: () => {
      if (!lock) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      return lockAgeMs + clock;
    },
    makeLock: () => {
      if (lock) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
      lock = true;
    },
    removeLock: () => {
      lock = false;
    },
    makeCacheDir: () => {},
  };
  return {
    options,
    steps,
    logs,
    present,
    isLocked: () => lock,
    releaseLockWithBuild: () => {
      present.add(ENTRY);
      present.add(STAMP);
      lock = false;
    },
  };
}

describe('missingBuildReason', () => {
  it('完整的 build 回傳 null', () => {
    const files = new Set([ENTRY, STAMP]);
    expect(missingBuildReason(ROOT, (path) => files.has(path))).toBeNull();
  });

  it('缺 dist/index.js 或缺戳記都算沒 build 好', () => {
    expect(missingBuildReason(ROOT, (path) => path === STAMP)).toMatch(/index\.js/);
    expect(missingBuildReason(ROOT, (path) => path === ENTRY)).toMatch(/did not finish/);
  });
});

describe('ensureBuild', () => {
  it('build 已經完整時什麼都不做', () => {
    const world = fakeWorld({ files: [ENTRY, STAMP, TSC] });
    expect(ensureBuild(ROOT, world.options)).toEqual({ built: false });
    expect(world.steps).toEqual([]);
    expect(world.isLocked()).toBe(false);
  });

  it('缺 build 時照 pnpm run build 的三步重建，然後放開鎖', () => {
    const world = fakeWorld({ files: [TSC] });
    expect(ensureBuild(ROOT, world.options)).toEqual({ built: true });
    expect(world.steps).toEqual(buildSteps(ROOT));
    expect(world.steps[1][0]).toBe(TSC);
    expect(world.isLocked()).toBe(false);
    expect(world.logs.join('\n')).toMatch(/building the server first/);
  });

  it('沒裝依賴時不嘗試 build，錯誤訊息指出要先 pnpm install', () => {
    const world = fakeWorld();
    expect(() => ensureBuild(ROOT, world.options)).toThrow(/pnpm install/);
    expect(world.steps).toEqual([]);
  });

  it('build 失敗時丟出錯誤並放開鎖', () => {
    const world = fakeWorld({ files: [TSC], buildOk: false });
    expect(() => ensureBuild(ROOT, world.options)).toThrow(/build step failed/);
    expect(world.steps).toHaveLength(1);
    expect(world.isLocked()).toBe(false);
  });

  it('別的 session 正在 build 時等它做完，自己不再 build', () => {
    const world = fakeWorld({ files: [TSC], lockHeld: true });
    let waits = 0;
    world.options.sleep = () => {
      waits += 1;
      if (waits === 3) world.releaseLockWithBuild();
    };
    expect(ensureBuild(ROOT, world.options)).toEqual({ built: false });
    expect(world.steps).toEqual([]);
    expect(waits).toBe(3);
  });

  it('殘留太久的鎖會被清掉，然後自己 build', () => {
    const world = fakeWorld({ files: [TSC], lockHeld: true, lockAgeMs: 600_000 });
    expect(ensureBuild(ROOT, world.options)).toEqual({ built: true });
    expect(world.logs.join('\n')).toMatch(/did not finish/);
    expect(world.isLocked()).toBe(false);
  });

  it('等太久就放棄，並指出鎖的位置', () => {
    const world = fakeWorld({ files: [TSC], lockHeld: true });
    world.options.lockAge = () => 0;
    expect(() => ensureBuild(ROOT, world.options)).toThrow(LOCK);
  });
});
