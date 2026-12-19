import { describe, expect, it } from 'vitest';

import { manualSteps, reconnect, type KeyResult, type ReconnectPorts } from '../../src/application/reconnect.js';

const COMMAND = '/connect 127.0.0.1:19131';

function ports(overrides: Partial<ReconnectPorts> & { connectAfter?: 'typing' | 'trust' | 'never'; probeOk?: boolean } = {}) {
  const sent: string[][] = [];
  let connected = false;
  let stage = 0;
  const { connectAfter = 'typing', probeOk = true, ...rest } = overrides;
  const value: ReconnectPorts = {
    connected: () => connected,
    connectCommand: () => COMMAND,
    awaitConnection: async () => {
      if ((connectAfter === 'typing' && stage >= 1) || (connectAfter === 'trust' && stage >= 2)) connected = true;
      return connected;
    },
    sendKeys: async (args): Promise<KeyResult> => {
      sent.push([...args]);
      if (args[0] === '--probe') return probeOk ? { ok: true, output: 'window=found' } : { ok: false, output: 'ERROR=no_window' };
      stage += 1;
      return { ok: true, output: 'queued' };
    },
    platform: 'win32',
    ...rest,
  };
  return { value, sent };
}

describe('reconnect', () => {
  it('does nothing when already connected', async () => {
    const { value, sent } = ports({ connected: () => true });
    expect(await reconnect(value)).toMatchObject({ connected: true, attempted: false });
    expect(sent).toEqual([]);
  });

  it('types the connect command in the chat bar on Windows and stops once connected', async () => {
    const { value, sent } = ports();
    const result = await reconnect(value);
    expect(result).toMatchObject({ connected: true, attempted: true, next: null });
    expect(sent).toEqual([['--probe'], ['--chat', COMMAND]]);
  });

  it('answers the trust prompt when typing alone did not connect', async () => {
    const { value, sent } = ports({ connectAfter: 'trust' });
    expect((await reconnect(value)).connected).toBe(true);
    expect(sent.at(-1)).toEqual(['--keys', 'up,return']);
  });

  it('says what to do next instead of claiming success when nothing worked', async () => {
    const { value } = ports({ connectAfter: 'never' });
    const result = await reconnect(value);
    expect(result.connected).toBe(false);
    expect(result.next).toContain('Take a screenshot');
    expect(result.steps).toHaveLength(3);
  });

  it('asks the AI to start the game when no game window exists, sending no keys', async () => {
    const { value, sent } = ports({ probeOk: false });
    const result = await reconnect(value);
    expect(result.next).toContain('Start it yourself');
    expect(sent).toEqual([['--probe']]);
  });

  it('returns exact steps for the AI tools on platforms where the server cannot send keys', async () => {
    const { value, sent } = ports({ platform: 'darwin' });
    const result = await reconnect(value);
    expect(result).toMatchObject({ connected: false, attempted: false });
    expect(result.next).toBe(manualSteps(COMMAND, 'darwin'));
    expect(result.next).toContain('target "focused"');
    expect(sent).toEqual([]);
  });
});
