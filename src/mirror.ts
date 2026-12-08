// Mirror one i3X 1.0 server (a site) into an enterprise view, over plain i3X.
// This is the enterprise tier of the i3X Nexus Profile (LNS Research,
// https://github.com/LNS-Research/i3x-nexus-profile).
//
// The mirror uses the same contract any client uses: it reads the site's types and
// objects, subscribes to all of them, and holds the stream open. Nothing here needs
// the site to know it is being mirrored, so an i3X server from any vendor can be
// mounted.
//
// While the uplink is up, values arrive on the stream and go into the cache and
// the local history store. When it drops, every mirrored value goes Uncertain:
// the enterprise view shows the site's last values and says they are not live. It
// never shows them Good and never blanks them.
//
// On reconnect the gap since the outage began is replayed in priority order: P0
// elements first (alarms and quality: history, then current), then records (P2:
// their versions), then the latest P1 values, then P3, which is the realtime
// history backfill. Replay is pulled with ordinary i3X history and value reads, so
// the site serves it like any other client request, under its own load rules.
//
// Several mirrors can feed one model. Where two sites serve the same element id, the
// model says which owns it (MirrorModel.ownerOf), and only the owner's mirror writes
// that id's values, replays it and subscribes to it. History of a mounted element is
// read from its owner (readHistory), because the site's history reaches back further
// than the mirror has been running.

import type { MirrorCache, MirrorHistory, MirrorModel } from "./stores";
import type { NamespaceDef, ObjectDef, PriorityClass, RelationshipTypeDef, TypeDef, VQT } from "./types";

export interface UpstreamDef {
  id: string;
  /** The site's i3X base URL, e.g. https://site-a.example/v1 */
  url: string;
  /** The mirror's own read credential at the site. */
  token: string;
  /**
   * Replay class per type id. A site that publishes `priorityByType` in its /info
   * extension (as an i3X Nexus does) needs none; anything not classified is P1.
   */
  priorityByType?: Record<string, PriorityClass>;
  /** Wait between reconnect attempts (default 2 s). */
  retryMs?: number;
}

export interface MirrorTargets { model: MirrorModel; cache: MirrorCache; history: MirrorHistory }

type Json = any;

const CHUNK = 500;

export class UpstreamMirror {
  connected = false;
  private abort: AbortController | null = null;
  private paused = false;
  private stopped = false;
  private downSince: number | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private attrsOf = new Map<string, string[]>();   // object id → attribute names
  private scalar = new Set<string>();                // objects served as a scalar `value`
  private priority = new Map<string, PriorityClass>();
  /** What the last reconnect replayed, in order. */
  replayLog: Array<{ phase: PriorityClass; elements: number; points: number }> = [];

  private model: MirrorModel;
  private cache: MirrorCache;
  private history: MirrorHistory;

  constructor(private up: UpstreamDef, t: MirrorTargets) {
    this.model = t.model; this.cache = t.cache; this.history = t.history;
  }

  async start() { await this.connect(); }

  stop() {
    this.stopped = true;
    this.abort?.abort();
    if (this.retryTimer) clearTimeout(this.retryTimer);
  }

  /** Cut the uplink and keep it cut (maintenance, tests) / restore it. */
  pause() { this.paused = true; this.abort?.abort(); }
  resume() { this.paused = false; void this.connect(); }

  private async call(method: string, path: string, body?: unknown): Promise<Json> {
    const r = await fetch(this.up.url + path, {
      method, signal: AbortSignal.timeout(20_000),
      headers: { authorization: `Bearer ${this.up.token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`${method} ${path}: HTTP ${r.status}`);
    return r.json();
  }

  private scheduleRetry() {
    if (this.stopped || this.paused || this.retryTimer) return;
    this.retryTimer = setTimeout(() => { this.retryTimer = null; void this.connect(); }, this.up.retryMs ?? 2_000);
  }

  private wentDown() {
    if (this.connected) {
      this.connected = false;
      this.downSince = Date.now();
      // Last values stay readable, marked not live.
      for (const [obj, attrs] of this.attrsOf) if (this.owns(obj)) for (const a of attrs) this.cache.mark(`${obj}/${a}`, "Uncertain");
    }
    this.scheduleRetry();
  }

  private async connect() {
    if (this.stopped || this.paused) return;
    try {
      await this.loadModel();
      const since = this.downSince;
      await this.subscribeAndStream(since);
    } catch {
      this.wentDown();
    }
  }

  private async loadModel() {
    // Namespaces and relationship types are mounted too, so a client sees the site's own
    // (CESMII EXP-05, EXP-19). A server that does not serve them mounts none.
    const optional = (path: string) => this.call("GET", path).catch(() => ({ result: [] }));
    const [info, types, objects, namespaces, relTypes] = await Promise.all([
      this.call("GET", "/info"),
      this.call("GET", "/objecttypes"),
      this.call("GET", "/objects?includeMetadata=true"),
      optional("/namespaces"),
      optional("/relationshiptypes"),
    ]);
    const byType: Record<string, PriorityClass> = { ...(info.result?.["x-nexus"]?.priorityByType ?? {}), ...(this.up.priorityByType ?? {}) };
    const tdefs: TypeDef[] = [];
    for (const t of types.result as Json[]) {
      const schema = t.schema ?? {};
      const isObj = schema.type === "object" && schema.properties;
      const attributes = isObj
        ? Object.entries(schema.properties as Record<string, Json>).map(([name, s]) => ({ name, dataType: jsonType(s.type) }))
        : [{ name: "value", dataType: jsonType(schema.type) }];
      tdefs.push({ id: t.elementId, name: t.displayName, namespaceUri: t.namespaceUri, kind: "mounted", attributes, priority: byType[t.elementId] ?? "P1",
        // The site's schema is kept verbatim: a rebuilt one loses unions, formats and nullability.
        ...(t.schema ? { schema: t.schema, version: t.version ?? null } : {}) });
    }
    const tmap = new Map(tdefs.map((t) => [t.id, t]));
    const odefs: ObjectDef[] = [];
    this.attrsOf.clear(); this.scalar.clear(); this.priority.clear();
    for (const o of objects.result as Json[]) {
      const t = tmap.get(o.typeElementId);
      if (!t) continue;
      const rel: Record<string, string[]> = {};
      for (const [k, v] of Object.entries((o.metadata?.relationships ?? {}) as Record<string, string[]>)) {
        if (k !== "HasParent" && k !== "HasChildren") rel[k] = v;
      }
      odefs.push({ id: o.elementId, name: o.displayName, typeId: t.id, parentId: o.parentId ?? null, relationships: rel, upstream: this.up.id });
      this.attrsOf.set(o.elementId, t.attributes.map((a) => a.name));
      if (t.attributes.length === 1 && t.attributes[0].name === "value") this.scalar.add(o.elementId);
      this.priority.set(o.elementId, t.priority ?? "P1");
    }
    // Media and folder types are mirrored as references and structure; their bytes stay at the site.
    const ns: NamespaceDef[] = ((namespaces.result ?? []) as Json[]).filter((n) => typeof n?.uri === "string")
      .map((n) => ({ uri: n.uri, name: n.displayName ?? n.name ?? n.uri, ...(typeof n.version === "string" ? { version: n.version } : {}) }));
    const rels: RelationshipTypeDef[] = ((relTypes.result ?? []) as Json[]).filter((r) => typeof r?.elementId === "string")
      .map((r) => [r.elementId, typeof r.reverseOf === "string" ? r.reverseOf : r.elementId]);
    this.model.mount(this.up.id, tdefs, odefs, ns, rels);
    // Declared once ownership is settled, so an id another site owns keeps that site as its source.
    for (const id of this.ownedIds()) for (const a of this.attrsOf.get(id)!) this.cache.declare(`${id}/${a}`, this.up.id);
  }

  /** Elements this site serves and owns in the model; an id another site owns is never written from this one. */
  owns(elementId: string): boolean {
    if (!this.attrsOf.has(elementId)) return false;
    return this.model.ownerOf ? this.model.ownerOf(elementId) === this.up.id : true;
  }
  private ownedIds() { return [...this.attrsOf.keys()].filter((id) => this.owns(id)); }

  /** One i3X value (scalar or composite) as attribute points; `raw` is the attribute's value as served. */
  private points(elementId: string, value: unknown, quality: VQT["quality"], timestamp: string): Array<VQT & { raw: unknown }> {
    return (this.attrsOf.get(elementId) ?? []).map((a) => {
      const v = this.scalar.has(elementId) ? value : (value && typeof value === "object" ? (value as Record<string, unknown>)[a] : null);
      return { attributeId: `${elementId}/${a}`, value: (v ?? null) as VQT["value"], quality, timestamp, raw: v };
    });
  }

  private apply(u: { elementId: string; value: unknown; quality: VQT["quality"]; timestamp: string }, toHistory = true) {
    if (!this.owns(u.elementId)) return;
    const pts: VQT[] = [];
    for (const p of this.points(u.elementId, u.value, u.quality, u.timestamp)) {
      this.cache.set(p.attributeId, p.value, p.quality, p.timestamp);
      if (toHistory && p.raw !== null && p.raw !== undefined) pts.push({ attributeId: p.attributeId, value: p.value, quality: p.quality, timestamp: p.timestamp });
    }
    if (pts.length) this.history.append(pts);
  }

  /**
   * History of mounted elements, read from the site. The site's history goes back further
   * than this mirror has been running, so the local store would answer with a series that
   * looks complete and is not. A site that is unreachable, refuses an element, or returns
   * values that do not fit the element's type fails the read: it never answers an empty or
   * partial series, which a client would read as "nothing happened".
   */
  async readHistory(elementIds: string[], from: string, to: string, maxPoints = Number.POSITIVE_INFINITY): Promise<VQT[]> {
    if (!this.connected) throw new Error(`${this.up.id}: uplink down; the site's history is not reachable`);
    const out: VQT[] = [];
    for (let i = 0; i < elementIds.length && out.length < maxPoints; i += CHUNK) {
      const r = await this.call("POST", "/objects/history", { elementIds: elementIds.slice(i, i + CHUNK), startTime: from, endTime: to });
      for (const row of r.results ?? []) {
        if (!row.success) throw new Error(`${row.elementId}: ${row.responseDetail?.detail ?? row.responseDetail?.title ?? "history refused by the site"}`);
        for (const v of row.result?.values ?? []) {
          if (!this.scalar.has(row.elementId) && v.value !== null && v.value !== undefined && typeof v.value !== "object") {
            throw new Error(`${row.elementId}: the site returned history values that do not match the element's type (a ${typeof v.value} where its type is an object)`);
          }
          for (const p of this.points(row.elementId, v.value, v.quality, v.timestamp)) {
            if (p.raw !== null && p.raw !== undefined) out.push({ attributeId: p.attributeId, value: p.value, quality: p.quality, timestamp: p.timestamp });
          }
        }
      }
    }
    return out.slice(0, maxPoints);
  }

  private async replay(sinceMs: number) {
    this.replayLog = [];
    const from = new Date(sinceMs - 1_000).toISOString();
    const to = new Date().toISOString();
    const ids = this.ownedIds();
    const of = (c: PriorityClass) => ids.filter((id) => this.priority.get(id) === c);
    const historyOf = async (els: string[]) => {
      let points = 0;
      for (let i = 0; i < els.length; i += CHUNK) {
        const r = await this.call("POST", "/objects/history", { elementIds: els.slice(i, i + CHUNK), startTime: from, endTime: to });
        for (const row of r.results ?? []) {
          if (!row.success) continue;
          for (const v of row.result.values ?? []) { this.apply({ elementId: row.elementId, ...v }, true); points++; }
        }
      }
      return points;
    };
    const current = async (els: string[]) => {
      for (let i = 0; i < els.length; i += CHUNK) {
        const r = await this.call("POST", "/objects/value", { elementIds: els.slice(i, i + CHUNK) });
        for (const row of r.results ?? []) if (row.success) this.apply({ elementId: row.elementId, ...row.result }, false);
      }
    };
    const p0 = of("P0");
    this.replayLog.push({ phase: "P0", elements: p0.length, points: await historyOf(p0) });
    await current(p0);
    const p2 = of("P2");
    this.replayLog.push({ phase: "P2", elements: p2.length, points: await historyOf(p2) });
    await current(p2);
    const p1 = [...of("P1"), ...of("P3")];
    await current(p1);
    this.replayLog.push({ phase: "P1", elements: p1.length, points: 0 });
    this.replayLog.push({ phase: "P3", elements: p1.length, points: await historyOf(p1) });
  }

  private async subscribeAndStream(downSince: number | null) {
    const clientId = `mirror:${this.up.id}`;
    // Only what this site owns in the model; an id another site owns is not subscribed here.
    const ids = this.ownedIds();
    const sub = (await this.call("POST", "/subscriptions", { clientId, displayName: "enterprise mirror" })).result.subscriptionId;
    for (let i = 0; i < ids.length; i += 5_000) {
      await this.call("POST", "/subscriptions/register", { clientId, subscriptionId: sub, elementIds: ids.slice(i, i + 5_000), maxDepth: 1 });
    }
    this.abort = new AbortController();
    const r = await fetch(this.up.url + "/subscriptions/stream", {
      method: "POST", signal: this.abort.signal,
      headers: { authorization: `Bearer ${this.up.token}`, "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify({ clientId, subscriptionId: sub }),
    });
    if (!r.ok || !r.body) throw new Error(`stream: HTTP ${r.status}`);
    // Replay what was missed, then go live. Values arriving on the stream meanwhile are newer and win.
    if (downSince !== null) await this.replay(downSince);
    else await this.replayCurrent(ids);
    this.connected = true;
    this.downSince = null;
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    void (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const event = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const data = event.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
            if (!data) continue;
            for (const u of JSON.parse(data) as Json[]) this.apply(u, true);
          }
        }
      } catch { /* aborted or dropped */ }
      // Best effort: free the site's subscription slot.
      void this.call("POST", "/subscriptions/delete", { clientId, subscriptionIds: [sub] }).catch(() => {});
      this.wentDown();
    })();
  }

  private async replayCurrent(ids: string[]) {
    for (let i = 0; i < ids.length; i += CHUNK) {
      const r = await this.call("POST", "/objects/value", { elementIds: ids.slice(i, i + CHUNK) });
      for (const row of r.results ?? []) if (row.success) this.apply({ elementId: row.elementId, ...row.result }, true);
    }
  }

  /**
   * Forward a write batch to the site, with the caller's own credential. The site
   * authorises it exactly as it would a direct write; the mirror decides nothing.
   */
  async forward(path: string, body: unknown, authorization: string | undefined, idempotencyKey?: string) {
    const r = await fetch(this.up.url + path, {
      method: "PUT", signal: AbortSignal.timeout(10_000),
      headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}), ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}) },
      body: JSON.stringify(body ?? {}),
    });
    return { status: r.status, text: await r.text(), headers: r.headers };
  }
}

function jsonType(t: unknown): TypeDef["attributes"][number]["dataType"] {
  const s = Array.isArray(t) ? t.find((x) => x !== "null") : t;
  return (["number", "integer", "string", "boolean", "object", "array"].includes(s as string) ? s : "string") as never;
}
