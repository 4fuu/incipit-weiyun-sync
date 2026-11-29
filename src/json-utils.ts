import { calculateSha1 } from "./upload-hash";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function utf8Bytes(value: string): Uint8Array {
  return encoder.encode(value);
}

export function utf8String(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

export function jsonHash(value: unknown): string {
  return calculateSha1(utf8Bytes(stableStringify(value)));
}

export function parseJsonBytes<T>(bytes: Uint8Array): T {
  return JSON.parse(utf8String(bytes)) as T;
}

export function jsonBytes(value: unknown): Uint8Array {
  return utf8Bytes(JSON.stringify(value, null, 2));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortValue);
  }
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      result[key] = sortValue((value as Record<string, unknown>)[key]);
    }
    return result;
  }
  return value;
}
