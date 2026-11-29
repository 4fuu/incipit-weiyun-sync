import esbuild from "esbuild";

const production = process.argv.includes("--production");

const context = await esbuild.context({
  entryPoints: ["src/index.ts"],
  bundle: true,
  format: "esm",
  target: "es2022",
  platform: "neutral",
  outfile: "index.js",
  sourcemap: production ? false : "inline",
  minify: production,
  logLevel: "info",
  banner: {
    js: "/* Incipit Weiyun Sync - built from https://github.com/4fuu/incipit-weiyun-sync */",
  },
});

if (production) {
  await context.rebuild();
  await context.dispose();
} else {
  await context.watch();
}