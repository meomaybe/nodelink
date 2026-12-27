import dgram from 'node:dgram';
import { isIP } from 'node:net';
import { EngineError, errorMessage } from '../core-types/error.js';

/** Fixed packet size for Discord Voice UDP IP Discovery (2 + 2 + 4 + 64 + 2 = 74 bytes). */
export const IP_DISCOVERY_PACKET_LEN = 74;
/** IP Discovery request packet type (`0x0001`). */
export const IP_DISCOVERY_TYPE_REQUEST = 0x0001;
/** IP Discovery response packet type (`0x0002`). */
export const IP_DISCOVERY_TYPE_RESPONSE = 0x0002;
/** IP Discovery body length field (`0x0046` = 70 bytes). */
export const IP_DISCOVERY_BODY_LEN = 70;

/**
 * Builds a 74-byte Discord Voice UDP IP Discovery request packet:
 * `[0x00, 0x01, 0x00, 0x46, ssrc_be(4), 0..0(66)]`.
 */
export function buildIpDiscoveryRequest(ssrc: number): Uint8Array {
  const packet = new Uint8Array(IP_DISCOVERY_PACKET_LEN);
  const view = new DataView(packet.buffer);
  view.setUint16(0, IP_DISCOVERY_TYPE_REQUEST, false);
  view.setUint16(2, IP_DISCOVERY_BODY_LEN, false);
  view.setUint32(4, ssrc >>> 0, false);
  return packet;
}

/** Builds a 74-byte Discord Voice UDP IP Discovery response packet (used in tests and mock servers). */
export function buildIpDiscoveryResponse(
  ssrc: number,
  externalIp: string,
  externalPort: number,
): Uint8Array {
  const ipBytes = Buffer.from(externalIp, 'utf8');
  if (ipBytes.length === 0 || ipBytes.length > 63) {
    throw EngineError.voiceConnection(
      `invalid IP string length for IP discovery response: '${externalIp}'`,
    );
  }
  const packet = new Uint8Array(IP_DISCOVERY_PACKET_LEN);
  const view = new DataView(packet.buffer);
  view.setUint16(0, IP_DISCOVERY_TYPE_RESPONSE, false);
  view.setUint16(2, IP_DISCOVERY_BODY_LEN, false);
  view.setUint32(4, ssrc >>> 0, false);
  packet.set(ipBytes, 8);
  view.setUint16(72, externalPort & 0xffff, false);
  return packet;
}

function formatHex4(value: number): string {
  return `0x${value.toString(16).padStart(4, '0')}`;
}

/** Parses a 74-byte Discord Voice UDP IP Discovery response packet into `[external_ip, external_port]`. */
export function parseIpDiscoveryResponse(packet: Uint8Array): [string, number] {
  if (packet.length < IP_DISCOVERY_PACKET_LEN) {
    throw EngineError.voiceConnection(
      `IP discovery response too short: ${packet.length} bytes (expected ${IP_DISCOVERY_PACKET_LEN})`,
    );
  }
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  const msgType = view.getUint16(0, false);
  if (msgType !== IP_DISCOVERY_TYPE_RESPONSE) {
    throw EngineError.voiceConnection(
      `unexpected IP discovery packet type: ${formatHex4(msgType)} (expected ${formatHex4(IP_DISCOVERY_TYPE_RESPONSE)})`,
    );
  }
  const bodyLen = view.getUint16(2, false);
  if (bodyLen !== IP_DISCOVERY_BODY_LEN) {
    throw EngineError.voiceConnection(
      `unexpected IP discovery length field: ${bodyLen} (expected ${IP_DISCOVERY_BODY_LEN})`,
    );
  }

  const addrField = packet.subarray(8, 72);
  let nulPos = addrField.length;
  for (let i = 0; i < addrField.length; i++) {
    if (addrField[i] === 0) {
      nulPos = i;
      break;
    }
  }
  const addrBytes = addrField.subarray(0, nulPos);
  // Validate UTF-8 strictly (like Rust's std::str::from_utf8).
  let ipStr: string;
  try {
    ipStr = new TextDecoder('utf-8', { fatal: true }).decode(addrBytes);
  } catch (e) {
    throw EngineError.voiceConnection(`invalid UTF-8 in IP discovery address: ${errorMessage(e)}`);
  }
  if (ipStr === '') {
    throw EngineError.voiceConnection('empty IP address in IP discovery response');
  }
  if (isIP(ipStr) === 0) {
    throw EngineError.voiceConnection(
      `malformed IP address '${ipStr}' in IP discovery response: invalid IP address syntax`,
    );
  }
  const port = view.getUint16(72, false);
  return [ipStr, port];
}

export interface UdpAddress {
  address: string;
  port: number;
}

/**
 * Performs UDP IP discovery on `socket` against Discord's voice server `remote` and resolves
 * `[externalIp, externalPort]`. The same bound socket is subsequently handed to `audio-pacer`
 * so NAT port mappings remain intact.
 */
export function discoverExternalEndpoint(
  socket: dgram.Socket,
  remote: UdpAddress,
  ssrc: number,
  timeoutMs: number,
): Promise<[string, number]> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off('message', onMessage);
      socket.off('error', onError);
    };
    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        err instanceof EngineError
          ? err
          : EngineError.voiceConnection(`UDP IP discovery failed: ${errorMessage(err)}`),
      );
    };
    const onMessage = (msg: Buffer): void => {
      if (settled) return;
      try {
        const result = parseIpDiscoveryResponse(new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength));
        settled = true;
        cleanup();
        resolve(result);
      } catch (e) {
        fail(e);
      }
    };
    const onError = (err: Error): void => {
      fail(EngineError.voiceConnection(`UDP IP discovery socket error: ${err.message}`));
    };
    const timer = setTimeout(() => {
      fail(EngineError.voiceConnection(`UDP IP discovery timed out after ${timeoutMs}ms`));
    }, Math.max(1, timeoutMs));
    timer.unref?.();

    socket.on('message', onMessage);
    socket.on('error', onError);

    const req = buildIpDiscoveryRequest(ssrc);
    socket.send(req, remote.port, remote.address, (err) => {
      if (err) {
        fail(EngineError.voiceConnection(`UDP IP discovery send failed: ${err.message}`));
      }
    });
  });
}
