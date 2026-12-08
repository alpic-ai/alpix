import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { app } from "./server.js";

process.env.SUPABASE_URL = "http://127.0.0.1:54321";
process.env.SUPABASE_ANON_KEY = "test-without-database";

async function withClient(run: (client: Client) => Promise<void>) {
  const server = await app.createServerInstance();
  const client = new Client({ name: "alpix-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  try {
    await client.connect(clientTransport);
    await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

test("published schemas bound stamp inputs without requiring unused arguments", async () => {
  await withClient(async (client) => {
    const { tools } = await client.listTools();
    const stamp = tools.find((tool) => tool.name === "stamp-grid")!;
    assert.partialDeepStrictEqual(stamp.inputSchema, {
      properties: {
        grid: { maxLength: 65792 },
        user_name: { maxLength: 80 },
        model_name: { maxLength: 128 },
        legend: { propertyNames: { maxLength: 1 } },
      },
    });
    for (const name of ["canvas", "get-leaderboard"]) {
      assert.deepEqual(tools.find((tool) => tool.name === name)!.inputSchema.required ?? [], []);
    }
    assert.match(tools.find((tool) => tool.name === "get-leaderboard")!.description!, /overwritten/);
  });
});

test("canvas resource prefers fullscreen while keeping inline available", async () => {
  await withClient(async (client) => {
    const { resources } = await client.listResources();
    const canvas = resources.find((resource) => resource.name === "canvas");
    assert.ok(canvas);
    const { contents } = await client.readResource({ uri: canvas.uri });
    assert.ok(contents.length > 0);
    for (const content of contents) {
      assert.partialDeepStrictEqual(content._meta, {
        "openai/ui": {
          availableDisplayModes: ["inline", "fullscreen"],
          preferredDisplayMode: "fullscreen",
        },
      });
    }
  });
});

test("oversized strings and multi-character legend keys fail before database access", async () => {
  await withClient(async (client) => {
    const valid = { x: 0, y: 0, grid: "R", legend: { R: "red" }, user_name: "Artist", model_name: "gpt-4o" };
    for (const invalid of [
      { grid: "R".repeat(65793) },
      { user_name: "a".repeat(81) },
      { model_name: "a".repeat(129) },
      { legend: { RR: "red" } },
    ]) {
      const result = await client.callTool({ name: "stamp-grid", arguments: { ...valid, ...invalid } });
      assert.equal(result.isError, true);
      assert.doesNotMatch(JSON.stringify(result), /Missing SUPABASE/);
    }
  });
});

test("canvas resource declares only the public AlpiX origin for external navigation", async () => {
  await withClient(async (client) => {
    const { resources } = await client.listResources();
    const canvas = resources.find((resource) => resource.name === "canvas");
    assert.ok(canvas);
    const { contents } = await client.readResource({ uri: canvas.uri });
    assert.ok(contents.length > 0);
    for (const content of contents) {
      assert.deepEqual(content._meta?.["openai/widgetCSP"], {
        redirect_domains: ["https://alpix.alpic.ai"],
      });
    }
  });
});

test("accepts maximum grid and name lengths and permits an unspecified model ID", async () => {
  await withClient(async (client) => {
    const result = await client.callTool({
      name: "stamp-grid",
      arguments: {
        x: 0,
        y: 0,
        grid: `${".".repeat(256)}\n`.repeat(256),
        legend: { R: "red" },
        user_name: "a".repeat(80),
      },
    });
    assert.notEqual(result.isError, true);
    assert.partialDeepStrictEqual(result.structuredContent, { placed: 0, width: 256, height: 256 });
  });
});

test("find-open-space avoids occupied cells and rejects incomplete snapshots", async (t) => {
  const pixel = { x: 255, y: 255 };
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (input: string | URL) => {
    const url = new URL(input);
    assert.equal(url.pathname, "/rest/v1/pixels");
    assert.deepEqual(url.searchParams.getAll("x"), ["gte.225", "lt.256"]);
    assert.deepEqual(url.searchParams.getAll("y"), ["gte.225", "lt.256"]);
    requests++;
    const total = requests === 2 ? 2 : 1;
    return Response.json([pixel], {
      headers: { "content-range": `0-0/${total}` },
    });
  });

  await withClient(async (client) => {
    const call = (width: number, height: number) =>
      client.callTool({
        name: "find-open-space",
        arguments: { width, height, near_x: 255, near_y: 255 },
      });

    const open = await call(2, 2);
    assert.equal(open.isError, undefined, JSON.stringify(open));
    assert.deepEqual(open.structuredContent, {
      space: { x: 254, y: 253, width: 2, height: 2 },
    });

    const incomplete = await call(2, 2);
    assert.equal(incomplete.isError, true);

    const tooLargeForOpenArea = await call(31, 31);
    assert.deepEqual(tooLargeForOpenArea.structuredContent, { space: null });
  });
});

test("canvas reports when every pixel is occupied", async (t) => {
  t.mock.method(globalThis, "fetch", async (input: string | URL) => {
    assert.equal(new URL(input).pathname, "/rest/v1/pixels");
    return new Response(null, { headers: { "content-range": "*/65536" } });
  });

  await withClient(async (client) => {
    const result = await client.callTool({ name: "canvas" });
    assert.deepEqual(result.structuredContent, { size: 256, placedCount: 65536 });
    assert.match(JSON.stringify(result.content), /Every pixel is occupied/);
  });
});
