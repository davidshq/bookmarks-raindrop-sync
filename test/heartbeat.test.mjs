import { test } from "vitest";
import assert from "node:assert/strict";
import { ensureHeartbeat } from "../src/lib/heartbeat.js";

function fakeAlarms(existing = null) {
  const calls = [];
  return {
    calls,
    async get(name) {
      calls.push(["get", name]);
      return existing && existing.name === name ? existing : undefined;
    },
    async create(name, info) {
      calls.push(["create", name, info]);
    },
  };
}

test("creates the heartbeat when no alarm exists", async () => {
  const alarms = fakeAlarms();
  const created = await ensureHeartbeat(alarms, "hb", 1);
  assert.equal(created, true);
  assert.deepEqual(alarms.calls, [
    ["get", "hb"],
    ["create", "hb", { periodInMinutes: 1 }],
  ]);
});

test("leaves an existing heartbeat alone (a worker wake must not reset its period)", async () => {
  const alarms = fakeAlarms({ name: "hb", periodInMinutes: 1 });
  const created = await ensureHeartbeat(alarms, "hb", 1);
  assert.equal(created, false);
  assert.deepEqual(alarms.calls, [["get", "hb"]]);
});

test("an existing alarm with a stale period is replaced", async () => {
  const alarms = fakeAlarms({ name: "hb", periodInMinutes: 5 });
  assert.equal(await ensureHeartbeat(alarms, "hb", 1), true);
  assert.deepEqual(alarms.calls, [
    ["get", "hb"],
    ["create", "hb", { periodInMinutes: 1 }],
  ]);
});

test("a failing get still creates the alarm", async () => {
  const alarms = fakeAlarms();
  alarms.get = async () => {
    throw new Error("alarms unavailable");
  };
  assert.equal(await ensureHeartbeat(alarms, "hb", 1), true);
  assert.deepEqual(alarms.calls, [["create", "hb", { periodInMinutes: 1 }]]);
});
