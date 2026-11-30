import { calculateSha1 } from "./upload-hash";
import { utf8Bytes, utf8String } from "./json-utils";
import { normalizeVaultPath } from "./path-utils";
import type { DocumentSnapshot, LocalCache, LocalSheet, SheetInfo } from "./types";

export interface PluginDataStore {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  delete(key: string): void;
  keys(): string[];
}

export interface HostStorage {
  sheets(): SheetInfo[] | Promise<SheetInfo[]>;
  read(id: number): DocumentSnapshot | string | Promise<DocumentSnapshot | string>;
  write(id: number, doc: DocumentSnapshot, title?: string): void | Promise<void>;
  create(doc: DocumentSnapshot, title: string): SheetInfo | number | Promise<SheetInfo | number>;
  delete(id: number): void | Promise<void>;
  createText?(title: string, text: string): SheetInfo | number | Promise<SheetInfo | number>;
  writeText?(id: number, text: string): void | Promise<void>;
}

export interface OptionDecl {
  id: string;
  kind: "bool" | "enum" | "int" | "list" | "text";
  default: unknown;
  label?: string;
  description?: string;
  choices?: { value: unknown; label?: string }[];
  min?: number;
  max?: number;
  secret?: boolean;
}

export interface ServiceDecl {
  handler: string;
  everyMs?: number;
  whileHidden?: boolean;
  label?: string;
  timeoutMs?: number;
}

export interface IncipitHost {
  storage: HostStorage;
  data: PluginDataStore;
  settings: Record<string, unknown>;
  option(decl: OptionDecl): unknown;
  service(decl: ServiceDecl): void;
  notify?(message: string): void;
  log?(message: string): void;
}

interface SheetEnvelope {
  v: 1;
  title: string;
  doc: DocumentSnapshot;
}

export function sheetKey(sheet: SheetInfo): string {
  return `${sheet.id}:${sheet.createdMs}`;
}

export function sheetBytes(title: string, doc: DocumentSnapshot): Uint8Array {
  const envelope: SheetEnvelope = { v: 1, title, doc };
  return utf8Bytes(JSON.stringify(envelope));
}

export function parseSheetBytes(bytes: Uint8Array): SheetEnvelope {
  const parsed = JSON.parse(utf8String(bytes)) as Partial<SheetEnvelope>;
  if (!parsed || parsed.v !== 1 || !parsed.doc || typeof parsed.title !== "string") {
    throw new Error("Unsupported sheet envelope");
  }
  return { v: 1, title: parsed.title, doc: parsed.doc };
}

export class Vault {
  private byPath = new Map<string, LocalSheet>();
  private byKey = new Map<string, LocalSheet>();
  private byId = new Map<number, LocalSheet>();

  constructor(
    private readonly host: IncipitHost,
    private readonly cache: LocalCache,
    private readonly deviceId: string,
    private readonly excludeTitles: string[] = [],
  ) {}

  async scan(adopt?: Map<string, { sha1: string; title: string }>): Promise<Map<string, LocalSheet>> {
    this.byPath.clear();
    this.byKey.clear();
    this.byId.clear();
    const sheets = await Promise.resolve(this.host.storage.sheets());
    for (const sheet of sheets) {
      if (this.excluded(sheet.title)) {
        continue;
      }
      const key = sheetKey(sheet);
      let uid = this.cache.uids[key];
      let path = this.cache.paths[key];
      const cached = path ? this.cache.fileIndex[path] : undefined;
      let bytes: Uint8Array;
      let sha1: string;
      if (path && cached && cached.mtime === sheet.updatedMs && cached.title === sheet.title && cached.sha1) {
        bytes = new Uint8Array(0);
        sha1 = cached.sha1;
      } else {
        const doc = await this.readDoc(sheet.id);
        bytes = sheetBytes(sheet.title, doc);
        sha1 = calculateSha1(bytes);
      }
      if (!path && adopt) {
        const matched = this.adoptPath(adopt, sha1, sheet.title);
        if (matched) {
          path = matched.path;
          uid = matched.uid;
        }
      }
      uid ??= this.newUid(key);
      path ??= this.newPath(uid);
      this.cache.uids[key] = uid;
      this.cache.paths[key] = path;
      const local: LocalSheet = {
        ...sheet,
        key,
        uid,
        path,
        size: bytes.byteLength || cached?.size || 0,
        sha1,
        mtime: sheet.updatedMs,
        bytes,
      };
      this.byPath.set(path, local);
      this.byKey.set(key, local);
      this.byId.set(sheet.id, local);
    }
    return this.byPath;
  }

  current(): Map<string, LocalSheet> {
    return this.byPath;
  }

  findPath(path: string): LocalSheet | undefined {
    return this.byPath.get(normalizeVaultPath(path));
  }

  findId(id: number): LocalSheet | undefined {
    return this.byId.get(id);
  }

  async findTitle(title: string): Promise<SheetInfo | undefined> {
    const sheets = await Promise.resolve(this.host.storage.sheets());
    return sheets.find((sheet) => sheet.title.trim().toLowerCase() === title.trim().toLowerCase());
  }

  async readDoc(id: number): Promise<DocumentSnapshot> {
    const raw = await Promise.resolve(this.host.storage.read(id));
    const doc = typeof raw === "string" ? (JSON.parse(raw) as DocumentSnapshot) : raw;
    if (!doc || doc.version !== 1 || !Array.isArray(doc.rows)) {
      throw new Error(`Sheet ${id} returned an unsupported document`);
    }
    return doc;
  }

  async writeBytes(path: string, bytes: Uint8Array): Promise<LocalSheet> {
    const envelope = parseSheetBytes(bytes);
    const clean = normalizeVaultPath(path);
    const existing = this.byPath.get(clean);
    if (existing) {
      await Promise.resolve(this.host.storage.write(existing.id, envelope.doc, envelope.title));
      const updated: LocalSheet = {
        ...existing,
        title: envelope.title,
        size: bytes.byteLength,
        sha1: calculateSha1(bytes),
        mtime: Date.now(),
        bytes,
      };
      this.remember(updated);
      return updated;
    }
    const created = await this.create(envelope.doc, envelope.title, clean);
    return created;
  }

  async createCopy(bytes: Uint8Array, title: string): Promise<LocalSheet> {
    const envelope = parseSheetBytes(bytes);
    return this.create(envelope.doc, title);
  }

  async create(doc: DocumentSnapshot, title: string, path?: string): Promise<LocalSheet> {
    const unique = this.uniqueTitle(title);
    const result = await Promise.resolve(this.host.storage.create(doc, unique));
    const sheet: SheetInfo = typeof result === "number"
      ? { id: result, title: unique, createdMs: Date.now(), updatedMs: Date.now() }
      : result;
    const key = sheetKey(sheet);
    const uid = this.cache.uids[key] ?? this.newUid(key);
    const target = path ?? this.cache.paths[key] ?? this.newPath(uid);
    this.cache.uids[key] = uid;
    this.cache.paths[key] = target;
    let actual = doc;
    try {
      actual = await this.readDoc(sheet.id);
    } catch {
      actual = doc;
    }
    const bytes = sheetBytes(sheet.title, actual);
    const local: LocalSheet = {
      ...sheet,
      key,
      uid,
      path: target,
      size: bytes.byteLength,
      sha1: calculateSha1(bytes),
      mtime: sheet.updatedMs,
      bytes,
    };
    this.remember(local);
    return local;
  }

  async createText(title: string, text: string): Promise<LocalSheet | undefined> {
    if (!this.host.storage.createText) {
      return undefined;
    }
    const unique = this.uniqueTitle(title);
    const result = await Promise.resolve(this.host.storage.createText(unique, text));
    const sheet: SheetInfo = typeof result === "number"
      ? { id: result, title: unique, createdMs: Date.now(), updatedMs: Date.now() }
      : result;
    const key = sheetKey(sheet);
    const uid = this.cache.uids[key] ?? this.newUid(key);
    const path = this.cache.paths[key] ?? this.newPath(uid);
    this.cache.uids[key] = uid;
    this.cache.paths[key] = path;
    const doc = await this.readDoc(sheet.id);
    const bytes = sheetBytes(sheet.title, doc);
    const local: LocalSheet = {
      ...sheet,
      key,
      uid,
      path,
      size: bytes.byteLength,
      sha1: calculateSha1(bytes),
      mtime: sheet.updatedMs,
      bytes,
    };
    this.remember(local);
    return local;
  }

  async writeText(id: number, text: string): Promise<void> {
    if (!this.host.storage.writeText) {
      return;
    }
    await Promise.resolve(this.host.storage.writeText(id, text));
  }

  async delete(local: LocalSheet): Promise<void> {
    await Promise.resolve(this.host.storage.delete(local.id));
    this.forget(local);
  }

  forget(local: LocalSheet): void {
    this.byPath.delete(local.path);
    this.byKey.delete(local.key);
    this.byId.delete(local.id);
  }

  remember(local: LocalSheet): void {
    this.byPath.set(local.path, local);
    this.byKey.set(local.key, local);
    this.byId.set(local.id, local);
  }

  private adoptPath(adopt: Map<string, { sha1: string; title: string }>, sha1: string, title: string): { path: string; uid: string } | undefined {
    const taken = new Set(this.cache.paths ? Object.values(this.cache.paths) : []);
    for (const [path, remote] of adopt) {
      if (taken.has(path)) {
        continue;
      }
      if (remote.sha1 === sha1 || (remote.title && remote.title.trim().toLowerCase() === title.trim().toLowerCase())) {
        const match = /^notes\/([0-9a-f]{32})\.json$/i.exec(path);
        return { path, uid: match?.[1] ?? this.newUid(path) };
      }
    }
    return undefined;
  }

  private excluded(title: string): boolean {
    const clean = title.trim().toLowerCase();
    return this.excludeTitles.some((excluded) => excluded.toLowerCase() === clean);
  }

  private uniqueTitle(title: string): string {
    const wanted = title.trim() || "Untitled";
    const taken = new Set([...this.byPath.values()].map((sheet) => sheet.title.trim().toLowerCase()));
    if (!taken.has(wanted.toLowerCase())) {
      return wanted;
    }
    for (let i = 2; i < 10000; i += 1) {
      const candidate = `${wanted} ${i}`;
      if (!taken.has(candidate.toLowerCase())) {
        return candidate;
      }
    }
    return `${wanted} ${Date.now()}`;
  }

  private newUid(key: string): string {
    return calculateSha1(utf8Bytes(`${this.deviceId}\u0000${key}\u0000${Date.now()}\u0000${Math.random()}`)).slice(0, 32);
  }

  private newPath(uid: string): string {
    return `notes/${uid}.json`;
  }
}
