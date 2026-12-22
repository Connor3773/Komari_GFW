import { cleanText, defaultConfig, detectionSignature, forwardEnabled, monitorKeys, reverseAddress, validateConfig } from "./config.ts";
import { SLOTS } from "./types.ts";
import { evaluate, newMonitor, resetStreaks, staleAfter } from "./engine.ts";
import { groupNotificationEvent, notificationEvent, safeClient } from "./privacy.ts";
import type { Client, Config, MetricSeries, Monitor, Notice, NotificationStatus, PingTask, Rpc, Sample, State, Target } from "./types.ts";
import { UserError } from "./errors.ts";
import { collectRetiredHistory, EVENT_HISTORY_LIMIT, EVENT_HISTORY_MS, prunePingHistory, readPingTasks } from "./retention.ts";
import { PREFIX, TaskVisibility } from "./visibility.ts";

export interface Store { save(state: State): void }
const NOTICE_LIFETIME_MS = 86400000;
const NOTICE_RETRY_MAX_MS = 4 * 3600000;
// From this many servers changing state together, send one message and suspect the targets.
const GROUP_MIN = 3;
const IDLE_SYNC_MS = 5 * 60000;
// Keep this ownership marker stable across display-name changes and upgrades.
export { PREFIX } from "./visibility.ts";
export function initialState(instance: string): State {
  return { schema: 1, instance, config: defaultConfig(), revision: 0, tasks: {}, sources: {}, monitors: {}, events: [] };
}

export function notificationReadiness(settings: Record<string, unknown>): NotificationStatus {
  const channel = typeof settings.notification_method === "string" ? settings.notification_method : "";
  if (settings.notification_enabled !== true) return { ready: false, reason: "系统通知总开关未开启", channel };
  if (!channel || channel === "none") return { ready: false, reason: "系统未选择通知渠道", channel };
  if (typeof settings.notification_template !== "string" || !settings.notification_template.includes("{{message}}")) {
    return { ready: false, reason: "系统通知模板必须包含 {{message}}", channel };
  }
  return { ready: true, reason: "系统通知配置已就绪，实际投递请用测试通知验证", channel };
}

function selectionNotice(previous: Config, current: Config): string {
  const clients = new Set(previous.clients.filter(id => !current.clients.includes(id))).size;
  const observers = new Set(previous.observers.filter(id => !current.observers.includes(id))).size;
  if (!clients && !observers) return "";
  const removed = [clients ? `${clients} 台已删除的受检服务器` : "", observers ? `${observers} 台已删除的境内探针` : ""].filter(Boolean).join("和");
  const mode = previous.strict && !current.strict ? `正向检测已自动关闭，${current.enabled ? "继续反向检测" : "监测保持关闭"}。` : "";
  const paused = previous.enabled && !current.enabled ? "受检服务器已全部删除，监测已自动关闭。" : "";
  return `已移除 ${removed}及其配置。${mode}${paused}`;
}

export class Service {
  state: State;
  clients: Client[] = [];
  lastError = "";
  lastPoll: number | null = null;
  retentionError = "";
  visibility: TaskVisibility;
  notification: NotificationStatus = { ready: false, reason: "尚未检查通知配置", channel: "" };
  private rpc: Rpc;
  private store: Store;
  private clock: () => number;
  private retentionAttempt = 0;
  private metricPrefix = "metric_";
  private taskCleanupError = "";
  private notificationError = "";
  private lastSync = 0;
  private stopped = false;
  private delivery: Promise<void> | null = null;
  // Servers without any forward test address; true while the last known one is still probed.
  private unaddressed = new Map<string, boolean>();

  constructor(state: State, rpc: Rpc, store: Store, clock = Date.now) {
    this.state = state;
    this.rpc = rpc;
    this.store = store;
    this.clock = clock;
    state.config = validateConfig(state.config);
    state.retiredTasks ??= {};
    for (const [uuid, monitor] of Object.entries(state.monitors)) {
      const lastAlarm = state.events.filter(event => event.client === uuid && event.type === "blocked").at(-1);
      const legacyDirection = forwardEnabled(state.config, uuid) && (!lastAlarm || lastAlarm.reverseTotal > 0) ? "both" : "basic";
      monitor.alarmDirection = monitor.alarm ? monitor.alarmDirection ?? legacyDirection : null;
    }
    this.visibility = new TaskVisibility(state);
  }

  persist() { this.trimHistory(); this.store.save(this.state); }

  async refreshClients(): Promise<void> {
    const result = await this.rpc.call<unknown>("admin:listClients");
    if (result !== null && !Array.isArray(result)) throw new Error("服务器列表响应格式不兼容");
    const available = new Set<string>();
    const clients = (result ?? []).map(c => {
      if (!c || typeof c !== "object" || typeof c.uuid !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(c.uuid) || available.has(c.uuid)) {
        throw new Error("服务器列表响应格式不兼容");
      }
      available.add(c.uuid);
      return { uuid: c.uuid, name: cleanText(c.name) || "未命名服务器", ipv4: cleanText(c.ipv4, 100), ipv6: cleanText(c.ipv6, 100), group: cleanText(c.group) };
    });
    // Validate the complete list before changing persisted selection; never prune on RPC failure.
    const cfg = validateConfig(this.state.config, available);
    this.clients = clients;
    const notice = selectionNotice(this.state.config, cfg);
    if (notice) {
      this.state.selectionNotice = notice;
      this.applyConfig(cfg);
    }
  }

  async refreshNotification(): Promise<void> {
    const settings = await this.rpc.call<Record<string, unknown>>("admin:getSettings");
    this.notification = notificationReadiness(settings);
    this.metricPrefix = typeof settings.metric_table_prefix === "string" && settings.metric_table_prefix ? settings.metric_table_prefix : "metric_";
  }

  // Notification settings only matter for delivery. Failing to read them must not stop detection.
  async checkNotification(): Promise<void> {
    try { await this.refreshNotification(); this.notificationError = ""; }
    catch { this.notificationError = "读取系统通知配置失败，暂用上次读取的结果；检测不受影响，会自动重试。"; }
  }

  private taskName(key: string): string { return `${PREFIX}${this.state.instance}:${key}]`; }
  private owns(task: PingTask): boolean { return this.visibility.owns(task.name); }

  private async deleteOwned(candidates: PingTask[]): Promise<void> {
    if (!candidates.length) return;
    const live = await readPingTasks(this.rpc);
    this.visibility.observe(live);
    const selected = live.filter(task => this.owns(task) && candidates.some(c => c.id === task.id && c.name === task.name));
    for (let offset = 0; offset < selected.length; offset += 50) {
      const batch = selected.slice(offset, offset + 50);
      for (const task of batch) this.state.retiredTasks![task.id] = { name: task.name, deletedAt: null };
      this.persist(); // A failed/partially completed host delete must remain retryable.
      await this.rpc.call("admin:deletePingTask", { id: batch.map(task => task.id) });
      for (const task of batch) this.state.retiredTasks![task.id].deletedAt = this.clock();
      this.persist();
    }
  }

  async reconcile(forcePause = false): Promise<void> {
    const cfg = this.state.config;
    const active = cfg.enabled && !forcePause;
    const all = await readPingTasks(this.rpc);
    this.visibility.observe(all);
    const owned = all.filter(t => this.owns(t));
    for (const [key, id] of Object.entries(this.state.tasks)) {
      if (this.visibility.has(id) && this.visibility.owns(this.taskName(key)) && !all.some(t => t.id === id)) {
        this.state.retiredTasks![id] ??= { name: this.taskName(key), deletedAt: this.clock() };
      }
    }
    this.state.tasks = Object.fromEntries(Object.entries(this.state.tasks).filter(([key, id]) => owned.some(t => t.id === id && t.name === this.taskName(key))));
    for (const [id, retired] of Object.entries(this.state.retiredTasks!)) {
      const live = all.find(t => t.id === Number(id));
      if (live && live.name !== retired.name) delete this.state.retiredTasks![id];
      else if (!live && retired.deletedAt === null) retired.deletedAt = this.clock();
    }
    const desired = new Map<string, Omit<PingTask, "id">>();
    if (active) {
      for (const uuid of [...cfg.clients, ...(cfg.clients.some(id => forwardEnabled(cfg, id)) ? cfg.observers : [])]) {
        if (!this.clients.some(c => c.uuid === uuid)) throw new Error("配置中有服务器已被删除，请重新选择服务器");
      }
      for (const target of cfg.targets) desired.set(`forward:${target.id}`, {
        name: this.taskName(`forward:${target.id}`), target: target.address, type: "tcp",
        interval: cfg.intervalSeconds, clients: cfg.clients, default_on: false,
      });
      this.unaddressed.clear();
      for (const uuid of cfg.clients.filter(id => forwardEnabled(cfg, id))) {
        const name = this.taskName(`reverse:${uuid}`);
        let target: string;
        try { target = reverseAddress(cfg, this.clients.find(c => c.uuid === uuid)!); }
        catch {
          // One server losing its registered IP must not stop the others. Keep probing its
          // last known address; without one the server falls back to reverse detection.
          const known = owned.find(t => t.name === name)?.target;
          this.unaddressed.set(uuid, Boolean(known));
          if (!known) continue;
          target = known;
        }
        desired.set(`reverse:${uuid}`, {
          name, target, type: "tcp",
          interval: cfg.intervalSeconds, clients: cfg.observers.filter(id => id !== uuid), default_on: false,
        });
      }
    }
    const changedClients = new Set<string>();
    const nextSources: Record<string, string> = {};
    const used = new Set<number>();
    const edits: PingTask[] = [];
    for (const [key, want] of desired) {
      const forward = key.startsWith("reverse:");
      const sourceChanged = (affected = want.clients) => {
        for (const uuid of forward ? [key.slice(8)] : affected) changedClients.add(uuid);
      };
      // The five targets are shared: adding or removing one server changes nothing for the others.
      nextSources[key] = JSON.stringify({ target: want.target, interval: want.interval, ...(forward ? { clients: [...want.clients].sort() } : {}) });
      if (nextSources[key] !== this.state.sources[key]) sourceChanged();
      const matches = owned.filter(t => t.name === want.name).sort((a, b) => a.id - b.id);
      let task = matches.find(t => t.id === this.state.tasks[key]) ?? matches[0];
      if (!task) {
        const result = await this.rpc.call<{ task_id: number }>("admin:addPingTask", want);
        if (!Number.isInteger(result.task_id) || result.task_id <= 0) throw new Error("创建探测任务返回无效 ID");
        task = { ...want, id: result.task_id };
        this.visibility.observe([task]);
        sourceChanged();
      } else {
        const bound = task.clients ?? [];
        const moved = [...want.clients.filter(id => !bound.includes(id)), ...bound.filter(id => !want.clients.includes(id))];
        const redefined = task.target !== want.target || task.type !== "tcp" || task.interval !== want.interval;
        if (redefined || task.default_on || moved.length) {
          edits.push({ ...task, ...want });
          sourceChanged(redefined ? want.clients : moved);
        }
      }
      if (this.state.tasks[key] !== task.id) sourceChanged();
      const mappingChanged = this.state.tasks[key] !== task.id;
      this.state.tasks[key] = task.id;
      used.add(task.id);
      delete this.state.retiredTasks![task.id];
      // Persist each creation so an interrupted reconciliation can safely resume.
      if (mappingChanged) this.persist();
    }
    // Every edit restarts the host's Ping timers, so apply all of them in one call.
    edits.push(...owned.filter(t => !used.has(t.id) && ((t.clients ?? []).length || t.default_on)).map(t => ({ ...t, clients: [], default_on: false })));
    if (edits.length) await this.rpc.call("admin:editPingTask", { tasks: edits });
    const retiredKey = (key: string) => !cfg.clients.length || (key.startsWith("reverse:") && !forwardEnabled(cfg, key.slice(8)));
    const obsolete = owned.filter(t => !used.has(t.id) && (active || retiredKey(t.name.slice(`${PREFIX}${this.state.instance}:`.length, -1)) || this.state.retiredTasks![t.id]?.deletedAt === null));
    try { await this.deleteOwned(obsolete); this.taskCleanupError = ""; }
    catch { this.taskCleanupError = "旧探测任务清理未完成，将在下次同步重试；已暂停旧任务，不影响当前检测。"; }
    const deleted = new Set(obsolete.map(t => t.id));
    this.state.tasks = Object.fromEntries(Object.entries(this.state.tasks).filter(([key, id]) => !deleted.has(id) && (active ? desired.has(key) : !retiredKey(key))));
    if (changedClients.size) this.resetMonitors(changedClients);
    this.state.sources = nextSources;
    if (!active) for (const monitor of Object.values(this.state.monitors)) { monitor.health = "paused"; resetStreaks(monitor); }
    this.persist();
  }

  private resetMonitors(changed = new Set(this.state.config.clients)): void {
    const previous = this.state.monitors;
    this.state.monitors = Object.fromEntries(this.state.config.clients.map(uuid => {
      const monitor = previous[uuid] && !changed.has(uuid) ? previous[uuid] : newMonitor(this.clock(), previous[uuid]);
      if (monitor.alarm && !forwardEnabled(this.state.config, uuid)) monitor.alarmDirection = "basic";
      return [uuid, monitor];
    }));
  }

  async saveConfig(raw: unknown, revision: unknown): Promise<void> {
    if (revision !== this.state.revision) throw new UserError("配置或服务器列表已变化，请刷新后重试");
    await this.refreshClients();
    const cfg = validateConfig(raw, new Set(this.clients.map(c => c.uuid)));
    for (const uuid of cfg.clients.filter(id => forwardEnabled(cfg, id))) {
      const client = this.clients.find(c => c.uuid === uuid)!;
      try { reverseAddress(cfg, client); }
      catch (error) { throw new UserError(`「${safeClient(client, cfg.maskIp).name}」：${error instanceof UserError ? error.message : "测试地址无效"}`); }
    }
    this.state.selectionNotice = selectionNotice(raw as Config, cfg);
    this.applyConfig(cfg);
    try { await this.reconcile(); this.lastError = ""; }
    catch { this.lastError = "配置已保存，但探测任务同步失败；会自动重试，请检查宿主日志与插件权限"; }
  }

  private applyConfig(cfg: Config): void {
    const previous = this.state.config;
    const changed = new Set([...previous.clients, ...cfg.clients].filter(id => !previous.clients.includes(id) || !cfg.clients.includes(id) || detectionSignature(cfg, id) !== detectionSignature(previous, id)));
    this.state.config = cfg;
    this.state.revision++;
    if (changed.size) this.resetMonitors(changed);
    // Alarms survive configuration changes and are never announced twice, so a waiting notice
    // must survive too. Cancel it only when its server is no longer in the state it reports.
    for (const event of this.state.events) if (event.delivery === "pending" && this.state.monitors[event.client]?.alarm !== (event.type === "blocked")) {
      event.delivery = "superseded";
      event.lastError = "服务器已移出检测，通知已取消";
    }
    this.persist();
  }

  private async samples(now: number): Promise<Record<string, Record<string, Sample[]>>> {
    const cfg = this.state.config;
    const data: Record<string, Record<string, Sample[]>> = Object.fromEntries(cfg.clients.map(id => [id, {}]));
    const forwardClients = cfg.clients.filter(id => forwardEnabled(cfg, id));
    const entities = [...new Set([...cfg.clients, ...(forwardClients.length ? cfg.observers : [])])];
    const forward = new Map(cfg.targets.map(t => [String(this.state.tasks[`forward:${t.id}`]), t.id]));
    const reverse = new Map(forwardClients.map(id => [String(this.state.tasks[`reverse:${id}`]), id]));
    for (let offset = 0; offset < entities.length; offset += 40) {
      const result = await this.rpc.call<{ series: MetricSeries[] }>("public:queryMetrics", {
        metric_keys: ["ping.latency_ms"], entity_ids: entities.slice(offset, offset + 40),
        start: new Date(now - 8 * 60000).toISOString(), end: new Date(now).toISOString(),
        fill_empty: false, max_points: 4000,
      });
      if (!Array.isArray(result.series)) throw new Error("指标查询响应不兼容");
      for (const series of result.series) {
        if (series.metric_key !== "ping.latency_ms") continue;
        for (const point of series.points ?? []) {
          const task = point.tags?.task_id ?? series.tags?.task_id ?? "";
          let uuid = series.entity_id;
          let key: string | undefined = data[uuid] ? forward.get(task) : undefined;
          if (!key && cfg.strict && reverse.has(task) && cfg.observers.includes(series.entity_id)) {
            uuid = reverse.get(task)!;
            if (uuid !== series.entity_id) key = `reverse:${series.entity_id}`;
          }
          if (!key || !data[uuid]) continue;
          if (series.downsampled !== false || (point.count !== undefined && point.count !== 1)) throw new Error("宿主返回聚合指标，等待原始采样");
          if (typeof point.value !== "number") continue;
          (data[uuid][key] ??= []).push({ at: Date.parse(point.time), value: point.value });
        }
      }
    }
    return data;
  }

  // One complete cycle in order. The plugin runs the same steps, but does not wait for delivery.
  async tick(): Promise<void> {
    await this.poll();
    await this.deliver();
    await this.maintainHistory();
  }

  // While monitoring is off there is nothing to sample; an occasional sync still notices
  // deleted servers. Unfinished work keeps the normal pace.
  idle(): boolean {
    return !this.state.config.enabled && !this.lastError && !this.taskCleanupError && this.clock() - this.lastSync < IDLE_SYNC_MS;
  }

  async poll(): Promise<void> {
    const now = this.clock();
    let stage = "服务器列表";
    try {
      await this.refreshClients();
      stage = "任务同步";
      await this.reconcile();
      this.lastSync = now;
      if (this.state.config.enabled) {
        stage = "原始指标查询";
        const data = await this.samples(now);
        stage = "状态判定";
        for (const uuid of this.state.config.clients) {
          const monitor = this.state.monitors[uuid] ??= newMonitor(now);
          for (const transition of evaluate(monitor, data[uuid] ?? {}, this.state.config, uuid, now)) {
            for (const old of this.state.events) if (old.client === uuid && old.delivery === "pending") { old.delivery = "superseded"; old.lastError = "状态已再次变化，以后一条通知为准"; }
            const event: Notice = { ...transition, id: `${uuid}:${transition.type}:${transition.at}`, client: uuid, delivery: "pending", attempts: 0, nextAttemptAt: now, lastError: "" };
            if (!this.state.events.some(e => e.id === event.id)) this.state.events.push(event);
          }
        }
        this.lastPoll = now;
        this.persist();
      }
      this.lastError = "";
    } catch (error) {
      const kind = error instanceof TypeError ? "TypeError" : "Error";
      this.lastError = `${stage}失败 (${kind})，已停止连续计数；检查数据可用性、服务器选择和插件权限`;
      for (const m of Object.values(this.state.monitors)) { m.health = "unknown"; resetStreaks(m); }
      this.persist();
    }
    await this.checkNotification();
  }

  private trimHistory(): void {
    const now = this.clock();
    for (const event of this.state.events) if (event.delivery === "pending" && now - event.at > NOTICE_LIFETIME_MS) {
      event.delivery = "failed";
      event.lastError = "24 小时内未能送达，不再补发";
    }
    const pending = this.state.events.filter(e => e.delivery === "pending");
    const settled = this.state.events.filter(e => e.delivery !== "pending" && now - e.at <= EVENT_HISTORY_MS).slice(-EVENT_HISTORY_LIMIT);
    this.state.events = [...settled, ...pending].sort((a, b) => a.at - b.at);
  }

  async maintainHistory(): Promise<void> {
    const now = this.clock();
    if (now - this.retentionAttempt < 3600000 || (!Object.keys(this.state.tasks).length && !Object.keys(this.state.retiredTasks!).length)) return;
    this.retentionAttempt = now;
    try {
      const owned = new Map(Object.entries(this.state.tasks).map(([key, id]) => [id, this.taskName(key)]));
      await prunePingHistory(this.rpc, owned, this.metricPrefix, now);
      const retired = Object.fromEntries(Object.entries(this.state.retiredTasks!).filter(([id, entry]) => this.visibility.has(id) && this.visibility.owns(entry.name)));
      const collected = await collectRetiredHistory(this.rpc, retired, this.metricPrefix, now, this.clients.map(c => c.uuid));
      this.visibility.forget(collected);
      for (const id of collected) delete this.state.retiredTasks![id];
      this.retentionError = "";
    } catch {
      this.retentionError = "历史清理未完成，将于一小时后重试；请检查宿主数据库接口和插件权限。检测及告警不受此清理错误影响。";
    } finally {
      this.persist();
    }
  }

  // Runs beside polling: a slow channel must not delay detection or the pages.
  deliver(): Promise<void> {
    return this.delivery ??= this.deliverDue().finally(() => { this.delivery = null; });
  }

  // Finish the message in flight, start no other.
  async stop(): Promise<void> { this.stopped = true; await this.delivery?.catch(() => undefined); }

  private async deliverDue(): Promise<void> {
    if (!this.notification.ready || !this.state.config.enabled) return;
    this.trimHistory();
    const now = this.clock();
    for (const type of ["blocked", "recovered"] as const) {
      const due = this.state.events.filter(e => e.type === type && e.delivery === "pending" && e.nextAttemptAt <= now && this.clients.some(c => c.uuid === e.client));
      if (!due.length || this.awaitingOthers(due, type, now)) continue;
      for (const group of due.length >= GROUP_MIN ? [due] : due.map(event => [event])) {
        if (this.stopped) return;
        await this.send(group.filter(event => event.delivery === "pending"));
      }
    }
  }

  // Servers failing together reach the threshold a few seconds or one round apart. Give the
  // others that long to join the first message, but only when they would make a group.
  private awaitingOthers(due: Notice[], type: Notice["type"], now: number): boolean {
    if (due.some(event => event.attempts || now - event.at > staleAfter(this.state.config))) return false;
    const confirming = Object.values(this.state.monitors).filter(m => type === "blocked" ? !m.alarm && m.failureStreak > 0 : m.alarm && m.recoveryStreak > 0).length;
    return confirming > 0 && due.length + confirming >= GROUP_MIN;
  }

  private async send(events: Notice[]): Promise<void> {
    if (!events.length) return;
    const { config } = this.state;
    for (const event of events) {
      event.attempts++;
      // Doubling keeps the extra delay after an outage no longer than the outage itself.
      event.nextAttemptAt = this.clock() + Math.min(NOTICE_RETRY_MAX_MS, 30000 * 2 ** (event.attempts - 1));
    }
    this.persist();
    const message = events.length > 1
      ? groupNotificationEvent(events, this.clients, config, this.failingTargets().filter(t => t.id.startsWith("cn")).length === 3)
      : notificationEvent(events[0], this.clients.find(c => c.uuid === events[0].client)!, config);
    try {
      await this.rpc.call("admin:sendNotification", { event: message });
      for (const event of events) { event.delivery = "sent"; event.sentAt = this.clock(); event.lastError = ""; }
    } catch {
      for (const event of events) if (event.delivery === "pending") event.lastError = "系统通知发送失败，请检查渠道；会在 24 小时内重试，网络超时后的重试可能重复投递";
    }
    this.persist();
  }

  async testNotification(): Promise<void> {
    await this.refreshNotification();
    if (!this.notification.ready) throw new UserError(this.notification.reason);
    await this.rpc.call("admin:sendNotification", { event: {
      event: "被墙检测测试通知", clients: [], time: new Date(this.clock()).toISOString(), emoji: "",
      message: "被墙检测通知通道测试。此消息不包含服务器资料，不代表发生被墙事件。",
    } });
  }

  async cleanup(): Promise<void> {
    if (this.state.config.enabled) throw new UserError("请先关闭监测再清理任务");
    const all = await readPingTasks(this.rpc);
    this.visibility.observe(all);
    await this.deleteOwned(all.filter(t => this.owns(t)));
    this.state.tasks = {};
    this.state.sources = {};
    this.retentionError = "";
    this.taskCleanupError = "";
    this.retentionAttempt = 0;
    this.resetMonitors();
    for (const monitor of Object.values(this.state.monitors)) monitor.health = "paused";
    this.persist();
  }

  acknowledgeSelection(revision: unknown, notice: unknown): void {
    if (revision !== this.state.revision || !notice || notice !== this.state.selectionNotice) return;
    this.state.selectionNotice = "";
    this.persist();
  }

  private fresh(monitor: Monitor | undefined, key: string): boolean {
    const sample = monitor?.latest[key];
    return !!sample && this.clock() - sample.at <= staleAfter(this.state.config);
  }

  // Targets unreachable from nearly every server at once are the likelier culprit.
  private failingTargets(): Target[] {
    const { targets, clients } = this.state.config;
    return targets.filter(({ id }) => {
      const values = clients.map(uuid => this.state.monitors[uuid]).filter(m => this.fresh(m, id)).map(m => m.latest[id].value);
      return values.length >= GROUP_MIN && values.filter(value => value < 0).length >= values.length * 0.8;
    });
  }

  // Standing conditions that weaken detection without stopping it.
  private warnings(): string[] {
    const cfg = this.state.config;
    if (!cfg.enabled) return [];
    const name = (uuid: string) => { const client = this.clients.find(c => c.uuid === uuid); return client ? `「${safeClient(client, cfg.maskIp).name}」` : "「已删除服务器」"; };
    const result = [this.notificationError].filter(Boolean);
    for (const [kept, effect] of [[true, "正向检测沿用上次的地址"], [false, "暂时只做反向检测"]] as const) {
      const servers = [...this.unaddressed].filter(([, known]) => known === kept).map(([uuid]) => name(uuid));
      if (servers.length) result.push(`${servers.join("")}没有可用的登记 IP，也没有填写测试地址，${effect}。`);
    }
    if (this.lastError) return result;
    const silent = cfg.observers.filter(observer => {
      const monitors = cfg.clients.filter(id => id !== observer && forwardEnabled(cfg, id) && this.unaddressed.get(id) !== false)
        .map(id => this.state.monitors[id]).filter(m => m && this.clock() - m.effectiveSince > staleAfter(cfg));
      return monitors.length > 0 && monitors.every(m => !this.fresh(m, `reverse:${observer}`));
    });
    if (silent.length) result.push(`境内探针${silent.map(name).join("")}没有上报结果，已暂不计入正向判定；全部探针都无结果时只做反向检测。`);
    const failing = this.failingTargets();
    if (failing.length) result.push(`探测目标${failing.map(t => `「${t.name}」`).join("")}在八成以上的受检服务器上不通，可能是目标自身或其线路故障，请核对目标地址。`);
    return result;
  }

  settings() {
    return { config: this.state.config, revision: this.state.revision, clients: this.clients.map(c => safeClient(c, this.state.config.maskIp)), notification: this.notification, lastError: this.lastError, warnings: this.warnings(), retentionError: [this.retentionError, this.taskCleanupError].filter(Boolean).join(" "), visibilityError: this.visibility.lastError, visibilityDiagnostics: this.visibility.diagnostics, selectionNotice: this.state.selectionNotice ?? "", selectionNoticeRevision: this.state.revision };
  }

  snapshot() {
    const cfg = this.state.config, now = this.clock();
    const rows = cfg.clients.map(uuid => {
      const client = this.clients.find(c => c.uuid === uuid) ?? { uuid, name: "服务器已删除", ipv4: "", ipv6: "", group: "" };
      const m: Monitor = this.state.monitors[uuid] ?? newMonitor(now);
      const keys = monitorKeys(cfg, uuid);
      const stale = SLOTS.some(k => !this.fresh(m, k));
      const probes = keys.filter(k => k.startsWith("reverse:"));
      return {
        ...safeClient(client, cfg.maskIp), alarm: m.alarm, blockedSince: m.blockedSince,
        forwardEnabled: forwardEnabled(cfg, uuid),
        // No probe result left: this server is currently judged by the five targets alone.
        forwardSilent: cfg.enabled && !stale && probes.length > 0 && now - m.effectiveSince > staleAfter(cfg) && !probes.some(k => this.fresh(m, k)),
        alarmDirection: m.alarm ? (forwardEnabled(cfg, uuid) ? m.alarmDirection ?? "both" : "basic") : null,
        candidateDirection: cfg.enabled && !stale && m.health === "suspect" ? m.candidateDirection ?? null : null,
        health: !cfg.enabled ? "paused" : stale && m.health !== "initializing" ? "unknown" : m.health,
        failureStreak: m.failureStreak, recoveryStreak: m.recoveryStreak, lastRoundAt: m.lastRoundAt,
        samples: keys.map(key => {
          const sample = m.latest[key];
          return { key, name: key.startsWith("reverse:") ? safeClient(this.clients.find(c => c.uuid === key.slice(8)) ?? { uuid: "", name: "已删除探针", ipv4: "", ipv6: "", group: "" }, cfg.maskIp).name : cfg.targets.find(t => t.id === key)!.name,
            at: sample?.at ?? null, value: sample && now - sample.at <= staleAfter(cfg) ? sample.value : null };
        }),
      };
    });
    return {
      now, enabled: cfg.enabled, strict: cfg.strict, intervalSeconds: cfg.intervalSeconds,
      failureThreshold: cfg.failureThreshold, recoveryThreshold: cfg.recoveryThreshold,
      rows, targets: cfg.targets, lastPoll: this.lastPoll, lastError: this.lastError, warnings: this.warnings(), retentionError: [this.retentionError, this.taskCleanupError].filter(Boolean).join(" "), visibilityError: this.visibility.lastError, visibilityDiagnostics: this.visibility.diagnostics, selectionNotice: this.state.selectionNotice ?? "", selectionNoticeRevision: this.state.revision, notification: this.notification,
      events: this.state.events.slice(-100).reverse().map(e => ({ ...e, name: safeClient(this.clients.find(c => c.uuid === e.client) ?? { uuid: e.client, name: "已删除服务器", ipv4: "", ipv6: "", group: "" }, cfg.maskIp).name })),
    };
  }
}
