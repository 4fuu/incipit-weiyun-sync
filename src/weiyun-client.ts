import { basename } from "./path-utils";
import { bytesToBase64, calculateUploadParams, toUint8Array } from "./upload-hash";
import type { WeiyunSyncSettings } from "./types";

interface McpTextContent {
  type: string;
  text?: string;
}

interface McpResponse {
  result?: {
    content?: McpTextContent[];
  };
  error?: {
    code?: number;
    message?: string;
  };
}

interface WeiyunListResponse {
  pdir_key?: string;
  total_dir_count?: number;
  total_file_count?: number;
  dir_list?: WeiyunDirItem[];
  file_list?: WeiyunFileItem[];
  finish_flag?: boolean;
  error?: string;
}

export interface WeiyunDirItem {
  dir_key: string;
  dir_name: string;
  dir_ctime?: number;
  dir_mtime?: number;
}

export interface WeiyunFileItem {
  file_id: string;
  filename: string;
  file_size: number;
  file_ctime?: number;
  file_mtime?: number;
  pdir_key?: string;
}

interface WeiyunUploadResponse {
  file_id?: string;
  filename?: string;
  file_exist?: boolean;
  upload_state?: number;
  upload_key?: string;
  channel_list?: WeiyunChannel[];
  ex?: string;
  error?: string;
}

interface WeiyunDownloadResponse {
  items?: WeiyunDownloadItem[];
  error?: string;
}

interface WeiyunDeleteResponse {
  freed_space?: number;
  freed_index_cnt?: number;
  error?: string;
}

export interface WeiyunDirectoryListing {
  pdirKey: string;
  directories: WeiyunDirItem[];
  files: WeiyunFileItem[];
}

export interface WeiyunChannel {
  id: number;
  offset: number;
  len: number;
}

export interface WeiyunDownloadItem {
  file_id: string;
  https_download_url: string;
  file_size?: number;
  cookie?: string;
}

export interface UploadedFile {
  fileId: string;
  filename: string;
  sha1: string;
  size: number;
}

let requestId = 0;
let scheduleQueue: Promise<void> = Promise.resolve();
let globalNextRequestAt = 0;
const toolNextRequestAt = new Map<string, number>();

export class WeiyunClient {
  private readonly fast: boolean;

  constructor(private readonly settings: WeiyunSyncSettings) {
    this.fast = /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/)/.test(settings.mcpUrl);
  }

  async testConnection(): Promise<void> {
    await this.listDirectory({ limit: 1 });
  }

  async listDirectory(args: {
    dirKey?: string;
    pdirKey?: string;
    limit?: number;
    offset?: number;
    getType?: 0 | 1 | 2;
  }): Promise<WeiyunDirectoryListing> {
    const response = await this.call<WeiyunListResponse>("weiyun.list", {
      limit: args.limit ?? 50,
      offset: args.offset ?? 0,
      get_type: args.getType ?? 0,
      dir_key: args.dirKey ?? "",
      pdir_key: args.pdirKey ?? "",
    });
    this.throwIfToolError(response, "List directory");

    return {
      pdirKey: response.pdir_key ?? args.pdirKey ?? "",
      directories: response.dir_list ?? [],
      files: response.file_list ?? [],
    };
  }

  async listDirectoryAll(args: { dirKey?: string; pdirKey?: string; getType?: 0 | 1 | 2 }): Promise<WeiyunDirectoryListing> {
    const directories: WeiyunDirItem[] = [];
    const files: WeiyunFileItem[] = [];
    let offset = 0;
    let pdirKey = args.pdirKey ?? "";

    for (let i = 0; i < 10000; i += 1) {
      const response = await this.call<WeiyunListResponse>("weiyun.list", {
        limit: 50,
        offset,
        get_type: args.getType ?? 0,
        dir_key: args.dirKey ?? "",
        pdir_key: args.pdirKey ?? "",
      });
      this.throwIfToolError(response, "List directory");

      pdirKey = response.pdir_key ?? pdirKey;
      directories.push(...(response.dir_list ?? []));
      files.push(...(response.file_list ?? []));

      if (response.finish_flag !== false) {
        break;
      }
      offset += 50;
    }

    return { pdirKey, directories, files };
  }

  async createDirectory(name: string, pdirKey: string): Promise<{ dirKey: string; name: string }> {
    const response = await this.call<{ dir_key?: string; dir_name?: string; error?: string }>("weiyun.create_dir", {
      dir_name: name,
      pdir_key: pdirKey,
    });
    this.throwIfToolError(response, `Create remote folder ${name}`);
    if (!response.dir_key) {
      throw new Error(`Create remote folder ${name} returned no dir_key`);
    }
    return { dirKey: response.dir_key, name: response.dir_name ?? name };
  }

  async uploadFile(path: string, bytes: Uint8Array, pdirKey: string, maxRounds = 200): Promise<UploadedFile> {
    const filename = basename(path);
    const params = calculateUploadParams(filename, bytes);
    const preUploadArgs: Record<string, unknown> = {
      filename: params.filename,
      file_size: params.file_size,
      file_sha: params.file_sha,
      block_sha_list: params.block_sha_list,
      check_sha: params.check_sha,
      check_data: params.check_data,
    };
    if (pdirKey) {
      preUploadArgs.pdir_key = pdirKey;
    }

    for (let round = 0; round < maxRounds; round += 1) {
      const preResponse = await this.call<WeiyunUploadResponse>("weiyun.upload", preUploadArgs);
      this.throwIfToolError(preResponse, `Pre-upload ${filename}`);

      if (preResponse.file_exist) {
        return {
          fileId: preResponse.file_id ?? "",
          filename: preResponse.filename ?? filename,
          sha1: params.file_sha,
          size: params.file_size,
        };
      }

      const channel = (preResponse.channel_list ?? []).find((item) => Number(item.len) > 0);
      if (!channel) {
        if (Number(preResponse.upload_state) === 2) {
          return {
            fileId: preResponse.file_id ?? "",
            filename: preResponse.filename ?? filename,
            sha1: params.file_sha,
            size: params.file_size,
          };
        }
        throw new Error(`No upload channel returned for ${filename}`);
      }

      const offset = Number(channel.offset);
      const length = Math.min(Number(channel.len), bytes.byteLength - offset);
      const chunk = bytes.subarray(offset, offset + length);
      const uploadResponse = await this.call<WeiyunUploadResponse>("weiyun.upload", {
        filename,
        file_size: params.file_size,
        file_sha: params.file_sha,
        block_sha_list: [],
        check_sha: params.check_sha,
        upload_key: preResponse.upload_key,
        channel_list: (preResponse.channel_list ?? []).map((item) => ({
          id: Number(item.id),
          offset: Number(item.offset),
          len: Number(item.len),
        })),
        channel_id: Number(channel.id),
        ex: preResponse.ex ?? "",
        file_data: bytesToBase64(chunk),
      });
      this.throwIfToolError(uploadResponse, `Upload chunk for ${filename}`);

      if (Number(uploadResponse.upload_state) === 2) {
        return {
          fileId: uploadResponse.file_id ?? preResponse.file_id ?? "",
          filename: uploadResponse.filename ?? filename,
          sha1: params.file_sha,
          size: params.file_size,
        };
      }
    }

    throw new Error(`Upload exceeded ${maxRounds} rounds for ${filename}`);
  }

  async downloadFile(fileId: string, pdirKey: string): Promise<Uint8Array> {
    const files = await this.downloadFiles([{ fileId, pdirKey }]);
    const bytes = files.get(fileId);
    if (!bytes) {
      throw new Error(`No download URL returned for file ${fileId}`);
    }
    return bytes;
  }

  async downloadFiles(files: { fileId: string; pdirKey: string }[], batchSize = 20): Promise<Map<string, Uint8Array>> {
    const result = new Map<string, Uint8Array>();
    for (let offset = 0; offset < files.length; offset += batchSize) {
      const batch = files.slice(offset, offset + batchSize);
      const response = await this.call<WeiyunDownloadResponse>("weiyun.download", {
        items: batch.map((file) => ({ file_id: file.fileId, pdir_key: file.pdirKey })),
      });
      this.throwIfToolError(response, "Download file");

      for (const file of batch) {
        const item = (response.items ?? []).find((entry) => entry.file_id === file.fileId);
        if (!item?.https_download_url) {
          throw new Error(`No download URL returned for file ${file.fileId}`);
        }
        const download = await fetch(item.https_download_url, {
          method: "GET",
          headers: item.cookie ? { Cookie: item.cookie } : undefined,
          redirect: "follow",
        });
        if (!download.ok) {
          throw new Error(`Download file failed with HTTP ${download.status}`);
        }
        result.set(file.fileId, toUint8Array(await download.arrayBuffer()));
      }
    }
    return result;
  }

  async deleteFiles(files: { fileId: string; pdirKey: string }[], completely: boolean): Promise<void> {
    if (files.length === 0) {
      return;
    }
    const response = await this.call<WeiyunDeleteResponse>("weiyun.delete", {
      file_list: files.map((file) => ({ file_id: file.fileId, pdir_key: file.pdirKey })),
      delete_completely: completely,
    });
    this.throwIfToolError(response, "Delete remote file");
  }

  private async call<T extends object>(toolName: string, argumentsValue: Record<string, unknown>): Promise<T> {
    this.ensureToken();
    let lastError: Error | null = null;
    const retryDelays = this.fast ? [] : retryDelaysForTool(toolName);
    for (let attempt = 0; attempt < retryDelays.length + 1; attempt += 1) {
      if (!this.fast) {
        await waitForToolSlot(toolName);
      }
      requestId += 1;
      const response = await fetch(this.settings.mcpUrl, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: requestId,
          method: "tools/call",
          params: {
            name: toolName,
            arguments: argumentsValue,
          },
        }),
      });
      const raw = await response.text();

      if (!response.ok) {
        lastError = new Error(`Weiyun request failed with HTTP ${response.status}`);
        if (!this.fast && isRetryableWeiyunError(lastError.message) && attempt < retryDelays.length) {
          await sleep(retryDelayMs(toolName, attempt));
          continue;
        }
        if (!this.fast) {
          rememberRateLimit(toolName, lastError.message);
        }
        throw lastError;
      }

      let envelope: McpResponse;
      try {
        envelope = JSON.parse(raw) as McpResponse;
      } catch {
        throw new Error(`Weiyun returned invalid JSON (HTTP ${response.status})`);
      }
      if (envelope.error) {
        lastError = new Error(envelope.error.message ?? `Weiyun MCP error ${envelope.error.code ?? ""}`.trim());
        if (!this.fast && isRetryableWeiyunError(lastError.message) && attempt < retryDelays.length) {
          await sleep(retryDelayMs(toolName, attempt));
          continue;
        }
        if (!this.fast) {
          rememberRateLimit(toolName, lastError.message);
        }
        throw lastError;
      }

      const text = envelope.result?.content?.find((item) => item.type === "text")?.text;
      if (!text) {
        return envelope as T;
      }

      let parsed: T;
      try {
        parsed = JSON.parse(text) as T;
      } catch {
        throw new Error(`Weiyun tool ${toolName} returned invalid JSON`);
      }
      const toolError = (parsed as { error?: string }).error;
      if (!this.fast && toolError && isRetryableWeiyunError(toolError) && attempt < retryDelays.length) {
        lastError = new Error(toolError);
        await sleep(retryDelayMs(toolName, attempt));
        continue;
      }
      if (toolError && !this.fast) {
        rememberRateLimit(toolName, toolError);
      }
      return parsed;
    }

    throw lastError ?? new Error("Weiyun request failed");
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      WyHeader: `mcp_token=${this.settings.mcpToken}`,
    };
    return headers;
  }

  private ensureToken(): void {
    if (!this.settings.mcpToken.trim()) {
      throw new Error("Weiyun MCP token is not configured");
    }
  }

  private throwIfToolError(response: { error?: string }, action: string): void {
    if (response.error) {
      const sanitized = response.error.replaceAll(this.settings.mcpToken, "[hidden]");
      throw new Error(`${action} failed: ${sanitized}`);
    }
  }
}

function isRetryableWeiyunError(message: string): boolean {
  return /190054|117406|请求次数超限|稍后重试|too many|rate/i.test(message);
}

interface ToolRatePolicy {
  minGapMs: number;
  retryDelaysMs: number[];
  cooldownMs: number;
}

const GLOBAL_MIN_GAP_MS = 250;
const DEFAULT_TOOL_POLICY: ToolRatePolicy = {
  minGapMs: 1200,
  retryDelaysMs: [5_000, 20_000, 60_000],
  cooldownMs: 120_000,
};
const TOOL_POLICIES: Record<string, ToolRatePolicy> = {
  "weiyun.list": {
    minGapMs: 500,
    retryDelaysMs: [2_000, 8_000, 30_000],
    cooldownMs: 60_000,
  },
  "weiyun.download": {
    minGapMs: 8_000,
    retryDelaysMs: [30_000, 90_000, 180_000],
    cooldownMs: 300_000,
  },
  "weiyun.upload": {
    minGapMs: 1_500,
    retryDelaysMs: [5_000, 20_000, 60_000, 120_000],
    cooldownMs: 180_000,
  },
  "weiyun.create_dir": {
    minGapMs: 1_500,
    retryDelaysMs: [5_000, 20_000, 60_000],
    cooldownMs: 120_000,
  },
  "weiyun.delete": {
    minGapMs: 3_000,
    retryDelaysMs: [15_000, 60_000, 180_000],
    cooldownMs: 300_000,
  },
};

async function waitForToolSlot(toolName: string): Promise<void> {
  const policy = policyForTool(toolName);
  let release: (() => void) | undefined;
  const previous = scheduleQueue;
  scheduleQueue = new Promise((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    const now = Date.now();
    const waitMs = Math.max(0, globalNextRequestAt - now, (toolNextRequestAt.get(toolName) ?? 0) - now);
    if (waitMs > 0) {
      await sleep(waitMs);
    }
    const scheduledAt = Date.now();
    globalNextRequestAt = scheduledAt + GLOBAL_MIN_GAP_MS;
    toolNextRequestAt.set(toolName, scheduledAt + policy.minGapMs);
  } finally {
    release?.();
  }
}

function retryDelaysForTool(toolName: string): number[] {
  return policyForTool(toolName).retryDelaysMs;
}

function retryDelayMs(toolName: string, attempt: number): number {
  const delays = retryDelaysForTool(toolName);
  return delays[attempt] ?? delays[delays.length - 1] ?? DEFAULT_TOOL_POLICY.retryDelaysMs[0]!;
}

function rememberRateLimit(toolName: string, message: string): void {
  if (!isRetryableWeiyunError(message)) {
    return;
  }
  const policy = policyForTool(toolName);
  toolNextRequestAt.set(toolName, Math.max(toolNextRequestAt.get(toolName) ?? 0, Date.now() + policy.cooldownMs));
}

function policyForTool(toolName: string): ToolRatePolicy {
  return TOOL_POLICIES[toolName] ?? DEFAULT_TOOL_POLICY;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => globalThis.setTimeout(resolve, ms));
}