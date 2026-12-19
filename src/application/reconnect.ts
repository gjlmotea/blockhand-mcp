import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Reconnects the game to the bridge without the player: the AI calls one tool instead of asking
 * someone to type /connect.
 *
 * Only the game can open the connection, and only from its chat bar (a behavior pack script's
 * /connect opens nothing). On Windows this server can type into the chat bar itself with the
 * bundled background key tool (Win32 PostMessage, focus unchanged); then a "trust this server"
 * prompt may appear, answered with Up and Return. Elsewhere the server has no way to send keys,
 * so it returns the exact steps for the AI's own desktop tools. In classroom logs every lost
 * connection waited for a person to type /connect; this removes that wait where it can.
 */

export interface KeyResult {
  readonly ok: boolean;
  readonly output: string;
}

export type SendKeys = (args: readonly string[]) => Promise<KeyResult>;

export interface ReconnectPorts {
  readonly connected: () => boolean;
  readonly connectCommand: () => string;
  readonly awaitConnection: (timeoutMs: number) => Promise<boolean>;
  readonly sendKeys: SendKeys;
  readonly platform: NodeJS.Platform;
}

export interface ReconnectResult {
  readonly connected: boolean;
  readonly attempted: boolean;
  readonly steps: readonly string[];
  readonly next: string | null;
}

const KEY_SCRIPT = fileURLToPath(new URL('../../scripts/game-keys.mjs', import.meta.url));

/** Runs the bundled key tool with this Node; resolves with its output, never rejects. */
export const sendKeysWithBundledTool: SendKeys = (args) =>
  new Promise((resolve) => {
    let output = '';
    let child;
    try {
      child = spawn(process.execPath, [KEY_SCRIPT, ...args], { windowsHide: true });
    } catch (error) {
      resolve({ ok: false, output: error instanceof Error ? error.message : String(error) });
      return;
    }
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    child.once('error', (error) => resolve({ ok: false, output: `${output}${error.message}` }));
    child.once('close', (code) => resolve({ ok: code === 0, output: output.trim() }));
  });

export function manualSteps(connectCommand: string, platform: NodeJS.Platform): string {
  const keys =
    platform === 'darwin'
      ? 'On macOS, use your desktop tool that sends keys to the focused app without taking the screen (in the Claude desktop app: app_batch with key/type actions and target "focused")'
      : 'Use your own background key tool';
  return (
    `${keys}: press T, wait for the chat bar, type ${connectCommand}, press Return. If a prompt asks whether to trust the server, press Up then Return. ` +
    'Then call mc_await_connection. The game must be inside a world (the main menu and the world list have no chat bar); take a screenshot first if unsure. ' +
    'Ask the player only if no tool of yours can send keys to the game.'
  );
}

export async function reconnect(ports: ReconnectPorts): Promise<ReconnectResult> {
  const command = ports.connectCommand();
  if (ports.connected()) {
    return { connected: true, attempted: false, steps: ['already connected; nothing to do'], next: null };
  }
  if (ports.platform !== 'win32') {
    return { connected: false, attempted: false, steps: ['this server cannot send keys on this platform'], next: manualSteps(command, ports.platform) };
  }

  const steps: string[] = [];
  const probe = await ports.sendKeys(['--probe']);
  steps.push(`find the game window: ${probe.ok ? 'found' : 'not found'}`);
  if (!probe.ok) {
    return {
      connected: false,
      attempted: true,
      steps,
      next:
        `Minecraft Education does not seem to be running (${probe.output.split('\n').slice(-1)[0] ?? ''}). Start it yourself, wait until the player is in a world ` +
        '(signing in is the only step for the player), then call mc_reconnect again.',
    };
  }

  const typed = await ports.sendKeys(['--chat', command]);
  steps.push(`type ${command} in the chat bar: ${typed.ok ? 'queued' : `failed (${typed.output.split('\n').slice(-1)[0] ?? ''})`}`);
  if (typed.ok && (await ports.awaitConnection(8_000))) return { connected: true, attempted: true, steps, next: null };

  const trusted = await ports.sendKeys(['--keys', 'up,return']);
  steps.push(`answer a "trust this server" prompt (Up, Return): ${trusted.ok ? 'queued' : 'failed'}`);
  if (trusted.ok && (await ports.awaitConnection(10_000))) return { connected: true, attempted: true, steps, next: null };

  return {
    connected: false,
    attempted: true,
    steps,
    next:
      'Take a screenshot of the game. If it is on the main menu or the world list, enter the world first (keys can do it; see the README, Hands-off operation). ' +
      'If the chat bar opened but the text did not arrive, another app in the foreground can block typed text on some versions: bring the game forward briefly, ' +
      `type ${command}, press Return, accept the trust prompt, and give focus back. Ask the player only if that is not possible either.`,
  };
}
