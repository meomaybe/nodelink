import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  NodeLinkEngine,
  TrackSource,
  makeTrackInfo,
  startLavalinkV4Server,
  type RustlinkEvent,
} from '../src/index.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function httpJson(
  url: string,
  method: string,
  password: string,
  body?: unknown,
): Promise<{ status: number; json: unknown }> {
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: password,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text === '' ? null : (JSON.parse(text) as unknown) };
}

function connectWs(
  url: string,
  headers: Record<string, string>,
): Promise<{ ws: WebSocket; messages: Record<string, unknown>[] }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const messages: Record<string, unknown>[] = [];
    const timer = setTimeout(() => reject(new Error('ws connect timeout')), 5000);
    ws.on('message', (data) => {
      messages.push(JSON.parse(data.toString()) as Record<string, unknown>);
    });
    ws.once('open', () => {
      clearTimeout(timer);
      resolve({ ws, messages });
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function waitForMessage(
  messages: Record<string, unknown>[],
  predicate: (m: Record<string, unknown>) => boolean,
  label: string,
  timeoutMs = 5000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = messages.find(predicate);
    if (found) return found;
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for WS message: ${label} (got ${JSON.stringify(messages)})`);
    }
    await sleep(10);
  }
}

describe('multi-client sessions sharing a guild', () => {
  it('scopes players per User-Id and routes player events only to the owning session', async () => {
    const password = 'multi-pass';
    const engine = new NodeLinkEngine();
    const handle = await startLavalinkV4Server(engine, {
      host: '127.0.0.1',
      port: 0,
      password,
    });
    const GUILD = '555555555555555555';
    const a = await connectWs(handle.wsUrl, {
      Authorization: password,
      'User-Id': '111111111111111111',
    });
    const b = await connectWs(handle.wsUrl, {
      Authorization: password,
      'User-Id': '222222222222222222',
    });
    try {
      const readyA = await waitForMessage(a.messages, (m) => m['op'] === 'ready', 'ready A');
      const readyB = await waitForMessage(b.messages, (m) => m['op'] === 'ready', 'ready B');
      const sidA = String(readyA['sessionId']);
      const sidB = String(readyB['sessionId']);
      expect(sidA).not.toBe(sidB);

      // Each bot creates its own player for the *same* guild.
      const pa = await httpJson(
        `${handle.url}/v4/sessions/${sidA}/players/${GUILD}`,
        'PATCH',
        password,
        { volume: 42 },
      );
      expect(pa.status).toBe(200);
      expect((pa.json as { volume: number }).volume).toBe(42);

      // Session B must not see session A's player.
      const gbBefore = await httpJson(
        `${handle.url}/v4/sessions/${sidB}/players/${GUILD}`,
        'GET',
        password,
      );
      expect(gbBefore.status).toBe(404);

      // Session B creates its own player in the same guild without touching A.
      const pb = await httpJson(
        `${handle.url}/v4/sessions/${sidB}/players/${GUILD}`,
        'PATCH',
        password,
        { volume: 13 },
      );
      expect(pb.status).toBe(200);
      expect((pb.json as { volume: number }).volume).toBe(13);

      const ga = await httpJson(
        `${handle.url}/v4/sessions/${sidA}/players/${GUILD}`,
        'GET',
        password,
      );
      expect(ga.status).toBe(200);
      expect((ga.json as { volume: number }).volume).toBe(42);

      // Player lists are scoped per session.
      const listA = await httpJson(`${handle.url}/v4/sessions/${sidA}/players`, 'GET', password);
      const listB = await httpJson(`${handle.url}/v4/sessions/${sidB}/players`, 'GET', password);
      expect((listA.json as Array<{ volume: number }>).map((p) => p.volume)).toEqual([42]);
      expect((listB.json as Array<{ volume: number }>).map((p) => p.volume)).toEqual([13]);

      // DELETE via B only removes B's player.
      const delB = await httpJson(
        `${handle.url}/v4/sessions/${sidB}/players/${GUILD}`,
        'DELETE',
        password,
      );
      expect(delB.status).toBe(204);
      const gaAfter = await httpJson(
        `${handle.url}/v4/sessions/${sidA}/players/${GUILD}`,
        'GET',
        password,
      );
      expect(gaAfter.status).toBe(200);
      const gbAfter = await httpJson(
        `${handle.url}/v4/sessions/${sidB}/players/${GUILD}`,
        'GET',
        password,
      );
      expect(gbAfter.status).toBe(404);

      // Re-create B's player for the event routing checks.
      await httpJson(
        `${handle.url}/v4/sessions/${sidB}/players/${GUILD}`,
        'PATCH',
        password,
        { volume: 13 },
      );

      // Engine-level envelopes are tagged with the owning bot user.
      const playerA = engine.getPlayer(GUILD, '111111111111111111');
      const playerB = engine.getPlayer(GUILD, '222222222222222222');
      expect(playerA).not.toBeNull();
      expect(playerB).not.toBeNull();
      expect(playerA).not.toBe(playerB);
      expect(playerA!.targetUserId).toBe('111111111111111111');
      expect(playerB!.targetUserId).toBe('222222222222222222');

      const envelopes: Array<{ targetUserId: string | null; kind: string }> = [];
      const off = engine.onEnvelope(({ targetUserId, event }) => {
        envelopes.push({ targetUserId, kind: event.kind });
      });

      // Emit a player event owned by A and a node-wide stats broadcast.
      const track = makeTrackInfo({
        identifier: 'x',
        title: 'x',
        author: 'x',
        durationMs: 1000,
        isStream: false,
        isSeekable: true,
        uri: 'https://example.com/x',
        artworkUrl: null,
        source: TrackSource.Local,
        requester: null,
      });
      (playerA as unknown as { emit(event: RustlinkEvent): void }).emit({
        kind: 'TrackStart',
        guildId: GUILD,
        encoded: 'ENC',
        track,
      });
      (engine as unknown as { eventBus: { emit(e: RustlinkEvent, target?: string | null): void } }).eventBus.emit(
        { kind: 'Stats', players: 2, playingPlayers: 0, uptimeMs: 1 },
        null,
      );
      off();

      expect(envelopes).toContainEqual({ targetUserId: '111111111111111111', kind: 'TrackStart' });
      expect(envelopes).toContainEqual({ targetUserId: null, kind: 'Stats' });

      // Session A receives its TrackStartEvent; session B must NOT receive it.
      const startA = await waitForMessage(
        a.messages,
        (m) => m['op'] === 'event' && m['type'] === 'TrackStartEvent' && m['guildId'] === GUILD,
        'TrackStartEvent on A',
      );
      expect(startA['guildId']).toBe(GUILD);
      await sleep(150);
      expect(
        b.messages.some((m) => m['op'] === 'event' && m['type'] === 'TrackStartEvent'),
      ).toBe(false);

      // Node-wide broadcasts (stats) reach both sessions.
      await waitForMessage(a.messages, (m) => m['op'] === 'stats', 'stats on A');
      await waitForMessage(b.messages, (m) => m['op'] === 'stats', 'stats on B');
    } finally {
      a.ws.close();
      b.ws.close();
      await handle.close();
      await engine.close();
    }
  });
});
