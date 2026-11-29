import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { zipSync } from "fflate";

const root = process.cwd();
const manifest = JSON.parse(readFileSync(join(root, "plugin.json"), "utf8"));
const files = [
  "index.js",
  "plugin.json",
  "README.md",
  "PORT.md",
  "LICENSE",
  "locales/en.json",
  "locales/zh-Hans.json",
];

const entries = {};
for (const file of files) {
  entries[file] = readFileSync(join(root, file));
}
const bytes = zipSync(entries, { level: 9 });
const outDir = join(root, "dist");
const pluginDir = join(outDir, "plugin");
rmSync(pluginDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
for (const file of files) {
  const target = join(pluginDir, file);
  mkdirSync(join(target, ".."), { recursive: true });
  copyFileSync(join(root, file), target);
}
const name = "plugin.zip";
const out = join(outDir, name);
writeFileSync(out, bytes);
const sha256 = createHash("sha256").update(bytes).digest("hex");
console.log(JSON.stringify({
  version: manifest.version,
  tag: manifest.version,
  asset: name,
  url: `https://github.com/4fuu/incipit-weiyun-sync/releases/download/${manifest.version}/${name}`,
  sha256,
  size: statSync(out).size,
  capabilities: manifest.capabilities,
}, null, 2));
console.log(`wrote ${out}`);