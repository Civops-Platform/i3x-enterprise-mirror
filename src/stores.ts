// What the mirror writes into, as three small interfaces, and a minimal in-memory
// implementation of each. A host with its own last-value cache, history store or
// address space implements the interface instead.

import { EventEmitter } from "node:events";
import type { NamespaceDef, ObjectDef, Quality, RelationshipTypeDef, TypeDef, VQT } from "./types";

export interface MirrorCache {
  /** An attribute exists before its first value, so it reads GoodNoData rather than not found. */
  declare(attributeId: string, upstreamId: string): void;
  set(attributeId: string, value: VQT["value"], quality: Quality, timestamp: string): void;
  /** Quality changes with no new value: the uplink dropped. The last value is kept. */
  mark(attributeId: string, quality: Quality): void;
}

export interface MirrorHistory {
  append(points: VQT[]): void;
}

export interface MirrorModel {
  /** Replace everything mounted from this upstream. */
  mount(upstreamId: string, types: TypeDef[], objects: ObjectDef[], namespaces?: NamespaceDef[], relationshipTypes?: RelationshipTypeDef[]): void;
  /**
   * The upstream that owns an element id. Where several upstreams serve the same id, a
   * mirror applies values, replays and subscribes only for the ids it owns. A model
   * without it lets every mirror own everything it serves.
   */
  ownerOf?(elementId: string): string | undefined;
}

export interface CachedValue { value: VQT["value"]; quality: Quality; timestamp: string }

/**
 * Last values. A value never becomes a different value on its own: losing the
 * uplink can only make it worse-quality, and Bad is never upgraded by a mark.
 */
export class LastValueCache extends EventEmitter implements MirrorCache {
  private values = new Map<string, CachedValue>();
  private declared = new Set<string>();

  declare(attributeId: string, _upstreamId: string) { this.declared.add(attributeId); }

  set(attributeId: string, value: VQT["value"], quality: Quality, timestamp: string) {
    const current = { value, quality, timestamp };
    this.values.set(attributeId, current);
    this.emit("change", attributeId, current);
  }

  mark(attributeId: string, quality: Quality) {
    const prev = this.values.get(attributeId);
    if (!prev) {
      // Never received a value: there is nothing to keep, and null at this quality is the truth.
      this.set(attributeId, null, quality, new Date().toISOString());
      return;
    }
    if (prev.quality === quality || prev.quality === "Bad" || (quality === "Uncertain" && prev.quality !== "Good")) return;
    this.values.set(attributeId, { ...prev, quality });
    this.emit("change", attributeId, { ...prev, quality });
  }

  read(attributeId: string): VQT | null {
    const v = this.values.get(attributeId);
    if (v) return { attributeId, ...v };
    return this.declared.has(attributeId) ? { attributeId, value: null, quality: "GoodNoData", timestamp: new Date().toISOString() } : null;
  }
}

/** A bounded in-memory window per attribute (default 24 h, 10,000 points), kept in time order. */
export class MemoryHistory implements MirrorHistory {
  private series = new Map<string, VQT[]>();
  constructor(private o: { windowMs?: number; maxPerAttribute?: number } = {}) {}

  append(points: VQT[]) {
    const windowMs = this.o.windowMs ?? 24 * 3600_000, maxPer = this.o.maxPerAttribute ?? 10_000;
    for (const p of points) {
      let s = this.series.get(p.attributeId);
      if (!s) { s = []; this.series.set(p.attributeId, s); }
      // Out-of-order points (backfill after an outage) are inserted in place, so reads stay ordered.
      if (s.length && s[s.length - 1].timestamp > p.timestamp) s.splice(s.findIndex((x) => x.timestamp > p.timestamp), 0, p);
      else s.push(p);
      const cutoff = new Date(Date.now() - windowMs).toISOString();
      let drop = 0;
      while (drop < s.length && s[drop].timestamp < cutoff) drop++;
      if (s.length - drop > maxPer) drop = s.length - maxPer;
      if (drop) s.splice(0, drop);
    }
  }

  read(attributeIds: readonly string[], from: string, to: string): VQT[] {
    return attributeIds.flatMap((id) => (this.series.get(id) ?? []).filter((p) => p.timestamp >= from && p.timestamp <= to));
  }
}

/**
 * The mounted address space: every upstream's types and objects, and which upstream owns
 * each element. Where two upstreams serve the same element id (one site re-serving part of
 * another's address space, say), exactly one owns it: the first in `precedence`, then the
 * order upstreams were first mounted. The other copy is not listed, and `shadowed()` says
 * which ids an upstream lost, so a duplicate is visible rather than silent.
 */
export class MountedModel implements MirrorModel {
  private mounts = new Map<string, { types: TypeDef[]; objects: ObjectDef[]; namespaces: NamespaceDef[]; relationshipTypes: RelationshipTypeDef[] }>();
  private owner = new Map<string, string>();
  private shadowed_ = new Map<string, { objects: string[]; types: string[] }>();
  private owned: ObjectDef[] = [];
  private ownedTypes: TypeDef[] = [];

  /** `precedence`: upstream ids, highest first. Upstreams not listed follow, in mount order. */
  constructor(private o: { precedence?: string[] } = {}) {}

  mount(upstreamId: string, types: TypeDef[], objects: ObjectDef[], namespaces: NamespaceDef[] = [], relationshipTypes: RelationshipTypeDef[] = []) {
    this.mounts.set(upstreamId, { types, objects, namespaces, relationshipTypes });
    this.resolve();
  }

  private order(): string[] {
    const p = this.o.precedence ?? [];
    return [...p.filter((id) => this.mounts.has(id)), ...[...this.mounts.keys()].filter((id) => !p.includes(id))];
  }

  private resolve() {
    this.owner = new Map(); this.shadowed_ = new Map(); this.owned = []; this.ownedTypes = [];
    const typeSeen = new Set<string>();
    for (const up of this.order()) {
      const m = this.mounts.get(up)!;
      const lost = { objects: [] as string[], types: [] as string[] };
      for (const o of m.objects) {
        if (this.owner.has(o.id)) { lost.objects.push(o.id); continue; }
        this.owner.set(o.id, up); this.owned.push(o);
      }
      for (const t of m.types) {
        if (typeSeen.has(t.id)) { lost.types.push(t.id); continue; }
        typeSeen.add(t.id); this.ownedTypes.push(t);
      }
      this.shadowed_.set(up, lost);
    }
  }

  objects(): ObjectDef[] { return [...this.owned]; }
  types(): TypeDef[] { return [...this.ownedTypes]; }
  /** Every upstream's namespaces, each URI once. */
  namespaces(): NamespaceDef[] {
    const seen = new Map<string, NamespaceDef>();
    for (const up of this.order()) for (const n of this.mounts.get(up)!.namespaces) if (!seen.has(n.uri)) seen.set(n.uri, n);
    return [...seen.values()];
  }
  /** Every relationship type the upstreams' edges use, each id once. */
  relationshipTypes(): RelationshipTypeDef[] {
    const seen = new Map<string, RelationshipTypeDef>();
    for (const up of this.order()) for (const r of this.mounts.get(up)!.relationshipTypes) if (!seen.has(r[0])) seen.set(r[0], r);
    return [...seen.values()];
  }
  /** The upstream that owns an element, for forwarding a write or a history read to it. */
  ownerOf(elementId: string): string | undefined { return this.owner.get(elementId); }
  /** The ids an upstream serves that another upstream owns here. */
  shadowed(upstreamId: string): { objects: string[]; types: string[] } { return this.shadowed_.get(upstreamId) ?? { objects: [], types: [] }; }
}
