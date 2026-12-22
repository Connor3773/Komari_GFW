import test from "node:test";
import assert from "node:assert/strict";
import { initialState, Service } from "../src/service.ts";
import { SLOTS } from "../src/types.ts";
import type { MetricSeries, PingTask, Rpc, State } from "../src/types.ts";

const OK = [1, 1, 1, 1, 1], BLOCKED = [-1, -1, -1, 1, 1];
type Values = Record<string, number[]>;
type Probes = Record<string, Record<string, number>>;

// Several servers with independent results, unlike the single-server fixture in service.test.ts.
function fleet(uuids: string[]) {
  let now = Date.parse("2026-01-01T00:00:00Z"), id = 0, metrics: MetricSeries[] = [];
  const tasks: PingTask[] = [], calls: { method: string; params: any }[] = [];
  const f = {
    failNotify: false, failSettings: false, saved: null as unknown as State, service: null as unknown as Service,
    clients: uuids.map((uuid, i) => ({ uuid, name: `name-${uuid}`, ipv4: `203.0.113.${i + 1}`, ipv6: "", group: "" })),
    tasks, calls,
    sent: () => calls.filter(c => c.method === "admin:sendNotification" && !c.params.failed).map(c => c.params.event),
    advance(ms: number) { now += ms; }, now: () => now,
    save: (change: object) => f.service.saveConfig({ ...f.service.state.config, enabled: true, ...change }, f.service.state.revision),
    row: (uuid: string) => f.service.snapshot().rows.find(r => r.uuid === uuid)!,
    // A clean unload, then a new instance from the persisted state.
    async reload() { await f.service.stop(); await f.service.reconcile(true); f.service = create(structuredClone(f.saved)); await f.service.tick(); },
    async round(values: Values, probes: Probes = {}) {
      now += 60000; metrics = [];
      const add = (entity: string, taskId: number, value: number) => metrics.push({ metric_key: "ping.latency_ms", entity_id: entity, downsampled: false, tags: { task_id: String(taskId) }, points: [{ time: new Date(now - 500).toISOString(), value }] });
      for (const [key, taskId] of Object.entries(f.service.state.tasks)) {
        const name = key.slice(8);
        if (key.startsWith("forward:")) for (const [uuid, list] of Object.entries(values)) add(uuid, taskId, list[SLOTS.indexOf(name as typeof SLOTS[number])]);
        else for (const [observer, value] of Object.entries(probes[name] ?? {})) add(observer, taskId, value);
      }
      await f.service.tick();
    },
  };
  const rpc = { async call(method: string, params: any) {
    const call = { method, params: structuredClone(params) }; calls.push(call);
    if (method === "admin:listClients") return structuredClone(f.clients);
    if (method === "admin:getSettings") { if (f.failSettings) throw new Error("unavailable"); return { notification_enabled: true, notification_method: "test", notification_template: "{{message}}" }; }
    if (method === "admin:getAllPingTasks") return structuredClone(tasks);
    if (method === "admin:addPingTask") { const task = { ...params, id: ++id }; tasks.push(task); return { task_id: task.id }; }
    if (method === "admin:editPingTask") { for (const task of params.tasks) Object.assign(tasks.find(t => t.id === task.id)!, task); return null; }
    if (method === "admin:deletePingTask") { for (let i = tasks.length - 1; i >= 0; i--) if (params.id.includes(tasks[i].id)) tasks.splice(i, 1); return null; }
    if (method === "public:queryMetrics") { const series = metrics.filter(m => params.entity_ids.includes(m.entity_id)); return { series, count: series.length }; }
    if (method === "admin:sendNotification") { if (f.failNotify) { call.params.failed = true; throw new Error("channel down"); } return null; }
    if (method === "admin:dbTables") return { database: "metrics", driver: "sqlite", tables: ["metric_series", "metric_rollups", "metric_resolutions"] };
    if (method === "admin:dbQuery") return { database: "metrics", driver: "sqlite", columns: params.sql.includes("resolution_milli") ? ["id", "resolution_milli"] : ["id", "tags"], rows: [], truncated: false };
    throw new Error(`Unexpected ${method}`);
  } } as Rpc;
  const create = (state: State) => new Service(state, rpc, { save(value) { f.saved = structuredClone(value); } }, () => now);
  f.service = create(initialState("00112233445566778899aabb"));
  return f;
}
const forward = (observers: string[], ...servers: string[]) => ({ strict: true, observers, reverse: Object.fromEntries(servers.map(id => [id, { enabled: true, port: 443, host: "" }])) });

for (const change of ["add a server", "change the interval", "pause and resume", "reload the plugin"]) test(`a waiting alarm notice survives: ${change}`, async () => {
  const f = fleet(["a", "b"]);
  await f.save({ clients: ["a"] });
  f.failNotify = true;
  for (let i = 0; i < 3; i++) await f.round({ a: BLOCKED });
  assert.equal(f.row("a").alarm, true); assert.equal(f.sent().length, 0);
  if (change === "add a server") await f.save({ clients: ["a", "b"] });
  if (change === "change the interval") await f.save({ intervalSeconds: 90 });
  if (change === "pause and resume") { await f.save({ enabled: false }); await f.service.tick(); await f.save({}); }
  if (change === "reload the plugin") await f.reload();
  f.failNotify = false;
  for (let i = 0; i < 3; i++) await f.round({ a: BLOCKED, b: OK });
  assert.deepEqual(f.sent().map(e => e.event), ["服务器疑似被墙"]);
});

test("adding or removing a server leaves the confirmation of the others untouched", async () => {
  const f = fleet(["a", "b"]);
  await f.save({ clients: ["a"] });
  await f.round({ a: BLOCKED }); await f.round({ a: BLOCKED });
  await f.save({ clients: ["a", "b"] });
  assert.equal(f.row("a").failureStreak, 2);
  // One call, because each edit restarts every Ping timer on the host.
  assert.equal(f.calls.filter(c => c.method === "admin:editPingTask").length, 1);
  // The restarted timer may delay the next round by nearly one more interval.
  f.advance(55000);
  await f.round({ a: BLOCKED, b: OK });
  assert.equal(f.row("a").alarm, true); assert.equal(f.row("b").health, "healthy");
  await f.round({ a: OK, b: BLOCKED });
  await f.save({ clients: ["b"] });
  assert.equal(f.row("b").failureStreak, 1);
});

test("a server without an address is named and does not stop the others", async () => {
  const f = fleet(["a", "b", "o"]);
  await f.save({ clients: ["a", "b"], ...forward(["o"], "a"), reverse: { a: { enabled: true, port: 443, host: "" }, b: { enabled: false, port: 0, host: "" } } });
  await f.round({ a: OK, b: OK }, { a: { o: 1 } });
  const probe = structuredClone(f.tasks.find(t => t.name.endsWith(":reverse:a]")));
  f.clients[0].ipv4 = "";
  for (let i = 0; i < 3; i++) await f.round({ a: OK, b: BLOCKED }, { a: { o: 1 } });
  assert.equal(f.service.lastError, "");
  assert.equal(f.row("b").alarm, true); assert.equal(f.row("a").health, "healthy");
  assert.deepEqual(f.tasks.find(t => t.name.endsWith(":reverse:a]")), probe, "the last known address stays in use");
  assert.match(f.service.snapshot().warnings.join(), /「name-a」没有可用的登记 IP.*沿用上次的地址/);
  await assert.rejects(f.save({}), /「name-a」：正向检测需要服务器 IP/);
  // No known address at all: judged by the five targets, still not an error.
  f.tasks.splice(f.tasks.findIndex(t => t.id === probe!.id), 1);
  for (let i = 0; i < 6; i++) await f.round({ a: BLOCKED, b: OK });
  assert.equal(f.row("a").alarmDirection, "basic"); assert.equal(f.row("a").forwardSilent, true);
  const warnings = f.service.snapshot().warnings.join();
  assert.match(warnings, /「name-a」没有可用的登记 IP.*暂时只做反向检测/);
  assert.doesNotMatch(warnings, /境内探针/, "the probe itself is fine");
});

test("failing to read notification settings neither resets confirmation nor blocks delivery", async () => {
  const f = fleet(["a"]);
  await f.save({ clients: ["a"] });
  await f.round({ a: BLOCKED }); await f.round({ a: BLOCKED });
  f.failSettings = true;
  await f.round({ a: BLOCKED });
  assert.equal(f.service.lastError, "");
  assert.equal(f.row("a").alarm, true); assert.equal(f.sent().length, 1);
  assert.match(f.service.settings().warnings.join(), /读取系统通知配置失败/);
  f.failSettings = false; await f.service.tick();
  assert.deepEqual(f.service.settings().warnings, []);
});

test("a silent probe is ignored; the remaining ones decide", async () => {
  const f = fleet(["a", "o1", "o2"]);
  await f.save({ clients: ["a"], ...forward(["o1", "o2"], "a") });
  await f.round({ a: OK }, { a: { o1: 1, o2: 1 } });
  for (let i = 0; i < 6; i++) await f.round({ a: BLOCKED }, { a: { o1: -1 } });
  assert.equal(f.row("a").alarmDirection, "both");
  assert.equal(f.row("a").forwardSilent, false);
  assert.match(f.sent()[0].message, /正向（大陆探针到受检服务器）：0\/1 可达/);
  assert.match(f.service.snapshot().warnings.join(), /境内探针「name-o2」没有上报结果/);
  for (let i = 0; i < 4; i++) await f.round({ a: BLOCKED }, { a: { o1: -1, o2: -1 } });
  assert.deepEqual(f.service.snapshot().warnings, []);
  assert.equal(f.sent().length, 1, "a returning probe is not a state change");
});

test("with every probe silent a server falls back to the five targets", async () => {
  const f = fleet(["a", "o"]);
  await f.save({ clients: ["a"], ...forward(["o"], "a") });
  await f.round({ a: OK }, { a: { o: 1 } });
  for (let i = 0; i < 6; i++) await f.round({ a: BLOCKED });
  assert.equal(f.row("a").alarmDirection, "basic"); assert.equal(f.row("a").forwardSilent, true);
  for (let i = 0; i < 3; i++) await f.round({ a: OK });
  assert.equal(f.row("a").alarm, false);
  assert.deepEqual(f.sent().map(e => e.event), ["服务器疑似被墙", "服务器解除被墙状态"]);
});

for (const [name, values, reached] of [["both", BLOCKED, -1], ["forward", OK, -1]] as const) test(`silent probes neither relabel nor clear a ${name} alarm`, async () => {
  const f = fleet(["a", "o"]);
  await f.save({ clients: ["a"], ...forward(["o"], "a") });
  for (let i = 0; i < 3; i++) await f.round({ a: [...values] }, { a: { o: reached } });
  assert.equal(f.row("a").alarmDirection, name);
  for (let i = 0; i < 8; i++) await f.round({ a: [...values] });
  assert.equal(f.row("a").alarmDirection, name); assert.equal(f.sent().length, 1);
  for (let i = 0; i < 8; i++) await f.round({ a: OK });
  assert.equal(f.row("a").alarm, true, "nothing shows that the forward direction works again");
  assert.equal(f.row("a").health, "unknown");
  for (let i = 0; i < 4; i++) await f.round({ a: OK }, { a: { o: 1 } });
  assert.equal(f.row("a").alarm, false);
});

test("three probes decide by majority for alarm and recovery", async () => {
  const f = fleet(["a", "o1", "o2", "o3"]);
  await f.save({ clients: ["a"], ...forward(["o1", "o2", "o3"], "a") });
  for (let i = 0; i < 3; i++) await f.round({ a: OK }, { a: { o1: -1, o2: -1, o3: 1 } });
  assert.equal(f.row("a").alarmDirection, "forward");
  for (let i = 0; i < 3; i++) await f.round({ a: OK }, { a: { o1: 1, o2: 1, o3: -1 } });
  assert.equal(f.row("a").alarm, false);
});

test("one dead non-mainland target no longer keeps an alarm open forever", async () => {
  const f = fleet(["a"]);
  await f.save({ clients: ["a"] });
  for (let i = 0; i < 3; i++) await f.round({ a: [-1, -1, -1, 1, -1] });
  assert.equal(f.row("a").alarm, true);
  for (let i = 0; i < 3; i++) await f.round({ a: [1, 1, 1, 1, -1] });
  assert.equal(f.row("a").alarm, false);
  await f.save({ overseasRequired: 2 });
  for (let i = 0; i < 3; i++) await f.round({ a: [-1, -1, -1, 1, 1] });
  for (let i = 0; i < 5; i++) await f.round({ a: [1, 1, 1, 1, -1] });
  assert.equal(f.row("a").alarm, true, "the stricter setting applies to recovery as well");
});

test("servers failing together produce one message that points at the targets", async () => {
  const servers = Array.from({ length: 50 }, (_, i) => `s${String(i).padStart(2, "0")}`), f = fleet(servers);
  const all = (values: number[]) => Object.fromEntries(servers.map(id => [id, values]));
  await f.save({ clients: servers });
  await f.round(all(OK));
  for (let i = 0; i < 3; i++) await f.round(all(BLOCKED));
  for (let i = 0; i < 6; i++) { f.advance(10000); await f.service.tick(); }
  assert.equal(f.sent().length, 1);
  const [message] = f.sent();
  assert.equal(message.event, "多台服务器疑似被墙");
  assert.match(message.message, /服务器数量：50 台（共检测 50 台）\n可能原因：大陆目标或其线路故障/);
  assert.match(message.message, /name-s00（203\.0\.\*\.\*）：疑似被墙/);
  assert.match(message.message, /其余 30 台见被墙检测总览/);
  assert.doesNotMatch(message.message, /203\.0\.113/);
  assert.match(f.service.snapshot().warnings.join(), /探测目标「广东电信」「北京联通」「广东移动」在八成以上的受检服务器上不通/);
  assert.ok(f.service.state.events.every(e => e.delivery === "sent"));
  for (let i = 0; i < 3; i++) await f.round(all(OK));
  assert.deepEqual(f.sent().map(e => e.event), ["多台服务器疑似被墙", "多台服务器解除被墙状态"]);
});

test("a group waits for servers one round behind, a lone alarm does not wait", async () => {
  const servers = ["a", "b", "c", "d", "e"], f = fleet(servers);
  await f.save({ clients: servers });
  const state = (...blocked: string[]) => Object.fromEntries(servers.map(id => [id, blocked.includes(id) ? BLOCKED : OK]));
  await f.round(state("a"));
  await f.round(state("a", "b", "c")); await f.round(state("a", "b", "c"));
  assert.equal(f.row("a").alarm, true); assert.equal(f.sent().length, 0);
  await f.round(state("a", "b", "c"));
  assert.equal(f.sent().length, 1);
  assert.match(f.sent()[0].message, /服务器数量：3 台（共检测 5 台）/);
  assert.doesNotMatch(f.sent()[0].message, /可能原因/, "two healthy servers reach the same targets");
  for (let i = 0; i < 3; i++) await f.round(state("a", "b", "c", "d"));
  assert.equal(f.sent().at(-1)!.event, "服务器疑似被墙");
});

test("paused monitoring syncs rarely, unfinished work and active monitoring keep polling", async () => {
  const f = fleet(["a"]);
  assert.equal(f.service.idle(), false, "the first sync always runs");
  await f.service.poll();
  assert.equal(f.service.idle(), true);
  f.advance(299999); assert.equal(f.service.idle(), true);
  f.advance(1); assert.equal(f.service.idle(), false);
  await f.service.poll();
  f.service.lastError = "任务同步失败 (Error)"; assert.equal(f.service.idle(), false);
  f.service.lastError = "";
  await f.save({ clients: ["a"] }); await f.service.poll();
  assert.equal(f.service.idle(), false);
});
