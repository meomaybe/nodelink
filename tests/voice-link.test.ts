import dgram from 'node:dgram';
import { createServer, type AddressInfo } from 'node:http';
import { describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { OPUS_SILENCE_BYTES, opusFrameNew } from '../src/core-types/index.js';
import { NoopDaveEncryptor, decryptRtpPacket } from '../src/audio-pacer/index.js';
import {
  NoopDaveSession,
  OP_DAVE_EXECUTE_TRANSITION,
  OP_DAVE_MLS_EXTERNAL_SENDER_PACKAGE,
  OP_DAVE_MLS_KEY_PACKAGE,
  OP_DAVE_PREPARE_EPOCH,
  OP_DAVE_PREPARE_TRANSITION,
  OP_DAVE_TRANSITION_READY,
  SharedVoiceState,
  VoiceConfig,
  VoiceLinkClient,
  buildIpDiscoveryRequest,
  buildIpDiscoveryResponse,
  buildVoiceWsUrl,
  daveMaxProtocolVersion,
  defaultDaveSessionFactory,
  discoverExternalEndpoint,
  encodeBinaryDaveFrame,
  isDaveyAvailable,
  parseBinaryDaveFrame,
  parseIpDiscoveryResponse,
  runGatewaySession,
  type VoiceSessionParams,
} from '../src/voice-link/index.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollUntil(predicate: () => boolean, timeoutMs = 3000, stepMs = 5): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`pollUntil timed out after ${timeoutMs}ms`);
    await sleep(stepMs);
  }
}

// ---------------------------------------------------------------------------
// IP Discovery (port of crates/voice-link/src/discovery.rs tests)
// ---------------------------------------------------------------------------

describe('voice-link IP discovery', () => {
  it('ip_discovery_request_layout_matches_discord_v8', () => {
    const req = buildIpDiscoveryRequest(0x12345678);
    expect(req.length).toBe(74);
    expect(Array.from(req.subarray(0, 2))).toEqual([0x00, 0x01]);
    expect(Array.from(req.subarray(2, 4))).toEqual([0x00, 0x46]);
    expect(Array.from(req.subarray(4, 8))).toEqual([0x12, 0x34, 0x56, 0x78]);
    expect(Array.from(req.subarray(8)).every((b) => b === 0)).toBe(true);
  });

  it('ip_discovery_packet_roundtrip_parses_ip_and_port', () => {
    const resp = buildIpDiscoveryResponse(0xdeadbeef, '203.0.113.42', 54321);
    expect(resp.length).toBe(74);
    const [ip, port] = parseIpDiscoveryResponse(resp);
    expect(ip).toBe('203.0.113.42');
    expect(port).toBe(54321);
  });

  it('ip_discovery_udp_socket_roundtrip_on_loopback', async () => {
    const server = dgram.createSocket('udp4');
    await new Promise<void>((resolve) => server.bind(0, '127.0.0.1', () => resolve()));
    const serverPort = server.address().port;

    server.on('message', (msg, peer) => {
      expect(msg.length).toBe(74);
      expect(Array.from(msg.subarray(0, 4))).toEqual([0x00, 0x01, 0x00, 0x46]);
      const ssrc =
        ((msg[4]! << 24) | (msg[5]! << 16) | (msg[6]! << 8) | msg[7]!) >>> 0;
      const resp = buildIpDiscoveryResponse(ssrc, peer.address, peer.port);
      server.send(resp, peer.port, peer.address);
    });

    const client = dgram.createSocket('udp4');
    await new Promise<void>((resolve) => client.bind(0, '127.0.0.1', () => resolve()));
    const expectedPort = client.address().port;
    try {
      const [ip, port] = await discoverExternalEndpoint(
        client,
        { address: '127.0.0.1', port: serverPort },
        98765,
        2000,
      );
      expect(ip).toBe('127.0.0.1');
      expect(port).toBe(expectedPort);
    } finally {
      client.close();
      server.close();
    }
  });

  it('ip_discovery_rejects_invalid_responses', () => {
    expect(() => parseIpDiscoveryResponse(new Uint8Array(10))).toThrow(
      'voice connection error: IP discovery response too short: 10 bytes (expected 74)',
    );

    const badType = buildIpDiscoveryResponse(1, '127.0.0.1', 1000);
    badType[1] = 0x01;
    expect(() => parseIpDiscoveryResponse(badType)).toThrow(
      'voice connection error: unexpected IP discovery packet type: 0x0001 (expected 0x0002)',
    );

    const badLen = buildIpDiscoveryResponse(1, '127.0.0.1', 1000);
    badLen[3] = 0x00;
    expect(() => parseIpDiscoveryResponse(badLen)).toThrow(
      'voice connection error: unexpected IP discovery length field: 0 (expected 70)',
    );

    const badIp = buildIpDiscoveryResponse(1, '127.0.0.1', 1000);
    badIp.set(Buffer.from('not_an_ip'), 8);
    expect(() => parseIpDiscoveryResponse(badIp)).toThrow(
      "voice connection error: malformed IP address 'not_an_ip' in IP discovery response: invalid IP address syntax",
    );

    const emptyIp = buildIpDiscoveryResponse(1, '127.0.0.1', 1000);
    emptyIp.fill(0, 8, 72);
    expect(() => parseIpDiscoveryResponse(emptyIp)).toThrow(
      'voice connection error: empty IP address in IP discovery response',
    );

    const invalidUtf8 = buildIpDiscoveryResponse(1, '127.0.0.1', 1000);
    invalidUtf8[8] = 0xff;
    invalidUtf8[9] = 0xfe;
    invalidUtf8[10] = 0x00;
    expect(() => parseIpDiscoveryResponse(invalidUtf8)).toThrow(
      /voice connection error: invalid UTF-8 in IP discovery address/,
    );

    expect(() => buildIpDiscoveryResponse(1, '', 1000)).toThrow(
      "voice connection error: invalid IP string length for IP discovery response: ''",
    );
  });

  it('discoverExternalEndpoint times out with the Rust error string', async () => {
    const blackhole = dgram.createSocket('udp4');
    await new Promise<void>((resolve) => blackhole.bind(0, '127.0.0.1', () => resolve()));
    const client = dgram.createSocket('udp4');
    await new Promise<void>((resolve) => client.bind(0, '127.0.0.1', () => resolve()));
    try {
      await expect(
        discoverExternalEndpoint(
          client,
          { address: '127.0.0.1', port: blackhole.address().port },
          1234,
          40,
        ),
      ).rejects.toThrow('voice connection error: UDP IP discovery timed out after 40ms');
    } finally {
      client.close();
      blackhole.close();
    }
  });
});

// ---------------------------------------------------------------------------
// DAVE (port of crates/voice-link/src/dave.rs tests + adapter checks)
// ---------------------------------------------------------------------------

describe('voice-link DAVE', () => {
  it('noop_dave_session_tracks_transitions_and_acks_ready', () => {
    const session = new NoopDaveSession();
    expect(session.protocolVersion()).toBe(0);
    expect(session.maxProtocolVersion()).toBe(0);
    expect(session.onSessionDescription(1)).toEqual([]);
    expect(session.protocolVersion()).toBe(1);

    const outbound = session.handleJsonOpcode(OP_DAVE_PREPARE_TRANSITION, {
      protocol_version: 0,
      transition_id: 7,
    });
    expect(outbound).toEqual([
      { kind: 'Json', op: OP_DAVE_TRANSITION_READY, data: { transition_id: 7 } },
    ]);

    const exec = session.handleJsonOpcode(OP_DAVE_EXECUTE_TRANSITION, { transition_id: 7 });
    expect(exec).toEqual([]);
    expect(session.protocolVersion()).toBe(0);
    expect(session.handleBinaryOpcode(25, 1, new Uint8Array([1]))).toEqual([]);
    expect(session.encryptor()).toBeInstanceOf(NoopDaveEncryptor);
    expect(session.encryptor().isActive()).toBe(false);
  });

  it('binary_dave_frame_roundtrip', () => {
    const raw = new Uint8Array([0x00, 0x05, OP_DAVE_MLS_EXTERNAL_SENDER_PACKAGE, 1, 2, 3]);
    const parsed = parseBinaryDaveFrame(raw);
    expect(parsed).not.toBeNull();
    expect(parsed!.seq).toBe(5);
    expect(parsed!.op).toBe(OP_DAVE_MLS_EXTERNAL_SENDER_PACKAGE);
    expect(Array.from(parsed!.payload)).toEqual([1, 2, 3]);
    expect(parseBinaryDaveFrame(new Uint8Array([1, 2]))).toBeNull();

    const encoded = encodeBinaryDaveFrame(OP_DAVE_MLS_KEY_PACKAGE, new Uint8Array([9, 8]));
    expect(Array.from(encoded)).toEqual([OP_DAVE_MLS_KEY_PACKAGE, 9, 8]);
  });

  it('uses the @snazzah/davey native binding when installed and produces a key package', () => {
    expect(isDaveyAvailable()).toBe(true);
    expect(daveMaxProtocolVersion()).toBe(1);

    const session = defaultDaveSessionFactory();
    expect(session.maxProtocolVersion()).toBe(1);
    session.onSessionContext('123456789', '987654321');
    expect(session.protocolVersion()).toBe(0);

    const out = session.onSessionDescription(1);
    expect(out).toHaveLength(1);
    const first = out[0]!;
    expect(first.kind).toBe('Binary');
    if (first.kind === 'Binary') {
      expect(first.op).toBe(OP_DAVE_MLS_KEY_PACKAGE);
      expect(first.payload.length).toBeGreaterThan(0);
    }
    expect(session.protocolVersion()).toBe(1);
    expect(session.encryptor().isActive()).toBe(false);

    // Transition back to protocol version 0 disables MLS and returns no outbound frames.
    const downgrade = session.onSessionDescription(0);
    expect(downgrade).toEqual([]);
    expect(session.protocolVersion()).toBe(0);
    expect(session.encryptor().isActive()).toBe(false);
  });

  it('NoopDaveSession handles prepare epoch', () => {
    const session = new NoopDaveSession();
    expect(session.handleJsonOpcode(OP_DAVE_PREPARE_EPOCH, { protocol_version: 1, epoch: 1 })).toEqual([]);
    expect(session.pendingVersion).toBe(1);
    session.handleJsonOpcode(OP_DAVE_EXECUTE_TRANSITION, { transition_id: 0 });
    expect(session.protocolVersion()).toBe(1);
    // epoch > 1 is ignored (pendingVersion was already consumed by execute).
    session.handleJsonOpcode(OP_DAVE_PREPARE_EPOCH, { protocol_version: 0, epoch: 2 });
    expect(session.pendingVersion).toBeNull();
    session.handleJsonOpcode(OP_DAVE_PREPARE_EPOCH, { protocol_version: 0, epoch: 1 });
    expect(session.pendingVersion).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Gateway (port of crates/voice-link/src/gateway.rs + connection.rs tests)
// ---------------------------------------------------------------------------

describe('voice-link gateway URL + session helpers', () => {
  it('voice_ws_url_normalization_handles_discord_and_local_endpoints', () => {
    expect(buildVoiceWsUrl('us-east1234.discord.media')).toBe(
      'wss://us-east1234.discord.media/?v=8',
    );
    expect(buildVoiceWsUrl('us-east1234.discord.media:443/')).toBe(
      'wss://us-east1234.discord.media:443/?v=8',
    );
    expect(buildVoiceWsUrl('ws://127.0.0.1:9001')).toBe('ws://127.0.0.1:9001/?v=8');
    expect(buildVoiceWsUrl('wss://example.com/?v=8')).toBe('wss://example.com/?v=8');
    expect(buildVoiceWsUrl('  wss://example.com///  ')).toBe('wss://example.com/?v=8');
  });

  it('gateway_early_error_still_clears_shared_command_channel', async () => {
    const httpServer = createServer();
    const wss = new WebSocketServer({ server: httpServer });
    const messages: string[] = [];
    wss.on('connection', (ws) => {
      ws.on('message', (data) => messages.push(data.toString()));
      ws.send(JSON.stringify({ op: 8, d: { heartbeat_interval: 10000 } }));
      // Wait for Identify then send malformed JSON.
      const waitIdentify = setInterval(() => {
        if (messages.some((m) => JSON.parse(m).op === 0)) {
          clearInterval(waitIdentify);
          ws.send('{not-json');
          setTimeout(() => ws.close(), 20);
        }
      }, 5);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const port = (httpServer.address() as AddressInfo).port;

    const config = VoiceConfig.create('1', '2');
    config.daveSessionFactory = () => new NoopDaveSession();
    const shared = new SharedVoiceState(config);
    const params: VoiceSessionParams = {
      guildId: '1',
      channelId: '3',
      userId: '2',
      sessionId: 'sess',
      token: 'tok',
      endpoint: `ws://127.0.0.1:${port}`,
    };
    try {
      await expect(runGatewaySession(params, shared)).rejects.toThrow(
        /voice gateway payload JSON error:/,
      );
      expect(shared.commandSender).toBeNull();
      // Gateway cleanup clears the command hook; the coordinator owns state transitions.
      expect(shared.state()).toBe('Identifying');
    } finally {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it('rejects Ready without a supported AEAD encryption mode', async () => {
    const httpServer = createServer();
    const wss = new WebSocketServer({ server: httpServer });
    wss.on('connection', (ws) => {
      ws.send(JSON.stringify({ op: 8, d: { heartbeat_interval: 10000 } }));
      ws.on('message', () => {
        // Send Ready with only unsupported xsalsa20_poly1305.
        ws.send(
          JSON.stringify({
            op: 2,
            seq: 1,
            d: { ssrc: 1, ip: '127.0.0.1', port: 1234, modes: ['xsalsa20_poly1305'] },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const port = (httpServer.address() as AddressInfo).port;
    const config = VoiceConfig.create('1', '2');
    config.daveSessionFactory = () => new NoopDaveSession();
    const shared = new SharedVoiceState(config);
    try {
      await expect(
        runGatewaySession(
          {
            guildId: '1',
            channelId: '3',
            userId: '2',
            sessionId: 'sess',
            token: 'tok',
            endpoint: `ws://127.0.0.1:${port}`,
          },
          shared,
        ),
      ).rejects.toThrow(
        'voice crypto error: no supported AEAD encryption mode offered by Discord: ["xsalsa20_poly1305"]',
      );
      expect(shared.commandSender).toBeNull();
    } finally {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});

describe('voice-link full loopback handshake', () => {
  it('full_voice_gateway_v8_handshake_ip_discovery_and_audio_pacer_loopback', async () => {
    // 1. Mock Discord UDP voice server.
    const udpServer = dgram.createSocket('udp4');
    await new Promise<void>((resolve) => udpServer.bind(0, '127.0.0.1', () => resolve()));
    const udpPort = udpServer.address().port;
    const expectedSsrc = 0xcafebabe;
    const secretKey = new Uint8Array(32).fill(0x55);
    const decodedPackets: Array<{ ssrc: number; seq: number; payload: Uint8Array }> = [];
    let discoveryReceived = 0;

    udpServer.on('message', (msg, peer) => {
      let offset = 0;
      while (offset < msg.length) {
        const slice = msg.subarray(offset);
        if (slice.length >= 4 && slice[0] === 0x00 && slice[1] === 0x01) {
          // IP discovery request (74 bytes).
          discoveryReceived++;
          expect(slice.length).toBe(74);
          const ssrc =
            ((slice[4]! << 24) | (slice[5]! << 16) | (slice[6]! << 8) | slice[7]!) >>> 0;
          expect(ssrc).toBe(expectedSsrc);
          const resp = buildIpDiscoveryResponse(ssrc, '127.0.0.1', peer.port);
          udpServer.send(resp, peer.port, peer.address);
          offset += 74;
        } else {
          const { header, payload } = decryptRtpPacket(
            new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength),
            secretKey,
            'aead_xchacha20_poly1305_rtpsize',
          );
          decodedPackets.push({ ssrc: header.ssrc, seq: header.sequence, payload });
          break;
        }
      }
    });

    // 2. Mock Voice Gateway v8 WebSocket server.
    const httpServer = createServer();
    const wss = new WebSocketServer({ server: httpServer });
    const speakingOps: number[] = [];
    const identifyPayloads: Array<Record<string, unknown>> = [];
    let selectProtocol: Record<string, unknown> | null = null;
    let serverSocket: WebSocket | null = null;

    wss.on('connection', (ws) => {
      serverSocket = ws;
      let readySent = false;
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const v = JSON.parse(data.toString()) as Record<string, any>;
        if (v['op'] === 0) {
          identifyPayloads.push(v['d'] as Record<string, unknown>);
          if (!readySent) {
            readySent = true;
            ws.send(
              JSON.stringify({
                op: 2,
                seq: 1,
                d: {
                  ssrc: expectedSsrc,
                  ip: '127.0.0.1',
                  port: udpPort,
                  modes: [
                    'xsalsa20_poly1305',
                    'aead_xchacha20_poly1305_rtpsize',
                    'aead_aes256_gcm_rtpsize',
                  ],
                },
              }),
            );
          }
        } else if (v['op'] === 1) {
          selectProtocol = v as Record<string, unknown>;
          ws.send(
            JSON.stringify({
              op: 4,
              seq: 2,
              d: {
                mode: 'aead_xchacha20_poly1305_rtpsize',
                secret_key: Array.from(secretKey),
                dave_protocol_version: 0,
              },
            }),
          );
        } else if (v['op'] === 5) {
          speakingOps.push(v['d']['speaking'] as number);
        }
      });
      ws.send(JSON.stringify({ op: 8, d: { heartbeat_interval: 10000 } }));
    });

    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const wsPort = (httpServer.address() as AddressInfo).port;

    // 3. Drive VoiceLinkClient like Discord Gateway v10 events.
    const client = VoiceLinkClient.new('1001', '2002');
    try {
      expect(client.state()).toBe('Disconnected');
      client.onVoiceStateUpdate({
        guildId: '1001',
        channelId: '3003',
        userId: '2002',
        sessionId: 'sess_abc',
      });
      client.onVoiceServerUpdate({
        guildId: '1001',
        token: 'tok_xyz',
        endpoint: `ws://127.0.0.1:${wsPort}`,
      });

      await client.waitReady(5000);
      expect(client.state()).toBe('Ready');

      const telem = client.telemetry();
      expect(telem.ssrc).toBe(expectedSsrc);
      expect(telem.encryptionMode).toBe('aead_xchacha20_poly1305_rtpsize');
      expect(telem.daveProtocolVersion).toBe(0);
      expect(telem.externalAddr).toEqual(['127.0.0.1', expect.any(Number)]);

      // Identify must advertise DAVE protocol version 1 when davey binding is active.
      expect(identifyPayloads).toHaveLength(1);
      expect(identifyPayloads[0]).toMatchObject({
        server_id: '1001',
        user_id: '2002',
        session_id: 'sess_abc',
        token: 'tok_xyz',
        max_dave_protocol_version: 1,
      });

      expect(selectProtocol).not.toBeNull();
      expect(selectProtocol!['op']).toBe(1);
      expect((selectProtocol!['d'] as any).protocol).toBe('udp');
      expect((selectProtocol!['d'] as any).data.address).toBe('127.0.0.1');
      expect((selectProtocol!['d'] as any).data.mode).toBe('aead_xchacha20_poly1305_rtpsize');
      expect(discoveryReceived).toBe(1);

      // Take direct ring producer and push 2 Opus frames.
      const producer = client.takeAudioProducer();
      expect(producer).not.toBeNull();
      producer!.push(opusFrameNew(Buffer.from('frame-1'), 20));
      producer!.push(opusFrameNew(Buffer.from('frame-2'), 20));

      // Wait for UDP task to receive all 7 packets (2 audio + 5 silence).
      await pollUntil(() => decodedPackets.length >= 7, 3000, 10);
      expect(decodedPackets).toHaveLength(7);
      for (const p of decodedPackets) expect(p.ssrc).toBe(expectedSsrc);
      expect(Buffer.from(decodedPackets[0]!.payload).toString()).toBe('frame-1');
      expect(Buffer.from(decodedPackets[1]!.payload).toString()).toBe('frame-2');
      for (const p of decodedPackets.slice(2)) {
        expect(Array.from(p.payload)).toEqual(Array.from(OPUS_SILENCE_BYTES));
      }

      // Verify Op 5 Speaking transitions (1 -> 0).
      await pollUntil(() => speakingOps.filter((s) => s === 1).length >= 1 && speakingOps.includes(0), 2000, 10);
      expect(speakingOps[0]).toBe(1);
      expect(speakingOps).toContain(0);

      // ReplaceAudioProducer works after pipeline completion.
      expect(client.replaceAudioProducer(producer!)).toBe(true);
    } finally {
      client.disconnect();
      expect(client.state()).toBe('Disconnected');
      if (serverSocket) {
        try {
          serverSocket.terminate();
        } catch {
          // ignore
        }
      }
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      udpServer.close();
    }
  });
});
