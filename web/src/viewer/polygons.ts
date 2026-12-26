// Polygon layers with level of detail (milestone 6, decision D6), chosen
// per polygon by on-screen size: a polygon whose bounding box covers at
// least `minShapePx`^2 screen px (at the start of the shown level) is drawn
// as a shape, a smaller one as a dot at its bounding-box centre. So large
// tissue regions stay shapes at fit while cells turn into dots. At levels 0
// and 1 (CONTOUR_MAX_LEVEL) every polygon is a shape, whatever its size.
//
// Shown level <= the layer's polygon_max_level (3): polygon tiles
// (`polygon-tile` v1) are fetched whole on the level-3 grid (4096 x 4096
// level-0 px per tile), whatever the zoom, and split on the client, so a
// zoom or cutoff change there needs no refetch.
//
// Zoomed out: on the grid of the shown level, polygon tiles with
// `min_area` (only the large polygons) and centroid tiles with `max_area`
// (centres of the others; each object in one tile), the same cutoff, so
// nothing is fetched twice (contract 1.5.0).
//
// A polygon comes in every polygon tile its bounding box meets, so the
// tiles in view (plus a one-tile ring) are merged into one set of buffers
// per group with each polygon once, rebuilt when that set of tiles or the
// cutoff changes. Large regions are never lost and nothing is drawn twice.
//
// Polygons with many vertices (tissue outlines with thousands of holes) are
// left out of the tiles (`max_vertices`, contract 1.8.0) and fetched once by
// id, however many tiles they meet; merging treats them as one more tile.
//
// Requests share one small limit over all layers (annqueue.ts). Those the
// view no longer needs are aborted, failed ones tried again a few times.
//
// Polygons are drawn one SolidPolygonLayer (fill, server triangles) and one
// PathLayer (outline rings) per group: DataFilterExtension categories draw
// nothing on binary SolidPolygonLayer data (S3), and per-group layers make
// toggles and colour changes prop changes, with no buffer rewrite. Centres
// are one point layer (PointBuffers), sized by the point bands.

import type { Layer } from "@deck.gl/core";
import { PathLayer, SolidPolygonLayer } from "@deck.gl/layers";
import { tableFromIPC } from "apache-arrow";
import { authHeaders, type ImageInfo, type LayerInfo } from "../api";
import { groupColor, levelAt, rgb, type AnnSource, type AnnStyle, type DrawContext, type ObjectPick } from "./annstyle";
import { bboxCentre, listColumn, pathData, type GroupPaths } from "./lines";
import { PointBuffers } from "./points";
import { annotationQueue, type RequestQueue } from "./annqueue";
import type { View } from "./viewer";

const TILE = 512;
const MAX_CACHED = 400;
/** polygons with more vertices are fetched once by id instead of with every tile */
const MAX_TILE_VERTICES = 1000;
/** large polygons asked for together: up to this many vertices (a larger one goes alone) and ids */
const BATCH_VERTICES = 100_000;
const BATCH_IDS = 50;
/** tries of a failing request, with a pause of RETRY_MS, then twice that, ... between them */
const MAX_TRIES = 4;
const RETRY_MS = 500;

interface ShapeTile {
  kind: "shapes";
  n: number;
  ids: BigInt64Array;
  groups: Uint16Array;
  coords: { offsets: Int32Array; values: Float32Array };
  holes: { offsets: Int32Array; values: Uint32Array };
  tris: { offsets: Int32Array; values: Uint32Array };
  /** bounding box of each polygon's exterior ring: area (level-0 px^2) and centre, made on first use */
  box?: { area: Float64Array; cx: Float32Array; cy: Float32Array };
}

interface CentreTile {
  kind: "centres";
  n: number;
  ids: BigInt64Array;
  groups: Uint16Array;
  x: Float32Array;
  y: Float32Array;
}

type Tile = ShapeTile | CentreTile;

type State = "queued" | "loading" | "ready" | "error";

/** Something to fetch: a tile (`key`) or one large polygon (`id`). */
interface Entry {
  state: State;
  tile?: Tile;
  tries: number;
  /** set while loading; batched large polygons share one */
  ac?: AbortController;
}

interface TileEntry extends Entry {
  key: string;
  used: number;
  /** large polygons left out of the tile */
  large: number[];
}

interface LargeEntry extends Entry {
  id: number;
  vertices: number;
}

/** Polygons of one group, merged: rings drawn as outlines share the vertex buffer. */
interface GroupShapes {
  group: number;
  count: number;
  positions: Float32Array;
  /** vertex start of each polygon, length count + 1 */
  starts: Uint32Array;
  /** global triangle indices */
  indices: Uint32Array;
  objectIds: Float64Array;
  /** rings as paths (exterior and holes) */
  rings: GroupPaths;
  /** polygon of each ring */
  ringPolygon: Uint32Array;
  /** first ring of each polygon, length count + 1 */
  polygonRings: Uint32Array;
  fillData?: object;
  /** the rings with their first vertex repeated, for drawing (made on first use) */
  outline?: GroupPaths;
}

/** Rings closed by repeating their first vertex. deck closes `_pathType: "loop"`
 * paths only when it normalizes them, which it skips for binary data, so the
 * last-to-first edge would be missing. */
function closedRings(r: GroupPaths): GroupPaths {
  const positions = new Float32Array(r.positions.length + 2 * r.count);
  const starts = new Uint32Array(r.count + 1);
  let v = 0;
  for (let i = 0; i < r.count; i++) {
    const a = r.starts[i], b = r.starts[i + 1];
    starts[i] = v;
    positions.set(r.positions.subarray(2 * a, 2 * b), 2 * v);
    v += b - a;
    positions[2 * v] = r.positions[2 * a];
    positions[2 * v + 1] = r.positions[2 * a + 1];
    v++;
  }
  starts[r.count] = v;
  return { group: r.group, positions, starts, objectIds: r.objectIds, count: r.count };
}

/** A tile, and the [id, vertices] of the large polygons left out of it. */
function parse(buf: Uint8Array): { tile: Tile; omitted: [number, number][] } {
  const t = tableFromIPC(buf);
  const schema = t.schema.metadata.get("schema");
  const ids = t.getChild("object_id")!.toArray() as BigInt64Array;
  const groups = t.getChild("group")!.toArray() as Uint16Array;
  if (schema === "polygon-tile" || schema === "polygon-set")
    return { tile: { kind: "shapes", n: t.numRows, ids, groups, coords: listColumn<Float32Array>(t, "coords"),
                     holes: listColumn<Uint32Array>(t, "holes"), tris: listColumn<Uint32Array>(t, "triangles") },
             omitted: JSON.parse(t.schema.metadata.get("omitted") ?? "[]") };
  if (schema === "centroid-tile")
    return { tile: { kind: "centres", n: t.numRows, ids, groups, x: t.getChild("x")!.toArray() as Float32Array,
                     y: t.getChild("y")!.toArray() as Float32Array }, omitted: [] };
  throw new Error(`unexpected tile schema ${schema}`);
}

const NO_TILE: CentreTile = { kind: "centres", n: 0, ids: new BigInt64Array(0), groups: new Uint16Array(0),
                              x: new Float32Array(0), y: new Float32Array(0) };

/** One polygon of a shape tile, as a tile (sharing its buffers). */
function row(t: ShapeTile, j: number): ShapeTile {
  const one = <T,>(c: { offsets: Int32Array; values: T }) => ({ offsets: c.offsets.subarray(j, j + 2), values: c.values });
  return { kind: "shapes", n: 1, ids: t.ids.subarray(j, j + 1), groups: t.groups.subarray(j, j + 1),
           coords: one(t.coords), holes: one(t.holes), tris: one(t.tris) };
}

/** Bounding boxes of a shape tile's polygons (exterior rings). */
function boxes(t: ShapeTile) {
  if (t.box) return t.box;
  const area = new Float64Array(t.n), cx = new Float32Array(t.n), cy = new Float32Array(t.n);
  const v = t.coords.values;
  for (let j = 0; j < t.n; j++) {
    const c0 = t.coords.offsets[j], h = t.holes.offsets[j];
    const c1 = t.holes.offsets[j + 1] > h ? c0 + 2 * t.holes.values[h] : t.coords.offsets[j + 1];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = c0; i < c1; i += 2) {
      x0 = Math.min(x0, v[i]); x1 = Math.max(x1, v[i]);
      y0 = Math.min(y0, v[i + 1]); y1 = Math.max(y1, v[i + 1]);
    }
    area[j] = (x1 - x0) * (y1 - y0);
    cx[j] = (x0 + x1) / 2; cy[j] = (y0 + y1) / 2;
  }
  return (t.box = { area, cx, cy });
}

/** Up to this shown level every polygon is a shape: dots there hid the contours next to them. */
export const CONTOUR_MAX_LEVEL = 1;

/** Bounding-box area (level-0 px^2) from which a polygon is drawn as a shape at a shown level. */
export function shapeCutoff(minShapePx: number, level: number): number {
  return level <= CONTOUR_MAX_LEVEL ? 0 : (minShapePx * 2 ** level) ** 2;
}

export class PolygonSource implements AnnSource {
  onChange?: () => void;
  /** for measurements */
  stats = { tiles: 0, polygons: 0, shapes: 0, centres: 0, rebuildMs: 0, rebuilds: 0, pending: 0 };
  private entries = new Map<string, TileEntry>();
  /** large polygons by object id, kept while a cached tile lists them */
  private large = new Map<number, LargeEntry>();
  private needed: string[] = [];
  private neededKey = "";
  /** current bbox-area cutoff, level-0 px^2 */
  private cutoff = 0;
  private clock = 0;
  private destroyed = false;
  private scheduled = false;
  private shapes: GroupShapes[] = [];
  private centres: PointBuffers | null = null;
  private drawn = false;
  /** objects drawn by the edit overlay instead */
  private hidden: ReadonlySet<number> = new Set();
  private hiddenVersion = 0;

  constructor(readonly info: LayerInfo, private requests: RequestQueue = annotationQueue) {
    requests.add(this);
  }

  setHidden(ids: ReadonlySet<number>, version: number) {
    if (version === this.hiddenVersion) return;
    this.hidden = ids;
    this.hiddenVersion = version;
    if (this.drawn) this.schedule();
  }

  get layerId() {
    return this.info.id;
  }

  setView(view: View, image: ImageInfo, style: AnnStyle) {
    const level = levelAt(view.zoom), pml = this.info.polygon_max_level;
    const cutoff = shapeCutoff(style.minShapePx, level);
    // zoomed in: whole level-3 tiles, split here; zoomed out: split by the server
    const split = level > pml;
    const grid = split ? Math.min(level, image.levels.length - 1) : pml;
    const side = TILE * 2 ** grid, s = 2 ** view.zoom;
    const cols = Math.ceil(image.width / side), rows = Math.ceil(image.height / side);
    const c0 = Math.max(0, Math.floor((view.x - view.width / 2 / s) / side) - 1);
    const c1 = Math.min(cols - 1, Math.floor((view.x + view.width / 2 / s) / side) + 1);
    const r0 = Math.max(0, Math.floor((view.y - view.height / 2 / s) / side) - 1);
    const r1 = Math.min(rows - 1, Math.floor((view.y + view.height / 2 / s) / side) + 1);
    const key = `${grid}/${c0}-${c1}/${r0}-${r1}/${cutoff}`;
    if (key === this.neededKey) return;
    this.neededKey = key;
    this.cutoff = cutoff;
    const cc = (c0 + c1) / 2, rc = (r0 + r1) / 2, want: [string, number][] = [];
    const queries = split ? [`?min_area=${cutoff}`, `?max_area=${cutoff}`] : [""];
    for (let c = c0; c <= c1; c++)
      for (let r = r0; r <= r1; r++)
        for (const q of queries) want.push([`${grid}/${c}/${r}${q}`, (c - cc) ** 2 + (r - rc) ** 2]);
    want.sort((a, b) => a[1] - b[1]);
    this.needed = want.map(([k]) => k);
    const t = ++this.clock, keep = new Set(this.needed);
    for (const k of this.needed) {
      const e = this.entries.get(k);
      if (!e) this.entries.set(k, { key: k, state: "queued", used: t, large: [], tries: 0 });
      else {
        // given up on earlier, back in view: try again
        if (e.state === "error" && e.used < t - 1) this.retry(e);
        e.used = t;
      }
    }
    // tiles no longer in view are not fetched, or their request is aborted (they are asked for again if needed)
    for (const [k, e] of this.entries)
      if (!keep.has(k) && (e.state === "queued" || e.state === "loading")) {
        this.entries.delete(k);
        e.ac?.abort();
      }
    this.evict(keep);
    this.dropLarge();
    this.requests.pump();
    this.count();
    this.schedule();
  }

  private evict(keep: Set<string>) {
    if (this.entries.size <= MAX_CACHED) return;
    const old = [...this.entries.values()].filter((e) => !keep.has(e.key)).sort((a, b) => a.used - b.used);
    for (const e of old.slice(0, this.entries.size - MAX_CACHED)) this.entries.delete(e.key);
  }

  /** Large polygons listed by the tiles in view, nearest tiles first. */
  private neededLarge(): LargeEntry[] {
    const ids = new Set(this.needed.flatMap((k) => this.entries.get(k)?.large ?? []));
    return [...ids].map((id) => this.large.get(id)!);
  }

  /** Stop fetching large polygons not in view, and forget those no cached tile lists. */
  private dropLarge() {
    const need = new Set(this.neededLarge());
    // a batch is aborted when none of its polygons is needed
    const busy = new Set([...need].map((e) => e.ac).filter(Boolean));
    for (const e of this.large.values())
      if (e.state === "loading" && !busy.has(e.ac)) {
        e.ac!.abort();
        this.requeue(e);
      } else if (e.state === "error" && e.tries >= MAX_TRIES && need.has(e)) this.retry(e);
    const listed = new Set([...this.entries.values()].flatMap((e) => e.large));
    for (const id of this.large.keys()) if (!listed.has(id)) this.large.delete(id);
  }

  private requeue(e: Entry) {
    e.state = "queued";
    e.ac = undefined;
  }

  private retry(e: Entry) {
    e.tries = 0;
    this.requeue(e);
  }

  /** The most wanted request: tiles from the centre outward, then large polygons (called by the queue). */
  next(): Promise<void> | null {
    if (this.destroyed) return null;
    for (const k of this.needed) {
      const e = this.entries.get(k);
      if (e?.state !== "queued") continue;
      const url = `tiles/${k}${k.includes("max_area") ? "" : `${k.includes("?") ? "&" : "?"}max_vertices=${MAX_TILE_VERTICES}`}`;
      return this.fetch([e], url, (r) => {
        e.tile = r?.tile ?? NO_TILE;
        for (const [id, vertices] of r?.omitted ?? []) {
          e.large.push(id);
          if (!this.large.has(id)) this.large.set(id, { id, vertices, state: "queued", tries: 0 });
        }
      });
    }
    const batch: LargeEntry[] = [];
    let n = 0;
    for (const e of this.neededLarge()) {
      if (e.state !== "queued") continue;
      if (batch.length && n + e.vertices > BATCH_VERTICES) continue;
      batch.push(e);
      n += e.vertices;
      if (batch.length === BATCH_IDS) break;
    }
    if (!batch.length) return null;
    return this.fetch(batch, `polygons?ids=${batch.map((e) => e.id).join(",")}`, (r) => {
      const t = r?.tile.kind === "shapes" ? r.tile : null;
      const at = new Map(Array.from({ length: t?.n ?? 0 }, (_, j) => [Number(t!.ids[j]), j]));
      for (const e of batch) e.tile = at.has(e.id) ? row(t!, at.get(e.id)!) : NO_TILE;
    });
  }

  /** Fetch what `batch` waits for; `done` gets it parsed (null: 404) and fills in the tiles. */
  private async fetch(batch: Entry[], url: string, done: (r: ReturnType<typeof parse> | null) => void): Promise<void> {
    const ac = new AbortController();
    for (const e of batch) {
      e.state = "loading";
      e.ac = ac;
      e.tries++;
    }
    try {
      const r = await fetch(`api/v1/layers/${encodeURIComponent(this.info.id)}/${url}`, { headers: authHeaders, signal: ac.signal });
      if (!r.ok && r.status !== 404) throw new Error(`${r.status}`);
      const got = r.status === 404 ? null : parse(new Uint8Array(await r.arrayBuffer()));
      if (ac.signal.aborted) return;
      done(got);
      for (const e of batch) {
        e.state = "ready";
        e.ac = undefined;
      }
      this.schedule();
    } catch {
      if (ac.signal.aborted) return; // no longer wanted: whoever aborted it updated the entries
      for (const e of batch) {
        e.state = "error";
        e.ac = undefined;
      }
      const again = batch.filter((e) => e.tries < MAX_TRIES);
      if (again.length)
        setTimeout(() => {
          for (const e of again) if (e.state === "error") this.requeue(e);
          this.requests.pump();
          this.count();
        }, RETRY_MS * 2 ** (Math.max(...again.map((e) => e.tries)) - 1));
    } finally {
      this.count();
    }
  }

  private count() {
    const open = (e?: Entry) => e?.state === "queued" || e?.state === "loading" || (e?.state === "error" && e.tries < MAX_TRIES);
    this.stats.pending = this.needed.filter((k) => open(this.entries.get(k))).length + this.neededLarge().filter(open).length;
  }

  /** Rebuild at most once per frame, however many tiles arrive. */
  private schedule() {
    if (this.scheduled) return;
    this.scheduled = true;
    requestAnimationFrame(() => {
      this.scheduled = false;
      this.rebuild();
    });
  }

  private rebuild() {
    const tiles = this.needed.map((k) => this.entries.get(k)?.tile).filter((t): t is Tile => !!t);
    // nothing of the new set yet: keep drawing the old one
    if (!tiles.length && this.drawn) return;
    const t0 = performance.now();
    const shapeTiles = [...tiles, ...this.neededLarge().map((e) => e.tile)].filter((t): t is ShapeTile => t?.kind === "shapes");
    const small: CentreTile[] = [];
    this.shapes = this.mergeShapes(shapeTiles, this.cutoff, small);
    this.centres = this.mergeCentres([...tiles.filter((t): t is CentreTile => t.kind === "centres"), ...small]);
    this.stats.shapes = this.shapes.reduce((a, g) => a + g.count, 0);
    this.stats.centres = this.centres.count;
    this.stats.polygons = this.stats.shapes + this.stats.centres;
    this.drawn = true;
    this.stats.tiles = tiles.length;
    this.stats.rebuildMs = performance.now() - t0;
    this.stats.rebuilds++;
    this.count();
    this.onChange?.();
  }

  private mergeCentres(tiles: CentreTile[]): PointBuffers {
    const hidden = this.hidden;
    let n = tiles.reduce((a, t) => a + t.n, 0);
    if (hidden.size) for (const t of tiles) for (let j = 0; j < t.n; j++) if (hidden.has(Number(t.ids[j]))) n--;
    const pos = new Float32Array(2 * n), groups = new Uint32Array(n), ids = new Float64Array(n);
    let i = 0;
    for (const t of tiles)
      for (let j = 0; j < t.n; j++) {
        if (hidden.size && hidden.has(Number(t.ids[j]))) continue;
        pos[2 * i] = t.x[j]; pos[2 * i + 1] = t.y[j];
        groups[i] = t.groups[j];
        ids[i] = Number(t.ids[j]);
        i++;
      }
    return new PointBuffers(this.info, `centres-${this.info.id}`, "polygon", pos, groups, ids);
  }

  /** Polygons of the tiles, each once; those with a bounding box under `cutoff` go to `small` as centres. */
  private mergeShapes(tiles: ShapeTile[], cutoff: number, small: CentreTile[]): GroupShapes[] {
    const k = this.info.groups.length;
    const seen = new Set<number>();
    const picks: [ShapeTile, number][][] = Array.from({ length: k }, () => []);
    const nPoly = new Array(k).fill(0), nVert = new Array(k).fill(0), nIdx = new Array(k).fill(0), nRing = new Array(k).fill(0);
    const sIds: bigint[] = [], sGroups: number[] = [], sx: number[] = [], sy: number[] = [];
    for (const t of tiles) {
      const box = boxes(t);
      for (let j = 0; j < t.n; j++) {
        const id = Number(t.ids[j]);
        if (seen.has(id) || this.hidden.has(id)) continue;
        seen.add(id);
        const g = t.groups[j];
        if (box.area[j] < cutoff) {
          sIds.push(t.ids[j]); sGroups.push(g); sx.push(box.cx[j]); sy.push(box.cy[j]);
          continue;
        }
        picks[g].push([t, j]);
        nPoly[g]++;
        nVert[g] += (t.coords.offsets[j + 1] - t.coords.offsets[j]) / 2;
        nIdx[g] += t.tris.offsets[j + 1] - t.tris.offsets[j];
        nRing[g] += 1 + t.holes.offsets[j + 1] - t.holes.offsets[j];
      }
    }
    if (sIds.length)
      small.push({ kind: "centres", n: sIds.length, ids: BigInt64Array.from(sIds), groups: Uint16Array.from(sGroups),
                   x: Float32Array.from(sx), y: Float32Array.from(sy) });
    const out: GroupShapes[] = [];
    for (let g = 0; g < k; g++) {
      if (!nPoly[g]) continue;
      const positions = new Float32Array(2 * nVert[g]);
      const starts = new Uint32Array(nPoly[g] + 1), indices = new Uint32Array(nIdx[g]);
      const objectIds = new Float64Array(nPoly[g]);
      const ringStarts = new Uint32Array(nRing[g] + 1), ringPolygon = new Uint32Array(nRing[g]);
      const polygonRings = new Uint32Array(nPoly[g] + 1);
      let v = 0, ix = 0, ring = 0;
      picks[g].forEach(([t, j], p) => {
        const c0 = t.coords.offsets[j], c1 = t.coords.offsets[j + 1], nv = (c1 - c0) / 2;
        positions.set(t.coords.values.subarray(c0, c1), 2 * v);
        starts[p] = v;
        objectIds[p] = Number(t.ids[j]);
        for (let q = t.tris.offsets[j]; q < t.tris.offsets[j + 1]; q++) indices[ix++] = v + t.tris.values[q];
        polygonRings[p] = ring;
        ringStarts[ring] = v;
        ringPolygon[ring++] = p;
        for (let q = t.holes.offsets[j]; q < t.holes.offsets[j + 1]; q++) {
          ringStarts[ring] = v + t.holes.values[q];
          ringPolygon[ring++] = p;
        }
        v += nv;
      });
      starts[nPoly[g]] = v;
      ringStarts[ring] = v;
      polygonRings[nPoly[g]] = ring;
      out.push({ group: g, count: nPoly[g], positions, starts, indices, objectIds, ringPolygon, polygonRings,
                 rings: { group: g, positions, starts: ringStarts, objectIds, count: ring } });
    }
    return out;
  }

  private fillId(g: number) {
    return `poly-${this.info.id}-${g}`;
  }

  private outlineId(g: number) {
    return `poly-${this.info.id}-${g}-outline`;
  }

  layers(ctx: DrawContext): Layer[] {
    const { style, mpp, band } = ctx;
    if (!style.visible) return [];
    const hidden = new Set(style.hidden), out: Layer[] = [];
    for (const s of this.shapes) {
      if (hidden.has(s.group)) continue;
      const c = rgb(groupColor(style, s.group));
      if (style.fillOpacity > 0)
        out.push(new SolidPolygonLayer({
          id: this.fillId(s.group),
          data: (s.fillData ??= { length: s.count, startIndices: s.starts.subarray(0, s.count),
                                  attributes: { getPolygon: { value: s.positions, size: 2 }, indices: s.indices } }) as never,
          _normalize: false,
          positionFormat: "XY",
          getFillColor: [...c, Math.round(255 * style.fillOpacity)],
          opacity: style.opacity,
          pickable: true,
          autoHighlight: true,
          highlightColor: [255, 255, 255, 90],
        }));
      if (style.outline)
        out.push(new PathLayer({
          id: this.outlineId(s.group),
          data: pathData(s.outline ??= closedRings(s.rings)) as never,
          _pathType: "open",
          capRounded: true,
          positionFormat: "XY",
          getColor: [...c, 255],
          opacity: style.opacity,
          widthUnits: "common",
          getWidth: style.widths[band] / mpp,
          widthMinPixels: 1,
          pickable: true,
          autoHighlight: style.fillOpacity === 0,
          highlightColor: [255, 255, 255, 160],
        }));
    }
    if (this.centres?.count) out.push(this.centres.layer(ctx));
    return out;
  }

  pick(deckLayerId: string, index: number): ObjectPick | null {
    if (this.centres?.owns(deckLayerId)) return this.centres.pick(index);
    for (const s of this.shapes) {
      let p = -1;
      if (deckLayerId === this.fillId(s.group)) p = index;
      else if (deckLayerId === this.outlineId(s.group)) p = s.ringPolygon[index] ?? -1;
      if (p < 0 || p >= s.count) continue;
      const paths: Float32Array[] = [];
      for (let r = s.polygonRings[p]; r < s.polygonRings[p + 1]; r++)
        paths.push(s.positions.slice(2 * s.rings.starts[r], 2 * s.rings.starts[r + 1]));
      const [x, y] = bboxCentre(paths[0]);
      return { layerId: this.info.id, objectId: s.objectIds[p], group: s.group, kind: "polygon", x, y,
               shape: { paths, closed: true } };
    }
    return null;
  }

  destroy() {
    this.destroyed = true;
    this.requests.remove(this);
    for (const e of [...this.entries.values(), ...this.large.values()]) e.ac?.abort();
  }
}
