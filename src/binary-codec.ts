import { calculateSha1 } from "./upload-hash";
import { utf8Bytes, utf8String } from "./json-utils";

type BinaryPrimitive = null | boolean | number | string | Uint8Array;
export type BinaryValue = BinaryPrimitive | BinaryValue[] | { [key: string]: BinaryValue | undefined };

const MAGIC = utf8Bytes("WYBIN1\n");

const enum Tag {
  Null = 0,
  False = 1,
  True = 2,
  Number = 3,
  String = 4,
  Bytes = 5,
  Array = 6,
  Object = 7,
}

export function encodeEnvelope(kind: string, value: BinaryValue): Uint8Array {
  const writer = new BinaryWriter();
  writer.writeBytes(MAGIC);
  writer.writeString(kind);
  writer.writeValue(value);
  return writer.finish();
}

export function decodeEnvelope<T>(kind: string, bytes: Uint8Array): T {
  const reader = new BinaryReader(bytes);
  const magic = reader.readRawBytes(MAGIC.byteLength);
  if (!equalBytes(magic, MAGIC)) {
    throw new Error("Unsupported binary object");
  }
  const actualKind = reader.readString();
  if (actualKind !== kind) {
    throw new Error(`Expected ${kind}, got ${actualKind}`);
  }
  const value = reader.readValue();
  reader.expectEof();
  return value as T;
}

export function binaryHash(kind: string, value: BinaryValue): string {
  return calculateSha1(encodeEnvelope(kind, value));
}

class BinaryWriter {
  private chunks: Uint8Array[] = [];
  private length = 0;

  writeValue(value: BinaryValue | undefined): void {
    if (value === undefined || value === null) {
      this.writeByte(Tag.Null);
      return;
    }
    if (value === false) {
      this.writeByte(Tag.False);
      return;
    }
    if (value === true) {
      this.writeByte(Tag.True);
      return;
    }
    if (typeof value === "number") {
      this.writeByte(Tag.Number);
      const bytes = new Uint8Array(8);
      new DataView(bytes.buffer).setFloat64(0, value, false);
      this.writeBytes(bytes);
      return;
    }
    if (typeof value === "string") {
      this.writeByte(Tag.String);
      this.writeString(value);
      return;
    }
    if (value instanceof Uint8Array) {
      this.writeByte(Tag.Bytes);
      this.writeLength(value.byteLength);
      this.writeBytes(value);
      return;
    }
    if (Array.isArray(value)) {
      this.writeByte(Tag.Array);
      this.writeLength(value.length);
      for (const item of value) {
        this.writeValue(item);
      }
      return;
    }

    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    this.writeByte(Tag.Object);
    this.writeLength(keys.length);
    for (const key of keys) {
      this.writeString(key);
      this.writeValue(value[key]);
    }
  }

  writeString(value: string): void {
    const bytes = utf8Bytes(value);
    this.writeLength(bytes.byteLength);
    this.writeBytes(bytes);
  }

  writeBytes(bytes: Uint8Array): void {
    this.chunks.push(bytes);
    this.length += bytes.byteLength;
  }

  finish(): Uint8Array {
    const bytes = new Uint8Array(this.length);
    let offset = 0;
    for (const chunk of this.chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }

  private writeByte(value: number): void {
    this.writeBytes(Uint8Array.of(value));
  }

  private writeLength(value: number): void {
    if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) {
      throw new Error(`Invalid binary length ${value}`);
    }
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value, false);
    this.writeBytes(bytes);
  }
}

class BinaryReader {
  private offset = 0;

  constructor(private readonly bytes: Uint8Array) {}

  readValue(): BinaryValue {
    const tag = this.readByte();
    if (tag === Tag.Null) {
      return null;
    }
    if (tag === Tag.False) {
      return false;
    }
    if (tag === Tag.True) {
      return true;
    }
    if (tag === Tag.Number) {
      this.ensure(8);
      const value = new DataView(this.bytes.buffer, this.bytes.byteOffset + this.offset, 8).getFloat64(0, false);
      this.offset += 8;
      return value;
    }
    if (tag === Tag.String) {
      return this.readString();
    }
    if (tag === Tag.Bytes) {
      return this.readRawBytes(this.readLength());
    }
    if (tag === Tag.Array) {
      const length = this.readLength();
      const result: BinaryValue[] = [];
      for (let i = 0; i < length; i += 1) {
        result.push(this.readValue());
      }
      return result;
    }
    if (tag === Tag.Object) {
      const length = this.readLength();
      const result: Record<string, BinaryValue> = {};
      for (let i = 0; i < length; i += 1) {
        result[this.readString()] = this.readValue();
      }
      return result;
    }
    throw new Error(`Unsupported binary tag ${tag}`);
  }

  readString(): string {
    return utf8String(this.readRawBytes(this.readLength()));
  }

  readRawBytes(length: number): Uint8Array {
    this.ensure(length);
    const value = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  expectEof(): void {
    if (this.offset !== this.bytes.byteLength) {
      throw new Error("Binary object has trailing bytes");
    }
  }

  private readByte(): number {
    this.ensure(1);
    const value = this.bytes[this.offset];
    this.offset += 1;
    return value;
  }

  private readLength(): number {
    this.ensure(4);
    const value = new DataView(this.bytes.buffer, this.bytes.byteOffset + this.offset, 4).getUint32(0, false);
    this.offset += 4;
    return value;
  }

  private ensure(length: number): void {
    if (this.offset + length > this.bytes.byteLength) {
      throw new Error("Binary object is truncated");
    }
  }
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}
