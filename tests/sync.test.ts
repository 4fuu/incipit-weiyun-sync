import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { build, sync } from "../src/main";
import { FakeIncipitHost } from "./fake-host";
import { FakeWeiyun } from "./fake-weiyun";

let server: FakeWeiyun;

beforeEach(() => {
  server = new FakeWeiyun();
  server.start();
});

afterEach(() => {
  server.stop();
});

function host(): FakeIncipitHost {
  return new FakeIncipitHost({ mcpUrl: server.mcpUrl(), remoteFolder: "Incipit", status: false });
}

async function run(h: FakeIncipitHost) {
  build(h);
  return sync({ manual: true });
}

describe("Weiyun sync", () => {
  test("uploads a notebook and pulls it onto a second device", async () => {
    const a = host();
    a.addSheet("Alpha", "alpha text");
    a.addSheet("Beta", "beta text");
    await run(a);

    expect(server.fileNames().some((name) => name.includes("/packs/"))).toBe(true);
    expect(server.fileNames().some((name) => name.includes("/heads/"))).toBe(true);
    expect(a.texts()).toEqual({ Alpha: "alpha text", Beta: "beta text" });

    const b = host();
    await run(b);

    expect(b.texts()).toEqual({ Alpha: "alpha text", Beta: "beta text" });
  });

  test("propagates edits both ways", async () => {
    const a = host();
    const alpha = a.addSheet("Alpha", "one");
    await run(a);

    const b = host();
    await run(b);

    a.editSheet(alpha, "two");
    await run(a);

    await run(b);
    expect(b.texts().Alpha).toBe("two");

    const beta = b.addSheet("Beta", "from b");
    await run(b);
    await run(a);
    expect(a.texts().Beta).toBe("from b");
    expect(beta).toBeGreaterThan(0);
  });

  test("keeps both versions when both sides changed", async () => {
    const a = host();
    const alpha = a.addSheet("Alpha", "base");
    await run(a);

    const b = host();
    await run(b);

    a.editSheet(alpha, "local a");
    await run(a);

    const beta = b.sheetId("Alpha");
    expect(beta).toBeDefined();
    b.editSheet(beta!, "local b");
    await run(b);

    const texts = b.texts();
    expect(texts.Alpha).toBe("local b");
    expect(Object.values(texts)).toContain("local a");
    expect(b.count()).toBe(2);
  });

  test("propagates a deletion", async () => {
    const a = host();
    const alpha = a.addSheet("Alpha", "one");
    a.addSheet("Beta", "two");
    await run(a);

    const b = host();
    await run(b);
    expect(b.sheetId("Alpha")).toBeDefined();

    a.storage.delete(alpha);
    await run(a);
    await run(b);

    expect(b.sheetId("Alpha")).toBeUndefined();
    expect(b.texts().Beta).toBe("two");
  });

  test("refuses to run without a token", async () => {
    const a = new FakeIncipitHost({ mcpUrl: server.mcpUrl(), token: "" });
    a.addSheet("Alpha", "one");
    build(a);
    await expect(sync()).rejects.toThrow("token");
  });
});