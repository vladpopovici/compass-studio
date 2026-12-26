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
// Buffers are kept in blocks, so that an arriving tile builds and uploads only
// its own. A polygon comes in every polygon tile its bounding box meets, but
// one that lies inside its tile comes in no other: those make the tile's own
// block, built once. The few that cross a tile border, and whole tiles with
// little in them, share one block with each polygon once, rebuilt when the
// tiles in view change. So everything is drawn exactly once, whichever tiles
// are loaded. At most BLOCKS_PER_FRAME are built in a frame, and the blocks of
// tiles outside the view (the ring) are uploaded but not drawn.
//
// Polygons with many vertices (tissue outlines with thousands of holes) are
// left out of the tiles (`max_vertices`, contract 1.8.0) and fetched once by
// id, however many tiles they meet; each batch of them is a block.
//
// Requests share one small limit over all layers (annqueue.ts). Those the
// view no longer needs are aborted, failed ones tried again a few times.
//
// Polygons are drawn one SolidPolygonLayer (fill, server triangles) and one
// PathLayer (outline rings) per block and group: DataFilterExtension categories draw
// nothing on binary SolidPolygonLayer data (S3), and per-group layers make
// toggles and colour changes prop changes, with no buffer rewrite. Centres
// are one point layer (PointBuffers) per block, sized by the point bands. Deck
// layers are kept as long as their block and the style: deck skips the
// comparison of properties for a layer it already has.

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
/** blocks built in one frame: building is quick, but deck then sets up and uploads their layers */
const BLOCKS_PER_FRAME = 2;
/** a tile with fewer vertices (and centres) than this has no block of its own */
const LIGHT_TILE = 6000;
/** a polygon this far inside its tile's square (level-0 px) is in no other tile */
const MARGIN = 1;

interface ShapeTile {
  kind: "shapes";
  n: number;
  groups: Uint16Array;
  coords: { offsets: Int32Array; values: Float32Array };
  holes: { offsets: Int32Array; values: Uint32Array };
  tris: { offsets: Int32Array; values: Uint32Array };
  /** object ids as numbers */
  idn: Float64Array;
  /** bounding box of each polygon's exterior ring: area (level-0 px^2) and centre, and whether it may
   * come in other tiles too; made on first use */
  box?: { area: Float64Array; cx: Float32Array; cy: Float32Array; crosses: Uint8Array };
}

interface CentreTile {
  kind: "centres";
  n: number;
  idn: Float64Array;
  groups: Uint16Array;
  x: Float32Array;
  y: Float32Array;
}

type Tile = ShapeTile | CentreTile;

type State = "queued" | "loading" | "ready" | "error";

/** Something to fetch: a tile (`key`) or one large polygon (`id`). */
interface Entry {
  state: State;
  tries: number;
  /** set while loading; batched large polygons share one */
  ac?: AbortController;
}

interface TileEntry extends Entry {
  key: string;
  tile?: Tile;
  used: number;
  /** large polygons left out of the tile */
  large: number[];
  /** the square it covers, level-0 px */
  square: Square;
  /** its objects are drawn in the shared block */
  light?: boolean;
}

type Square = [x0: number, y0: number, x1: number, y1: number];

interface LargeEntry extends Entry {
  id: number;
  vertices: number;
  /** the response it came in */
  batch?: LargeBatch;
}

/** Large polygons that came together; drawn, and forgotten, together. */
interface LargeBatch {
  key: string;
  tile: ShapeTile;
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

/** Polygons and centres drawn from buffers of their own. */
interface Block {
  /** number in deck layer ids */
  n: number;
  /** what it was built from: cutoff, version of the hidden objects, and for the shared block the tiles */
  stamp: string;
  /** the tile's square, to draw it only when in view (null: always) */
  square: Square | null;
  shapes: GroupShapes[];
  centres: PointBuffers | null;
  /** deck layers by group, then the centres; for one style and one call of `layers` after another */
  deck?: { style: AnnStyle; key: string; call: number; groups: Map<number, Layer[]>; centres: Layer[] };
}

/** An object to draw: polygon `j` of a shape tile. */
type Row = [ShapeTile, number];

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
  const idn = Float64Array.from(t.getChild("object_id")!.toArray() as BigInt64Array, Number);
  const groups = t.getChild("group")!.toArray() as Uint16Array;
  if (schema === "polygon-tile" || schema === "polygon-set")
    return { tile: { kind: "shapes", n: t.numRows, idn, groups, coords: listColumn<Float32Array>(t, "coords"),
                     holes: listColumn<Uint32Array>(t, "holes"), tris: listColumn<Uint32Array>(t, "triangles") },
             omitted: JSON.parse(t.schema.metadata.get("omitted") ?? "[]") };
  if (schema === "centroid-tile")
    return { tile: { kind: "centres", n: t.numRows, idn, groups, x: t.getChild("x")!.toArray() as Float32Array,
                     y: t.getChild("y")!.toArray() as Float32Array }, omitted: [] };
  throw new Error(`unexpected tile schema ${schema}`);
}

/** Does the tile have one of these objects? */
function has(t: Tile, ids: ReadonlySet<number>): boolean {
  for (let j = 0; j < t.n; j++) if (ids.has(t.idn[j])) return true;
  return false;
}

/** Polygons of a tile with a bounding box under a cutoff (all of them have been built once). */
function under(t: Tile, cutoff: number): number {
  let n = 0;
  if (t.kind === "shapes") for (const a of t.box!.area) if (a < cutoff) n++;
  return n;
}

const NO_TILE: CentreTile = { kind: "centres", n: 0, idn: new Float64Array(0), groups: new Uint16Array(0),
                              x: new Float32Array(0), y: new Float32Array(0) };

/** Bounding boxes of a shape tile's polygons (exterior rings). The server gives a tile
 * the polygons whose stored box meets its square; one inside by a margin (more than
 * the rounding of either box) is in no other tile. */
function boxes(t: ShapeTile, square: Square | null) {
  if (t.box) return t.box;
  const area = new Float64Array(t.n), cx = new Float32Array(t.n), cy = new Float32Array(t.n);
  const crosses = new Uint8Array(t.n), v = t.coords.values;
  for (let j = 0; j < t.n; j++) {
    const c0 = t.coords.offsets[j], h = t.holes.offsets[j];
    const c1 = t.holes.offsets[j + 1] > h ? c0 + 2 * t.holes.values[h] : t.coords.offsets[j + 1];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = c0; i < c1; i += 2) {
      const x = v[i], y = v[i + 1];
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    area[j] = (x1 - x0) * (y1 - y0);
    cx[j] = (x0 + x1) / 2; cy[j] = (y0 + y1) / 2;
    if (square && !(x0 > square[0] + MARGIN && y0 > square[1] + MARGIN && x1 < square[2] - MARGIN && y1 < square[3] - MARGIN))
      crosses[j] = 1;
  }
  return (t.box = { area, cx, cy, crosses });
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
  stats = { tiles: 0, polygons: 0, shapes: 0, centres: 0, blocks: 0, rebuildMs: 0, rebuilds: 0, pending: 0 };
  private entries = new Map<string, TileEntry>();
  /** large polygons by object id, kept while a cached tile lists them */
  private large = new Map<number, LargeEntry>();
  private needed: string[] = [];
  private neededKey = "";
  /** tile columns and rows in view, on the grid of `needed` */
  private inView: Square = [0, 0, 0, 0];
  private side = 1;
  /** current bbox-area cutoff, level-0 px^2 */
  private cutoff = 0;
  private clock = 0;
  private destroyed = false;
  private scheduled = false;
  /** what is drawn: the blocks of tiles (by tile key) and of large polygons (by batch), and the shared one */
  private blocks = new Map<string, Block>();
  private shared: Block | null = null;
  private blockNumber = 0;
  private batchNumber = 0;
  private calls = 0;
  /** blocks built in the current update */
  private built = 0;
  private drawn = false;
  /** something arrived or changed since the blocks were last brought up to date */
  private dirty = false;
  /** objects drawn by the edit overlay instead */
  private hidden: ReadonlySet<number> = new Set();
  private hiddenVersion = 0;
  /** tiles and batches with an object that was hidden or shown again: the version of that change */
  private unhide = new Map<string, number>();

  constructor(readonly info: LayerInfo, private requests: RequestQueue = annotationQueue) {
    requests.add(this);
  }

  setHidden(ids: ReadonlySet<number>, version: number) {
    if (version === this.hiddenVersion) return;
    const changed = new Set<number>();
    for (const id of ids) if (!this.hidden.has(id)) changed.add(id);
    for (const id of this.hidden) if (!ids.has(id)) changed.add(id);
    this.hidden = ids;
    this.hiddenVersion = version;
    if (!changed.size) return;
    // the blocks with one of these objects are built again, together (the editor's overlay draws it now, or no longer)
    for (const e of this.entries.values()) if (e.tile && has(e.tile, changed)) this.unhide.set(e.key, version);
    for (const e of this.large.values()) if (e.batch && changed.has(e.id)) this.unhide.set(e.batch.key, version);
    if (this.drawn) this.schedule();
  }

  /** Every polygon group drawn, block by block (for tests and measurements). */
  get shapes(): GroupShapes[] {
    return [...this.drawnBlocks()].flatMap((b) => b.shapes);
  }

  /** The centres drawn, block by block (for tests and measurements). */
  get centres(): PointBuffers[] {
    return [...this.drawnBlocks()].flatMap((b) => b.centres ?? []);
  }

  private drawnBlocks(): Block[] {
    return [...this.blocks.values(), ...(this.shared ? [this.shared] : [])];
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
    const w = view.width / 2 / s, h = view.height / 2 / s;
    const seen = [view.x - w, view.y - h, view.x + w, view.y + h].map((v) => Math.floor(v / side)) as Square;
    const c0 = Math.max(0, seen[0] - 1), c1 = Math.min(cols - 1, seen[2] + 1);
    const r0 = Math.max(0, seen[1] - 1), r1 = Math.min(rows - 1, seen[3] + 1);
    if (side !== this.side || seen.some((v, i) => v !== this.inView[i])) {
      this.inView = seen;
      this.side = side;
      this.onChange?.();
    }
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
      if (!e) {
        const [, c, r] = k.split("?")[0].split("/").map(Number);
        this.entries.set(k, { key: k, state: "queued", used: t, large: [], tries: 0,
                              square: [c * side, r * side, (c + 1) * side, (r + 1) * side] });
      }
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
    // polygons that came together stay until none is listed: each is in one batch at a time
    const kept = new Set([...listed].map((id) => this.large.get(id)?.batch).filter(Boolean));
    for (const e of this.large.values()) if (!listed.has(e.id) && !kept.has(e.batch)) this.large.delete(e.id);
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
      if (r?.tile.kind !== "shapes") return;
      const b: LargeBatch = { key: `large/${++this.batchNumber}`, tile: r.tile };
      for (const e of batch) e.batch = b;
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
    this.stats.pending = this.needed.filter((k) => open(this.entries.get(k))).length + this.neededLarge().filter(open).length
      + (this.dirty ? 1 : 0);
  }

  /** Bring the blocks up to date, at most once per frame, however many tiles arrive. */
  private schedule() {
    this.dirty = true;
    if (this.scheduled) return;
    this.scheduled = true;
    requestAnimationFrame(() => {
      this.scheduled = false;
      if (!this.destroyed) this.update();
    });
  }

  private update() {
    const tiles = this.needed.map((k) => this.entries.get(k)).filter((e): e is TileEntry => !!e?.tile);
    // nothing of the new set yet: keep drawing the old one
    if (!tiles.length && this.drawn) {
      this.dirty = false;
      return this.count();
    }
    const t0 = performance.now();
    const stampOf = (key: string) => `${this.cutoff}/${this.unhide.get(key) ?? 0}`;
    const next = new Map<string, Block>(), shared: TileEntry[] = [];
    let late = false;
    /** the block of a tile or batch, up to date, or as it was (or none) when this frame's time is up */
    const block = (key: string, tile: Tile, make: () => Block) => {
      const old = this.blocks.get(key), stamp = stampOf(key);
      // an object now drawn by the editor must leave at once
      const urgent = old && old.stamp.split("/")[1] !== stamp.split("/")[1];
      // another cutoff that moves none of its polygons between shapes and centres
      if (old && !urgent && old.stamp !== stamp && under(tile, this.cutoff) === under(tile, +old.stamp.split("/")[0])) old.stamp = stamp;
      if (old?.stamp === stamp) return void next.set(key, old);
      if (!urgent && this.built >= BLOCKS_PER_FRAME) {
        late = true;
        if (old) next.set(key, old);
        return;
      }
      this.built++;
      const b = make();
      b.stamp = stamp;
      next.set(key, b);
    };
    this.built = 0;
    for (const e of tiles) {
      const t = e.tile!;
      e.light ??= (t.kind === "shapes" ? t.coords.offsets[t.n] / 2 : t.n) < LIGHT_TILE;
      if (e.light) shared.push(e);
      else {
        block(e.key, t, () => t.kind === "centres" ? this.build([], [t], e.square) : this.build(this.rows(t, e.square, false), [], e.square));
        // what crosses the tile's border goes with the tile
        if (next.has(e.key) && t.kind === "shapes") shared.push(e);
      }
    }
    const batches = new Set(this.neededLarge().map((e) => e.batch).filter((b): b is LargeBatch => !!b));
    for (const b of batches) block(b.key, b.tile, () => this.build(this.rows(b.tile, null, false), []));
    const stamp = [this.cutoff, ...shared.map((e) => `${e.key}/${this.unhide.get(e.key) ?? 0}`)].join(" ");
    if (this.shared?.stamp !== stamp) {
      const seen = new Set<number>(), rows: Row[] = [], centres: CentreTile[] = [];
      for (const e of shared) {
        if (e.tile!.kind === "centres") centres.push(e.tile as CentreTile);
        else for (const r of this.rows(e.tile as ShapeTile, e.square, true, e.light)) {
          const id = r[0].idn[r[1]];
          if (!seen.has(id)) rows.push(r);
          seen.add(id);
        }
      }
      this.shared = this.build(rows, centres);
      this.shared.stamp = stamp;
    }
    this.blocks = next;
    this.drawn = true;
    this.dirty = late;
    if (late) this.schedule();
    const all = this.drawnBlocks();
    this.stats.shapes = all.reduce((a, b) => a + b.shapes.reduce((n, g) => n + g.count, 0), 0);
    this.stats.centres = all.reduce((a, b) => a + (b.centres?.count ?? 0), 0);
    this.stats.polygons = this.stats.shapes + this.stats.centres;
    this.stats.tiles = tiles.length;
    this.stats.blocks = all.length;
    this.stats.rebuildMs = performance.now() - t0;
    this.stats.rebuilds++;
    this.count();
    this.onChange?.();
  }

  /** A tile's polygons that are not hidden: those only it has (`shared` false), those that
   * may be in other tiles too (`shared` true), or `all`. */
  private rows(t: ShapeTile, square: Square | null, shared: boolean, all = false): Row[] {
    const { crosses } = boxes(t, square), out: Row[] = [], hidden = this.hidden;
    for (let j = 0; j < t.n; j++)
      if ((all || !!crosses[j] === shared) && !(hidden.size && hidden.has(t.idn[j]))) out.push([t, j]);
    return out;
  }

  /** Buffers for polygons, those under the cutoff as centres, and for the tiles of centres. */
  private build(rows: Row[], tiles: CentreTile[], square: Square | null = null): Block {
    const small: Row[] = [], n = ++this.blockNumber;
    const shapes = this.mergeShapes(rows, small);
    return { n, stamp: "", square, shapes, centres: this.mergeCentres(tiles, small, n) };
  }

  private mergeCentres(tiles: CentreTile[], small: Row[], block: number): PointBuffers | null {
    const hidden = this.hidden, most = tiles.reduce((a, t) => a + t.n, small.length);
    if (!most) return null;
    let pos = new Float32Array(2 * most), groups = new Uint32Array(most), ids = new Float64Array(most);
    let i = 0;
    for (const t of tiles)
      for (let j = 0; j < t.n; j++) {
        if (hidden.size && hidden.has(t.idn[j])) continue;
        pos[2 * i] = t.x[j]; pos[2 * i + 1] = t.y[j];
        groups[i] = t.groups[j];
        ids[i++] = t.idn[j];
      }
    for (const [t, j] of small) {
      pos[2 * i] = t.box!.cx[j]; pos[2 * i + 1] = t.box!.cy[j];
      groups[i] = t.groups[j];
      ids[i++] = t.idn[j];
    }
    if (i < most) [pos, groups, ids] = [pos.slice(0, 2 * i), groups.slice(0, i), ids.slice(0, i)];
    return new PointBuffers(this.info, `centres-${this.info.id}-${block}`, "polygon", pos, groups, ids);
  }

  /** Polygons by group; those with a bounding box under the cutoff go to `small`. */
  private mergeShapes(rows: Row[], small: Row[]): GroupShapes[] {
    const k = this.info.groups.length;
    const picks: Row[][] = Array.from({ length: k }, () => []);
    const nPoly = new Array(k).fill(0), nVert = new Array(k).fill(0), nIdx = new Array(k).fill(0), nRing = new Array(k).fill(0);
    for (const row of rows) {
      const [t, j] = row, g = t.groups[j];
      if (t.box!.area[j] < this.cutoff) {
        small.push(row);
        continue;
      }
      picks[g].push(row);
      nPoly[g]++;
      nVert[g] += (t.coords.offsets[j + 1] - t.coords.offsets[j]) / 2;
      nIdx[g] += t.tris.offsets[j + 1] - t.tris.offsets[j];
      nRing[g] += 1 + t.holes.offsets[j + 1] - t.holes.offsets[j];
    }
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
        objectIds[p] = t.idn[j];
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

  private deckId(b: Block, g: number) {
    return `poly-${this.info.id}-${b.n}-${g}`;
  }

  layers(ctx: DrawContext): Layer[] {
    const { style, mpp, band } = ctx, call = ++this.calls;
    if (!style.visible) return [];
    const hidden = new Set(style.hidden), blocks = this.drawnBlocks(), all = `${mpp}/${band}/${ctx.epoch}`;
    for (const b of blocks) {
      const key = `${all}/${this.isInView(b)}`;
      // deck cannot take back a layer it has dropped: reuse only what the last call returned
      if (b.deck?.style === style && b.deck.key === key && b.deck.call === call - 1) {
        b.deck.call = call;
        continue;
      }
      const groups = new Map(b.shapes.filter((s) => !hidden.has(s.group)).map((s) => [s.group, this.shapeLayers(b, s, ctx)]));
      b.deck = { style, key, call, groups, centres: b.centres?.count ? [b.centres.layer(ctx, this.isInView(b))] : [] };
    }
    return [...this.info.groups.flatMap((g) => blocks.flatMap((b) => b.deck!.groups.get(g.index) ?? [])),
            ...blocks.flatMap((b) => b.deck!.centres)];
  }

  private isInView(b: Block): boolean {
    if (!b.square) return true;
    // the block may be of another grid than `inView` for a moment after a zoom step: compare in its own tiles
    const [x0, y0, x1, y1] = b.square, side = this.side, v = this.inView;
    return x1 > v[0] * side && y1 > v[1] * side && x0 < (v[2] + 1) * side && y0 < (v[3] + 1) * side;
  }

  private shapeLayers(b: Block, s: GroupShapes, { style, mpp, band }: DrawContext): Layer[] {
    const c = rgb(groupColor(style, s.group)), id = this.deckId(b, s.group), out: Layer[] = [];
    if (style.fillOpacity > 0)
      out.push(new SolidPolygonLayer({
        id,
        visible: this.isInView(b),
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
        id: `${id}-outline`,
        visible: this.isInView(b),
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
    return out;
  }

  pick(deckLayerId: string, index: number): ObjectPick | null {
    for (const b of this.drawnBlocks()) {
      if (b.centres?.owns(deckLayerId)) return b.centres.pick(index);
      if (!deckLayerId.startsWith(`poly-${this.info.id}-${b.n}-`)) continue;
      for (const s of b.shapes) {
        const id = this.deckId(b, s.group);
        const p = deckLayerId === id ? index : deckLayerId === `${id}-outline` ? s.ringPolygon[index] ?? -1 : -1;
        if (p < 0 || p >= s.count) continue;
        const paths: Float32Array[] = [];
        for (let r = s.polygonRings[p]; r < s.polygonRings[p + 1]; r++)
          paths.push(s.positions.slice(2 * s.rings.starts[r], 2 * s.rings.starts[r + 1]));
        const [x, y] = bboxCentre(paths[0]);
        return { layerId: this.info.id, objectId: s.objectIds[p], group: s.group, kind: "polygon", x, y,
                 shape: { paths, closed: true } };
      }
    }
    return null;
  }

  destroy() {
    this.destroyed = true;
    this.requests.remove(this);
    for (const e of [...this.entries.values(), ...this.large.values()]) e.ac?.abort();
  }
}
