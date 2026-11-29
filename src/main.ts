import { SyncEngine } from "./sync-engine";
import { freshCache, freshSyncState, type LocalCache, type SyncReport, type SyncState, type WeiyunSyncSettings } from "./types";
import { Vault, type IncipitHost } from "./vault";
import { WeiyunClient } from "./weiyun-client";
import { calculateSha1 } from "./upload-hash";
import { utf8Bytes } from "./json-utils";

const STATUS_TITLE = "Weiyun Sync Status";
const DATA_STATE = "syncState";
const DATA_CACHE = "cache";

interface PluginData {
  state?: SyncState;
  cache?: LocalCache;
}

interface ServiceContext {
  host: IncipitHost;
  settings: WeiyunSyncSettings;
  state: SyncState;
  cache: LocalCache;
}

let running: Promise<SyncReport> | null = null;
let lastHost: IncipitHost | null = null;

export function build(host: IncipitHost): void {
  lastHost = host;
  const token = host.option({ id: "token", kind: "text", default: "", label: "token", description: "tokenDescription" });
  const mcpUrl = host.option({ id: "mcpUrl", kind: "text", default: "https://www.weiyun.com/api/v3/mcpserver", label: "mcpUrl", description: "mcpUrlDescription" });
  const remoteFolder = host.option({ id: "remoteFolder", kind: "text", default: "Incipit", label: "remoteFolder", description: "remoteFolderDescription" });
  const interval = host.option({
    id: "interval",
    kind: "enum",
    default: "15",
    label: "interval",
    description: "intervalDescription",
    choices: [
      { value: "5", label: "interval5" },
      { value: "15", label: "interval15" },
      { value: "30", label: "interval30" },
      { value: "60", label: "interval60" },
    ],
  });
  const auto = host.option({ id: "auto", kind: "bool", default: true, label: "auto", description: "autoDescription" });
  const background = host.option({ id: "background", kind: "bool", default: true, label: "background", description: "backgroundDescription" });
  const keepBoth = host.option({ id: "conflicts", kind: "bool", default: true, label: "conflicts", description: "conflictsDescription" });
  const status = host.option({ id: "status", kind: "bool", default: true, label: "status", description: "statusDescription" });

  void token;
  void mcpUrl;
  void remoteFolder;
  void keepBoth;
  void status;

  void interval;
  void auto;
  void background;
  // The host ticks every five minutes; sync reads the person's interval,
  // automatic and background choices at call time, so changing a setting
  // does not need a new service declaration.
  host.service({
    handler: "sync",
    everyMs: 5 * 60_000,
    whileHidden: true,
    label: "sync",
    timeoutMs: 300_000,
  });
  host.service({ handler: "test", label: "test", timeoutMs: 60_000 });
}

interface SyncRequest {
  hidden?: boolean;
  manual?: boolean;
}

export async function sync(req?: SyncRequest): Promise<SyncReport> {
  const host = requireHost();
  if (running) {
    return running;
  }
  running = runSync(host, req).finally(() => {
    running = null;
  });
  return running;
}

export async function test(): Promise<void> {
  const host = requireHost();
  const settings = readSettings(host);
  await new WeiyunClient(settings).testConnection();
}

export async function visibility(hidden: boolean): Promise<void> {
  if (hidden) {
    return;
  }
  let host: IncipitHost;
  try {
    host = requireHost();
  } catch {
    return;
  }
  const settings = readSettings(host);
  if (settings.autoSync) {
    await sync({ manual: true }).catch(() => undefined);
  }
}

async function runSync(host: IncipitHost, req?: SyncRequest): Promise<SyncReport> {
  const settings = readSettings(host);
  if (!req?.manual && !settings.autoSync) {
    return skippedReport();
  }
  if (req?.hidden && !settings.background) {
    return skippedReport();
  }
  if (!settings.mcpToken.trim()) {
    throw new Error("Weiyun MCP token is not configured");
  }
  const data = loadData(host);
  const state = data.state ?? freshSyncState();
  if (!req?.manual && state.lastSyncAt > 0 && Date.now() - state.lastSyncAt < settings.intervalMinutes * 60_000) {
    return skippedReport();
  }
  if (!state.deviceId) {
    state.deviceId = newDeviceId();
  }
  const cache = data.cache?.deviceId === state.deviceId ? data.cache : freshCache(state.deviceId);
  const vault = new Vault(host, cache, state.deviceId, [STATUS_TITLE]);
  const engine = new SyncEngine(vault, settings, state, cache);
  const report = await engine.run();
  saveData(host, { state, cache });
  if (settings.statusSheet) {
    await writeStatus(vault, report).catch(() => undefined);
  }
  return report;
}

function skippedReport(): SyncReport {
  return {
    startedAt: Date.now(),
    endedAt: Date.now(),
    uploaded: [],
    downloaded: [],
    deletedLocal: [],
    deletedRemote: [],
    conflicts: [],
    skipped: ["not due"],
    errors: [],
    unchanged: 0,
  };
}

function readSettings(host: IncipitHost): WeiyunSyncSettings {
  const raw = host.settings as Record<string, unknown>;
  const interval = Number(raw.interval ?? 15);
  return {
    mcpToken: String(raw.token ?? "").trim(),
    mcpUrl: String(raw.mcpUrl ?? "https://www.weiyun.com/api/v3/mcpserver").trim() || "https://www.weiyun.com/api/v3/mcpserver",
    remoteFolder: String(raw.remoteFolder ?? "Incipit").trim(),
    intervalMinutes: Number.isFinite(interval) ? Math.max(5, interval) : 15,
    autoSync: raw.auto !== false,
    background: raw.background !== false,
    keepBoth: raw.conflicts !== false,
    statusSheet: raw.status !== false,
    syncDeletes: true,
    conflictStrategy: raw.conflicts === false ? "local-wins" : "keep-both",
    excludedPatterns: [],
    maxFileSizeMb: 0,
    chunkSizeMb: 4,
    packTargetSizeMb: 16,
    directUploadThresholdMb: 8,
    retainCommitCount: 12,
    retainDays: 3,
    checkpointIntervalCommits: 10,
    gcEnabled: true,
  };
}

function loadData(host: IncipitHost): PluginData {
  const state = host.data.get(DATA_STATE);
  const cache = host.data.get(DATA_CACHE);
  return {
    state: isSyncState(state) ? state : undefined,
    cache: isLocalCache(cache) ? cache : undefined,
  };
}

function saveData(host: IncipitHost, data: PluginData): void {
  if (data.state) {
    host.data.set(DATA_STATE, data.state);
  }
  if (data.cache) {
    host.data.set(DATA_CACHE, data.cache);
  }
}

function isSyncState(value: unknown): value is SyncState {
  if (!value || typeof value !== "object") {
    return false;
  }
  const state = value as Partial<SyncState>;
  return state.version === 1 && typeof state.deviceId === "string" && typeof state.currentCommitId === "string";
}

function isLocalCache(value: unknown): value is LocalCache {
  if (!value || typeof value !== "object") {
    return false;
  }
  const cache = value as Partial<LocalCache>;
  return cache.version === 1 && typeof cache.deviceId === "string" && typeof cache.fileIndex === "object";
}

function newDeviceId(): string {
  return calculateSha1(utf8Bytes(`${Date.now()}\u0000${Math.random()}\u0000${Math.random()}`)).slice(0, 16);
}

async function writeStatus(vault: Vault, report: SyncReport): Promise<void> {
  const existing = await vault.findTitle(STATUS_TITLE);
  const lines = [
    "# Weiyun Sync Status",
    "",
    `Last run: ${new Date(report.startedAt).toISOString()}`,
    `Finished: ${report.endedAt ? new Date(report.endedAt).toISOString() : "not finished"}`,
    "",
    `Uploaded: ${report.uploaded.length}`,
    `Downloaded: ${report.downloaded.length}`,
    `Deleted locally: ${report.deletedLocal.length}`,
    `Deleted remotely: ${report.deletedRemote.length}`,
    `Conflicts: ${report.conflicts.length}`,
    `Unchanged: ${report.unchanged}`,
    `Skipped: ${report.skipped.length}`,
    "",
  ];
  if (report.conflicts.length > 0) {
    lines.push("## Conflicts", "");
    for (const path of report.conflicts) {
      lines.push(`- ${path}`);
    }
    lines.push("");
  }
  if (report.errors.length > 0) {
    lines.push("## Errors", "");
    for (const error of report.errors) {
      lines.push(`- ${error}`);
    }
    lines.push("");
  }
  const text = lines.join("\n");
  if (existing && vault.writeText) {
    await vault.writeText(existing.id, text);
    return;
  }
  await vault.createText(STATUS_TITLE, text);
}

function requireHost(): IncipitHost {
  if (lastHost) {
    return lastHost;
  }
  // The service runtime loads the module without calling build(host); it
  // reaches the notebook through the globals the host installs.
  const globals = globalThis as unknown as {
    storage?: IncipitHost["storage"];
    data?: IncipitHost["data"];
    settings?: Record<string, unknown>;
  };
  if (!globals.storage) {
    throw new Error("Weiyun Sync needs notebook storage access");
  }
  const settings = globals.settings ?? {};
  return {
    storage: globals.storage,
    data: globals.data ?? {
      get: () => undefined,
      set: () => undefined,
      delete: () => undefined,
      keys: () => [],
    },
    settings,
    option: (decl) => (decl.id in settings ? settings[decl.id] : decl.default),
    service: () => undefined,
  };
}