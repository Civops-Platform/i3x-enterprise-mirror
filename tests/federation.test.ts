// Two sites mounted into one model, serving some of the same element ids (a diamond:
// one site re-serves part of another's address space). Synthetic data only.

import { test } from "node:test";
import assert from "node:assert/strict";
import { UpstreamMirror, LastValueCache, MemoryHistory, MountedModel } from "../src/index";
import { fakeSite, TOKENS } from "./fake-site";

async function until<T>(f: () => T | false | undefined | null, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { const v = f(); if (v) return v; if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 25)); }
}

async function diamond(o: { refuseHistory?: boolean } = {}) {
  const a = await fakeSite({ tankLevel: 41.5, refuseHistory: o.refuseHistory });
  const b = await fakeSite({ tankLevel: 99, extra: [{ elementId: "pump:p7", displayName: "Pump P-7", typeElementId: "type:alarm", parentId: "area:north" }] });
  // Site B is listed second: where both serve an id, site A owns it, whichever connects first.
  const model = new MountedModel({ precedence: ["site-a", "site-b"] }), cache = new LastValueCache(), history = new MemoryHistory();
  const ma = new UpstreamMirror({ id: "site-a", url: a.url, token: TOKENS.mirror, retryMs: 200 }, { model, cache, history });
  const mb = new UpstreamMirror({ id: "site-b", url: b.url, token: TOKENS.mirror, retryMs: 200 }, { model, cache, history });
  await mb.start(); await ma.start();
  await until(() => ma.connected && mb.connected);
  const stop = async () => { ma.stop(); mb.stop(); await a.close(); await b.close(); };
  return { a, b, model, cache, history, ma, mb, stop };
}

test("one owner per element id: no id listed twice, the owner's values win, the other copy is reported", async () => {
  const d = await diamond();
  try {
    const ids = d.model.objects().map((o) => o.id);
    assert.equal(ids.length, new Set(ids).size, "no element id listed twice");
    assert.equal(d.model.ownerOf("tank:t101"), "site-a", "precedence, not who connected first");
    assert.equal(d.model.ownerOf("pump:p7"), "site-b", "an id only site B serves is site B's");
    assert.deepEqual(d.model.shadowed("site-b").objects.sort(), [...d.a.objectIds].sort());
    assert.deepEqual(d.model.shadowed("site-a"), { objects: [], types: [] });
    assert.equal(d.model.types().length, new Set(d.model.types().map((t) => t.id)).size, "each type once");
    assert.equal(d.cache.read("tank:t101/level")!.value, 41.5, "the owner's value, not site B's 99");

    d.b.set("tank:t101", { level: 12, temp: 1 });
    d.a.set("tank:t101", { level: 43, temp: 18.3 });
    await until(() => d.cache.read("tank:t101/level")!.value === 43);
    // Site B connected first, so until site A mounted, B served the tank (its 99 is in local history
    // from that window). Once A is mounted, B's copy of an id A owns is never applied.
    assert.ok(!d.history.read(["tank:t101/level"], "1970", "9999").some((p) => p.value === 12), "site B's copy never reaches history once site A owns the id");

    // Site B losing its uplink does not touch what site A owns.
    await d.b.down();
    await until(() => d.cache.read("pump:p7/value")?.quality === "Uncertain" || !d.mb.connected);
    assert.equal(d.cache.read("tank:t101/level")!.quality, "Good");
  } finally { await d.stop(); }
});

test("the site's namespaces, relationship types and schemas are mounted as the site states them", async () => {
  const d = await diamond();
  try {
    assert.deepEqual(d.model.namespaces(), [{ uri: "https://example.com/i3x/synthetic/1.0", name: "Synthetic", version: "1.0" }], "each URI once");
    assert.deepEqual(d.model.relationshipTypes().sort(), [["MonitoredBy", "Monitors"], ["Monitors", "MonitoredBy"]]);
    const alarm = d.model.types().find((t) => t.id === "type:alarm")!;
    assert.deepEqual(alarm.schema, { type: ["string", "null"] }, "the union survives; a rebuilt schema would drop null");
  } finally { await d.stop(); }
});

test("history of a mounted element is read from its owner, including points from before the mirror started", async () => {
  const d = await diamond();
  try {
    const from = new Date(Date.now() - 3600_000).toISOString(), to = new Date(Date.now() + 1000).toISOString();
    const pts = await d.ma.readHistory(["tank:t101", "alarm:t101-high"], from, to);
    assert.deepEqual(pts.filter((p) => p.attributeId === "tank:t101/level").map((p) => p.value), [41.5]);
    assert.deepEqual(pts.filter((p) => p.attributeId === "alarm:t101-high/value").map((p) => p.value), ["normal"]);

    // A composite element whose history comes back as a bare number cannot be mapped; refuse, never drop.
    d.a.set("tank:t101", 7);
    await assert.rejects(d.ma.readHistory(["tank:t101"], from, to), /do not match the element's type/);

    await d.a.down();
    await until(() => !d.ma.connected);
    await assert.rejects(d.ma.readHistory(["alarm:t101-high"], from, to), /uplink down/);
  } finally { await d.stop(); }
});

test("a site that refuses a history read fails it; it never answers an empty series", async () => {
  const d = await diamond({ refuseHistory: true });
  try {
    await assert.rejects(d.ma.readHistory(["tank:t101"], new Date(0).toISOString(), new Date().toISOString()), /historian offline/);
  } finally { await d.stop(); }
});
