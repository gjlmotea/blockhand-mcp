/**
 * Reading a command result the way a person would, so success and failure mean what they say.
 *
 * The game answers "0 blocks filled" with a failure status. For a fill with a replace or keep
 * filter that only means nothing matched the filter, which is the expected result of a cleanup
 * pass; classroom logs had 25 such "failures" hiding the 42 fills that really did nothing. Other
 * failures arrive with no message, or with a syntax error that really means "this world does not
 * know that id". The hints below say what the result usually means and how to check, so the AI
 * neither retries blindly nor reports a failure that is not one.
 */

/** The status the game uses for "the command ran but did nothing / the target is wrong". */
export const COMMAND_FAILED_STATUS = -2147352576;

function fillCount(data: Readonly<Record<string, unknown>> | null): number | null {
  const value = data?.['fillCount'];
  return typeof value === 'number' ? value : null;
}

/** True for `fill ... replace <block>` or `fill ... keep` that changed nothing: not a failure. */
export function isFilteredFillNoop(commandLine: string, statusCode: number | null, data: Readonly<Record<string, unknown>> | null): boolean {
  return /^\/?fill\b/iu.test(commandLine) && /\s(?:replace|keep)(?:\s|$)/iu.test(commandLine) && statusCode === COMMAND_FAILED_STATUS && fillCount(data) === 0;
}

/** "Unexpected 'x:y'" / 「預期外的「x:y」」: the game does not know a namespaced id. */
const UNKNOWN_ID = /(?:預期外的「|Unexpected ")([a-z0-9_.-]+:[a-z0-9_./-]+)/iu;

export interface OutcomeLike {
  readonly ok: boolean;
  readonly commandLine: string;
  readonly statusCode: number | null;
  readonly statusMessage: string | null;
  readonly data: Readonly<Record<string, unknown>> | null;
}

/** A short explanation of what a result usually means, or '' when it speaks for itself. */
export function outcomeHint(outcome: OutcomeLike): string {
  if (outcome.ok) {
    return isFilteredFillNoop(outcome.commandLine, outcome.statusCode, outcome.data)
      ? ' (Nothing matched the filter, so nothing changed; that is not a failure.)'
      : '';
  }
  if (/^\/?fill\b/iu.test(outcome.commandLine) && fillCount(outcome.data) === 0) {
    return (
      ' (No block changed. Either the area already holds that block, which is fine, or it is outside the loaded area far from every player, which is not: ' +
      'check one corner with mc_test_block. To build far away, teleport a player near it or add mc_ticking_area, then wait about 7 seconds before filling.)'
    );
  }
  const unknownId = outcome.statusMessage === null ? undefined : UNKNOWN_ID.exec(outcome.statusMessage)?.[1];
  if (unknownId !== undefined) {
    return (
      ` (The game does not know ${unknownId}. If it comes from an add-on, that pack is probably not active in this world: check the world's packs with mc_worlds. ` +
      'If it is a vanilla name, it may be a Java edition id that Bedrock spells differently.)'
    );
  }
  if (outcome.statusMessage === null && outcome.statusCode !== null) {
    return (
      ' (The game rejected it without a message. Common causes: the block cannot stand there (the other half of a bed or door collides, or it needs support), ' +
      'the area is not loaded, or the game does not accept that form of the command. Look at the spot with mc_read_block before retrying.)'
    );
  }
  return '';
}
