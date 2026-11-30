import { binaryHash, type BinaryValue } from "./binary-codec";
import { conflictPath } from "./path-utils";
import { decodePack, encodePack, packChunk } from "./pack-codec";
import { RemoteStore } from "./remote-store";
import { calculateSha1 } from "./upload-hash";
import { Vault, parseSheetBytes, sheetBytes } from "./vault";
import type { LocalSheet } from "./types";
import { WeiyunClient } from "./weiyun-client";
import type {
  CachedFileEntry,
  CommitDeletedEntry,
  CommitEntry,
  CommitFileEntry,
  ConflictVersionSummary,
  DirectStorageRef,
  FileStorageRef,
  GcPlan,
  LocalCache,
  ManifestTree,
  PackedChunkRef,
  PendingConflict,
  RepoMeta,
  SyncCommit,
  SyncHead,
  SyncReport,
  SyncState,
  WeiyunSyncSettings,
} from "./types";

interface LocalFileEntry {
  path: string;
  sheet: LocalSheet;
  size: number;
  mtime: number;
  sha1: string;
  fromCache: boolean;
  bytes: Uint8Array;
}

interface LocalDraftEntry {
  kind: "local";
  local: LocalFileEntry;
}

type DesiredEntry = CommitEntry | LocalDraftEntry | undefined;

interface RemoteVariant {
  commit: SyncCommit;
  entry: CommitEntry;
}

interface RemoteMergeResult {
  entries: ManifestTree;
  conflicts: Map<string, RemoteVariant[]>;
  parentIds: string[];
  sources: Map<string, SyncCommit>;
}

interface LoadedContext {
  meta: RepoMeta;
  heads: Map<string, SyncHead>;
  commits: Map<string, SyncCommit>;
  headTrees: Map<string, ManifestTree>;
  baseCommit: SyncCommit | null;
  baseTree: ManifestTree;
}

const GC_PLAN_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DIRECT_EXTENSIONS = new Set([
  ".jpg", ".jpeg", ".png", ".gif", ".webp", ".avif", ".heic", ".tif", ".tiff",
  ".mp4", ".mov", ".mkv", ".avi", ".wmv", ".webm",
  ".mp3", ".flac", ".wav", ".aac", ".ogg",
  ".zip", ".7z", ".rar", ".tar", ".gz", ".xz",
  ".pdf", ".psd", ".ai", ".sketch",
  ".docx", ".xlsx", ".pptx", ".epub", ".woff", ".woff2",
  ".sqlite", ".db", ".bin", ".iso",
]);

export class SyncEngine {
  private packCache = new Map<string, Promise<Map<string, Uint8Array>>>();
  private commitCache = new Map<string, SyncCommit | null>();
  private treeCache = new Map<string, ManifestTree>();
  private unresolvedConflictPaths = new Set<string>();
  private resolvedConflictPaths = new Set<string>();

  constructor(
    private readonly vault: Vault,
    private settings: WeiyunSyncSettings,
    private state: SyncState,
    private readonly cache: LocalCache,
  ) {}

  update(settings: WeiyunSyncSettings, state: SyncState): void {
    this.settings = settings;
    this.state = state;
  }

  async run(): Promise<SyncReport> {
    const report = makeReport();
    this.unresolvedConflictPaths.clear();
    this.resolvedConflictPaths.clear();

    const client = new WeiyunClient(this.settings);
    const cache = this.cache;
    const store = await RemoteStore.open(client, this.settings, cache.remoteDirectoryCache);
    const meta = await store.ensureRepoMeta();
    if (!cache.repoId) {
      cache.repoId = meta.repoId;
    }

    const context = await this.loadContext(store, meta, cache);
    const remoteMerge = await this.mergeRemoteHeads(context, report);
    const localFiles = await this.getLocalSnapshot(cache, context.baseTree, remoteMerge.entries, report);
    const desired = new Map<string, DesiredEntry>();

    const allPaths = new Set<string>([
      ...Object.keys(context.baseTree),
      ...Object.keys(remoteMerge.entries),
      ...Object.keys(cache.fileIndex),
      ...localFiles.keys(),
    ]);

    for (const path of [...allPaths].sort((a, b) => a.localeCompare(b))) {
      try {
        await this.reconcilePath(
          path,
          context.baseTree[path],
          remoteMerge.entries[path],
          remoteMerge.sources.get(path),
          remoteMerge.conflicts.get(path) ?? [],
          localFiles.get(path),
          desired,
          store,
          report,
        );
      } catch (error) {
        report.errors.push(`${path}: ${this.cleanError(error)}`);
      }
    }

    if (this.unresolvedConflictPaths.size > 0 || report.errors.length > 0) {
      this.state.lastSyncAt = Date.now();
      cache.remoteDirectoryCache = store.exportDirectoryCache();
      report.endedAt = Date.now();
      return report;
    }

    if (this.settings.conflictStrategy === "keep-both") {
      await this.materializeRemoteHeadConflicts(remoteMerge.conflicts, desired, store, report);
    }

    const finalTree = desiredToTree(desired);
    const knownChunkIndex = buildChunkIndex(context.baseTree, remoteMerge.entries, finalTree);
    await this.materializeLocalDrafts(desired, finalTree, knownChunkIndex, store, cache, report);

    const changes = diffTrees(context.baseTree, finalTree);
    const fastForwardCommitId = Object.keys(changes).length > 0 && !hasLocalDrafts(desired)
      ? findMatchingHeadTree(finalTree, context.headTrees)
      : "";
    const commitId = fastForwardCommitId
      ? await this.publishFastForwardHead(fastForwardCommitId, context, store)
      : await this.publishCommit(changes, finalTree, remoteMerge.parentIds, context, store);
    this.state.currentCommitId = commitId;
    this.state.knownHeads = Object.fromEntries([...context.heads.entries()].map(([deviceId, head]) => [deviceId, head.commitId]));
    this.state.knownHeads[this.state.deviceId] = commitId;
    this.state.lastSyncAt = Date.now();

    cache.currentCommitId = commitId;
    cache.knownHeads = { ...this.state.knownHeads };
    updateCacheFromTree(this.vault, cache, finalTree, commitId);
    for (const path of this.resolvedConflictPaths) {
      delete this.state.pendingConflicts[path];
      delete this.state.conflictResolutions[path];
    }

    if (this.settings.gcEnabled && Object.keys(this.state.pendingConflicts).length === 0) {
      await this.runGc(store, context, finalTree, cache, report);
    }

    cache.remoteDirectoryCache = store.exportDirectoryCache();
    report.endedAt = Date.now();
    return report;
  }

  async testConnection(): Promise<void> {
    await new WeiyunClient(this.settings).testConnection();
  }

  private async loadContext(store: RemoteStore, meta: RepoMeta, cache: LocalCache): Promise<LoadedContext> {
    const heads = await store.readHeads();
    const commits = new Map<string, SyncCommit>();
    const headTrees = new Map<string, ManifestTree>();
    const cachedBaseTree = cache.currentCommitId && cache.currentCommitId === this.state.currentCommitId
      ? treeFromCache(cache)
      : null;
    const knownHeads = { ...this.state.knownHeads, ...cache.knownHeads };

    for (const head of heads.values()) {
      if (cachedBaseTree && (head.commitId === this.state.currentCommitId || knownHeads[head.deviceId] === head.commitId)) {
        const commit = syntheticCommit(head.commitId, head.deviceId, head.updatedAt, cachedBaseTree);
        commits.set(commit.id, commit);
        headTrees.set(commit.id, cloneTree(cachedBaseTree));
        continue;
      }
      const commit = await this.readCommit(head.commitId, store);
      if (commit) {
        commits.set(commit.id, commit);
        headTrees.set(commit.id, await this.loadTree(commit.id, store));
      }
    }

    let baseCommit: SyncCommit | null = null;
    let baseTree: ManifestTree = {};
    if (this.state.currentCommitId) {
      if (cachedBaseTree) {
        baseCommit = syntheticCommit(this.state.currentCommitId, this.state.deviceId, this.state.lastSyncAt, cachedBaseTree);
        commits.set(baseCommit.id, baseCommit);
        baseTree = cloneTree(cachedBaseTree);
      } else {
        baseCommit = await this.readCommit(this.state.currentCommitId, store);
        if (baseCommit) {
          commits.set(baseCommit.id, baseCommit);
          baseTree = await this.loadTree(baseCommit.id, store);
        }
      }
    }

    return { meta, heads, commits, headTrees, baseCommit, baseTree };
  }

  private async readCommit(commitId: string, store: RemoteStore): Promise<SyncCommit | null> {
    if (!commitId) {
      return null;
    }
    if (!this.commitCache.has(commitId)) {
      this.commitCache.set(commitId, await store.readCommit(commitId));
    }
    return this.commitCache.get(commitId) ?? null;
  }

  private async loadTree(commitId: string, store: RemoteStore): Promise<ManifestTree> {
    const cached = this.treeCache.get(commitId);
    if (cached) {
      return cloneTree(cached);
    }

    const commit = await this.readCommit(commitId, store);
    if (!commit) {
      return {};
    }
    let tree: ManifestTree;
    if (commit.checkpoint) {
      tree = cloneTree(commit.checkpoint.entries);
    } else if (commit.parents.length === 0) {
      tree = {};
    } else {
      tree = await this.loadTree(commit.parents[0], store);
      for (const parentId of commit.parents.slice(1)) {
        tree = mergeTreesByTimestamp(tree, await this.loadTree(parentId, store));
      }
      applyChanges(tree, commit.changes);
    }
    this.treeCache.set(commitId, cloneTree(tree));
    return tree;
  }

  private async mergeRemoteHeads(context: LoadedContext, report: SyncReport): Promise<RemoteMergeResult> {
    const entries: ManifestTree = {};
    const conflicts = new Map<string, RemoteVariant[]>();
    const parentIds = [...new Set([...context.heads.values()].map((head) => head.commitId).filter(Boolean))].sort();
    const sources = new Map<string, SyncCommit>();

    const paths = new Set<string>(Object.keys(context.baseTree));
    for (const tree of context.headTrees.values()) {
      Object.keys(tree).forEach((path) => paths.add(path));
    }

    for (const path of paths) {
      const variants: RemoteVariant[] = [];
      for (const [commitId, tree] of context.headTrees) {
        const commit = context.commits.get(commitId);
        if (!commit) {
          continue;
        }
        const entry = tree[path];
        if (entry) {
          variants.push({ commit, entry });
        } else if (context.baseTree[path]) {
          variants.push({ commit, entry: {
            kind: "deleted",
            deletedAt: commit.createdAt,
            previousSha1: context.baseTree[path]?.kind === "file" ? context.baseTree[path].sha1 : undefined,
          } });
        }
      }

      const deduped = dedupeVariants(variants);
      if (deduped.length === 0) {
        continue;
      }
      if (deduped.length === 1) {
        entries[path] = cloneEntry(deduped[0].entry);
        sources.set(path, deduped[0].commit);
        continue;
      }

      const changed = deduped.filter((variant) => !sameWorkspaceState(variant.entry, context.baseTree[path]));
      if (changed.length <= 1) {
        const winner = changed[0] ?? deduped[0];
        entries[path] = cloneEntry(winner.entry);
        sources.set(path, winner.commit);
        continue;
      }

      changed.sort((a, b) => entryTimestamp(b.entry, b.commit.createdAt) - entryTimestamp(a.entry, a.commit.createdAt));
      entries[path] = cloneEntry(changed[0].entry);
      sources.set(path, changed[0].commit);
      conflicts.set(path, changed.slice(1));
      reportPush(report.conflicts, path);
    }

    return { entries, conflicts, parentIds, sources };
  }

  private async reconcilePath(
    path: string,
    base: CommitEntry | undefined,
    remote: CommitEntry | undefined,
    remoteSource: SyncCommit | undefined,
    remoteAlternatives: RemoteVariant[],
    local: LocalFileEntry | undefined,
    desired: Map<string, DesiredEntry>,
    store: RemoteStore,
    report: SyncReport,
  ): Promise<void> {
    const localDesired = this.localDesired(base, local);
    const remoteDesired = this.remoteDesired(base, remote);
    const localChanged = !sameWorkspaceState(localDesired, base);
    const remoteChanged = !sameWorkspaceState(remoteDesired, base);

    let winner: DesiredEntry;
    if (remoteAlternatives.length > 0 && (this.settings.conflictStrategy === "ask" || this.state.conflictResolutions[path])) {
      winner = await this.resolveConflict("multiple remote heads changed this path", path, base, localDesired, remoteDesired, remoteSource, remoteAlternatives, local, desired, store, report);
    } else if (localChanged && remoteChanged && !sameWorkspaceState(localDesired, remoteDesired)) {
      winner = await this.resolveConflict("local and remote both changed", path, base, localDesired, remoteDesired, remoteSource, remoteAlternatives, local, desired, store, report);
    } else if (localChanged) {
      winner = localDesired;
    } else if (remoteChanged) {
      winner = remoteDesired;
    } else {
      winner = remoteDesired ?? localDesired ?? base;
      report.unchanged += isFileLike(winner) ? 1 : 0;
    }

    await this.applyDesiredToLocal(path, winner, local, store, report);
    if (winner) {
      desired.set(path, winner);
    }
  }

  private localDesired(base: CommitEntry | undefined, local: LocalFileEntry | undefined): DesiredEntry {
    if (local) {
      if (base?.kind === "file" && base.sha1 === local.sha1) {
        return base;
      }
      return { kind: "local", local };
    }

    if (base?.kind === "file" && this.settings.syncDeletes) {
      return tombstone(base);
    }

    return base?.kind === "file" ? base : undefined;
  }

  private remoteDesired(base: CommitEntry | undefined, remote: CommitEntry | undefined): CommitEntry | undefined {
    if (!this.settings.syncDeletes && base?.kind === "file" && (!remote || remote.kind === "deleted")) {
      return base;
    }
    if (remote) {
      return remote;
    }
    if (base?.kind === "file") {
      return this.settings.syncDeletes ? tombstone(base) : base;
    }
    return undefined;
  }

  private async resolveConflict(
    reason: string,
    path: string,
    base: CommitEntry | undefined,
    localDesired: DesiredEntry,
    remoteDesired: DesiredEntry,
    remoteSource: SyncCommit | undefined,
    remoteAlternatives: RemoteVariant[],
    local: LocalFileEntry | undefined,
    desired: Map<string, DesiredEntry>,
    store: RemoteStore,
    report: SyncReport,
  ): Promise<DesiredEntry> {
    const resolution = this.state.conflictResolutions[path];
    if (resolution) {
      this.resolvedConflictPaths.add(path);
      if (resolution.action === "keep-local") {
        return localDesired;
      }
      if (resolution.action === "keep-remote") {
        return remoteDesired;
      }
      if (resolution.action === "delete") {
        return deletedEntryFor(base, localDesired, remoteDesired);
      }
      if (resolution.action === "ignore") {
        return base ?? localDesired ?? remoteDesired;
      }
      const remoteFiles = [remoteDesired, ...remoteAlternatives.map((variant) => variant.entry)].filter(isFileEntry);
      for (const [index, remoteFile] of remoteFiles.entries()) {
        await this.restoreConflictCopy(path, index === 0 ? "remote" : `remote-${index + 1}`, remoteFile, store, report);
      }
      return localDesired ?? remoteDesired;
    }

    if (this.settings.conflictStrategy === "ask") {
      this.recordPendingConflict(reason, path, base, localDesired, remoteDesired, remoteSource, remoteAlternatives);
      reportPush(report.conflicts, path);
      this.unresolvedConflictPaths.add(path);
      return localDesired;
    }

    this.resolvedConflictPaths.add(path);
    if (this.settings.conflictStrategy === "local-wins") {
      return localDesired;
    }
    if (this.settings.conflictStrategy === "remote-wins") {
      return remoteDesired;
    }
    if (this.settings.conflictStrategy === "newer-wins") {
      return desiredTimestamp(localDesired) >= desiredTimestamp(remoteDesired) ? localDesired : remoteDesired;
    }

    if (isFileEntry(remoteDesired)) {
      await this.restoreConflictCopy(path, "remote", remoteDesired, store, report);
    }
    if (!local && isFileEntry(localDesired)) {
      await this.restoreFile(path, localDesired, undefined, store, report);
      return localDesired;
    }
    return localDesired;
  }

  private recordPendingConflict(
    reason: string,
    path: string,
    base: CommitEntry | undefined,
    localDesired: DesiredEntry,
    remoteDesired: DesiredEntry,
    remoteSource: SyncCommit | undefined,
    remoteAlternatives: RemoteVariant[],
  ): void {
    const now = Date.now();
    const existing = this.state.pendingConflicts[path];
    const conflict: PendingConflict = {
      path,
      reason,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      base: summarizeCommitEntry("base", base),
      local: summarizeDesiredEntry("local", localDesired),
      remote: summarizeDesiredEntry("remote", remoteDesired, remoteSource),
      remoteAlternatives: remoteAlternatives.map((variant) => summarizeDesiredEntry("remote", variant.entry, variant.commit)),
    };
    this.state.pendingConflicts[path] = conflict;
  }

  private async materializeRemoteHeadConflicts(
    conflicts: Map<string, RemoteVariant[]>,
    desired: Map<string, DesiredEntry>,
    store: RemoteStore,
    report: SyncReport,
  ): Promise<void> {
    for (const [path, variants] of conflicts) {
      for (const variant of variants) {
        if (!isFileEntry(variant.entry)) {
          continue;
        }
        await this.restoreConflictCopy(path, `remote-${variant.commit.deviceId}`, variant.entry, store, report);
      }
    }
  }

  private async applyDesiredToLocal(
    path: string,
    desired: DesiredEntry,
    local: LocalFileEntry | undefined,
    store: RemoteStore,
    report: SyncReport,
  ): Promise<void> {
    if (!desired || desired.kind === "deleted") {
      if (local && this.settings.syncDeletes) {
        if (!await this.localStillMatches(path, local)) {
          this.recordPendingConflict("local changed while sync was running", path, undefined, { kind: "local", local }, desired, undefined, []);
          reportPush(report.conflicts, path);
          this.unresolvedConflictPaths.add(path);
          return;
        }
        await this.deleteLocal(local.sheet, report);
      }
      return;
    }

    if (desired.kind === "local") {
      reportPush(report.uploaded, path);
      return;
    }

    if (!local || local.sha1 !== desired.sha1) {
      if (!await this.localStillMatches(path, local)) {
        this.recordPendingConflict("local changed while sync was running", path, undefined, local ? { kind: "local", local } : undefined, desired, undefined, []);
        reportPush(report.conflicts, path);
        this.unresolvedConflictPaths.add(path);
        return;
      }
      await this.restoreFile(path, desired, local, store, report);
    }
  }

  private async materializeLocalDrafts(
    desired: Map<string, DesiredEntry>,
    finalTree: ManifestTree,
    chunkIndex: Map<string, PackedChunkRef>,
    store: RemoteStore,
    cache: LocalCache,
    report: SyncReport,
  ): Promise<void> {
    const pendingChunks: { chunkId: string; data: Uint8Array; sourcePath: string }[] = [];

    for (const [path, entry] of desired) {
      if (!entry || entry.kind !== "local") {
        continue;
      }
      const bytes = entry.local.bytes;
      const sha1 = calculateSha1(bytes);
      if (sha1 !== entry.local.sha1) {
        throw new Error(`${path} changed while sync was preparing upload; it will be retried`);
      }

      let storage: FileStorageRef;
      if (this.shouldUseDirect(path, bytes.byteLength)) {
        const direct: DirectStorageRef = { type: "direct", objectId: sha1, size: bytes.byteLength };
        await store.writeDirectObject(direct.objectId, bytes);
        storage = direct;
      } else {
        const chunkRefs: PackedChunkRef[] = [];
        for (const chunk of splitBytes(bytes, this.chunkSizeBytes())) {
          const chunkId = calculateSha1(chunk);
          const existing = chunkIndex.get(chunkId);
          if (existing) {
            chunkRefs.push(existing);
          } else {
            pendingChunks.push({ chunkId, data: chunk, sourcePath: path });
            chunkRefs.push({ chunkId, packId: "", size: chunk.byteLength });
          }
        }
        storage = { type: "packed", chunks: chunkRefs };
      }

      finalTree[path] = {
        kind: "file",
        size: entry.local.size,
        mtime: entry.local.mtime,
        sha1: entry.local.sha1,
        title: entry.local.sheet.title,
        storage,
      };
    }

    await this.uploadPendingChunks(pendingChunks, chunkIndex, store, cache);

    for (const entry of Object.values(finalTree)) {
      if (entry.kind !== "file" || entry.storage.type !== "packed") {
        continue;
      }
      entry.storage.chunks = entry.storage.chunks.map((chunk) => {
        if (chunk.packId) {
          return chunk;
        }
        const uploaded = chunkIndex.get(chunk.chunkId);
        if (!uploaded) {
          throw new Error(`Missing uploaded chunk ${chunk.chunkId}`);
        }
        return uploaded;
      });
    }
  }

  private async uploadPendingChunks(
    pendingChunks: { chunkId: string; data: Uint8Array; sourcePath: string }[],
    chunkIndex: Map<string, PackedChunkRef>,
    store: RemoteStore,
    cache: LocalCache,
  ): Promise<void> {
    let current: { chunkId: string; data: Uint8Array; sourcePath: string }[] = [];
    let currentSize = 0;

    const flush = async () => {
      if (current.length === 0) {
        return;
      }
      const encoded = await encodePack(current.map((chunk) => packChunk(chunk.chunkId, chunk.data)), "none");
      await store.writePack(encoded.packId, encoded.bytes);
      for (const chunk of current) {
        chunkIndex.set(chunk.chunkId, {
          chunkId: chunk.chunkId,
          packId: encoded.packId,
          size: chunk.data.byteLength,
        });
      }
      current = [];
      currentSize = 0;
    };

    for (const chunk of pendingChunks) {
      const targetSize = Math.max(this.adaptivePackTargetBytes(chunk.sourcePath, cache), this.chunkSizeBytes());
      if (current.length > 0 && currentSize + chunk.data.byteLength > targetSize) {
        await flush();
      }
      current.push(chunk);
      currentSize += chunk.data.byteLength;
    }
    await flush();
  }

  private async publishCommit(
    changes: Record<string, CommitEntry>,
    finalTree: ManifestTree,
    parentIds: string[],
    context: LoadedContext,
    store: RemoteStore,
  ): Promise<string> {
    const uniqueParents = [...new Set([
      ...parentIds,
      ...(context.baseCommit ? [context.baseCommit.id] : []),
    ])].filter(Boolean).sort();

    if (Object.keys(changes).length === 0) {
      const unchangedCommitId = context.baseCommit?.id ?? (uniqueParents.length === 1 ? uniqueParents[0] : "");
      if (unchangedCommitId) {
        if (context.heads.get(this.state.deviceId)?.commitId !== unchangedCommitId) {
          await store.writeHead(this.state.deviceId, unchangedCommitId);
        }
        return unchangedCommitId;
      }
    }

    const shouldCheckpoint = uniqueParents.length !== 1
      || this.state.commitsSinceCheckpoint + 1 >= Math.max(1, this.settings.checkpointIntervalCommits)
      || Object.keys(changes).length > Math.max(50, Object.keys(finalTree).length * 0.2);
    const draft: Omit<SyncCommit, "id"> = {
      version: 1,
      parents: uniqueParents,
      deviceId: this.state.deviceId,
      createdAt: Date.now(),
      changes: sortEntries(changes),
      checkpoint: shouldCheckpoint ? { reason: "automatic", entries: sortEntries(finalTree) } : undefined,
    };
    const commitId = binaryHash("commit", { ...draft, id: "" } as unknown as BinaryValue);
    const commit: SyncCommit = { ...draft, id: commitId };
    await store.writeCommit(commit);
    await store.writeHead(this.state.deviceId, commitId);
    this.commitCache.set(commitId, commit);
    this.treeCache.set(commitId, cloneTree(finalTree));
    this.state.commitsSinceCheckpoint = shouldCheckpoint ? 0 : this.state.commitsSinceCheckpoint + 1;
    return commitId;
  }

  private async publishFastForwardHead(commitId: string, context: LoadedContext, store: RemoteStore): Promise<string> {
    if (context.heads.get(this.state.deviceId)?.commitId !== commitId) {
      await store.writeHead(this.state.deviceId, commitId);
    }
    this.state.commitsSinceCheckpoint = 0;
    return commitId;
  }

  private async restoreFile(
    path: string,
    entry: CommitFileEntry,
    scannedLocal: LocalFileEntry | undefined,
    store: RemoteStore,
    report: SyncReport,
  ): Promise<void> {
    if (!await this.localStillMatches(path, scannedLocal)) {
      this.recordPendingConflict("local changed before remote could be written", path, undefined, scannedLocal ? { kind: "local", local: scannedLocal } : undefined, entry, undefined, []);
      reportPush(report.conflicts, path);
      this.unresolvedConflictPaths.add(path);
      return;
    }

    const bytes = await this.readFileEntry(entry, store);
    await this.vault.writeBytes(path, bytes);
    reportPush(report.downloaded, path);
  }

  private async restoreConflictCopy(path: string, side: string, entry: CommitFileEntry, store: RemoteStore, report: SyncReport): Promise<void> {
    const bytes = await this.readFileEntry(entry, store);
    const envelope = parseSheetBytes(bytes);
    const title = conflictPath(envelope.title, side);
    await this.vault.createCopy(bytes, title);
    reportPush(report.conflicts, path);
    reportPush(report.downloaded, title);
  }

  private async readFileEntry(entry: CommitFileEntry, store: RemoteStore): Promise<Uint8Array> {
    if (entry.storage.type === "direct") {
      const bytes = await store.readDirectObject(entry.storage.objectId);
      if (bytes.byteLength !== entry.size || calculateSha1(bytes) !== entry.sha1) {
        throw new Error("Direct object hash mismatch");
      }
      return bytes;
    }

    const chunks: Uint8Array[] = [];
    let total = 0;
    for (const ref of entry.storage.chunks) {
      const pack = await this.readPack(ref.packId, store);
      const chunk = pack.get(ref.chunkId);
      if (!chunk) {
        throw new Error(`Pack ${ref.packId} does not contain chunk ${ref.chunkId}`);
      }
      chunks.push(chunk);
      total += chunk.byteLength;
    }

    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    if (bytes.byteLength !== entry.size || calculateSha1(bytes) !== entry.sha1) {
      throw new Error("Restored file hash mismatch");
    }
    return bytes;
  }

  private async readPack(packId: string, store: RemoteStore): Promise<Map<string, Uint8Array>> {
    let promise = this.packCache.get(packId);
    if (!promise) {
      promise = store.readPack(packId).then((bytes) => decodePack(bytes));
      this.packCache.set(packId, promise);
    }
    return promise;
  }

  private async getLocalSnapshot(
    cache: LocalCache,
    _baseTree: ManifestTree,
    _remoteTree: ManifestTree,
    _report: SyncReport,
  ): Promise<Map<string, LocalFileEntry>> {
    const files = new Map<string, LocalFileEntry>();
    const adopt = new Map<string, { sha1: string; title: string }>();
    for (const [path, entry] of Object.entries(_remoteTree)) {
      if (entry.kind === "file") {
        adopt.set(path, { sha1: entry.sha1, title: entry.title ?? "" });
      }
    }
    const scanned = await this.vault.scan(adopt);
    cache.lastFullScanAt = Date.now();
    for (const [path, sheet] of scanned) {
      files.set(path, {
        path,
        sheet,
        size: sheet.size,
        mtime: sheet.mtime,
        sha1: sheet.sha1,
        fromCache: false,
        bytes: sheet.bytes,
      });
    }
    return files;
  }

  private async localStillMatches(path: string, scanned: LocalFileEntry | undefined): Promise<boolean> {
    const sheet = this.vault.findPath(path);
    if (!scanned) {
      return !sheet;
    }
    if (!sheet) {
      return false;
    }
    try {
      const doc = await this.vault.readDoc(sheet.id);
      const bytes = sheetBytes(sheet.title, doc);
      return calculateSha1(bytes) === scanned.sha1;
    } catch {
      return false;
    }
  }

  private async deleteLocal(sheet: LocalSheet, report: SyncReport): Promise<void> {
    await this.vault.delete(sheet);
    reportPush(report.deletedLocal, sheet.path);
  }

  private async runGc(store: RemoteStore, context: LoadedContext, finalTree: ManifestTree, cache: LocalCache, report: SyncReport): Promise<void> {
    if (!cache.gcPlan && cache.lastGcAt && Date.now() - cache.lastGcAt < GC_PLAN_INTERVAL_MS) {
      return;
    }
    if (cache.gcPlan) {
      const previous = cache.gcPlan;
      if (!previous.heads || !sameHeadSnapshot(previous.heads, this.gcHeadSnapshot(context))) {
        cache.gcPlan = await this.computeGcPlan(store, context, finalTree);
        return;
      }
      const commits = previous.commits;
      const packs = previous.packs;
      const directObjects = previous.directObjects;
      const deleted = await store.deleteCommits(commits)
        + await store.deletePacks(packs)
        + await store.deleteDirectObjects(directObjects);
      for (let i = 0; i < deleted; i += 1) {
        report.deletedRemote.push("gc");
      }
      cache.gcPlan = undefined;
      cache.lastGcAt = Date.now();
      return;
    }
    cache.gcPlan = await this.computeGcPlan(store, context, finalTree);
  }

  private async computeGcPlan(store: RemoteStore, context: LoadedContext, finalTree: ManifestTree): Promise<GcPlan> {
    const commits = await store.listCommits();
    const byId = new Map(commits.map((commit) => [commit.id, commit]));
    for (const commit of context.commits.values()) {
      byId.set(commit.id, commit);
    }

    const retainCutoff = Date.now() - Math.max(1, this.settings.retainDays) * 24 * 60 * 60 * 1000;
    const recent = [...byId.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, Math.max(1, this.settings.retainCommitCount));
    const protectedIds = new Set<string>([
      this.state.currentCommitId,
      ...[...context.heads.values()].map((head) => head.commitId),
      ...recent.map((commit) => commit.id),
    ].filter(Boolean));
    for (const commit of byId.values()) {
      if (commit.createdAt >= retainCutoff) {
        protectedIds.add(commit.id);
      }
    }
    const reachable = collectRequiredCommits(byId, protectedIds);

    const referencedPacks = new Set<string>();
    const referencedDirect = new Set<string>();
    for (const entry of Object.values(finalTree)) {
      addObjectRefs(entry, referencedPacks, referencedDirect);
    }
    for (const id of reachable) {
      const commit = byId.get(id);
      if (!commit) {
        continue;
      }
      Object.values(commit.changes).forEach((entry) => addObjectRefs(entry, referencedPacks, referencedDirect));
      Object.values(commit.checkpoint?.entries ?? {}).forEach((entry) => addObjectRefs(entry, referencedPacks, referencedDirect));
    }

    const allPacks = await store.listPackIds();
    const allDirect = await store.listDirectObjectIds();
    return {
      version: 1,
      createdAt: Date.now(),
      heads: this.gcHeadSnapshot(context),
      commits: [...byId.keys()].filter((id) => !reachable.has(id)),
      packs: allPacks.filter((id) => !referencedPacks.has(id)),
      directObjects: allDirect.filter((id) => !referencedDirect.has(id)),
      checkpoints: [],
    };
  }

  private shouldUseDirect(path: string, size: number): boolean {
    const threshold = Math.max(1, this.settings.directUploadThresholdMb) * 1024 * 1024;
    if (size >= threshold) {
      return true;
    }
    const lower = path.toLowerCase();
    const dot = lower.lastIndexOf(".");
    return dot >= 0 && DIRECT_EXTENSIONS.has(lower.slice(dot));
  }

  private gcHeadSnapshot(context: LoadedContext): Record<string, string> {
    const heads = Object.fromEntries([...context.heads.entries()].map(([deviceId, head]) => [deviceId, head.commitId]));
    if (this.state.currentCommitId) {
      heads[this.state.deviceId] = this.state.currentCommitId;
    }
    return heads;
  }

  private adaptivePackTargetBytes(_path: string, _cache: LocalCache): number {
    return Math.max(1, this.settings.packTargetSizeMb) * 1024 * 1024;
  }

  private chunkSizeBytes(): number {
    return Math.max(1, this.settings.chunkSizeMb) * 1024 * 1024;
  }

  private cleanError(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return this.settings.mcpToken ? message.replaceAll(this.settings.mcpToken, "[hidden]") : message;
  }
}

function makeReport(): SyncReport {
  const now = Date.now();
  return {
    startedAt: now,
    endedAt: now,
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

function desiredToTree(desired: Map<string, DesiredEntry>): ManifestTree {
  const tree: ManifestTree = {};
  for (const [path, entry] of desired) {
    if (!entry || entry.kind === "deleted") {
      continue;
    }
    if (entry.kind === "local") {
      continue;
    }
    tree[path] = cloneFileEntry(entry);
  }
  return tree;
}

function hasLocalDrafts(desired: Map<string, DesiredEntry>): boolean {
  for (const entry of desired.values()) {
    if (entry?.kind === "local") {
      return true;
    }
  }
  return false;
}

function findMatchingHeadTree(finalTree: ManifestTree, headTrees: Map<string, ManifestTree>): string {
  for (const [commitId, tree] of headTrees) {
    if (sameManifestTree(finalTree, tree)) {
      return commitId;
    }
  }
  return "";
}

function sameManifestTree(a: ManifestTree, b: ManifestTree): boolean {
  const paths = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const path of paths) {
    if (!sameWorkspaceState(a[path], b[path])) {
      return false;
    }
  }
  return true;
}

function sameHeadSnapshot(a: Record<string, string>, b: Record<string, string>): boolean {
  const devices = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const deviceId of devices) {
    if ((a[deviceId] ?? "") !== (b[deviceId] ?? "")) {
      return false;
    }
  }
  return true;
}

function diffTrees(base: ManifestTree, finalTree: ManifestTree): Record<string, CommitEntry> {
  const changes: Record<string, CommitEntry> = {};
  const paths = new Set([...Object.keys(base), ...Object.keys(finalTree)]);
  for (const path of paths) {
    const before = base[path];
    const after = finalTree[path];
    if (sameWorkspaceState(before, after)) {
      continue;
    }
    changes[path] = after ? cloneEntry(after) : {
      kind: "deleted",
      deletedAt: Date.now(),
      previousSha1: before?.kind === "file" ? before.sha1 : undefined,
    };
  }
  return sortEntries(changes);
}

function applyChanges(tree: ManifestTree, changes: Record<string, CommitEntry>): void {
  for (const [path, entry] of Object.entries(changes)) {
    if (entry.kind === "deleted") {
      delete tree[path];
    } else {
      tree[path] = cloneFileEntry(entry);
    }
  }
}

function mergeTreesByTimestamp(a: ManifestTree, b: ManifestTree): ManifestTree {
  const result = cloneTree(a);
  for (const [path, entry] of Object.entries(b)) {
    const current = result[path];
    if (!current || entryTimestamp(entry, 0) >= entryTimestamp(current, 0)) {
      result[path] = cloneEntry(entry);
    }
  }
  return result;
}

function buildChunkIndex(...trees: ManifestTree[]): Map<string, PackedChunkRef> {
  const index = new Map<string, PackedChunkRef>();
  for (const tree of trees) {
    for (const entry of Object.values(tree)) {
      if (entry.kind !== "file" || entry.storage.type !== "packed") {
        continue;
      }
      for (const ref of entry.storage.chunks) {
        if (!index.has(ref.chunkId)) {
          index.set(ref.chunkId, ref);
        }
      }
    }
  }
  return index;
}

function updateCacheFromTree(vault: Vault, cache: LocalCache, tree: ManifestTree, commitId: string): void {
  const next: Record<string, CachedFileEntry> = {};
  for (const [path, entry] of Object.entries(tree)) {
    if (entry.kind !== "file") {
      continue;
    }
    const local = vault.findPath(path);
    next[path] = {
      path,
      uid: local?.uid ?? "",
      sheetId: local?.id ?? 0,
      title: local?.title ?? "",
      size: local?.size ?? entry.size,
      mtime: local?.mtime ?? entry.mtime,
      sha1: entry.sha1,
      entry: cloneFileEntry(entry),
      lastSeenCommit: commitId,
      lastScannedAt: Date.now(),
    };
  }
  cache.fileIndex = next;
}

function treeFromCache(cache: LocalCache): ManifestTree {
  const tree: ManifestTree = {};
  for (const [path, cached] of Object.entries(cache.fileIndex)) {
    tree[path] = cloneFileEntry(cached.entry);
  }
  return tree;
}

function syntheticCommit(commitId: string, deviceId: string, createdAt: number, tree: ManifestTree): SyncCommit {
  return {
    version: 1,
    id: commitId,
    parents: [],
    deviceId,
    createdAt,
    changes: {},
    checkpoint: {
      reason: "local-cache",
      entries: cloneTree(tree),
    },
  };
}

function dedupeVariants(variants: RemoteVariant[]): RemoteVariant[] {
  const seen = new Set<string>();
  const result: RemoteVariant[] = [];
  for (const variant of variants) {
    const key = workspaceStateKey(variant.entry);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(variant);
  }
  return result;
}

function sameWorkspaceState(a: DesiredEntry | CommitEntry, b: DesiredEntry | CommitEntry): boolean {
  return workspaceStateKey(a) === workspaceStateKey(b);
}

function workspaceStateKey(entry: DesiredEntry | CommitEntry): string {
  if (!entry || entry.kind === "deleted") {
    return "absent";
  }
  if (entry.kind === "local") {
    return `file:${entry.local.sha1}`;
  }
  return `file:${entry.sha1}`;
}

function entryTimestamp(entry: CommitEntry, fallback: number): number {
  return entry.kind === "file" ? entry.mtime : entry.deletedAt || fallback;
}

function desiredTimestamp(entry: DesiredEntry): number {
  if (!entry) {
    return 0;
  }
  if (entry.kind === "local") {
    return entry.local.mtime;
  }
  return entryTimestamp(entry, 0);
}

function tombstone(previous: CommitFileEntry): CommitDeletedEntry {
  return {
    kind: "deleted",
    deletedAt: Date.now(),
    previousSha1: previous.sha1,
  };
}

function deletedEntryFor(base: CommitEntry | undefined, localDesired: DesiredEntry, remoteDesired: DesiredEntry): CommitDeletedEntry {
  const previous = fileEntryFromDesired(localDesired) ?? fileEntryFromDesired(remoteDesired) ?? (base?.kind === "file" ? base : undefined);
  return {
    kind: "deleted",
    deletedAt: Date.now(),
    previousSha1: previous?.sha1,
  };
}

function isFileEntry(entry: DesiredEntry): entry is CommitFileEntry {
  return Boolean(entry && entry.kind === "file");
}

function fileEntryFromDesired(entry: DesiredEntry): CommitFileEntry | undefined {
  return entry && entry.kind === "file" ? entry : undefined;
}

function isFileLike(entry: DesiredEntry): boolean {
  return Boolean(entry && (entry.kind === "file" || entry.kind === "local"));
}

function cloneTree(tree: ManifestTree): ManifestTree {
  const clone: ManifestTree = {};
  for (const [path, entry] of Object.entries(tree)) {
    clone[path] = cloneEntry(entry);
  }
  return clone;
}

function cloneEntry(entry: CommitEntry): CommitEntry {
  return entry.kind === "file" ? cloneFileEntry(entry) : { ...entry };
}

function cloneFileEntry(entry: CommitFileEntry): CommitFileEntry {
  return {
    kind: "file",
    size: entry.size,
    mtime: entry.mtime,
    sha1: entry.sha1,
    title: entry.title,
    storage: cloneStorage(entry.storage),
  };
}

function cloneStorage(storage: FileStorageRef): FileStorageRef {
  return storage.type === "direct"
    ? { ...storage }
    : { type: "packed", chunks: storage.chunks.map((chunk) => ({ ...chunk })) };
}

function summarizeCommitEntry(side: ConflictVersionSummary["side"], entry: CommitEntry | undefined, source?: SyncCommit): ConflictVersionSummary {
  if (!entry) {
    return { side, kind: "missing", deviceId: source?.deviceId, commitId: source?.id };
  }
  if (entry.kind === "deleted") {
    return {
      side,
      kind: "deleted",
      deviceId: source?.deviceId,
      commitId: source?.id,
      deletedAt: entry.deletedAt,
      sha1: entry.previousSha1,
      entry: cloneEntry(entry),
    };
  }
  return {
    side,
    kind: "file",
    deviceId: source?.deviceId,
    commitId: source?.id,
    size: entry.size,
    mtime: entry.mtime,
    sha1: entry.sha1,
    storage: entry.storage.type,
    entry: cloneFileEntry(entry),
  };
}

function summarizeDesiredEntry(side: "local" | "remote", entry: DesiredEntry, source?: SyncCommit): ConflictVersionSummary {
  if (!entry) {
    return { side, kind: "missing", deviceId: source?.deviceId, commitId: source?.id };
  }
  if (entry.kind === "local") {
    return {
      side,
      kind: "file",
      size: entry.local.size,
      mtime: entry.local.mtime,
      sha1: entry.local.sha1,
    };
  }
  return summarizeCommitEntry(side, entry, source);
}

function sortEntries<T extends Record<string, CommitEntry>>(entries: T): T {
  const sorted: Record<string, CommitEntry> = {};
  for (const key of Object.keys(entries).sort()) {
    sorted[key] = entries[key];
  }
  return sorted as T;
}

function splitBytes(bytes: Uint8Array, chunkSize: number): Uint8Array[] {
  if (bytes.byteLength === 0) {
    return [new Uint8Array(0)];
  }
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    chunks.push(bytes.subarray(offset, Math.min(bytes.byteLength, offset + chunkSize)));
  }
  return chunks;
}

function addObjectRefs(entry: CommitEntry, packs: Set<string>, directObjects: Set<string>): void {
  if (entry.kind !== "file") {
    return;
  }
  if (entry.storage.type === "direct") {
    directObjects.add(entry.storage.objectId);
    return;
  }
  entry.storage.chunks.forEach((chunk) => packs.add(chunk.packId));
}

function collectRequiredCommits(commits: Map<string, SyncCommit>, rootIds: Iterable<string>): Set<string> {
  const reachable = new Set<string>();
  const visit = (id: string) => {
    if (!id || reachable.has(id)) {
      return;
    }
    reachable.add(id);
    const commit = commits.get(id);
    if (!commit || commit.checkpoint) {
      return;
    }
    commit.parents.forEach(visit);
  };
  for (const id of rootIds) {
    visit(id);
  }
  return reachable;
}

function exactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function reportPush(list: string[], value: string): void {
  if (!list.includes(value)) {
    list.push(value);
  }
}
