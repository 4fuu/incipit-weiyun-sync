import { basename, dirname, normalizeVaultPath } from "./path-utils";
import { binaryHash, decodeEnvelope, encodeEnvelope, type BinaryValue } from "./binary-codec";
import type { RemoteDirectory, RemoteDirectoryCache, RemoteFile, RepoMeta, SyncCommit, SyncHead, WeiyunSyncSettings } from "./types";
import { WeiyunClient, type UploadedFile, type WeiyunDirItem, type WeiyunDirectoryListing } from "./weiyun-client";

const REPO_FILE = "repo.bin";
const HEADS_DIR = "heads";
const COMMITS_DIR = "commits";
const PACKS_DIR = "packs";
const OBJECTS_DIR = "objects";
const DIRECT_DIR = "objects/direct";
const GC_DIR = "gc";

export class RemoteStore {
  private root!: RemoteDirectory;
  private rootListPdirKey = "";
  private repoMeta?: RepoMeta;
  private directories = new Map<string, RemoteDirectory>();
  private listings = new Map<string, WeiyunDirectoryListing>();
  private filesByDirectory = new Map<string, Map<string, RemoteFile>>();

  private constructor(
    private readonly client: WeiyunClient,
    private readonly settings: WeiyunSyncSettings,
  ) {}

  static async open(client: WeiyunClient, settings: WeiyunSyncSettings, directoryCache?: RemoteDirectoryCache): Promise<RemoteStore> {
    const store = new RemoteStore(client, settings);
    if (!await store.openCachedRoot(directoryCache)) {
      await store.openRoot();
    }
    await store.ensureRepoMeta();
    return store;
  }

  exportDirectoryCache(): RemoteDirectoryCache {
    return {
      version: 1,
      settingsSignature: remoteDirectoryCacheSignature(this.settings),
      root: { ...this.root },
      rootListPdirKey: this.rootListPdirKey,
      directories: Object.fromEntries([...this.directories.entries()].map(([path, directory]) => [path, { ...directory }])),
      updatedAt: Date.now(),
    };
  }

  async readRepoMeta(): Promise<RepoMeta | null> {
    if (this.repoMeta) {
      return this.repoMeta;
    }
    const bytes = await this.readBytes(REPO_FILE);
    if (!bytes) {
      return null;
    }
    const meta = decodeEnvelope<RepoMeta>("repo", bytes);
    if (meta.version === 1) {
      this.repoMeta = meta;
    }
    return meta;
  }

  async ensureRepoMeta(): Promise<RepoMeta> {
    if (this.repoMeta?.version === 1) {
      return this.repoMeta;
    }
    const marker = await this.getFile(REPO_FILE);
    if (marker) {
      this.repoMeta = this.buildRepoMeta(marker.ctime || marker.mtime || Date.now());
      return this.repoMeta;
    }
    const meta = this.buildRepoMeta(Date.now());
    await this.writeBytes(REPO_FILE, encodeEnvelope("repo", meta as unknown as BinaryValue));
    this.repoMeta = meta;
    return meta;
  }

  async readHeads(): Promise<Map<string, SyncHead>> {
    const heads = new Map<string, SyncHead>();
    for (const file of await this.filesUnder(HEADS_DIR)) {
      if (!file.path.endsWith(".bin")) {
        continue;
      }
      const parsed = parseHeadFilename(file.filename);
      if (parsed) {
        const head: SyncHead = {
          version: 1,
          deviceId: parsed.deviceId,
          commitId: parsed.commitId,
          updatedAt: file.mtime || file.ctime || 0,
        };
        const existing = heads.get(head.deviceId);
        if (!existing || head.updatedAt >= existing.updatedAt) {
          heads.set(head.deviceId, head);
        }
      }
    }
    return heads;
  }

  async writeHead(deviceId: string, commitId: string): Promise<void> {
    const folder = await this.ensureDirectory(HEADS_DIR);
    const existingFiles = [...(await this.filesIn(HEADS_DIR)).values()]
      .filter((file) => isHeadFileForDevice(file.filename, deviceId));
    const uploaded = await this.client.uploadFile(`${HEADS_DIR}/${headFilename(deviceId, commitId)}`, encodeEnvelope("head", {
      version: 1,
      deviceId,
      commitId,
      updatedAt: Date.now(),
    }), folder.pdirKey);
    const staleFiles = existingFiles
      .filter((file) => file.fileId !== uploaded.fileId)
      .map((file) => ({ fileId: file.fileId, pdirKey: file.pdirKey }));
    if (staleFiles.length > 0) {
      await this.client.deleteFiles(staleFiles, false);
    }
    this.rememberUploadedFile(HEADS_DIR, folder, uploaded);
    this.forgetFiles(HEADS_DIR, staleFiles.map((file) => file.fileId));
  }

  async readCommit(commitId: string): Promise<SyncCommit | null> {
    if (!commitId) {
      return null;
    }
    const bytes = await this.readBytes(commitPath(commitId));
    if (!bytes) {
      return null;
    }
    const commit = decodeEnvelope<SyncCommit>("commit", bytes);
    return commit.version === 1 && commit.id === commitId ? commit : null;
  }

  async writeCommit(commit: SyncCommit): Promise<void> {
    await this.writeBytesIfMissing(commitPath(commit.id), encodeEnvelope("commit", commit as unknown as BinaryValue));
  }

  async listCommits(): Promise<SyncCommit[]> {
    const commits: SyncCommit[] = [];
    const files = (await this.filesRecursive(COMMITS_DIR)).filter((file) => file.path.endsWith(".bin"));
    const downloads = await this.readRemoteFiles(files);
    for (const file of files) {
      try {
        const bytes = downloads.get(file.fileId);
        if (!bytes) {
          continue;
        }
        const commit = decodeEnvelope<SyncCommit>("commit", bytes);
        if (commit.version === 1 && commit.id) {
          commits.push(commit);
        }
      } catch {
        // GC will skip malformed commits by leaving them unreferenced for a future manual cleanup.
      }
    }
    return commits;
  }

  async readPack(packId: string): Promise<Uint8Array> {
    const bytes = await this.readBytes(packPath(packId));
    if (!bytes) {
      throw new Error(`Missing pack ${packId}`);
    }
    return bytes;
  }

  async writePack(packId: string, bytes: Uint8Array): Promise<void> {
    await this.writeBytesIfMissing(packPath(packId), bytes);
  }

  async readDirectObject(objectId: string): Promise<Uint8Array> {
    const bytes = await this.readBytes(directObjectPath(objectId));
    if (!bytes) {
      throw new Error(`Missing direct object ${objectId}`);
    }
    return bytes;
  }

  async writeDirectObject(objectId: string, bytes: Uint8Array): Promise<void> {
    await this.writeBytesIfMissing(directObjectPath(objectId), bytes);
  }

  async listPackIds(): Promise<string[]> {
    const ids: string[] = [];
    for (const file of await this.filesRecursive(PACKS_DIR)) {
      if (file.filename.endsWith(".pack")) {
        ids.push(file.filename.replace(/\.pack$/, ""));
      }
    }
    return ids;
  }

  async listDirectObjectIds(): Promise<string[]> {
    const ids: string[] = [];
    for (const file of await this.filesRecursive(DIRECT_DIR)) {
      if (file.filename.endsWith(".blob")) {
        ids.push(file.filename.replace(/\.blob$/, ""));
      }
    }
    return ids;
  }

  async deleteCommits(commitIds: string[]): Promise<number> {
    return this.deletePaths(commitIds.map(commitPath));
  }

  async deletePacks(packIds: string[]): Promise<number> {
    return this.deletePaths(packIds.map(packPath));
  }

  async deleteDirectObjects(objectIds: string[]): Promise<number> {
    return this.deletePaths(objectIds.map(directObjectPath));
  }

  private async readBytes(path: string): Promise<Uint8Array | null> {
    const file = await this.getFile(path);
    return file ? this.readRemoteFile(file) : null;
  }

  private async readRemoteFile(file: RemoteFile): Promise<Uint8Array> {
    return this.client.downloadFile(file.fileId, file.pdirKey);
  }

  private async readRemoteFiles(files: RemoteFile[]): Promise<Map<string, Uint8Array>> {
    if (files.length === 0) {
      return new Map();
    }
    return this.client.downloadFiles(files.map((file) => ({ fileId: file.fileId, pdirKey: file.pdirKey })));
  }

  private async writeBytes(path: string, bytes: Uint8Array): Promise<void> {
    const clean = normalizeVaultPath(path);
    const folder = await this.ensureDirectory(dirname(clean));
    const uploaded = await this.client.uploadFile(clean, bytes, folder.pdirKey);
    this.rememberUploadedFile(folder.path, folder, uploaded);
  }

  private async writeBytesIfMissing(path: string, bytes: Uint8Array): Promise<void> {
    const clean = normalizeVaultPath(path);
    const folderPath = dirname(clean);
    const folder = await this.ensureDirectory(folderPath);
    const filename = basename(clean);
    if ((await this.filesIn(folderPath)).has(filename)) {
      return;
    }
    const uploaded = await this.client.uploadFile(clean, bytes, folder.pdirKey);
    this.rememberUploadedFile(folder.path, folder, uploaded);
  }

  private async deletePaths(paths: string[]): Promise<number> {
    const files: { fileId: string; pdirKey: string }[] = [];
    for (const path of paths) {
      const file = await this.getFile(path);
      if (file) {
        files.push({ fileId: file.fileId, pdirKey: file.pdirKey });
      }
    }
    if (files.length === 0) {
      return 0;
    }
    await this.client.deleteFiles(files, false);
    for (const path of paths) {
      this.invalidateListing(dirname(path));
    }
    return files.length;
  }

  private async getFile(path: string): Promise<RemoteFile | undefined> {
    const clean = normalizeVaultPath(path);
    const folderPath = dirname(clean);
    const filename = basename(clean);
    const files = await this.filesIn(folderPath);
    return files.get(filename);
  }

  private async filesUnder(path: string): Promise<RemoteFile[]> {
    return [...(await this.filesIn(path)).values()];
  }

  private async filesRecursive(path: string): Promise<RemoteFile[]> {
    const clean = normalizeVaultPath(path);
    const listing = await this.listDirectory(clean);
    const result = [...(await this.filesIn(clean)).values()];
    for (const dir of listing.directories) {
      result.push(...await this.filesRecursive(clean ? `${clean}/${dir.dir_name}` : dir.dir_name));
    }
    return result;
  }

  private async filesIn(path: string): Promise<Map<string, RemoteFile>> {
    const clean = normalizeVaultPath(path);
    const cached = this.filesByDirectory.get(clean);
    if (cached) {
      return cached;
    }
    await this.listDirectory(clean);
    return this.filesByDirectory.get(clean) ?? new Map();
  }

  private async listDirectory(path: string): Promise<WeiyunDirectoryListing> {
    const clean = normalizeVaultPath(path);
    const cached = this.listings.get(clean);
    if (cached) {
      return cached;
    }

    const directory = await this.ensureDirectory(clean);
    const afterEnsureCached = this.listings.get(clean);
    if (afterEnsureCached) {
      return afterEnsureCached;
    }
    const parent = directory.parentPath ? await this.ensureDirectory(directory.parentPath) : this.root;
    const listing = await this.client.listDirectoryAll({
      dirKey: directory.dirKey,
      pdirKey: directory.parentPath ? parent.pdirKey : this.rootListPdirKey,
    });
    this.cacheListing(clean, directory, listing);
    return listing;
  }

  private async ensureDirectory(path: string): Promise<RemoteDirectory> {
    const clean = normalizeVaultPath(path);
    const existing = this.directories.get(clean);
    if (existing && (existing.pdirKey || !clean)) {
      return existing;
    }
    if (!clean) {
      return this.root;
    }

    const parentPath = dirname(clean);
    const name = basename(clean);
    const parent = await this.ensureDirectory(parentPath);
    const parentListing = await this.listDirectory(parentPath);
    let item = parentListing.directories.find((dir) => dir.dir_name === name);
    if (!item) {
      const created = await this.client.createDirectory(name, parent.pdirKey);
      item = { dir_key: created.dirKey, dir_name: created.name };
      this.invalidateListing(parentPath);
    }

    const childListing = await this.client.listDirectoryAll({ dirKey: item.dir_key, pdirKey: parent.pdirKey });
    const directory: RemoteDirectory = {
      path: clean,
      dirKey: item.dir_key,
      pdirKey: childListing.pdirKey,
      name: item.dir_name,
      parentPath,
    };
    this.directories.set(clean, directory);
    this.cacheListing(clean, directory, childListing);
    return directory;
  }

  private async openRoot(): Promise<void> {
    this.resetRemoteState();
    const baseListing = await this.client.listDirectoryAll({
      dirKey: this.settings.remoteRootDirKey ?? "",
      pdirKey: this.settings.remoteRootPdirKey ?? "",
    });

    let rootDirKey = this.settings.remoteRootDirKey ?? "";
    let rootPdirKey = baseListing.pdirKey;
    let rootListPdirKey = this.settings.remoteRootPdirKey ?? "";
    let rootListing = baseListing;
    const remoteFolderName = this.settings.remoteFolder.trim();

    if (remoteFolderName) {
      let folder = baseListing.directories.find((item) => item.dir_name === remoteFolderName);
      if (!folder) {
        const created = await this.client.createDirectory(remoteFolderName, baseListing.pdirKey);
        folder = { dir_key: created.dirKey, dir_name: created.name };
      }
      rootDirKey = folder.dir_key;
      rootListing = await this.client.listDirectoryAll({ dirKey: folder.dir_key, pdirKey: baseListing.pdirKey });
      rootPdirKey = rootListing.pdirKey;
      rootListPdirKey = baseListing.pdirKey;
    }

    this.root = {
      path: "",
      dirKey: rootDirKey,
      pdirKey: rootPdirKey,
      name: remoteFolderName,
      parentPath: "",
    };
    this.rootListPdirKey = rootListPdirKey;
    this.directories.set("", this.root);
    this.cacheListing("", this.root, rootListing);
  }

  private async openCachedRoot(cache: RemoteDirectoryCache | undefined): Promise<boolean> {
    if (!cache || cache.version !== 1 || cache.settingsSignature !== remoteDirectoryCacheSignature(this.settings)) {
      return false;
    }
    try {
      this.resetRemoteState();
      this.root = { ...cache.root };
      this.rootListPdirKey = cache.rootListPdirKey;
      this.directories.set("", this.root);
      for (const [path, directory] of Object.entries(cache.directories ?? {})) {
        this.directories.set(path, { ...directory });
      }
      const listing = await this.client.listDirectoryAll({
        dirKey: this.root.dirKey,
        pdirKey: this.rootListPdirKey,
      });
      if (!listing.files.some((file) => file.filename === REPO_FILE)) {
        this.resetRemoteState();
        return false;
      }
      this.root.pdirKey = listing.pdirKey || this.root.pdirKey;
      this.directories.set("", this.root);
      this.cacheListing("", this.root, listing);
      return true;
    } catch {
      this.resetRemoteState();
      return false;
    }
  }

  private cacheListing(path: string, directory: RemoteDirectory, listing: WeiyunDirectoryListing): void {
    this.listings.set(path, listing);
    const files = new Map<string, RemoteFile>();
    for (const file of listing.files) {
      const remoteFile: RemoteFile = {
        path: normalizeVaultPath(path ? `${path}/${file.filename}` : file.filename),
        fileId: file.file_id,
        filename: file.filename,
        pdirKey: listing.pdirKey,
        size: Number(file.file_size ?? 0),
        mtime: Number(file.file_mtime ?? 0),
        ctime: Number(file.file_ctime ?? 0),
      };
      files.set(remoteFile.filename, remoteFile);
    }
    this.filesByDirectory.set(path, files);

    for (const dir of listing.directories) {
      const childPath = normalizeVaultPath(path ? `${path}/${dir.dir_name}` : dir.dir_name);
      if (!this.directories.has(childPath)) {
        this.directories.set(childPath, {
          path: childPath,
          dirKey: dir.dir_key,
          pdirKey: "",
          name: dir.dir_name,
          parentPath: directory.path,
        });
      }
    }
  }

  private invalidateListing(path: string): void {
    const clean = normalizeVaultPath(path);
    this.listings.delete(clean);
    this.filesByDirectory.delete(clean);
  }

  private resetRemoteState(): void {
    this.rootListPdirKey = "";
    this.repoMeta = undefined;
    this.directories = new Map();
    this.listings = new Map();
    this.filesByDirectory = new Map();
  }

  private rememberUploadedFile(path: string, directory: RemoteDirectory, uploaded: UploadedFile): void {
    const clean = normalizeVaultPath(path);
    const filename = uploaded.filename || basename(clean);
    const files = this.filesByDirectory.get(clean);
    if (!files) {
      return;
    }
    files.set(filename, {
      path: normalizeVaultPath(clean ? `${clean}/${filename}` : filename),
      fileId: uploaded.fileId,
      filename,
      pdirKey: directory.pdirKey,
      size: uploaded.size,
      mtime: Math.floor(Date.now() / 1000),
      ctime: Math.floor(Date.now() / 1000),
    });
    const listing = this.listings.get(clean);
    if (listing) {
      listing.files = [
        ...listing.files.filter((file) => file.filename !== filename),
        {
          file_id: uploaded.fileId,
          filename,
          file_size: uploaded.size,
          file_ctime: Math.floor(Date.now() / 1000),
          file_mtime: Math.floor(Date.now() / 1000),
        },
      ];
    }
  }

  private forgetFiles(path: string, fileIds: string[]): void {
    if (fileIds.length === 0) {
      return;
    }
    const ids = new Set(fileIds);
    const clean = normalizeVaultPath(path);
    const files = this.filesByDirectory.get(clean);
    if (files) {
      for (const [filename, file] of files) {
        if (ids.has(file.fileId)) {
          files.delete(filename);
        }
      }
    }
    const listing = this.listings.get(clean);
    if (listing) {
      listing.files = listing.files.filter((file) => !ids.has(file.file_id));
    }
  }

  private buildRepoMeta(timestamp: number): RepoMeta {
    const repoId = binaryHash("repo-id", {
      rootDirKey: this.root.dirKey,
      rootPdirKey: this.root.pdirKey || this.rootListPdirKey,
      remoteFolder: this.root.name,
    } as unknown as BinaryValue);
    return {
      version: 1,
      repoId,
      createdAt: timestamp,
      updatedAt: timestamp,
      format: "incipit-weiyun-sync-v1",
    };
  }
}

export function commitPath(commitId: string): string {
  return `${COMMITS_DIR}/${commitId.slice(0, 2)}/${commitId}.bin`;
}

export function packPath(packId: string): string {
  return `${PACKS_DIR}/${packId.slice(0, 2)}/${packId}.pack`;
}

export function directObjectPath(objectId: string): string {
  return `${DIRECT_DIR}/${objectId.slice(0, 2)}/${objectId}.blob`;
}

function headFilename(deviceId: string, commitId: string): string {
  return `${encodeURIComponent(deviceId)}.${commitId}.bin`;
}

function parseHeadFilename(filename: string): { deviceId: string; commitId: string } | null {
  const match = /^(.+)\.([0-9a-f]{40})(?:\(\d+\))?\.bin$/i.exec(filename);
  if (!match) {
    return null;
  }
  try {
    return {
      deviceId: decodeURIComponent(match[1]),
      commitId: match[2].toLowerCase(),
    };
  } catch {
    return null;
  }
}

function remoteDirectoryCacheSignature(settings: WeiyunSyncSettings): string {
  return binaryHash("remote-directory-cache", {
    remoteRootDirKey: settings.remoteRootDirKey,
    remoteRootPdirKey: settings.remoteRootPdirKey,
    remoteFolder: settings.remoteFolder.trim(),
  } as unknown as BinaryValue);
}

function isHeadFileForDevice(filename: string, deviceId: string): boolean {
  if (!filename.endsWith(".bin")) {
    return false;
  }
  const encodedDeviceId = encodeURIComponent(deviceId);
  if (filename.startsWith(`${encodedDeviceId}.`)) {
    return true;
  }
  const stem = filename.slice(0, -4);
  return stem === deviceId || (stem.startsWith(`${deviceId}(`) && stem.endsWith(")"));
}
