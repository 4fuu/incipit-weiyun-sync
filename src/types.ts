export type PackCompression = "none";

export interface WeiyunSyncSettings {
  mcpToken: string;
  mcpUrl: string;
  remoteFolder: string;
  /** Optional explicit Weiyun root, for tokens that need one. */
  remoteRootDirKey?: string;
  remoteRootPdirKey?: string;
  intervalMinutes: number;
  autoSync: boolean;
  background: boolean;
  keepBoth: boolean;
  statusSheet: boolean;
  syncDeletes: boolean;
  conflictStrategy: "ask" | "keep-both" | "local-wins" | "remote-wins" | "newer-wins";
  excludedPatterns: string[];
  maxFileSizeMb: number;
  chunkSizeMb: number;
  packTargetSizeMb: number;
  directUploadThresholdMb: number;
  retainCommitCount: number;
  retainDays: number;
  checkpointIntervalCommits: number;
  gcEnabled: boolean;
}

export interface SheetInfo {
  id: number;
  title: string;
  createdMs: number;
  updatedMs: number;
  words?: number;
}

export interface DocumentSnapshot {
  version: 1;
  /** Decimal string; a JavaScript number loses precision above 2^53. */
  root: string | number;
  seed: string | number;
  rows: unknown[];
}

export interface LocalSheet extends SheetInfo {
  /** Stable across renames; the notebook page's id and creation time. */
  key: string;
  /** The remote path this sheet syncs as. */
  path: string;
  uid: string;
  size: number;
  sha1: string;
  mtime: number;
  bytes: Uint8Array;
}

export interface PackedChunkRef {
  chunkId: string;
  packId: string;
  size: number;
}

export interface PackedStorageRef {
  type: "packed";
  chunks: PackedChunkRef[];
}

export interface DirectStorageRef {
  type: "direct";
  objectId: string;
  size: number;
}

export type FileStorageRef = PackedStorageRef | DirectStorageRef;

export interface CommitFileEntry {
  kind: "file";
  size: number;
  mtime: number;
  sha1: string;
  /** The sheet's title at upload, for first-sync adoption on another device. */
  title?: string;
  storage: FileStorageRef;
}

export interface CommitDeletedEntry {
  kind: "deleted";
  deletedAt: number;
  previousSha1?: string;
}

export type CommitEntry = CommitFileEntry | CommitDeletedEntry;
export type ManifestTree = Record<string, CommitEntry>;

export interface SyncCommit {
  version: 1;
  id: string;
  parents: string[];
  deviceId: string;
  createdAt: number;
  changes: Record<string, CommitEntry>;
  checkpoint?: {
    reason: string;
    entries: ManifestTree;
  };
}

export interface SyncHead {
  version: 1;
  deviceId: string;
  commitId: string;
  updatedAt: number;
}

export interface RepoMeta {
  version: 1;
  repoId: string;
  createdAt: number;
  updatedAt: number;
  format: "incipit-weiyun-sync-v1";
}

export interface SyncState {
  version: 1;
  lastSyncAt: number;
  deviceId: string;
  currentCommitId: string;
  knownHeads: Record<string, string>;
  pendingConflicts: Record<string, PendingConflict>;
  conflictResolutions: Record<string, ConflictResolution>;
  commitsSinceCheckpoint: number;
}

export interface CachedFileEntry {
  path: string;
  uid: string;
  sheetId: number;
  title: string;
  size: number;
  mtime: number;
  sha1: string;
  entry: CommitFileEntry;
  lastSeenCommit: string;
  lastScannedAt: number;
}

export interface GcPlan {
  version: 1;
  createdAt: number;
  heads?: Record<string, string>;
  commits: string[];
  packs: string[];
  directObjects: string[];
  checkpoints: string[];
}

export interface LocalCache {
  version: 1;
  repoId: string;
  deviceId: string;
  currentCommitId: string;
  fileIndex: Record<string, CachedFileEntry>;
  knownHeads: Record<string, string>;
  lastFullScanAt: number;
  lastGcAt: number;
  gcPlan?: GcPlan;
  remoteDirectoryCache?: RemoteDirectoryCache;
  /** sheet key -> stable sync uid */
  uids: Record<string, string>;
  /** sheet key -> remote path */
  paths: Record<string, string>;
}

export interface ConflictVersionSummary {
  side: "base" | "local" | "remote";
  kind: "file" | "deleted" | "missing";
  deviceId?: string;
  commitId?: string;
  size?: number;
  mtime?: number;
  sha1?: string;
  storage?: "packed" | "direct";
  deletedAt?: number;
  entry?: CommitEntry;
}

export interface PendingConflict {
  path: string;
  reason: string;
  createdAt: number;
  updatedAt: number;
  base?: ConflictVersionSummary;
  local?: ConflictVersionSummary;
  remote?: ConflictVersionSummary;
  remoteAlternatives?: ConflictVersionSummary[];
}

export interface ConflictResolution {
  path: string;
  action: "keep-local" | "keep-remote" | "keep-both" | "delete" | "ignore";
  resolvedAt: number;
}

export interface PluginData {
  settings?: Partial<WeiyunSyncSettings>;
  syncState?: SyncState;
  cache?: LocalCache;
}

export interface RemoteDirectory {
  path: string;
  dirKey: string;
  pdirKey: string;
  name: string;
  parentPath: string;
}

export interface RemoteDirectoryCache {
  version: 1;
  settingsSignature: string;
  root: RemoteDirectory;
  rootListPdirKey: string;
  directories: Record<string, RemoteDirectory>;
  updatedAt: number;
}

export interface RemoteFile {
  path: string;
  fileId: string;
  filename: string;
  pdirKey: string;
  size: number;
  mtime: number;
  ctime: number;
}

export interface RemoteTree {
  root: RemoteDirectory;
  directories: Map<string, RemoteDirectory>;
  files: Map<string, RemoteFile>;
}

export interface SyncReport {
  startedAt: number;
  endedAt: number;
  uploaded: string[];
  downloaded: string[];
  deletedLocal: string[];
  deletedRemote: string[];
  conflicts: string[];
  skipped: string[];
  errors: string[];
  unchanged: number;
}

export const DEFAULT_SETTINGS: WeiyunSyncSettings = {
  mcpToken: "",
  mcpUrl: "https://www.weiyun.com/api/v3/mcpserver",
  remoteFolder: "Incipit",
  intervalMinutes: 15,
  autoSync: true,
  background: true,
  keepBoth: true,
  statusSheet: false,
  syncDeletes: true,
  conflictStrategy: "keep-both",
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

export function freshSyncState(): SyncState {
  return {
    version: 1,
    lastSyncAt: 0,
    deviceId: "",
    currentCommitId: "",
    knownHeads: {},
    pendingConflicts: {},
    conflictResolutions: {},
    commitsSinceCheckpoint: 0,
  };
}

export function freshCache(deviceId: string, repoId = ""): LocalCache {
  return {
    version: 1,
    repoId,
    deviceId,
    currentCommitId: "",
    fileIndex: {},
    knownHeads: {},
    lastFullScanAt: 0,
    lastGcAt: 0,
    uids: {},
    paths: {},
  };
}

export function makeReport(): SyncReport {
  return {
    startedAt: Date.now(),
    endedAt: 0,
    uploaded: [],
    downloaded: [],
    deletedLocal: [],
    deletedRemote: [],
    conflicts: [],
    skipped: [],
    errors: [],
    unchanged: 0,
  };
}