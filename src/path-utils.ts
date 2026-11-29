export function normalizeVaultPath(path: string): string {
  const clean = path.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "");
  if (clean === "." || clean === "..") {
    return "";
  }
  return clean;
}

export function dirname(path: string): string {
  const clean = normalizeVaultPath(path);
  const index = clean.lastIndexOf("/");
  return index === -1 ? "" : clean.slice(0, index);
}

export function basename(path: string): string {
  const clean = normalizeVaultPath(path);
  const index = clean.lastIndexOf("/");
  return index === -1 ? clean : clean.slice(index + 1);
}

export function splitName(path: string): { stem: string; extension: string } {
  const name = basename(path);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) {
    return { stem: name, extension: "" };
  }
  return { stem: name.slice(0, dot), extension: name.slice(dot) };
}

export function isReservedSyncPath(path: string): boolean {
  return [".incipit-weiyun-sync", "heads", "commits", "packs", "objects", "checkpoints", "gc"].some(
    (reserved) => path === reserved || path.startsWith(`${reserved}/`),
  ) || path === "repo.bin";
}

export function isPathExcluded(path: string, patterns: string[]): boolean {
  const clean = normalizeVaultPath(path);
  if (isReservedSyncPath(clean)) {
    return true;
  }
  return patterns.some((pattern) => matchPattern(clean, pattern.trim()));
}

export function matchPattern(path: string, pattern: string): boolean {
  if (!pattern) {
    return false;
  }
  const normalized = normalizeVaultPath(pattern);
  const escaped = normalized
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${escaped}$`).test(path);
}

export function conflictPath(path: string, side: string, date = new Date()): string {
  const dir = dirname(path);
  const { stem, extension } = splitName(path);
  const stamp = date
    .toISOString()
    .replace("T", " ")
    .replace(/\..+$/, "")
    .replace(/:/g, "-");
  const name = `${stem} (weiyun conflict ${side} ${stamp})${extension}`;
  return dir ? `${dir}/${name}` : name;
}

export function safeFileStem(title: string): string {
  const clean = title
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .slice(0, 80);
  return clean || "Untitled";
}