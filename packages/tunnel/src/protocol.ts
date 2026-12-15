/**
 * Wire frames for the multiplexed tunnel (yamux-compatible framing).
 *
 * Header (12 bytes, big-endian):
 *   [0]     version (0)
 *   [1]     type    0=Data 1=WindowUpdate 2=Ping 3=GoAway
 *   [2..3]  flags   1=SYN 2=ACK 4=FIN 8=RST
 *   [4..7]  streamID
 *   [8..11] length   (payload length for Data; window delta for WindowUpdate;
 *                     sequence id for Ping; code for GoAway)
 */

export const HEADER_LEN = 12;
export const PROTOCOL_VERSION = 0;

export const Type = {
  Data: 0,
  WindowUpdate: 1,
  Ping: 2,
  GoAway: 3,
} as const;
export type FrameType = (typeof Type)[keyof typeof Type];

export const Flag = {
  SYN: 1,
  ACK: 2,
  FIN: 4,
  RST: 8,
} as const;

export const GoAwayCode = {
  Normal: 0,
  ProtocolError: 1,
  InternalError: 2,
} as const;

export const INITIAL_STREAM_WINDOW = 256 * 1024;
export const MAX_STREAM_WINDOW = 4 * 1024 * 1024;
export const MAX_FRAME_PAYLOAD = 64 * 1024;

export interface FrameHeader {
  version: number;
  type: FrameType;
  flags: number;
  streamID: number;
  length: number;
}

export function encodeHeader(h: FrameHeader): Buffer {
  const b = Buffer.allocUnsafe(HEADER_LEN);
  b.writeUInt8(h.version, 0);
  b.writeUInt8(h.type, 1);
  b.writeUInt16BE(h.flags, 2);
  b.writeUInt32BE(h.streamID >>> 0, 4);
  b.writeUInt32BE(h.length >>> 0, 8);
  return b;
}

export function decodeHeader(buf: Buffer): FrameHeader {
  return {
    version: buf.readUInt8(0),
    type: buf.readUInt8(1) as FrameType,
    flags: buf.readUInt16BE(2),
    streamID: buf.readUInt32BE(4),
    length: buf.readUInt32BE(8),
  };
}

export function encodeFrame(type: FrameType, flags: number, streamID: number, length: number, payload?: Buffer): Buffer {
  const h = encodeHeader({ version: PROTOCOL_VERSION, type, flags, streamID, length });
  return payload && payload.length > 0 ? Buffer.concat([h, payload]) : h;
}

export function isFlagSet(flags: number, flag: number): boolean {
  return (flags & flag) === flag;
}
