import { SyncEngine } from "./sync-engine";
import { freshCache, freshSyncState, type LocalCache, type SyncReport, type SyncState, type WeiyunSyncSettings } from "./types";
import { Vault, type IncipitHost } from "./vault";
import { WeiyunClient } from "./weiyun-client";
import { calculateSha1 } from "./upload-hash";
import { utf8Bytes } from "./json-utils";

const STATUS_TITLE = "Weiyun Sync Status";
const DATA_STATE = "syncState";
const DATA_CACHE = "cache";
const MAX_LOGGED_ITEMS = 10;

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
  const token = host.option({ id: "token", kind: "text", default: "", label: "token", description: "tokenDescription", secret: true });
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
  const status = host.option({ id: "status", kind: "bool", default: false, label: "status", description: "statusDescription" });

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
  const startedAt = Date.now();
  try {
    await new WeiyunClient(settings).testConnection();
    log(host, `Connection test passed in ${elapsedSeconds(startedAt)}s`);
    notify(host, "Connection OK");
  } catch (error) {
    const message = errorMessage(error);
    log(host, `Connection test failed: ${message}`);
    notify(host, `Connection failed: ${clip(message, 14)}`);
    throw error;
  }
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
    await sync().catch(() => undefined);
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
  const data = loadData(host);
  const state = data.state ?? freshSyncState();
  if (!req?.manual && state.lastSyncAt > 0 && Date.now() - state.lastSyncAt < settings.intervalMinutes * 60_000) {
    return skippedReport();
  }

  const startedAt = Date.now();
  const mode = req?.manual ? "manual" : "scheduled";
  let reportLogged = false;
  log(host, `Sync started (${mode})`);
  try {
    if (!settings.mcpToken.trim()) {
      throw new Error("Weiyun MCP token is not configured");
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
    logReport(host, report, startedAt, mode);
    reportLogged = true;
    if (report.errors.length > 0) {
      throw new Error(report.errors.length === 1 ? report.errors[0] : `${report.errors.length} items failed`);
    }
    notifyReport(host, report);
    return report;
  } catch (error) {
    const message = errorMessage(error);
    if (!reportLogged) {
      log(host, `Sync failed after ${elapsedSeconds(startedAt)}s: ${message}`);
    }
    notify(host, failureNotice(message));
    throw error;
  }
}

function logReport(host: IncipitHost, report: SyncReport, startedAt: number, mode: string): void {
  log(
    host,
    `Sync ${mode} finished in ${elapsedSeconds(startedAt)}s: ${report.uploaded.length} up, ${report.downloaded.length} down, ` +
      `${report.deletedLocal.length} deleted locally, ${report.deletedRemote.length} deleted remotely, ` +
      `${report.unchanged} unchanged, ${report.conflicts.length} conflicts, ${report.errors.length} errors`,
  );
  logItems(host, "Conflict", report.conflicts);
  logItems(host, "Error", report.errors);
}

function logItems(host: IncipitHost, label: string, items: string[]): void {
  for (const item of items.slice(0, MAX_LOGGED_ITEMS)) {
    log(host, `${label}: ${item}`);
  }
  if (items.length > MAX_LOGGED_ITEMS) {
    log(host, `${label}: ${items.length - MAX_LOGGED_ITEMS} more not shown`);
  }
}

function notifyReport(host: IncipitHost, report: SyncReport): void {
  if (report.conflicts.length > 0) {
    const noun = report.conflicts.length === 1 ? "conflict" : "conflicts";
    notify(host, `Synced with ${report.conflicts.length} ${noun}`);
    return;
  }
  const changed =
    report.uploaded.length + report.downloaded.length + report.deletedLocal.length + report.deletedRemote.length;
  if (changed === 0) {
    notify(host, "Up to date");
    return;
  }
  const parts: string[] = [];
  if (report.uploaded.length > 0) {
    parts.push(`↑${report.uploaded.length}`);
  }
  if (report.downloaded.length > 0) {
    parts.push(`↓${report.downloaded.length}`);
  }
  const deleted = report.deletedLocal.length + report.deletedRemote.length;
  if (deleted > 0) {
    parts.push(`−${deleted}`);
  }
  notify(host, `Synced ${parts.join(" ")}`);
}

function failureNotice(message: string): string {
  if (/token/i.test(message)) {
    return "MCP token not configured";
  }
  if (/storage/i.test(message)) {
    return "Notebook storage unavailable";
  }
  if (/network|fetch|timed? out|econn|enotfound|socket/i.test(message)) {
    return "Network error";
  }
  return `Sync failed: ${clip(message, 18)}`;
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, " ").trim() || "Unknown error";
}

function clip(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

function elapsedSeconds(startedAt: number): string {
  return ((Date.now() - startedAt) / 1000).toFixed(1);
}

function log(host: IncipitHost, message: string): void {
  host.log?.(message);
}

function notify(host: IncipitHost, message: string): void {
  host.notify?.(message);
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
    statusSheet: raw.status === true,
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
    host?: {
      notify?: (message: string) => void;
      log?: (message: string) => void;
    };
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
    notify: (message) => globals.host?.notify?.(message),
    log: (message) => globals.host?.log?.(message),
  };
}