import { describe, expect, it } from 'vitest';

import { COMMAND_FAILED_STATUS, isFilteredFillNoop, outcomeHint } from '../../src/domain/outcome.js';

const zeroFill = { fillCount: 0 };

describe('isFilteredFillNoop', () => {
  it('treats a replace or keep fill that matched nothing as done, not failed', () => {
    expect(isFilteredFillNoop('fill 75 79 1905 103 79 1906 air 0 replace red_carpet', COMMAND_FAILED_STATUS, zeroFill)).toBe(true);
    expect(isFilteredFillNoop('fill 1 1 1 2 2 2 stone 0 keep', COMMAND_FAILED_STATUS, zeroFill)).toBe(true);
  });

  it('keeps a plain fill of 0 blocks, other statuses and other counts as they are', () => {
    expect(isFilteredFillNoop('fill 386 72 2031 390 72 2031 white_concrete', COMMAND_FAILED_STATUS, zeroFill)).toBe(false);
    expect(isFilteredFillNoop('fill 1 1 1 2 2 2 air 0 replace water', -2147483648, zeroFill)).toBe(false);
    expect(isFilteredFillNoop('fill 1 1 1 2 2 2 air 0 replace water', COMMAND_FAILED_STATUS, { fillCount: 3 })).toBe(false);
    expect(isFilteredFillNoop('setblock 1 1 1 stone replace', COMMAND_FAILED_STATUS, zeroFill)).toBe(false);
  });
});

describe('outcomeHint', () => {
  const failed = (commandLine: string, statusMessage: string | null, data: Record<string, unknown> | null = null) => ({
    ok: false,
    commandLine,
    statusCode: COMMAND_FAILED_STATUS,
    statusMessage,
    data,
  });

  it('explains a plain fill that changed nothing, and how to check for an unloaded area', () => {
    const hint = outcomeHint(failed('fill 24 115 1898 88 121 1962 air', '已填滿 0 個方塊', zeroFill));
    expect(hint).toContain('outside the loaded area');
    expect(hint).toContain('mc_test_block');
  });

  it('reads a syntax error on a namespaced id as an id this world does not know', () => {
    expect(outcomeHint(failed('give @p ball:basketball 1', '語法錯誤：預期外的「ball:basketball」：於「give @p >>ball:basketball<< 1」'))).toContain(
      'not active in this world',
    );
    expect(outcomeHint(failed('give @p gjl:x 1', 'Syntax error: Unexpected "gjl:x": at "give @p >>gjl:x<< 1"'))).toContain('mc_worlds');
  });

  it('gives likely causes when the game rejects a command without a message', () => {
    expect(outcomeHint(failed('setblock 240 128 -361 bed ["direction":2]', null))).toContain('without a message');
  });

  it('says a filtered fill that matched nothing is not a failure, and stays quiet otherwise', () => {
    expect(outcomeHint({ ok: true, commandLine: 'fill 1 1 1 2 2 2 air 0 replace water', statusCode: COMMAND_FAILED_STATUS, statusMessage: '已填滿 0 個方塊', data: zeroFill })).toContain(
      'not a failure',
    );
    expect(outcomeHint({ ok: true, commandLine: 'time query daytime', statusCode: 0, statusMessage: 'Daytime is 1000', data: null })).toBe('');
  });
});
