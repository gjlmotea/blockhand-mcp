import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';

import { composeRuntime, type RuntimeConfig } from '../composition.js';
import { log } from '../logger.js';
import type { MinecraftConnection } from '../ports/minecraft-connection.js';
import { createMcpServer } from '../server/create-server.js';
import { spawnHub } from './proxy.js';
import {
  BUILD_HEADER,
  buildId,
  diskBuildId,
  newToken,
  removeHubState,
  shouldRetireFor,
  tokenMatches,
  writeHubState,
  type HubHealth,
  type HubSettings,
  type HubState,
} from './settings.js';
import { WriteLock } from './write-lock.js';

/**
 * 最大的合法請求是 20,000 格的藍圖：每格欄位都填到 schema 上限時約 7.4 MiB，
 * blockStates 全是需要跳脫的字元時約 11.2 MiB。32 MiB 留了餘裕。
 * token 在讀 body 之前就驗；body 也由這裡讀完再交給 SDK，所以 SDK 自己讀 body 的路徑不會經過。
 */
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const STALE_SESSION_MS = 30 * 60_000;
// Subscriptions change what the bridge buffers, not the world.
const LOCK_EXEMPT = new Set(['mc_events_subscribe', 'mc_events_unsubscribe']);

export interface HubHandle {
  readonly state: HubState;
  readonly close: (reason: string) => Promise<void>;
  readonly closed: Promise<void>;
  /** Why the hub closed, once it has; runHub starts a successor after a retirement. */
  readonly closeReason: () => string | null;
}

/** The hub closes with this reason when a newer build landed on disk while no game was connected. */
export const RETIRE_REASON = 'newer-build-on-disk';

interface Session {
  readonly transport: StreamableHTTPServerTransport;
  lastSeen: number;
}

function listen(server: Server, port: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      server.off('listening', onListening);
      if (error.code === 'EADDRINUSE') resolve(false);
      else reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve(true);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new Error('request body too large');
    chunks.push(buffer);
  }
  return chunks.length === 0 ? undefined : (JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown);
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

const detail = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The shared hub owns the fixed game port and the one live game connection; every AI session's
 * MCP process is a thin proxy that talks to it over loopback Streamable HTTP. Returns null when
 * another hub already owns the control port.
 */
export async function startHub(options: {
  readonly version: string;
  readonly config: RuntimeConfig;
  readonly settings: HubSettings;
  readonly connection?: MinecraftConnection;
  /** Reads the build id on disk; tests replace it. */
  readonly diskBuild?: () => string | null;
}): Promise<HubHandle | null> {
  const { version, config, settings } = options;
  const http = createServer();
  // The control port doubles as the election lock: whoever binds it first is the hub.
  if (!(await listen(http, settings.controlPort))) return null;

  const runtime = composeRuntime(version, { ...config, fallbackToRandomPort: false }, options.connection);
  try {
    await runtime.connection.start();
  } catch (error) {
    await new Promise<void>((resolve) => http.close(() => resolve()));
    throw error;
  }

  const token = newToken();
  const state: HubState = {
    pid: process.pid,
    controlPort: (http.address() as AddressInfo).port,
    wsPort: runtime.service.status().port,
    token,
    build: buildId(version),
    startedAt: new Date().toISOString(),
  };
  const lock = new WriteLock();
  const sessions = new Map<string, Session>();
  let lastActivity = Date.now();
  let lastConnected = Date.now();
  let closing: Promise<void> | null = null;
  let closedBecause: string | null = null;
  const readDiskBuild = options.diskBuild ?? (() => diskBuildId());
  let markClosed = (): void => {};
  const closed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });

  const health = (): HubHealth => ({
    ok: true,
    pid: process.pid,
    build: state.build,
    version,
    wsPort: state.wsPort,
    connected: runtime.service.status().connected,
    sessions: sessions.size,
    writer: lock.holder?.session ?? null,
  });

  async function openSession(): Promise<StreamableHTTPServerTransport> {
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, { transport, lastSeen: Date.now() });
        log('info', 'hub session opened', { sessions: sessions.size });
      },
    });
    transport.onclose = () => {
      if (transport.sessionId !== undefined && sessions.delete(transport.sessionId)) {
        log('info', 'hub session closed', { sessions: sessions.size });
      }
    };
    const server = createMcpServer({
      service: runtime.service,
      build: runtime.build,
      version,
      guardWrite: (tool, work) =>
        LOCK_EXEMPT.has(tool) ? work() : lock.run(transport.sessionId ?? 'initializing', tool, work),
    });
    // The SDK types onclose as optional, which exactOptionalPropertyTypes rejects for Transport.
    await server.connect(transport as unknown as Transport);
    return transport;
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!tokenMatches(token, request.headers.authorization)) {
      response.writeHead(401).end();
      return;
    }
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    if (request.method === 'GET' && path === '/health') {
      sendJson(response, 200, health());
      return;
    }
    if (request.method === 'POST' && path === '/shutdown') {
      // Never drop a live game connection on another session's behalf. The owner can still
      // restart a hub that holds one (?force=1), but never in the middle of a world write.
      const force = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams.get('force') === '1';
      if (runtime.service.status().connected && !force) {
        sendJson(response, 409, { ok: false, reason: 'game-connected', hint: 'POST /shutdown?force=1 drops the game connection; the player then types /connect again' });
        return;
      }
      // Only a newer build may replace this hub. A session that says which build it runs must be
      // newer; a request that does not say (an older copy, or a person) is honoured only when this
      // hub is itself older than the build on disk. Without this, sessions still running old code
      // in memory replaced every new hub with another new hub, about four times a minute.
      const requesterHeader = request.headers[BUILD_HEADER];
      const requester = Array.isArray(requesterHeader) ? requesterHeader[0] : requesterHeader;
      const newerThanThisHub = requester !== undefined ? shouldRetireFor(state.build, requester) : shouldRetireFor(state.build, readDiskBuild());
      if (!force && !newerThanThisHub) {
        sendJson(response, 409, {
          ok: false,
          reason: 'not-newer',
          build: state.build,
          hint: 'Only a newer build replaces this hub; attach to it instead. POST /shutdown?force=1 restarts it anyway.',
        });
        return;
      }
      if (lock.holder !== null) {
        sendJson(response, 409, { ok: false, reason: 'write-in-progress', writer: lock.holder.session, tool: lock.holder.tool });
        return;
      }
      sendJson(response, 200, { ok: true });
      void close('shutdown-request');
      return;
    }
    if (request.method === 'POST' && path === '/keepalive') {
      // 閒置的對話不送任何 MCP 請求，只看 /mcp 流量會誤判沒人在用；報到也算活動。
      lastActivity = Date.now();
      response.writeHead(204).end();
      return;
    }
    if (path !== '/mcp') {
      response.writeHead(404).end();
      return;
    }

    lastActivity = Date.now();
    const body = request.method === 'POST' ? await readJson(request) : undefined;
    const sessionHeader = request.headers['mcp-session-id'];
    const sessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;
    let transport: StreamableHTTPServerTransport | undefined;
    if (sessionId !== undefined) {
      const session = sessions.get(sessionId);
      if (session === undefined) {
        sendJson(response, 404, { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null });
        return;
      }
      session.lastSeen = Date.now();
      transport = session.transport;
    } else if (request.method === 'POST' && isInitializeRequest(body)) {
      transport = await openSession();
    } else {
      sendJson(response, 400, { jsonrpc: '2.0', error: { code: -32000, message: 'Session not initialized' }, id: null });
      return;
    }
    await transport.handleRequest(request, response, body);
  }

  http.on('request', (request: IncomingMessage, response: ServerResponse) => {
    void handle(request, response).catch((error: unknown) => {
      log('error', 'hub request failed', { detail: detail(error) });
      if (!response.headersSent) response.writeHead(500).end();
      else response.end();
    });
  });

  const housekeeping = setInterval(
    () => {
      const now = Date.now();
      for (const [id, session] of sessions) {
        if (now - session.lastSeen > STALE_SESSION_MS) {
          sessions.delete(id);
          void session.transport.close().catch(() => undefined);
        }
      }
      if (runtime.service.status().connected) {
        lastConnected = now;
        return;
      }
      // An update landed on disk (git pull, auto-update, rebuild) and no game is connected: hand
      // over to a hub running the new build now instead of keeping the old code until idle exit.
      if (lock.holder === null && shouldRetireFor(state.build, readDiskBuild())) {
        void close(RETIRE_REASON);
        return;
      }
      if (now - lastActivity >= settings.idleMs && now - lastConnected >= settings.idleMs) void close('idle');
    },
    Math.max(250, Math.min(30_000, Math.floor(settings.idleMs / 4))),
  );

  function close(reason: string): Promise<void> {
    closing ??= (async () => {
      closedBecause = reason;
      log('info', 'hub shutting down', { reason });
      clearInterval(housekeeping);
      // Remove the state file first so no new proxy attaches to a hub that is going away.
      removeHubState(settings.stateDir, token);
      await Promise.allSettled([...sessions.values()].map(async (session) => await session.transport.close()));
      sessions.clear();
      // Release the game port before the control port: once /health stops answering, 19131 is free.
      await runtime.connection.close();
      await new Promise<void>((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      });
    })().finally(markClosed);
    return closing;
  }

  writeHubState(settings.stateDir, state);
  return { state, close, closed, closeReason: () => closedBecause };
}

/** Entry point of the detached hub process (`index.js --hub`). */
export async function runHub(version: string, config: RuntimeConfig, settings: HubSettings): Promise<void> {
  let hub: HubHandle | null;
  try {
    hub = await startHub({ version, config, settings });
  } catch (error) {
    log('error', 'hub failed to start', { detail: detail(error) });
    process.exitCode = 3;
    return;
  }
  if (hub === null) {
    log('info', 'another hub already owns the control port; exiting', { controlPort: settings.controlPort });
    return;
  }
  const active = hub;
  log('info', 'hub ready', {
    pid: process.pid,
    controlPort: active.state.controlPort,
    connectCommand: `/connect 127.0.0.1:${String(active.state.wsPort)}`,
    build: active.state.build,
  });
  process.once('SIGINT', () => void active.close('SIGINT'));
  process.once('SIGTERM', () => void active.close('SIGTERM'));
  await active.closed;
  if (active.closeReason() === RETIRE_REASON) {
    // Start the successor right away so the fixed game port is answered again within seconds,
    // instead of waiting for the next session keepalive to notice the hub is gone.
    try {
      spawnHub(settings);
      log('info', 'started a hub on the newer build', {});
    } catch (error) {
      log('error', 'could not start the successor hub; the next session request will', { detail: detail(error) });
    }
  }
  process.exit(process.exitCode ?? 0);
}
