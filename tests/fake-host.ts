import type { DocumentSnapshot, SheetInfo } from "../src/types";
import type { HostStorage, IncipitHost, OptionDecl, PluginDataStore, ServiceDecl } from "../src/vault";

interface Sheet {
  info: SheetInfo;
  doc: DocumentSnapshot;
}

export class FakeIncipitHost implements IncipitHost {
  storage: HostStorage;
  data: PluginDataStore;
  settings: Record<string, unknown>;
  services: ServiceDecl[] = [];
  options: OptionDecl[] = [];
  notifications: string[] = [];
  logs: string[] = [];
  private sheets = new Map<number, Sheet>();
  private values = new Map<string, unknown>();
  private nextId = 1;
  private nextSeed = 1;

  constructor(settings: Record<string, unknown> = {}) {
    this.settings = { token: "test-token", mcpUrl: "http://example.invalid", ...settings };
    this.storage = {
      sheets: () => [...this.sheets.values()].map((sheet) => ({ ...sheet.info })),
      read: (id: number) => {
        const sheet = this.sheets.get(id);
        if (!sheet) {
          throw new Error(`no sheet ${id}`);
        }
        return structuredClone(sheet.doc);
      },
      write: (id: number, doc: DocumentSnapshot, title?: string) => {
        const sheet = this.sheets.get(id);
        if (!sheet) {
          throw new Error(`no sheet ${id}`);
        }
        sheet.doc = structuredClone(doc);
        if (title !== undefined) {
          sheet.info.title = title;
        }
        sheet.info.updatedMs = Date.now();
      },
      create: (doc: DocumentSnapshot, title: string) => {
        const info: SheetInfo = { id: this.nextId++, title, createdMs: Date.now(), updatedMs: Date.now() };
        this.sheets.set(info.id, { info, doc: structuredClone(doc) });
        return { ...info };
      },
      delete: (id: number) => {
        this.sheets.delete(id);
      },
      createText: (title: string, text: string) => {
        const doc: DocumentSnapshot = { version: 1, root: 1, seed: this.nextSeed++, rows: [{ text }] };
        const info: SheetInfo = { id: this.nextId++, title, createdMs: Date.now(), updatedMs: Date.now() };
        this.sheets.set(info.id, { info, doc });
        return { ...info };
      },
      writeText: (id: number, text: string) => {
        const sheet = this.sheets.get(id);
        if (!sheet) {
          throw new Error(`no sheet ${id}`);
        }
        sheet.doc = { version: 1, root: 1, seed: this.nextSeed++, rows: [{ text }] };
        sheet.info.updatedMs = Date.now();
      },
    };
    this.data = {
      get: (key: string) => this.values.get(key),
      set: (key: string, value: unknown) => {
        this.values.set(key, structuredClone(value));
      },
      delete: (key: string) => {
        this.values.delete(key);
      },
      keys: () => [...this.values.keys()],
    };
  }

  option(decl: OptionDecl): unknown {
    this.options.push(decl);
    return this.settings[decl.id] ?? decl.default;
  }

  service(decl: ServiceDecl): void {
    this.services.push(decl);
  }

  notify(message: string): void {
    this.notifications.push(message);
  }

  log(message: string): void {
    this.logs.push(message);
  }

  addSheet(title: string, text: string): number {
    const doc: DocumentSnapshot = { version: 1, root: 1, seed: this.nextSeed++, rows: [{ text }] };
    const info: SheetInfo = { id: this.nextId++, title, createdMs: Date.now(), updatedMs: Date.now() };
    this.sheets.set(info.id, { info, doc });
    return info.id;
  }

  editSheet(id: number, text: string): void {
    const sheet = this.sheets.get(id);
    if (!sheet) {
      throw new Error(`no sheet ${id}`);
    }
    sheet.doc = { version: 1, root: 1, seed: this.nextSeed++, rows: [{ text }] };
    sheet.info.updatedMs = Date.now();
  }

  texts(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const sheet of this.sheets.values()) {
      const row = sheet.doc.rows[0] as { text?: string } | undefined;
      out[sheet.info.title] = row?.text ?? "";
    }
    return out;
  }

  sheetId(title: string): number | undefined {
    for (const sheet of this.sheets.values()) {
      if (sheet.info.title === title) {
        return sheet.info.id;
      }
    }
    return undefined;
  }

  count(): number {
    return this.sheets.size;
  }
}