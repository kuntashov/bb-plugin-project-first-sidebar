import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { expect, it, vi } from "vitest";
import plugin from "../server.js";
import { createExecutionProjectionStore } from "./projection-store.js";
import { registerCatalogueFill } from "./catalogue-fill.js";

it("fills through the factory service into SQLite and RPC, with bounded active workers before archive", async () => {
  const threads = [...Array.from({ length: 6 }, (_, i) => makeThreadResponse({ id: `active${i}` })), makeThreadResponse({ id: "archive", archivedAt: 1 })];
  let running = 0, maximum = 0;
  const started: string[] = [];
  const list = vi.fn(async () => threads);
  const release = new Map<string, () => void>();
  const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: { threads: {
    list,
    events: { list: async ({ threadId, types }) => {
      if (types?.includes("turn/input/accepted")) {
        started.push(threadId); running++; maximum = Math.max(maximum, running);
        await new Promise<void>((resolve) => release.set(threadId, resolve));
        running--;
        return [{ id: `a-${threadId}`, seq: 3, type: "turn/input/accepted", data: { clientRequestId: `r-${threadId}` } }] as never;
      }
      return [{ id: `q-${threadId}`, seq: 2, type: "client/turn/requested", data: { requestId: `r-${threadId}`, execution: { reasoningLevel: "high", serviceTier: "fast" } } }] as never;
    } },
  } } });
  await plugin(bb);
  harness.sdk.stub("subscribe", () => () => {});
  const service = harness.behavior.runService("execution-catalogue");
  await vi.waitFor(() => expect(started).toHaveLength(4));
  expect(list).toHaveBeenCalledWith({ includeHidden: false, limit: 200, offset: 0, signal: expect.any(AbortSignal) });
  expect(await harness.behavior.callRpc("getExecutionProjections", { threadIds: ["active0"] })).toEqual({ projections: [{ threadId: "active0", state: "loading" }] });
  release.get("active1")!();
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionProjections", { threadIds: ["active1"] })).toEqual({ projections: [{ threadId: "active1", state: "ready", reasoningLevel: "high", serviceTier: "fast" }] }));
  expect(bb.storage.database().prepare("SELECT state FROM execution_manifest WHERE thread_id = ?").get("active1")).toEqual({ state: "done" });
  await vi.waitFor(() => expect(started).toHaveLength(5));
  for (const id of ["active0", "active2", "active3", "active4"]) release.get(id)!();
  await vi.waitFor(() => expect(started).toHaveLength(6));
  expect(started).not.toContain("archive");
  release.get("active5")!();
  await vi.waitFor(() => expect(started).toContain("archive"));
  release.get("archive")!();
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toEqual({ state: "done", total: 7, done: 7, errors: 0 }));
  expect(maximum).toBe(4);
  expect(await harness.behavior.callRpc("getExecutionProjections", { threadIds: ["archive"] })).toEqual({ projections: [{ threadId: "archive", state: "ready", reasoningLevel: "high", serviceTier: "fast" }] });
  service.controller.abort(); await service.done; await harness.lifecycle.dispose();
});

it("rolls back result and checkpoint together when the checkpoint write fails", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: { threads: { list: async () => [makeThreadResponse({ id: "t" }), makeThreadResponse({ id: "archive", archivedAt: 1 })], events: { list: async () => [] } } } });
  await plugin(bb);
  bb.storage.database().exec("CREATE TRIGGER reject_checkpoint BEFORE UPDATE ON execution_manifest WHEN NEW.thread_id = 't' BEGIN SELECT RAISE(ABORT, 'failure'); END");
  bb.storage.database().exec("CREATE TRIGGER reject_job_error BEFORE UPDATE ON execution_job BEGIN SELECT RAISE(ABORT, 'failure'); END");
  harness.sdk.stub("subscribe", () => () => {});
  const service = harness.behavior.runService("execution-catalogue");
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toMatchObject({ state: "error" }));
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionProjections", { threadIds: ["t", "archive"] })).toEqual({ projections: [{ threadId: "t", state: "error" }, { threadId: "archive", state: "absent" }] }));
  expect(bb.storage.database().prepare("SELECT state FROM execution_manifest WHERE thread_id = ?").get("t")).toEqual({ state: "pending" });
  expect(harness.inspection.realtimeSignals.some((signal) => JSON.stringify(signal).includes('"threadId":"t"'))).toBe(true);
  service.controller.abort(); await service.done; await harness.lifecycle.dispose();
});

it("does not commit or publish when disposed while a history read is pending", async () => {
  let release!: () => void;
  const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: { threads: {
    list: async () => [makeThreadResponse({ id: "t" })],
    events: { list: async () => { await new Promise<void>((resolve) => { release = resolve; }); return []; } },
  } } });
  await plugin(bb);
  harness.sdk.stub("subscribe", () => () => {});
  const service = harness.behavior.runService("execution-catalogue");
  await vi.waitFor(() => expect(release).toBeDefined());
  const signalsBeforeAbort = harness.inspection.realtimeSignals.length;
  service.controller.abort();
  await harness.lifecycle.dispose();
  release();
  await expect(service.done).resolves.toBeUndefined();
  expect(harness.inspection.realtimeSignals).toHaveLength(signalsBeforeAbort);
});

it("persists a terminal history error and reports the failed index without treating it as absent", async () => {
  const read = vi.fn(async () => { throw Object.assign(new Error("private"), { status: 413 }); });
  const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: { threads: { list: async () => [makeThreadResponse({ id: "t" })], events: { list: read } } } });
  await plugin(bb);
  harness.sdk.stub("subscribe", () => () => {});
  const service = harness.behavior.runService("execution-catalogue");
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toEqual({ state: "error", total: 1, done: 0, errors: 1 }));
  expect(await harness.behavior.callRpc("getExecutionProjections", { threadIds: ["t"] })).toEqual({ projections: [{ threadId: "t", state: "error" }] });
  expect(read).toHaveBeenCalledTimes(1);
  service.controller.abort(); await service.done; await harness.lifecycle.dispose();
});

it("retries SQLite busy at 1, 5 and 15 seconds, then records the affected ID and continues the archive", async () => {
  vi.useFakeTimers();
  try {
    const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: { threads: { list: async () => [makeThreadResponse({ id: "a" }), makeThreadResponse({ id: "z", archivedAt: 1 })], events: { list: async () => [] } } } });
    const store = createExecutionProjectionStore(bb);
    const commit = store.commit.bind(store);
    const times: number[] = [];
    vi.spyOn(store, "commit").mockImplementation((id, value) => {
      if (id === "a" && value.state === "absent") { times.push(Date.now()); throw Object.assign(new Error("busy"), { code: "SQLITE_BUSY" }); }
      return commit(id, value);
    });
    registerCatalogueFill(bb, store);
    harness.sdk.stub("subscribe", () => () => {});
  const service = harness.behavior.runService("execution-catalogue");
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(21000);
    expect(times.map((time) => time - times[0]!)).toEqual([0, 1000, 6000, 21000]);
    expect(store.read(["a", "z"])).toEqual([{ threadId: "a", state: "error" }, { threadId: "z", state: "absent" }]);
    expect(store.status()).toEqual({ state: "error", total: 2, done: 1, errors: 1 });
    service.controller.abort(); await service.done; await harness.lifecycle.dispose();
  } finally { vi.useRealTimers(); }
});

it("publishes a job failure even when persisting that failure also fails", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: { threads: { list: async () => { throw new Error("unavailable"); } } } });
  await plugin(bb);
  bb.storage.database().exec("CREATE TRIGGER reject_job_insert BEFORE INSERT ON execution_job BEGIN SELECT RAISE(ABORT, 'failure'); END");
  harness.sdk.stub("subscribe", () => () => {});
  const service = harness.behavior.runService("execution-catalogue");
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toMatchObject({ state: "error" }));
  expect(harness.inspection.realtimeSignals.length).toBeGreaterThan(1);
  service.controller.abort(); await service.done; await harness.lifecycle.dispose();
});

it("reconciles history edits, copied fork history and an ordinary child through RPC", async () => {
  const threads = ["source", "fork", "child"].map((id) => makeThreadResponse({ id }));
  const executions = new Map<string, { seq: number; level: string }>([["source", { seq: 8, level: "high" }], ["fork", { seq: 8, level: "high" }]]);
  const subscriptions = new Map<string, (event: never) => void>();
  const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: {
    subscribe: ({ event, callback }) => { subscriptions.set(event, callback as (event: never) => void); return () => subscriptions.delete(event); },
    threads: { list: async () => threads, events: { list: async ({ threadId, types }) => {
      const value = executions.get(threadId);
      if (!value) return [];
      if (types?.includes("turn/input/accepted")) return [{ id: `a${value.seq}`, seq: value.seq, type: "turn/input/accepted", data: { clientRequestId: `r${value.seq}` } }] as never;
      return [{ id: `q${value.seq}`, seq: value.seq - 1, type: "client/turn/requested", data: { requestId: `r${value.seq}`, execution: { reasoningLevel: value.level, serviceTier: "fast" } } }] as never;
    } } },
  } });
  await plugin(bb);
  const service = harness.behavior.runService("execution-catalogue");
  const read = async (id: string) => (await harness.behavior.callRpc("getExecutionProjections", { threadIds: [id] }) as { projections: unknown[] }).projections[0];
  await vi.waitFor(async () => expect(await read("child")).toEqual({ threadId: "child", state: "absent" }));
  expect(await read("fork")).toMatchObject({ state: "ready", reasoningLevel: "high" });
  executions.set("source", { seq: 4, level: "low" });
  await harness.behavior.emitThreadEvent("experimental_thread.events", { thread: threads[0]!, sequence: 4 });
  await vi.waitFor(async () => expect(await read("source")).toMatchObject({ state: "ready", reasoningLevel: "low" }));
  expect(await read("fork")).toMatchObject({ state: "ready", reasoningLevel: "high" });
  executions.delete("source");
  await harness.behavior.emitThreadEvent("experimental_thread.events", { thread: threads[0]!, sequence: 1 });
  await vi.waitFor(async () => expect(await read("source")).toEqual({ threadId: "source", state: "absent" }));
  executions.set("source", { seq: 2, level: "max" });
  await harness.behavior.emitThreadEvent("experimental_thread.events", { thread: threads[0]!, sequence: 2 });
  await vi.waitFor(async () => expect(await read("source")).toMatchObject({ state: "ready", reasoningLevel: "max" }));
  service.controller.abort(); await service.done; await harness.lifecycle.dispose();
  expect(subscriptions.size).toBe(0);
});

it("rechecks title changes during a catalogue snapshot and rejects a stale history read", async () => {
  const t = makeThreadResponse({ id: "t" });
  let visible = true;
  let releaseRead: (() => void) | undefined;
  let releaseSnapshot: (() => void) | undefined;
  let slowRead = false, slowSnapshot = false;
  let inRead = 0, maxRead = 0;
  const callbacks = new Map<string, (event: never) => void>();
  const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: {
    subscribe: ({ event, callback }) => { callbacks.set(event, callback as (event: never) => void); return () => callbacks.delete(event); },
    threads: { list: async (args) => {
      const result = visible ? [t] : [];
      if (!args?.threadIds && slowSnapshot) await new Promise<void>((resolve) => { releaseSnapshot = resolve; });
      return result;
    }, events: { list: async ({ types }) => {
      if (types?.includes("turn/input/accepted")) {
        inRead++; maxRead = Math.max(maxRead, inRead);
        if (slowRead) { slowRead = false; await new Promise<void>((resolve) => { releaseRead = resolve; }); }
        inRead--; return [];
      }
      return [];
    } } },
  } });
  await plugin(bb);
  const service = harness.behavior.runService("execution-catalogue");
  const read = async () => (await harness.behavior.callRpc("getExecutionProjections", { threadIds: ["t"] }) as { projections: unknown[] }).projections[0];
  await vi.waitFor(async () => expect(await read()).toEqual({ threadId: "t", state: "absent" }));
  slowRead = true;
  await harness.behavior.emitThreadEvent("experimental_thread.events", { thread: t, sequence: 2 });
  await vi.waitFor(() => expect(releaseRead).toBeDefined());
  visible = false;
  callbacks.get("thread:changed")!({ entity: "thread", id: "t", changes: ["title-changed"] } as never);
  releaseRead!();
  await vi.waitFor(async () => expect(await read()).toEqual({ threadId: "t", state: "loading" }));
  expect(maxRead).toBe(1);
  slowSnapshot = true;
  callbacks.get("realtime:connection")!({ state: "connected", reconnected: true, reconnectDelayMs: null } as never);
  await vi.waitFor(() => expect(releaseSnapshot).toBeDefined());
  visible = true;
  callbacks.get("thread:changed")!({ entity: "thread", id: "t", changes: ["title-changed"] } as never);
  releaseSnapshot!();
  await vi.waitFor(async () => expect(await read()).toEqual({ threadId: "t", state: "absent" }));
  service.controller.abort(); await service.done; await harness.lifecycle.dispose();
});

it("avoids rereading the request on append but rereads it after a rewrite with identical IDs", async () => {
  const t = makeThreadResponse({ id: "t" });
  let level = "high", requested = 0, accepted = 0;
  const callbacks = new Map<string, (event: never) => void>();
  const registrations: string[] = [];
  const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: {
    subscribe: ({ event, callback }) => { registrations.push(event); callbacks.set(event, callback as (event: never) => void); return () => callbacks.delete(event); },
    threads: { list: async () => { expect(registrations).toEqual(["thread:changed", "realtime:connection"]); return [t]; }, events: { list: async ({ types }) => {
      if (types?.includes("turn/input/accepted")) { accepted++; return [{ id: "a", seq: 2, type: "turn/input/accepted", data: { clientRequestId: "r" } }] as never; }
      requested++; return [{ id: "q", seq: 1, type: "client/turn/requested", data: { requestId: "r", execution: { reasoningLevel: level, serviceTier: "fast" } } }] as never;
    } } },
  } });
  await plugin(bb);
  const service = harness.behavior.runService("execution-catalogue");
  const read = async () => (await harness.behavior.callRpc("getExecutionProjections", { threadIds: ["t"] }) as { projections: unknown[] }).projections[0];
  await vi.waitFor(async () => expect(await read()).toMatchObject({ state: "ready", reasoningLevel: "high" }));
  const signals = harness.inspection.realtimeSignals.length;
  await harness.behavior.emitThreadEvent("experimental_thread.events", { thread: t, sequence: 3 });
  await vi.waitFor(() => expect(accepted).toBe(2));
  await vi.waitFor(() => expect(requested).toBe(1));
  expect(harness.inspection.realtimeSignals.length).toBe(signals);
  level = "max";
  callbacks.get("thread:changed")!({ entity: "thread", id: "t", changes: ["history-rewritten"] } as never);
  await vi.waitFor(async () => expect(await read()).toMatchObject({ state: "ready", reasoningLevel: "max" }));
  expect(requested).toBe(2);
  service.controller.abort(); await service.done; await harness.lifecycle.dispose();
});

it("discards an in-flight result after a second event and serializes reads for the same ID", async () => {
  const t = makeThreadResponse({ id: "t" });
  let value = "high", gate: (() => void) | undefined, hold = false, active = 0, maximum = 0;
  const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: {
    subscribe: () => () => {}, threads: { list: async () => [t], events: { list: async ({ types }) => {
      if (types?.includes("turn/input/accepted")) {
        const snapshot = value; active++; maximum = Math.max(maximum, active);
        if (hold) { hold = false; await new Promise<void>((resolve) => { gate = resolve; }); }
        active--; return [{ id: snapshot, seq: snapshot === "high" ? 2 : 4, type: "turn/input/accepted", data: { clientRequestId: snapshot } }] as never;
      }
      return [{ id: "q", seq: value === "high" ? 1 : 3, type: "client/turn/requested", data: { requestId: value, execution: { reasoningLevel: value, serviceTier: "fast" } } }] as never;
    } } },
  } });
  await plugin(bb);
  const service = harness.behavior.runService("execution-catalogue");
  const read = async () => (await harness.behavior.callRpc("getExecutionProjections", { threadIds: ["t"] }) as { projections: unknown[] }).projections[0];
  await vi.waitFor(async () => expect(await read()).toMatchObject({ state: "ready", reasoningLevel: "high" }));
  hold = true;
  await harness.behavior.emitThreadEvent("experimental_thread.events", { thread: t, sequence: 3 });
  await vi.waitFor(() => expect(gate).toBeDefined());
  value = "max";
  await harness.behavior.emitThreadEvent("experimental_thread.events", { thread: t, sequence: 4 });
  gate!();
  await vi.waitFor(async () => expect(await read()).toMatchObject({ state: "ready", reasoningLevel: "max" }));
  expect(maximum).toBe(1);
  service.controller.abort(); await service.done; await harness.lifecycle.dispose();
});

it("fences a stale snapshot that contains a hidden thread and preserves membership on lookup failure", async () => {
  const t = makeThreadResponse({ id: "t" });
  let visible = true, failLookup = false, release: (() => void) | undefined, hold = false;
  const callbacks = new Map<string, (event: never) => void>();
  const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: {
    subscribe: ({ event, callback }) => { callbacks.set(event, callback as (event: never) => void); return () => callbacks.delete(event); },
    threads: { list: async (args) => {
      if (args?.threadIds && failLookup) throw new Error("lookup failed");
      const snapshot = visible ? [t] : [];
      if (!args?.threadIds && hold) { hold = false; await new Promise<void>((resolve) => { release = resolve; }); }
      return snapshot;
    }, events: { list: async () => [] } },
  } });
  await plugin(bb);
  const service = harness.behavior.runService("execution-catalogue");
  const read = async () => (await harness.behavior.callRpc("getExecutionProjections", { threadIds: ["t"] }) as { projections: unknown[] }).projections[0];
  await vi.waitFor(async () => expect(await read()).toEqual({ threadId: "t", state: "absent" }));
  failLookup = true;
  callbacks.get("thread:changed")!({ entity: "thread", id: "t", changes: ["title-changed"] } as never);
  await vi.waitFor(async () => expect(await read()).toEqual({ threadId: "t", state: "error" }));
  expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toMatchObject({ total: 1 });
  failLookup = false;
  hold = true;
  callbacks.get("realtime:connection")!({ state: "connected", reconnected: true, reconnectDelayMs: null } as never);
  await vi.waitFor(() => expect(release).toBeDefined());
  visible = false;
  callbacks.get("thread:changed")!({ entity: "thread", id: "t", changes: ["title-changed"] } as never);
  release!();
  await vi.waitFor(async () => expect(await read()).toEqual({ threadId: "t", state: "loading" }));
  expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toMatchObject({ total: 0 });
  service.controller.abort(); await service.done; await harness.lifecycle.dispose();
});

it("reconciles offline additions and removals after the first connected event", async () => {
  let threads = [makeThreadResponse({ id: "old" })];
  const callbacks = new Map<string, (event: never) => void>();
  const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: {
    subscribe: ({ event, callback }) => { callbacks.set(event, callback as (event: never) => void); return () => callbacks.delete(event); },
    threads: { list: async () => threads, events: { list: async () => [] } },
  } });
  await plugin(bb);
  const service = harness.behavior.runService("execution-catalogue");
  const read = async (ids: string[]) => (await harness.behavior.callRpc("getExecutionProjections", { threadIds: ids }) as { projections: unknown[] }).projections;
  await vi.waitFor(async () => expect(await read(["old"])).toEqual([{ threadId: "old", state: "absent" }]));
  threads = [makeThreadResponse({ id: "new", archivedAt: 1 })];
  callbacks.get("realtime:connection")!({ state: "connected", reconnected: false, reconnectDelayMs: null } as never);
  await vi.waitFor(async () => expect(await read(["old", "new"])).toEqual([{ threadId: "old", state: "loading" }, { threadId: "new", state: "absent" }]));
  service.controller.abort(); await service.done; await harness.lifecycle.dispose();
});

it("recovers a failed catalogue snapshot after reconnect", async () => {
  let failed = true;
  const callbacks = new Map<string, (event: never) => void>();
  const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: {
    subscribe: ({ event, callback }) => { callbacks.set(event, callback as (event: never) => void); return () => callbacks.delete(event); },
    threads: { list: async () => { if (failed) throw new Error("unavailable"); return [makeThreadResponse({ id: "t" })]; }, events: { list: async () => [] } },
  } });
  await plugin(bb);
  const service = harness.behavior.runService("execution-catalogue");
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toMatchObject({ state: "error" }));
  failed = false;
  callbacks.get("realtime:connection")!({ state: "connected", reconnected: true, reconnectDelayMs: null } as never);
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toEqual({ state: "done", total: 1, done: 1, errors: 0 }));
  service.controller.abort(); await service.done; await harness.lifecycle.dispose();
});

it("reports live history failure and recovery without ending a still-running full job", async () => {
  const a = makeThreadResponse({ id: "a" }), b = makeThreadResponse({ id: "b" });
  let fail = false, release: (() => void) | undefined;
  const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: {
    subscribe: () => () => {}, threads: { list: async () => [a, b], events: { list: async ({ threadId }) => {
      if (threadId === "b") await new Promise<void>((resolve) => { release = resolve; });
      if (threadId === "a" && fail) throw Object.assign(new Error("large"), { status: 413 });
      return [];
    } } },
  } });
  await plugin(bb);
  const service = harness.behavior.runService("execution-catalogue");
  await vi.waitFor(() => expect(release).toBeDefined());
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionProjections", { threadIds: ["a"] })).toEqual({ projections: [{ threadId: "a", state: "absent" }] }));
  fail = true;
  await harness.behavior.emitThreadEvent("experimental_thread.events", { thread: a, sequence: 2 });
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toEqual({ state: "running", total: 2, done: 0, errors: 1 }));
  fail = false;
  await harness.behavior.emitThreadEvent("experimental_thread.events", { thread: a, sequence: 3 });
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toEqual({ state: "running", total: 2, done: 1, errors: 0 }));
  release!();
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toEqual({ state: "done", total: 2, done: 2, errors: 0 }));
  fail = true;
  await harness.behavior.emitThreadEvent("experimental_thread.events", { thread: a, sequence: 4 });
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toEqual({ state: "error", total: 2, done: 1, errors: 1 }));
  fail = false;
  await harness.behavior.emitThreadEvent("experimental_thread.events", { thread: a, sequence: 5 });
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toEqual({ state: "done", total: 2, done: 2, errors: 0 }));
  service.controller.abort(); await service.done; await harness.lifecycle.dispose();
});

it("reports an unsuccessful membership lookup for a new ID and recovers on the next event", async () => {
  const t = makeThreadResponse({ id: "new" });
  let fail = true;
  const callbacks = new Map<string, (event: never) => void>();
  const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: {
    subscribe: ({ event, callback }) => { callbacks.set(event, callback as (event: never) => void); return () => callbacks.delete(event); },
    threads: { list: async (args) => { if (!args?.threadIds) return []; if (fail) throw new Error("unavailable"); return [t]; }, events: { list: async () => [] } },
  } });
  await plugin(bb);
  const service = harness.behavior.runService("execution-catalogue");
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toMatchObject({ state: "done" }));
  const notify = () => callbacks.get("thread:changed")!({ entity: "thread", id: "new", changes: ["thread-created"] } as never);
  notify();
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toMatchObject({ state: "error", errors: 1 }));
  expect(await harness.behavior.callRpc("getExecutionProjections", { threadIds: ["new"] })).toEqual({ projections: [{ threadId: "new", state: "error" }] });
  fail = false; notify();
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toEqual({ state: "done", total: 1, done: 1, errors: 0 }));
  service.controller.abort(); await service.done; await harness.lifecycle.dispose();
});

it("stops promptly while the initial catalogue request is unresolved and fences its late result", async () => {
  let release: ((value: ReturnType<typeof makeThreadResponse>[]) => void) | undefined;
  let subscriptions = 0;
  const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: {
    subscribe: () => { subscriptions++; return () => { subscriptions--; }; },
    threads: { list: async () => new Promise((resolve) => { release = resolve; }), events: { list: async () => [] } },
  } });
  await plugin(bb);
  const service = harness.behavior.runService("execution-catalogue");
  await vi.waitFor(() => expect(release).toBeDefined());
  const signalsBeforeAbort = harness.inspection.realtimeSignals.length;
  service.controller.abort();
  await expect(Promise.race([service.done.then(() => "stopped"), new Promise((resolve) => setTimeout(() => resolve("timeout"), 200))])).resolves.toBe("stopped");
  expect(subscriptions).toBe(0);
  await harness.lifecycle.dispose();
  release!([makeThreadResponse({ id: "late" })]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(harness.inspection.realtimeSignals).toHaveLength(signalsBeforeAbort);
});

it("clears an unpersisted per-ID storage failure after successful reconciliation", async () => {
  const t = makeThreadResponse({ id: "t" });
  const callbacks = new Map<string, (event: never) => void>();
  const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: {
    subscribe: ({ event, callback }) => { callbacks.set(event, callback as (event: never) => void); return () => callbacks.delete(event); },
    threads: { list: async () => [t], events: { list: async () => [] } },
  } });
  await plugin(bb);
  bb.storage.database().exec("CREATE TRIGGER reject_result BEFORE UPDATE ON execution_manifest WHEN NEW.thread_id = 't' BEGIN SELECT RAISE(ABORT, 'failure'); END");
  const service = harness.behavior.runService("execution-catalogue");
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toMatchObject({ state: "error", errors: 1 }));
  expect(await harness.behavior.callRpc("getExecutionProjections", { threadIds: ["t"] })).toEqual({ projections: [{ threadId: "t", state: "error" }] });
  bb.storage.database().exec("DROP TRIGGER reject_result");
  callbacks.get("realtime:connection")!({ state: "connected", reconnected: true, reconnectDelayMs: null } as never);
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toEqual({ state: "done", total: 1, done: 1, errors: 0 }));
  expect(await harness.behavior.callRpc("getExecutionProjections", { threadIds: ["t"] })).toEqual({ projections: [{ threadId: "t", state: "absent" }] });
  service.controller.abort(); await service.done; await harness.lifecycle.dispose();
});

it("removes a failed unknown lookup after a later successful full catalogue excludes it", async () => {
  const callbacks = new Map<string, (event: never) => void>();
  const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: {
    subscribe: ({ event, callback }) => { callbacks.set(event, callback as (event: never) => void); return () => callbacks.delete(event); },
    threads: { list: async (args) => { if (args?.threadIds) throw new Error("unavailable"); return []; }, events: { list: async () => [] } },
  } });
  await plugin(bb);
  const service = harness.behavior.runService("execution-catalogue");
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toMatchObject({ state: "done" }));
  callbacks.get("thread:changed")!({ entity: "thread", id: "unknown", changes: ["thread-created"] } as never);
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toMatchObject({ state: "error", errors: 1 }));
  callbacks.get("realtime:connection")!({ state: "connected", reconnected: true, reconnectDelayMs: null } as never);
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toEqual({ state: "done", total: 0, done: 0, errors: 0 }));
  expect(await harness.behavior.callRpc("getExecutionProjections", { threadIds: ["unknown"] })).toEqual({ projections: [{ threadId: "unknown", state: "loading" }] });
  expect(harness.inspection.realtimeSignals.some((signal) => JSON.stringify(signal).includes('"threadId":"unknown"'))).toBe(true);
  service.controller.abort(); await service.done; await harness.lifecycle.dispose();
});

it("retains a catalogue-wide failure across plugin reload until a successful full scan", async () => {
  let fail = false;
  const callbacks = new Map<string, (event: never) => void>();
  const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: {
    subscribe: ({ event, callback }) => { callbacks.set(event, callback as (event: never) => void); return () => callbacks.delete(event); },
    threads: { list: async () => { if (fail) throw new Error("unavailable"); return [makeThreadResponse({ id: "t" })]; }, events: { list: async () => [] } },
  } });
  await plugin(bb);
  harness.behavior.runService("execution-catalogue");
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toMatchObject({ state: "done" }));
  fail = true;
  callbacks.get("realtime:connection")!({ state: "connected", reconnected: true, reconnectDelayMs: null } as never);
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toMatchObject({ state: "error", errors: 0 }));
  const reloaded = await harness.lifecycle.reload(plugin);
  expect(await reloaded.harness.behavior.callRpc("getExecutionIndexStatus", null)).toMatchObject({ state: "error", errors: 0 });
  await reloaded.harness.lifecycle.dispose();
});

it("recovers an initially failed history from a later live event", async () => {
  const t = makeThreadResponse({ id: "t" });
  let fail = true;
  const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: {
    subscribe: () => () => {},
    threads: { list: async () => [t], events: { list: async () => { if (fail) throw Object.assign(new Error("large"), { status: 413 }); return []; } } },
  } });
  await plugin(bb);
  const service = harness.behavior.runService("execution-catalogue");
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toEqual({ state: "error", total: 1, done: 0, errors: 1 }));
  fail = false;
  await harness.behavior.emitThreadEvent("experimental_thread.events", { thread: t, sequence: 2 });
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toEqual({ state: "done", total: 1, done: 1, errors: 0 }));
  service.controller.abort(); await service.done; await harness.lifecycle.dispose();
});

it("reconciles a global history-rewritten notification after rollback and removal of accepted", async () => {
  const t = makeThreadResponse({ id: "t" });
  let execution: { seq: number; level: string } | null = { seq: 8, level: "max" };
  const callbacks = new Map<string, (event: never) => void>();
  const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: {
    subscribe: ({ event, callback }) => { callbacks.set(event, callback as (event: never) => void); return () => callbacks.delete(event); },
    threads: { list: async () => [t], events: { list: async ({ types }) => {
      const value = execution;
      if (!value) return [];
      if (types?.includes("turn/input/accepted")) return [{ id: `a${value.seq}`, seq: value.seq, type: "turn/input/accepted", data: { clientRequestId: `r${value.seq}` } }] as never;
      return [{ id: `q${value.seq}`, seq: value.seq - 1, type: "client/turn/requested", data: { requestId: `r${value.seq}`, execution: { reasoningLevel: value.level, serviceTier: "fast" } } }] as never;
    } } },
  } });
  await plugin(bb);
  const service = harness.behavior.runService("execution-catalogue");
  const read = async () => (await harness.behavior.callRpc("getExecutionProjections", { threadIds: ["t"] }) as { projections: unknown[] }).projections[0];
  await vi.waitFor(async () => expect(await read()).toMatchObject({ state: "ready", reasoningLevel: "max" }));
  const rewrite = () => callbacks.get("thread:changed")!({ entity: "thread", id: "t", changes: ["history-rewritten"] } as never);
  execution = { seq: 3, level: "high" }; rewrite();
  await vi.waitFor(async () => expect(await read()).toMatchObject({ state: "ready", reasoningLevel: "high" }));
  execution = null; rewrite();
  await vi.waitFor(async () => expect(await read()).toEqual({ threadId: "t", state: "absent" }));
  execution = { seq: 10, level: "low" };
  callbacks.get("thread:changed")!({ entity: "thread", id: "t", changes: ["events-appended"] } as never);
  await harness.behavior.emitThreadEvent("experimental_thread.events", { thread: t, sequence: 10 });
  await vi.waitFor(async () => expect(await read()).toMatchObject({ state: "ready", reasoningLevel: "low" }));
  service.controller.abort(); await service.done; await harness.lifecycle.dispose();
});

it("keeps the projection when a detail-only compact removes unrelated output", async () => {
  const t = makeThreadResponse({ id: "t" });
  const subscriptions: Array<{ event: string; threadId?: string; callback: (value: never) => void }> = [];
  const subscribe = vi.fn((input: unknown) => {
    const subscription = input as { event: string; threadId?: string; callback: (value: never) => void };
    subscriptions.push(subscription);
    return () => { subscriptions.splice(subscriptions.indexOf(subscription), 1); };
  });
  let events = [
    { id: "q", seq: 1, type: "client/turn/requested", data: { requestId: "r", execution: { reasoningLevel: "high", serviceTier: "fast" } } },
    { id: "a", seq: 2, type: "turn/input/accepted", data: { clientRequestId: "r" } },
    { id: "output", seq: 3, type: "item/commandExecution/outputDelta", data: {} },
  ];
  const history = vi.fn(async ({ types }: { types?: readonly string[] }) => events.filter((event) => types?.includes(event.type)));
  const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: { subscribe, threads: { list: async () => [t], events: { list: history as never } } } });
  await plugin(bb);
  const service = harness.behavior.runService("execution-catalogue");
  const read = async () => (await harness.behavior.callRpc("getExecutionProjections", { threadIds: ["t"] }) as { projections: unknown[] }).projections[0];
  await vi.waitFor(async () => expect(await read()).toMatchObject({ state: "ready", reasoningLevel: "high", serviceTier: "fast" }));
  expect(subscriptions.filter((entry) => entry.event === "thread:changed")).toHaveLength(1);
  // Match BB 0.48.1 routing: compact-only notifications go to detail targets.
  events = events.filter((event) => event.id !== "output");
  for (const entry of subscriptions.filter((entry) => entry.event === "thread:changed" && entry.threadId === t.id)) {
    entry.callback({ entity: "thread", id: t.id, changes: ["history-compacted"] } as never);
  }
  expect(history).toHaveBeenCalledTimes(2);
  expect(await read()).toMatchObject({ state: "ready", reasoningLevel: "high", serviceTier: "fast" });
  service.controller.abort(); await service.done; await harness.lifecycle.dispose();
});

it("retains the error of an unknown ID across reload until catalogue reconciliation", async () => {
  const callbacks = new Map<string, (event: never) => void>();
  const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: {
    subscribe: ({ event, callback }) => { callbacks.set(event, callback as (event: never) => void); return () => callbacks.delete(event); },
    threads: { list: async (args) => { if (args?.threadIds) throw new Error("unavailable"); return []; }, events: { list: async () => [] } },
  } });
  await plugin(bb);
  harness.behavior.runService("execution-catalogue");
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toMatchObject({ state: "done" }));
  callbacks.get("thread:changed")!({ entity: "thread", id: "unknown", changes: ["thread-created"] } as never);
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toMatchObject({ state: "error", errors: 1 }));
  const reloaded = await harness.lifecycle.reload(plugin);
  expect(await reloaded.harness.behavior.callRpc("getExecutionIndexStatus", null)).toMatchObject({ state: "running", errors: 1 });
  expect(await reloaded.harness.behavior.callRpc("getExecutionProjections", { threadIds: ["unknown"] })).toEqual({ projections: [{ threadId: "unknown", state: "error" }] });
  await reloaded.harness.lifecycle.dispose();
});

it("runs the connected reconciliation queued during a failed catalogue request", async () => {
  let rejectFirst: ((error: Error) => void) | undefined;
  const callbacks = new Map<string, (event: never) => void>();
  const list = vi.fn(async () => {
    if (list.mock.calls.length === 1) return new Promise<ReturnType<typeof makeThreadResponse>[]>((_resolve, reject) => { rejectFirst = reject; });
    return [makeThreadResponse({ id: "new" })];
  });
  const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: {
    subscribe: ({ event, callback }) => { callbacks.set(event, callback as (event: never) => void); return () => callbacks.delete(event); },
    threads: { list, events: { list: async () => [] } },
  } });
  await plugin(bb);
  const service = harness.behavior.runService("execution-catalogue");
  await vi.waitFor(() => expect(rejectFirst).toBeDefined());
  callbacks.get("realtime:connection")!({ state: "connected", reconnected: false, reconnectDelayMs: null } as never);
  rejectFirst!(new Error("terminal failure"));
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toEqual({ state: "done", total: 1, done: 1, errors: 0 }));
  expect(list).toHaveBeenCalledTimes(2);
  expect(await harness.behavior.callRpc("getExecutionProjections", { threadIds: ["new"] })).toEqual({ projections: [{ threadId: "new", state: "absent" }] });
  service.controller.abort(); await service.done; await harness.lifecycle.dispose();
});

it("drops a queued connected reconciliation after abort, even if the first request later fails", async () => {
  let rejectFirst: ((error: Error) => void) | undefined;
  const callbacks = new Map<string, (event: never) => void>();
  const list = vi.fn(async () => new Promise<ReturnType<typeof makeThreadResponse>[]>((_resolve, reject) => { rejectFirst = reject; }));
  const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: {
    subscribe: ({ event, callback }) => { callbacks.set(event, callback as (event: never) => void); return () => callbacks.delete(event); },
    threads: { list, events: { list: async () => [] } },
  } });
  await plugin(bb);
  const service = harness.behavior.runService("execution-catalogue");
  await vi.waitFor(() => expect(rejectFirst).toBeDefined());
  callbacks.get("realtime:connection")!({ state: "connected", reconnected: true, reconnectDelayMs: null } as never);
  const signalsBeforeAbort = harness.inspection.realtimeSignals.length;
  service.controller.abort(); await service.done; await harness.lifecycle.dispose();
  rejectFirst!(new Error("terminal failure"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(list).toHaveBeenCalledTimes(1);
  expect(harness.inspection.realtimeSignals).toHaveLength(signalsBeforeAbort);
});

it("bounds transient catalogue retries and consumes one queued connected trigger", async () => {
  vi.useFakeTimers();
  try {
    const callbacks = new Map<string, (event: never) => void>();
    const times: number[] = [];
    const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: {
      subscribe: ({ event, callback }) => { callbacks.set(event, callback as (event: never) => void); return () => callbacks.delete(event); },
      threads: { list: async () => {
        times.push(Date.now());
        if (times.length <= 4) throw Object.assign(new Error("busy"), { status: 503 });
        return [makeThreadResponse({ id: "t" })];
      }, events: { list: async () => [] } },
    } });
    await plugin(bb);
    const service = harness.behavior.runService("execution-catalogue");
    await vi.advanceTimersByTimeAsync(0);
    callbacks.get("realtime:connection")!({ state: "connected", reconnected: false, reconnectDelayMs: null } as never);
    await vi.advanceTimersByTimeAsync(21000);
    expect(times.map((time) => time - times[0]!)).toEqual([0, 1000, 6000, 21000, 21000]);
    expect(await harness.behavior.callRpc("getExecutionIndexStatus", null)).toEqual({ state: "done", total: 1, done: 1, errors: 0 });
    await vi.advanceTimersByTimeAsync(60000);
    expect(times).toHaveLength(5);
    service.controller.abort(); await service.done; await harness.lifecycle.dispose();
  } finally { vi.useRealTimers(); }
});

it("persists a reconnect catalogue error before backoff and resumes after success", async () => {
  vi.useFakeTimers();
  try {
    const callbacks = new Map<string, (event: never) => void>();
    let failing = false;
    const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: {
      subscribe: ({ event, callback }) => { callbacks.set(event, callback as (event: never) => void); return () => callbacks.delete(event); },
      threads: { list: async () => { if (failing) throw Object.assign(new Error("unavailable"), { status: 503 }); return [makeThreadResponse({ id: "t" })]; }, events: { list: async () => [] } },
    } });
    await plugin(bb);
    const service = harness.behavior.runService("execution-catalogue");
    await vi.advanceTimersByTimeAsync(0);
    failing = true;
    callbacks.get("realtime:connection")!({ state: "connected", reconnected: true } as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(await harness.behavior.callRpc("getExecutionRebuildStatus", null)).toMatchObject({ state: "error", kind: "recovery", active: true });
    expect(bb.storage.database().prepare("SELECT state, failure_scope FROM execution_job").get()).toEqual({ state: "error", failure_scope: "catalogue" });
    const results = await Promise.all([harness.behavior.callRpc("startExecutionRebuild", null), harness.behavior.callRpc("startExecutionRebuild", null)]);
    expect(results).toEqual([expect.objectContaining({ kind: "recovery", state: "error", active: true }), expect.objectContaining({ kind: "recovery", state: "error", active: true })]);
    expect(bb.storage.database().prepare("SELECT generation, kind FROM execution_job").get()).toEqual({ generation: 1, kind: "recovery" });
    expect(bb.storage.database().prepare("SELECT active_generation FROM execution_meta").get()).toEqual({ active_generation: 1 });
    failing = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(await harness.behavior.callRpc("getExecutionRebuildStatus", null)).toMatchObject({ state: "done", kind: "recovery", active: false });
    expect(await harness.behavior.callRpc("startExecutionRebuild", null)).toMatchObject({ kind: "rebuild", state: "running", active: true });
    service.controller.abort(); await service.done; await harness.lifecycle.dispose();
  } finally { vi.useRealTimers(); }
});

it("publishes the start of recovery before a slow catalogue finishes", async () => {
  const callbacks = new Map<string, (event: never) => void>();
  let blocked = false;
  let release: (() => void) | undefined;
  const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: {
    subscribe: ({ event, callback }) => { callbacks.set(event, callback as (event: never) => void); return () => callbacks.delete(event); },
    threads: { list: async () => { if (blocked) await new Promise<void>((resolve) => { release = resolve; }); return [makeThreadResponse({ id: "t" })]; }, events: { list: async () => [] } },
  } });
  await plugin(bb);
  const service = harness.behavior.runService("execution-catalogue");
  await vi.waitFor(async () => expect(await harness.behavior.callRpc("getExecutionRebuildStatus", null)).toMatchObject({ state: "done", active: false }));
  blocked = true;
  const before = harness.inspection.realtimeSignals.length;
  callbacks.get("realtime:connection")!({ state: "connected", reconnected: true } as never);
  await vi.waitFor(() => expect(release).toBeDefined());
  expect(harness.inspection.realtimeSignals.slice(before)).toContainEqual(expect.objectContaining({ payload: { progress: true } }));
  expect(await harness.behavior.callRpc("getExecutionRebuildStatus", null)).toMatchObject({ kind: "recovery", state: "running", active: true });
  service.controller.abort(); release!(); await service.done; await harness.lifecycle.dispose();
});

it("allows an explicit rebuild after recovery exhausts its catalogue retries", async () => {
  vi.useFakeTimers();
  try {
    let failing = false;
    const callbacks = new Map<string, (event: never) => void>();
    const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: {
      subscribe: ({ event, callback }) => { callbacks.set(event, callback as (event: never) => void); return () => callbacks.delete(event); },
      threads: { list: async () => { if (failing) throw Object.assign(new Error("unavailable"), { status: 503 }); return [makeThreadResponse({ id: "t" })]; }, events: { list: async () => [] } },
    } });
    await plugin(bb);
    const service = harness.behavior.runService("execution-catalogue");
    await vi.advanceTimersByTimeAsync(0);
    failing = true;
    callbacks.get("realtime:connection")!({ state: "connected", reconnected: true } as never);
    await vi.advanceTimersByTimeAsync(21000);
    expect(await harness.behavior.callRpc("getExecutionRebuildStatus", null)).toMatchObject({ kind: "recovery", state: "error", active: false });
    failing = false;
    expect(await harness.behavior.callRpc("startExecutionRebuild", null)).toMatchObject({ kind: "rebuild", state: "running", active: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(await harness.behavior.callRpc("getExecutionRebuildStatus", null)).toMatchObject({ kind: "rebuild", state: "done", active: false });
    service.controller.abort(); await service.done; await harness.lifecycle.dispose();
  } finally { vi.useRealTimers(); }
});

it("enters recovery after a busy job transition and persists the failure during backoff", async () => {
  vi.useFakeTimers();
  try {
    const callbacks = new Map<string, (event: never) => void>();
    const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: {
      subscribe: ({ event, callback }) => { callbacks.set(event, callback as (event: never) => void); return () => callbacks.delete(event); },
      threads: { list: async () => [makeThreadResponse({ id: "t" })], events: { list: async () => [] } },
    } });
    const store = createExecutionProjectionStore(bb);
    store.prepareStartup(); const catalogue = registerCatalogueFill(bb, store);
    const service = harness.behavior.runService("execution-catalogue");
    await vi.advanceTimersByTimeAsync(0);
    const beginRecovery = store.beginRecovery.bind(store);
    let busy = true;
    vi.spyOn(store, "beginRecovery").mockImplementation(() => { if (busy) throw Object.assign(new Error("locked"), { code: "SQLITE_BUSY" }); beginRecovery(); });
    const before = harness.inspection.realtimeSignals.length;
    callbacks.get("realtime:connection")!({ state: "connected", reconnected: true } as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.status().state).toBe("error");
    expect(catalogue.status()).toMatchObject({ kind: "initial", state: "error", active: true });
    expect(harness.inspection.realtimeSignals.slice(before)).toContainEqual(expect.objectContaining({ payload: { progress: true } }));
    expect(catalogue.startRebuild()).toMatchObject({ kind: "initial", state: "error", active: true });
    expect(bb.storage.database().prepare("SELECT failure_scope FROM execution_job").get()).toEqual({ failure_scope: "catalogue" });
    busy = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(store.status().state).toBe("done");
    expect(store.kind()).toBe("recovery");
    service.controller.abort(); await service.done; await harness.lifecycle.dispose();
  } finally { vi.useRealTimers(); }
});

it("retries a busy writer read with a visible error and fences an intervening event", async () => {
  vi.useFakeTimers();
  try {
    const thread = makeThreadResponse({ id: "t" });
    const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: { threads: { list: async () => [thread], events: { list: async () => [] } } } });
    const store = createExecutionProjectionStore(bb);
    store.prepareStartup();
    registerCatalogueFill(bb, store);
    harness.sdk.stub("subscribe", () => () => {});
    const service = harness.behavior.runService("execution-catalogue");
    await vi.advanceTimersByTimeAsync(0);
    const contains = store.contains.bind(store);
    const times: number[] = [];
    let busy = true;
    vi.spyOn(store, "contains").mockImplementation((id) => { if (busy) { times.push(Date.now()); throw Object.assign(new Error("locked"), { code: "SQLITE_BUSY" }); } return contains(id); });
    await harness.behavior.emitThreadEvent("experimental_thread.events", { thread, sequence: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.read(["t"])).toEqual([{ threadId: "t", state: "error" }]);
    await vi.advanceTimersByTimeAsync(6000);
    expect(times.map((time) => time - times[0]!)).toEqual([0, 1000, 6000]);
    busy = false;
    await harness.behavior.emitThreadEvent("experimental_thread.events", { thread, sequence: 2 });
    await vi.advanceTimersByTimeAsync(15000);
    expect(store.read(["t"])).toEqual([{ threadId: "t", state: "absent" }]);
    expect(times).toHaveLength(3);
    service.controller.abort(); await service.done; await harness.lifecycle.dispose();
  } finally { vi.useRealTimers(); }
});

it("survives SQLite busy on job reads and retries the ID after exhaustion", async () => {
  vi.useFakeTimers();
  try {
    const thread = makeThreadResponse({ id: "t" });
    const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: { threads: { list: async () => [thread], events: { list: async () => [] } } } });
    const store = createExecutionProjectionStore(bb);
    store.prepareStartup(); registerCatalogueFill(bb, store);
    harness.sdk.stub("subscribe", () => () => {});
    const service = harness.behavior.runService("execution-catalogue");
    await vi.advanceTimersByTimeAsync(0);
    const db = bb.storage.database();
    const prepare = db.prepare.bind(db);
    let busy = true;
    const times = new Set<number>();
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (busy && sql === "SELECT generation, state, kind, epoch FROM execution_job WHERE id = 1") { times.add(Date.now()); throw Object.assign(new Error("locked"), { code: "SQLITE_BUSY" }); }
      return prepare(sql);
    });
    await harness.behavior.emitThreadEvent("experimental_thread.events", { thread, sequence: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.read(["t"])).toEqual([{ threadId: "t", state: "error" }]);
    await vi.advanceTimersByTimeAsync(21000);
    const values = [...times];
    expect(values.map((time) => time - values[0]!)).toEqual([0, 1000, 6000, 21000]);
    await vi.advanceTimersByTimeAsync(60000);
    expect(times.size).toBe(4);
    busy = false;
    await harness.behavior.emitThreadEvent("experimental_thread.events", { thread, sequence: 2 });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.read(["t"])).toEqual([{ threadId: "t", state: "absent" }]);
    busy = true;
    await harness.behavior.emitThreadEvent("experimental_thread.events", { thread, sequence: 3 });
    await vi.advanceTimersByTimeAsync(0);
    const attemptsBeforeAbort = times.size;
    service.controller.abort(); await service.done; await harness.lifecycle.dispose();
    await vi.advanceTimersByTimeAsync(60000);
    expect(times.size).toBe(attemptsBeforeAbort);
  } finally { vi.useRealTimers(); }
});

it("persists a live history error during backoff, exhausts retries, and repairs on a new event", async () => {
  vi.useFakeTimers();
  try {
    const thread = makeThreadResponse({ id: "t" });
    let fail = false;
    const times: number[] = [];
    const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: { threads: {
      list: async () => [thread],
      events: { list: async ({ types }) => { if (fail) { times.push(Date.now()); throw Object.assign(new Error("unavailable"), { status: 503 }); } return (types?.includes("turn/input/accepted") ? [{ id: "a", seq: 2, type: "turn/input/accepted", data: { clientRequestId: "r" } }] : [{ id: "q", seq: 1, type: "client/turn/requested", data: { requestId: "r", execution: { reasoningLevel: "high", serviceTier: "fast" } } }]) as never; } },
    } } });
    await plugin(bb);
    harness.sdk.stub("subscribe", () => () => {});
    const service = harness.behavior.runService("execution-catalogue");
    await vi.advanceTimersByTimeAsync(0);
    expect(await harness.behavior.callRpc("getExecutionProjections", { threadIds: ["t"] })).toMatchObject({ projections: [{ threadId: "t", state: "ready", reasoningLevel: "high", serviceTier: "fast" }] });
    fail = true;
    await harness.behavior.emitThreadEvent("experimental_thread.events", { thread, sequence: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(await harness.behavior.callRpc("getExecutionProjections", { threadIds: ["t"] })).toEqual({ projections: [{ threadId: "t", state: "error" }] });
    expect(bb.storage.database().prepare("SELECT state FROM execution_manifest WHERE thread_id = ?").get("t")).toEqual({ state: "error" });
    await vi.advanceTimersByTimeAsync(21000);
    expect(times.map((time) => time - times[0]!)).toEqual([0, 1000, 6000, 21000]);
    await vi.advanceTimersByTimeAsync(60000);
    expect(times).toHaveLength(4);
    fail = false;
    await harness.behavior.emitThreadEvent("experimental_thread.events", { thread, sequence: 2 });
    await vi.advanceTimersByTimeAsync(0);
    expect(await harness.behavior.callRpc("getExecutionProjections", { threadIds: ["t"] })).toMatchObject({ projections: [{ threadId: "t", state: "ready", reasoningLevel: "high", serviceTier: "fast" }] });
    service.controller.abort(); await service.done; await harness.lifecycle.dispose();
  } finally { vi.useRealTimers(); }
});

it("cancels a pending history retry on disposal", async () => {
  vi.useFakeTimers();
  try {
    const history = vi.fn(async () => { throw Object.assign(new Error("busy"), { status: 503 }); });
    const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: { threads: {
      list: async () => [makeThreadResponse({ id: "t" })], events: { list: history },
    } } });
    await plugin(bb);
    harness.sdk.stub("subscribe", () => () => {});
    const service = harness.behavior.runService("execution-catalogue");
    await vi.advanceTimersByTimeAsync(0);
    expect(history).toHaveBeenCalledTimes(1);
    service.controller.abort(); await service.done; await harness.lifecycle.dispose();
    await vi.advanceTimersByTimeAsync(60000);
    expect(history).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

it.each(["too large", "malformed", "missing request"])("does not retry terminal history failure: %s", async (failure) => {
  vi.useFakeTimers();
  try {
    const history = vi.fn(async ({ types }: { types?: readonly string[] }) => {
      if (failure === "too large") throw Object.assign(new Error("large"), { status: 413 });
      if (failure === "malformed") return [{}];
      return types?.includes("turn/input/accepted") ? [{ id: "a", seq: 2, type: "turn/input/accepted", data: { clientRequestId: "r" } }] : [];
    });
    const { bb, harness } = createFakePluginHost({ pluginId: "project-first-sidebar", sdk: { threads: {
      list: async () => [makeThreadResponse({ id: "t" })], events: { list: history as never },
    } } });
    await plugin(bb); harness.sdk.stub("subscribe", () => () => {});
    const service = harness.behavior.runService("execution-catalogue");
    await vi.advanceTimersByTimeAsync(0);
    expect(await harness.behavior.callRpc("getExecutionProjections", { threadIds: ["t"] })).toEqual({ projections: [{ threadId: "t", state: "error" }] });
    const count = history.mock.calls.length;
    expect(count).toBe(failure === "missing request" ? 2 : 1);
    await vi.advanceTimersByTimeAsync(60000);
    expect(history).toHaveBeenCalledTimes(count);
    service.controller.abort(); await service.done; await harness.lifecycle.dispose();
  } finally { vi.useRealTimers(); }
});
