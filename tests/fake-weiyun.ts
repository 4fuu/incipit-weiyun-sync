import { base64ToBytes, bytesToBase64 } from "../src/upload-hash";

interface Dir {
  key: string;
  name: string;
  parent: string;
}

interface File {
  id: string;
  name: string;
  parent: string;
  bytes: Uint8Array;
  mtime: number;
}

interface Upload {
  name: string;
  parent: string;
  size: number;
}

export class FakeWeiyun {
  private dirs = new Map<string, Dir>();
  private files = new Map<string, File>();
  private uploads = new Map<string, Upload>();
  private nextDir = 1;
  private nextFile = 1;
  private nextUpload = 1;
  private server: ReturnType<typeof Bun.serve> | null = null;
  baseUrl = "";

  constructor() {
    this.dirs.set("root", { key: "root", name: "", parent: "" });
  }

  start(): void {
    this.server = Bun.serve({
      port: 0,
      fetch: (request) => this.handle(request),
    });
    this.baseUrl = `http://127.0.0.1:${this.server.port}`;
  }

  stop(): void {
    this.server?.stop(true);
    this.server = null;
  }

  mcpUrl(): string {
    return `${this.baseUrl}/mcp`;
  }

  fileNames(): string[] {
    return [...this.files.values()].map((file) => this.pathOf(file.parent, file.name));
  }

  private pathOf(dirKey: string, name: string): string {
    const dir = this.dirs.get(dirKey);
    if (!dir || !dir.parent) {
      return name;
    }
    return `${this.pathOf(dir.parent, dir.name)}/${name}`;
  }

  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname.startsWith("/download/")) {
      const id = url.pathname.slice("/download/".length);
      const file = this.files.get(id);
      if (!file) {
        return new Response("missing", { status: 404 });
      }
      return new Response(file.bytes.buffer as ArrayBuffer, { headers: { "Content-Type": "application/octet-stream" } });
    }
    if (url.pathname !== "/mcp" || request.method !== "POST") {
      return new Response("not found", { status: 404 });
    }
    const body = (await request.json()) as {
      id: number;
      params: { name: string; arguments: Record<string, unknown> };
    };
    const { name, arguments: args } = body.params;
    let result: unknown;
    try {
      result = this.tool(name, args);
    } catch (error) {
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: { content: [{ type: "text", text: JSON.stringify({ error: String(error) }) }] },
      });
    }
    return Response.json({
      jsonrpc: "2.0",
      id: body.id,
      result: { content: [{ type: "text", text: JSON.stringify(result) }] },
    });
  }

  private tool(name: string, args: Record<string, unknown>): unknown {
    switch (name) {
      case "weiyun.list":
        return this.list(args);
      case "weiyun.create_dir":
        return this.createDir(args);
      case "weiyun.upload":
        return this.upload(args);
      case "weiyun.download":
        return this.download(args);
      case "weiyun.delete":
        return this.delete(args);
      default:
        throw new Error(`unknown tool ${name}`);
    }
  }

  private list(args: Record<string, unknown>): unknown {
    const dirKey = String(args.dir_key ?? "") || "root";
    const parentKey = String(args.pdir_key ?? "");
    const target = dirKey === "root" ? (parentKey || "root") : dirKey;
    const dir = this.dirs.get(target);
    if (!dir) {
      throw new Error(`no directory ${target}`);
    }
    const dirs = [...this.dirs.values()].filter((item) => item.parent === target);
    const files = [...this.files.values()].filter((item) => item.parent === target);
    return {
      pdir_key: target,
      dir_list: dirs.map((item) => ({ dir_key: item.key, dir_name: item.name })),
      file_list: files.map((item) => ({
        file_id: item.id,
        filename: item.name,
        file_size: item.bytes.byteLength,
        file_mtime: item.mtime,
        file_ctime: item.mtime,
        pdir_key: item.parent,
      })),
      finish_flag: true,
    };
  }

  private createDir(args: Record<string, unknown>): unknown {
    const name = String(args.dir_name ?? "");
    const parent = String(args.pdir_key ?? "") || "root";
    const existing = [...this.dirs.values()].find((dir) => dir.parent === parent && dir.name === name);
    if (existing) {
      return { dir_key: existing.key, dir_name: existing.name };
    }
    const key = `dir-${this.nextDir++}`;
    this.dirs.set(key, { key, name, parent });
    return { dir_key: key, dir_name: name };
  }

  private upload(args: Record<string, unknown>): unknown {
    const name = String(args.filename ?? "");
    const parent = String(args.pdir_key ?? "") || "root";
    if (args.channel_id !== undefined) {
      const key = String(args.upload_key ?? "");
      const upload = this.uploads.get(key);
      if (!upload) {
        throw new Error(`no upload ${key}`);
      }
      const bytes = base64ToBytes(String(args.file_data ?? ""));
      const id = `file-${this.nextFile++}`;
      this.files.set(id, { id, name: upload.name, parent: upload.parent, bytes, mtime: Date.now() });
      this.uploads.delete(key);
      return { file_id: id, filename: upload.name, upload_state: 2 };
    }
    const existing = [...this.files.values()].find((file) => file.parent === parent && file.name === name);
    if (existing) {
      return { file_exist: true, file_id: existing.id, filename: existing.name };
    }
    const key = `upload-${this.nextUpload++}`;
    const size = Number(args.file_size ?? 0);
    this.uploads.set(key, { name, parent, size });
    return {
      upload_key: key,
      file_id: "",
      filename: name,
      upload_state: 1,
      ex: "",
      channel_list: [{ id: 1, offset: 0, len: size }],
    };
  }

  private download(args: Record<string, unknown>): unknown {
    const items = (args.items as { file_id: string }[] | undefined) ?? [];
    return {
      items: items.map((item) => {
        const file = this.files.get(item.file_id);
        if (!file) {
          throw new Error(`no file ${item.file_id}`);
        }
        return {
          file_id: file.id,
          https_download_url: `${this.baseUrl}/download/${file.id}`,
          file_size: file.bytes.byteLength,
          cookie: "FTN5K=test",
        };
      }),
    };
  }

  private delete(args: Record<string, unknown>): unknown {
    const files = (args.file_list as { file_id: string }[] | undefined) ?? [];
    for (const file of files) {
      this.files.delete(file.file_id);
    }
    return { freed_space: 0, freed_index_cnt: files.length };
  }
}