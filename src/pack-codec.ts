import type { PackCompression } from "./types";
import { bytesToHex, calculateSha1 } from "./upload-hash";
import { utf8Bytes } from "./json-utils";

const PACK_MAGIC = utf8Bytes("IYPAK1\n");
const PACK_HEADER_LENGTH = PACK_MAGIC.byteLength + 4 + 1 + 20;

export interface PackChunk {
  chunkId: string;
  size: number;
  data: Uint8Array;
}

export async function encodePack(chunks: PackChunk[], _preferredCodec: PackCompression): Promise<{ packId: string; bytes: Uint8Array; codec: PackCompression }> {
  const payloadBytes = encodeBinaryPayload(chunks);
  const bytes = encodeEnvelope("none", calculateSha1(payloadBytes), payloadBytes);
  return {
    packId: calculateSha1(bytes),
    bytes,
    codec: "none",
  };
}

export async function decodePack(bytes: Uint8Array): Promise<Map<string, Uint8Array>> {
  if (!startsWith(bytes, PACK_MAGIC)) {
    throw new Error("Unsupported pack format");
  }
  if (bytes.byteLength < PACK_HEADER_LENGTH) {
    throw new Error("Pack is too small");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint32(PACK_MAGIC.byteLength, false);
  if (version !== 1) {
    throw new Error(`Unsupported pack version ${String(version)}`);
  }
  const codec = codecFromByte(bytes[PACK_MAGIC.byteLength + 4]);
  const expectedSha1 = bytesToHex(bytes.subarray(PACK_MAGIC.byteLength + 5, PACK_HEADER_LENGTH));
  const payloadBytes = bytes.subarray(PACK_HEADER_LENGTH);
  const actualSha1 = calculateSha1(payloadBytes);
  if (actualSha1 !== expectedSha1) {
    throw new Error(`Pack payload hash mismatch: expected ${expectedSha1}, got ${actualSha1}`);
  }
  if (codec !== "none") {
    throw new Error(`Unsupported pack codec ${codec}`);
  }
  return decodeBinaryPayload(payloadBytes);
}

export function packChunk(chunkId: string, data: Uint8Array): PackChunk {
  return {
    chunkId,
    size: data.byteLength,
    data,
  };
}

function encodeBinaryPayload(chunks: PackChunk[]): Uint8Array {
  const sorted = chunks.slice().sort((a, b) => a.chunkId.localeCompare(b.chunkId));
  const byteLength = 4 + sorted.reduce((total, chunk) => total + 20 + 4 + chunk.data.byteLength, 0);
  const bytes = new Uint8Array(byteLength);
  const view = new DataView(bytes.buffer);
  let offset = 0;
  view.setUint32(offset, sorted.length, false);
  offset += 4;

  for (const chunk of sorted) {
    if (chunk.data.byteLength !== chunk.size) {
      throw new Error(`Chunk ${chunk.chunkId} size mismatch`);
    }
    bytes.set(hexToBytes(chunk.chunkId), offset);
    offset += 20;
    view.setUint32(offset, chunk.size, false);
    offset += 4;
    bytes.set(chunk.data, offset);
    offset += chunk.data.byteLength;
  }

  return bytes;
}

function decodeBinaryPayload(bytes: Uint8Array): Map<string, Uint8Array> {
  if (bytes.byteLength < 4) {
    throw new Error("Pack payload is too small");
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunkCount = view.getUint32(0, false);
  const chunks = new Map<string, Uint8Array>();
  let offset = 4;

  for (let i = 0; i < chunkCount; i += 1) {
    if (offset + 24 > bytes.byteLength) {
      throw new Error("Pack payload chunk header is truncated");
    }
    const chunkId = bytesToHex(bytes.subarray(offset, offset + 20));
    offset += 20;
    const size = view.getUint32(offset, false);
    offset += 4;
    if (offset + size > bytes.byteLength) {
      throw new Error(`Chunk ${chunkId} data is truncated`);
    }
    const data = bytes.subarray(offset, offset + size);
    offset += size;
    if (calculateSha1(data) !== chunkId) {
      throw new Error(`Chunk ${chunkId} hash mismatch`);
    }
    chunks.set(chunkId, data);
  }

  if (offset !== bytes.byteLength) {
    throw new Error("Pack payload has trailing bytes");
  }
  return chunks;
}

function encodeEnvelope(codec: PackCompression, uncompressedSha1: string, payload: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(PACK_HEADER_LENGTH + payload.byteLength);
  const view = new DataView(bytes.buffer);
  let offset = 0;
  bytes.set(PACK_MAGIC, offset);
  offset += PACK_MAGIC.byteLength;
  view.setUint32(offset, 1, false);
  offset += 4;
  bytes[offset] = codecToByte(codec);
  offset += 1;
  bytes.set(hexToBytes(uncompressedSha1), offset);
  offset += 20;
  bytes.set(payload, offset);
  return bytes;
}

function codecToByte(codec: PackCompression): number {
  return codec === "none" ? 0 : 1;
}

function codecFromByte(value: number): PackCompression {
  if (value === 0) {
    return "none";
  }
  throw new Error(`Unsupported pack codec ${value}`);
}

function startsWith(bytes: Uint8Array, prefix: Uint8Array): boolean {
  if (bytes.byteLength < prefix.byteLength) {
    return false;
  }
  for (let i = 0; i < prefix.byteLength; i += 1) {
    if (bytes[i] !== prefix[i]) {
      return false;
    }
  }
  return true;
}

function hexToBytes(value: string): Uint8Array {
  if (!/^[0-9a-f]{40}$/i.test(value)) {
    throw new Error(`Invalid chunk id ${value}`);
  }
  const bytes = new Uint8Array(20);
  for (let i = 0; i < bytes.byteLength; i += 1) {
    bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}