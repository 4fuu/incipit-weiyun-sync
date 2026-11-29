export interface UploadParams {
  filename: string;
  file_size: number;
  file_sha: string;
  block_sha_list: string[];
  check_sha: string;
  check_data: string;
}

const BLOCK_SIZE = 524288;

function leftRotate(value: number, bits: number): number {
  return ((value << bits) | (value >>> (32 - bits))) >>> 0;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const result = new Uint8Array(a.byteLength + b.byteLength);
  result.set(a, 0);
  result.set(b, a.byteLength);
  return result;
}

function hex32(value: number): string {
  return (value >>> 0).toString(16).padStart(8, "0");
}

function littleEndianStateHex(values: number[]): string {
  const out = new Uint8Array(20);
  const view = new DataView(out.buffer);
  values.forEach((value, index) => view.setUint32(index * 4, value >>> 0, true));
  return bytesToHex(out);
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i += 3) {
    const a = bytes[i] ?? 0;
    const b = bytes[i + 1] ?? 0;
    const c = bytes[i + 2] ?? 0;
    const n = (a << 16) | (b << 8) | c;
    out += BASE64[(n >> 18) & 63];
    out += BASE64[(n >> 12) & 63];
    out += i + 1 < bytes.byteLength ? BASE64[(n >> 6) & 63] : "=";
    out += i + 2 < bytes.byteLength ? BASE64[n & 63] : "=";
  }
  return out;
}

export function base64ToBytes(value: string): Uint8Array {
  const clean = value.replace(/[\s=]/g, "");
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let at = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const a = BASE64.indexOf(clean[i] ?? "");
    const b = BASE64.indexOf(clean[i + 1] ?? "");
    const c = BASE64.indexOf(clean[i + 2] ?? "");
    const d = BASE64.indexOf(clean[i + 3] ?? "");
    if (a < 0 || b < 0) {
      throw new Error("Invalid base64");
    }
    out[at++] = (a << 2) | (b >> 4);
    if (c >= 0) {
      out[at++] = ((b & 15) << 4) | (c >> 2);
    }
    if (d >= 0) {
      out[at++] = ((c & 3) << 6) | d;
    }
  }
  return out.subarray(0, at);
}

export function toUint8Array(data: ArrayBuffer | Uint8Array): Uint8Array {
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}

export class StreamingSha1 {
  private h0 = 0x67452301;
  private h1 = 0xefcdab89;
  private h2 = 0x98badcfe;
  private h3 = 0x10325476;
  private h4 = 0xc3d2e1f0;
  private messageByteLength = 0;
  private unprocessed: Uint8Array = new Uint8Array(0);

  update(data: Uint8Array): void {
    if (data.byteLength === 0) {
      return;
    }

    this.unprocessed = concatBytes(this.unprocessed, data);
    this.messageByteLength += data.byteLength;
    while (this.unprocessed.byteLength >= 64) {
      this.processChunk(this.unprocessed.subarray(0, 64));
      this.unprocessed = this.unprocessed.subarray(64);
    }
  }

  getState(): string {
    if (this.unprocessed.byteLength !== 0) {
      throw new Error(`SHA1 internal state requires 64-byte alignment, got ${this.unprocessed.byteLength} pending bytes`);
    }
    return littleEndianStateHex([this.h0, this.h1, this.h2, this.h3, this.h4]);
  }

  hexdigest(): string {
    const copy = this.clone();
    const originalByteLength = copy.messageByteLength;
    const paddingLength = (56 - ((copy.unprocessed.byteLength + 1) % 64) + 64) % 64;
    const padding = new Uint8Array(1 + paddingLength + 8);
    padding[0] = 0x80;

    const bitLength = originalByteLength * 8;
    const high = Math.floor(bitLength / 0x100000000);
    const low = bitLength >>> 0;
    const view = new DataView(padding.buffer);
    view.setUint32(padding.byteLength - 8, high, false);
    view.setUint32(padding.byteLength - 4, low, false);

    copy.update(padding);
    return `${hex32(copy.h0)}${hex32(copy.h1)}${hex32(copy.h2)}${hex32(copy.h3)}${hex32(copy.h4)}`;
  }

  private clone(): StreamingSha1 {
    const copy = new StreamingSha1();
    copy.h0 = this.h0;
    copy.h1 = this.h1;
    copy.h2 = this.h2;
    copy.h3 = this.h3;
    copy.h4 = this.h4;
    copy.messageByteLength = this.messageByteLength;
    copy.unprocessed = this.unprocessed.slice();
    return copy;
  }

  private processChunk(chunk: Uint8Array): void {
    const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const words = new Uint32Array(80);
    for (let i = 0; i < 16; i += 1) {
      words[i] = view.getUint32(i * 4, false);
    }
    for (let i = 16; i < 80; i += 1) {
      words[i] = leftRotate(words[i - 3] ^ words[i - 8] ^ words[i - 14] ^ words[i - 16], 1);
    }

    let a = this.h0;
    let b = this.h1;
    let c = this.h2;
    let d = this.h3;
    let e = this.h4;

    for (let i = 0; i < 80; i += 1) {
      let f: number;
      let k: number;
      if (i <= 19) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i <= 39) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i <= 59) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }

      const temp = (leftRotate(a, 5) + f + e + k + words[i]) >>> 0;
      e = d;
      d = c;
      c = leftRotate(b, 30);
      b = a;
      a = temp;
    }

    this.h0 = (this.h0 + a) >>> 0;
    this.h1 = (this.h1 + b) >>> 0;
    this.h2 = (this.h2 + c) >>> 0;
    this.h3 = (this.h3 + d) >>> 0;
    this.h4 = (this.h4 + e) >>> 0;
  }
}

export function calculateUploadParams(filename: string, bytes: Uint8Array): UploadParams {
  const fileSize = bytes.byteLength;
  const sha1 = new StreamingSha1();
  const blockShaList: string[] = [];

  if (fileSize === 0) {
    const checkSha = sha1.getState();
    const fileSha = sha1.hexdigest();
    return {
      filename,
      file_size: 0,
      file_sha: fileSha,
      block_sha_list: [fileSha],
      check_sha: checkSha,
      check_data: "",
    };
  }

  let lastBlockSize = fileSize % BLOCK_SIZE;
  if (lastBlockSize === 0) {
    lastBlockSize = BLOCK_SIZE;
  }

  let checkBlockSize = lastBlockSize % 128;
  if (checkBlockSize === 0) {
    checkBlockSize = 128;
  }

  const beforeBlockSize = fileSize - lastBlockSize;
  for (let offset = 0; offset < beforeBlockSize; offset += BLOCK_SIZE) {
    sha1.update(bytes.subarray(offset, offset + BLOCK_SIZE));
    blockShaList.push(sha1.getState());
  }

  const lastBlockStart = beforeBlockSize;
  const checkStart = fileSize - checkBlockSize;
  sha1.update(bytes.subarray(lastBlockStart, checkStart));
  const checkSha = sha1.getState();
  const checkDataBytes = bytes.subarray(checkStart, fileSize);
  sha1.update(checkDataBytes);
  const fileSha = sha1.hexdigest();
  blockShaList.push(fileSha);

  return {
    filename,
    file_size: fileSize,
    file_sha: fileSha,
    block_sha_list: blockShaList,
    check_sha: checkSha,
    check_data: bytesToBase64(checkDataBytes),
  };
}

export function calculateSha1(bytes: Uint8Array): string {
  const sha1 = new StreamingSha1();
  sha1.update(bytes);
  return sha1.hexdigest();
}
