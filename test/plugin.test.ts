import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

const nodeRequire = createRequire(import.meta.url);

// Runs the bundled entry point the way the host does: global load/unload and require("server").
async function start(storage: string) {
  const bundle = await build({ entryPoints: ["src/plugin.ts"], bundle: true, write: false, format: "iife", platform: "neutral", target: "es2020", external: ["server", "fs", "path", "crypto"] });
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
  let cron = () => {}, id = 0, sends = 0, blocked = false, release = () => {};
  const tasks: any[] = [], calls: string[] = [];
  const server = {
    route: (method: string, path: string, callback: any) => routes.set(`${method} ${path.split("/").at(-1)}`, callback),
    cron: (_: string, callback: () => void) => { cron = callback; }, hook() {},
    async call(method: string, params: any): Promise<unknown> {
      calls.push(method);
      if (method === "admin:listClients") return [{ uuid: "a", name: "A", ipv4: "203.0.113.1" }];
      if (method === "admin:getAllPingTasks") return structuredClone(tasks);
      if (method === "admin:addPingTask") { tasks.push({ ...params, id: ++id }); return { task_id: id }; }
      if (method === "admin:editPingTask") { for (const t of params.tasks) Object.assign(tasks.find(x => x.id === t.id), t); return null; }
      if (method === "admin:getSettings") return { notification_enabled: true, notification_method: "test", notification_template: "{{message}}" };
      if (method === "public:queryMetrics") return { count: tasks.length, series: tasks.map((t, i) => ({ metric_key: "ping.latency_ms", entity_id: "a", downsampled: false, tags: { task_id: String(t.id) }, points: [{ time: new Date(Date.now() - 5).toISOString(), value: blocked && i < 3 ? -1 : 1 }] })) };
      if (method === "admin:sendNotification") { sends++; return new Promise(resolve => { release = () => resolve(null); }); }
      if (method === "admin:dbTables") return { database: "metrics", driver: "sqlite", tables: ["metric_series", "metric_rollups", "metric_resolutions"] };
      return { database: "metrics", driver: "sqlite", columns: params.sql.includes("resolution_milli") ? ["id", "resolution_milli"] : ["id", "tags"], rows: [], truncated: false };
    },
  };
  const scope: any = {};
  new Function("require", "__storageDir__", "globalThis", "console", bundle.outputFiles[0].text)((name: string) => name === "server" ? server : nodeRequire(name), storage, scope, { log() {}, error() {} });
  await scope.load();
  const request = async (method: string, name: string, body?: unknown) => {
    const res = { statusCode: 0, body: "", setHeader() {}, end(text: string) { this.body = text; } };
    await routes.get(`${method} ${name}`)!({ body: body ? JSON.stringify(body) : "", headers: { "x-komari-gfw": "1", "content-type": "application/json" }, context: { principal: { roles: ["admin"] } } }, res);
    return { status: res.statusCode, data: JSON.parse(res.body) };
  };
  return { request, unload: () => scope.unload(), tick: () => cron(), calls, sends: () => sends, release: () => release(), block: () => { blocked = true; } };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

test("a hanging notification channel blocks neither pages, saving nor detection; unload waits for it", { timeout: 20000 }, async () => {
  const storage = mkdtempSync(join(tmpdir(), "komari-gfw-test-"));
  try {
    const plugin = await start(storage);
    const { data } = await plugin.request("GET", "settings");
    const saved = await plugin.request("POST", "settings", { revision: data.revision, config: { ...data.config, enabled: true, clients: ["a"], failureThreshold: 1 } });
    assert.equal(saved.data.lastError, "");
    plugin.block();
    await settle();
    const refreshed = await plugin.request("POST", "refresh", {});
    assert.equal(refreshed.data.rows[0].alarm, true);
    await settle();
    assert.equal(plugin.sends(), 1);
    assert.equal((await plugin.request("GET", "overview")).data.events[0].delivery, "pending");
    assert.equal((await plugin.request("GET", "settings")).status, 200);
    const polls = plugin.calls.filter(m => m === "public:queryMetrics").length;
    plugin.tick(); await settle(); plugin.tick(); await settle();
    assert.equal(plugin.calls.filter(m => m === "public:queryMetrics").length, polls + 2, "detection keeps its pace");
    assert.equal(plugin.sends(), 1, "the message in flight is not sent twice");
    let unloaded = false;
    const unloading = plugin.unload().then(() => { unloaded = true; });
    await settle(); assert.equal(unloaded, false);
    plugin.release(); await unloading;
    const reloaded = await start(storage);
    assert.equal((await reloaded.request("GET", "overview")).data.events[0].delivery, "sent");
    assert.equal(reloaded.sends(), 0);
    await reloaded.unload();
  } finally { rmSync(storage, { recursive: true, force: true }); }
});
