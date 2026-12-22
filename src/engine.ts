import { forwardEnabled, monitorKeys } from "./config.ts";
import { SLOTS } from "./types.ts";
import type { BlockDirection, Config, Evidence, Monitor, Sample, Transition } from "./types.ts";

export function newMonitor(now: number, previous?: Monitor): Monitor {
  return {
    health: "initializing", alarm: previous?.alarm ?? false,
    alarmDirection: previous?.alarm ? previous.alarmDirection ?? null : null, candidateDirection: null,
    blockedSince: previous?.blockedSince ?? null, suspectSince: null,
    failureStreak: 0, recoveryStreak: 0, after: {}, latest: {}, lastRoundAt: null, effectiveSince: now,
  };
}
export function resetStreaks(state: Monitor): void {
  state.failureStreak = 0;
  state.recoveryStreak = 0;
  state.suspectSince = null;
  state.candidateDirection = null;
}
export function staleAfter(config: Config): number { return config.intervalSeconds * 2000 + 15000; }

export function evaluate(state: Monitor, samples: Record<string, Sample[]>, config: Config, uuid: string, now: number): Transition[] {
  const strict = forwardEnabled(config, uuid);
  // Pre-0.1.5 strict alarms could only be bidirectional. Keep them without replay.
  state.alarmDirection = state.alarm ? (strict ? state.alarmDirection ?? "both" : "basic") : null;
  const keys = monitorKeys(config, uuid);
  const probes = keys.filter(k => k.startsWith("reverse:"));
  const events: Transition[] = [];
  const skew = Math.min(15000, config.intervalSeconds * 450);
  const freshness = staleAfter(config);
  const queues: Record<string, Sample[]> = {};
  for (const key of keys) {
    const unique = new Map<number, Sample>();
    for (const s of samples[key] ?? []) {
      if (Number.isFinite(s.at) && Number.isFinite(s.value) && s.at >= state.effectiveSince && s.at <= now && now - s.at <= freshness) unique.set(s.at, s);
    }
    const sorted = [...unique.values()].sort((a, b) => a.at - b.at);
    const latest = sorted.at(-1);
    if (latest && latest.at > (state.latest[key]?.at ?? 0)) state.latest[key] = latest;
    queues[key] = sorted.filter(s => s.at > (state.after[key] ?? 0));
  }
  // A probe that has gone silent must not block detection. Until it has been silent for
  // the whole freshness window its result may still be on the way, so wait for it.
  const settling = now - state.effectiveSince <= freshness;
  const active = probes.filter(k => state.latest[k] ? now - state.latest[k].at <= freshness : settling);
  // Every round is anchored on the five targets; forward probes join it when they report in time.
  while (SLOTS.every(k => queues[k].length)) {
    const times = SLOTS.map(k => queues[k][0].at);
    const min = Math.min(...times), max = Math.max(...times);
    if (max - min > skew) {
      for (const key of SLOTS.filter(k => queues[k][0].at === min)) state.after[key] = queues[key].shift()!.at;
      resetStreaks(state);
      continue;
    }
    for (const key of probes) while (queues[key].length && queues[key][0].at < max - skew) state.after[key] = queues[key].shift()!.at;
    if (active.some(k => !queues[k].length)) break;
    const present = active.filter(k => queues[k][0].at <= min + skew);
    const round: Record<string, Sample> = {};
    for (const key of [...SLOTS, ...present]) {
      round[key] = queues[key].shift()!;
      state.after[key] = round[key].at;
    }
    const roundAt = Math.max(...Object.values(round).map(s => s.at));
    // Komari restarts the timer of every Ping task whenever any one is edited, so two
    // consecutive rounds can be almost two intervals apart without a round being lost.
    if (state.lastRoundAt !== null && roundAt - state.lastRoundAt > freshness) resetStreaks(state);
    state.lastRoundAt = roundAt;
    const evidence: Evidence = {
      mainland: ["cn1", "cn2", "cn3"].filter(k => round[k].value >= 0).length,
      overseas: ["global1", "global2"].filter(k => round[k].value >= 0).length,
      reverse: present.filter(k => round[k].value >= 0).length,
      reverseTotal: present.length,
    };
    const control = evidence.overseas >= config.overseasRequired;
    // Majority of the probes that reported; a tie or an empty round decides nothing.
    const reached = evidence.reverse * 2 - evidence.reverseTotal;
    const forward = !strict ? "off" : !active.length ? "silent" : reached > 0 ? "up" : reached < 0 ? "down" : "undecided";
    let direction: BlockDirection | null = null;
    if (control && evidence.mainland === 0) {
      if (forward === "off") direction = "basic";
      else if (forward === "up") direction = "reverse";
      else if (forward === "down") direction = "both";
      // Losing the probes is not a direction change of an alarm that already covers this.
      else if (forward === "silent") direction = state.alarm && state.alarmDirection !== "forward" ? state.alarmDirection! : "basic";
    } else if (control && evidence.mainland === 3 && forward === "down") direction = "forward";
    // Without probes nothing shows that a forward wall is gone.
    const unverified = forward === "silent" && (state.alarmDirection === "forward" || state.alarmDirection === "both");
    const reachable = control && evidence.mainland === 3;
    const healthy = reachable && (forward === "off" || forward === "up" || (forward === "silent" && !unverified));
    if (direction) {
      state.health = "suspect";
      if (state.candidateDirection !== direction) { state.failureStreak = 0; state.suspectSince = null; }
      state.candidateDirection = direction;
      state.failureStreak++;
      state.recoveryStreak = 0;
      state.suspectSince ??= min;
      if ((!state.alarm || state.alarmDirection !== direction) && state.failureStreak >= config.failureThreshold) {
        const previousDirection = state.alarm ? state.alarmDirection! : undefined;
        state.alarm = true;
        state.alarmDirection = direction;
        state.blockedSince ??= state.suspectSince;
        events.push({ ...evidence, type: "blocked", direction, ...(previousDirection ? { previousDirection } : {}), at: roundAt, since: state.blockedSince });
      }
    } else if (healthy) {
      state.health = "healthy";
      state.failureStreak = 0;
      state.suspectSince = null;
      state.candidateDirection = null;
      state.recoveryStreak++;
      if (state.alarm && state.recoveryStreak >= config.recoveryThreshold) {
        events.push({ ...evidence, type: "recovered", direction: state.alarmDirection!, at: roundAt, since: state.blockedSince ?? roundAt });
        state.alarm = false;
        state.alarmDirection = null;
        state.blockedSince = null;
      }
    } else {
      const missing = (active.length > 0 && !present.length) || (reachable && unverified);
      state.health = evidence.mainland === 0 && evidence.overseas === 0 && evidence.reverse === 0 ? "outage" : missing ? "unknown" : "degraded";
      resetStreaks(state);
    }
    state.failureStreak = Math.min(state.failureStreak, config.failureThreshold);
    state.recoveryStreak = Math.min(state.recoveryStreak, config.recoveryThreshold);
  }
  if (SLOTS.some(k => !state.latest[k] || now - state.latest[k].at > freshness) || (state.lastRoundAt !== null && now - state.lastRoundAt > freshness)) {
    state.health = settling && state.lastRoundAt === null ? "initializing" : "unknown";
    resetStreaks(state);
  }
  return events;
}
