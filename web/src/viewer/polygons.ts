// Polygon layers with level of detail (milestone 6, decision D6), chosen
// per polygon by on-screen size at every zoom: a polygon whose bounding box
// covers less than `minShapeArea` screen px^2 is drawn as one pixel at the
// centre of its box, any other as a shape. See bysize.ts for how that follows
// the zoom without a rebuild.
//
// Shown level <= the layer's polygon_max_level (3): polygon tiles
// (`polygon-tile` v1) are fetched whole on the level-3 grid (4096 x 4096
// level-0 px per tile), whatever the zoom, so zooming there needs no refetch.
//
// Zoomed out: on the grid of the shown level, polygon tiles with `min_area`
// (what can be a shape within the level) and centroid tiles with `max_area`
// (centres of the others; each object in one tile), the same area, so
// nothing is fetched twice (contract 1.5.0).
//
// Zoomed out, a layer of a store may also have an overview (contract 1.9.0):
// the same two kinds of tiles on the same grid, centres thinned to what a
// screen can show and outlines simplified. It is used while the layer lists the
// level and `minShapeArea` is not below its `min_area`; else the exact tiles.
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
// Polygons are drawn one ShapeFillLayer (server triangles) and one
// ShapeOutlineLayer (rings) per block and group: DataFilterExtension categories draw
// nothing on binary SolidPolygonLayer data (S3), and per-group layers make
// toggles and colour changes prop changes, with no buffer rewrite. Pixels
// are one point layer (PointBuffers) per block. Deck
// layers are kept as long as their block and the style: deck skips the
// comparison of properties for a layer it already has.

import type { Layer } from "@deck.gl/core";
import { tableFromIPC } from "apache-arrow";
import { authHeaders, type ImageInfo, type LayerInfo } from "../api";
import { groupColor, levelAt, rgb, type AnnSource, type AnnStyle, type DrawContext, type ObjectPick } from "./annstyle";
import { bboxCentre, listColumn, pathData, type GroupPaths } from "./lines";
import { PointBuffers } from "./points";
import { areaCutoff, countFrom, ShapeFillLayer, ShapeOutlineLayer } from "./bysize";
import { frequencyOrder } from "./frequency";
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
/** vertices of shapes made ready in one frame (at least one group of one block) */
const SHAPE_VERTICES = 100_000;
/** a tile with fewer vertices (or centres) than this has no block of its own */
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
  /** from an overview: areas of the exact bounding boxes; outlines are simplified, by up to `margin` level-0 px */
  area?: Float32Array;
  margin?: number;
  /** bounding box of each polygon's exterior ring: area (level-0 px^2) and centre, and whether it may
   * come in other tiles too; made on first use */
  box?: { area: Float32Array; cx: Float32Array; cy: Float32Array; crosses: Uint8Array };
}

interface CentreTile {
  kind: "centres";
  n: number;
  idn: Float64Array;
  groups: Uint16Array;
  x: Float32Array;
  y: Float32Array;
  /** from an overview: thinned, with how many of its group each stands among; in drawing order */
  counts?: Uint32Array;
}

type Tile = ShapeTile | CentreTile;

type State = "queued" | "loading" | "ready" | "error";

/** Something to fetch: a tile (`key`: its URL, after the layer's) or one large polygon (`id`). */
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
  /** simplified for this level */
  level?: number;
  /** large polygons left out of the tile (keys of `large`) */
  large: string[];
  /** the square it covers, level-0 px */
  square: Square;
  /** its objects are drawn in the shared block */
  light?: boolean;
}

type Square = [x0: number, y0: number, x1: number, y1: number];

interface LargeEntry extends Entry {
  id: number;
  vertices: number;
  /** simplified for this level (undefined: exact) */
  level?: number;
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
  /** bounding-box area of each polygon, level-0 px^2, largest first (so are the polygons) */
  areas: Float32Array;
  positions: Float32Array;
  /** vertex start of each polygon, length count + 1 */
  starts: Uint32Array;
  /** global triangle indices */
  indices: Uint32Array;
  /** first index of each polygon, length count + 1 */
  triangles: Uint32Array;
  objectIds: Float64Array;
  /** simplified outlines, from an overview */
  approx: boolean;
  /** rings as paths (exterior and holes) */
  rings: GroupPaths;
  /** polygon of each ring */
  ringPolygon: Uint32Array;
  /** first ring of each polygon, length count + 1 */
  polygonRings: Uint32Array;
  fillData?: object;
  /** the rings with their first vertex repeated, for drawing (made on first use) */
  outline?: GroupPaths;
  /** first vertex of each polygon in `outline`, length count + 1 */
  outlineStarts?: Uint32Array;
}

/** Polygons drawn from buffers of their own: each as a shape and as a pixel, whichever applies at a zoom.
 * The shapes of a group are made when the first of them is large enough to be drawn. */
interface Block {
  /** number in deck layer ids */
  n: number;
  /** what it was built from: version of the hidden objects, and for the shared block the tiles */
  stamp: string;
  /** the tile's square, to draw it only when in view (null: always) */
  square: Square | null;
  /** the polygons by group (index), largest first */
  members: Map<number, Members>;
  shapes: Map<number, GroupShapes>;
  /** one per row, and those that came as centres; the most frequent group of a place last */
  pixels: PointBuffers | null;
  rows: Row[];
  /** of each pixel: its row, or beyond the rows */
  order: Uint32Array | null;
  /** deck layers by group, then the pixels; for one style and one call of `layers` after another */
  deck?: { style: AnnStyle; key: string; call: number; groups: Map<number, Layer[]>; pixels: Layer[] };
}

interface Members {
  /** indices into the block's rows, and their areas, largest first */
  rows: Uint32Array;
  areas: Float32Array;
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
  if (schema === "polygon-tile" || schema === "polygon-set" || schema === "overview-shapes")
    return { tile: { kind: "shapes", n: t.numRows, idn, groups, coords: listColumn<Float32Array>(t, "coords"),
                     holes: listColumn<Uint32Array>(t, "holes"), tris: listColumn<Uint32Array>(t, "triangles"), area: t.getChild("area")?.toArray() as Float32Array | undefined },
             omitted: JSON.parse(t.schema.metadata.get("omitted") ?? "[]") };
  if (schema === "centroid-tile" || schema === "overview-centres")
    return { tile: { kind: "centres", n: t.numRows, idn, groups, x: t.getChild("x")!.toArray() as Float32Array,
                     y: t.getChild("y")!.toArray() as Float32Array, counts: t.getChild("count")?.toArray() as Uint32Array | undefined }, omitted: [] };
  throw new Error(`unexpected tile schema ${schema}`);
}

/** Rings of polygon `j` of a tile: exterior, then holes. */
function ringsOf(t: ShapeTile, j: number): Float32Array[] {
  const c0 = t.coords.offsets[j], h0 = t.holes.offsets[j], h1 = t.holes.offsets[j + 1];
  const at = [0, ...t.holes.values.subarray(h0, h1), (t.coords.offsets[j + 1] - c0) / 2];
  return at.slice(1).map((end, r) => t.coords.values.slice(c0 + 2 * at[r], c0 + 2 * end));
}

/** Does the tile have one of these objects? */
function has(t: Tile, ids: ReadonlySet<number>): boolean {
  for (let j = 0; j < t.n; j++) if (ids.has(t.idn[j])) return true;
  return false;
}

const NO_TILE: CentreTile = { kind: "centres", n: 0, idn: new Float64Array(0), groups: new Uint16Array(0),
                              x: new Float32Array(0), y: new Float32Array(0) };

/** Bounding boxes of a shape tile's polygons (exterior rings). The server gives a tile
 * the polygons whose stored box meets its square; one inside by a margin (more than
 * the rounding of either box) is in no other tile. */
function boxes(t: ShapeTile, square: Square | null) {
  if (t.box) return t.box;
  const area = t.area ?? new Float32Array(t.n), cx = new Float32Array(t.n), cy = new Float32Array(t.n);
  const crosses = new Uint8Array(t.n), v = t.coords.values, margin = t.margin ?? MARGIN;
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
    if (!t.area) area[j] = (x1 - x0) * (y1 - y0);
    cx[j] = (x0 + x1) / 2; cy[j] = (y0 + y1) / 2;
    if (square && !(x0 > square[0] + margin && y0 > square[1] + margin && x1 < square[2] - margin && y1 < square[3] - margin))
      crosses[j] = 1;
  }
  return (t.box = { area, cx, cy, crosses });
}

export class PolygonSource implements AnnSource {
  onChange?: () => void;
  /** for measurements */
  stats = { tiles: 0, polygons: 0, shapes: 0, pixels: 0, blocks: 0, rebuildMs: 0, rebuilds: 0, pending: 0 };
  private entries = new Map<string, TileEntry>();
  /** large polygons by level (if simplified) and object id, kept while a cached tile lists them */
  private large = new Map<string, LargeEntry>();
  private needed: string[] = [];
  private neededKey = "";
  /** tile columns and rows in view, on the grid of `needed` */
  private inView: Square = [0, 0, 0, 0];
  private side = 1;
  /** bounding-box area from which a polygon is a shape now, level-0 px^2 */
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
  /** some shapes to draw are not made yet: made over the next frames */
  private waiting = false;

  /** what the layer's overview offers, if it has one */
  private overview: LayerInfo["overview"] = null;
  /** keep drawing the previous tiles until all new ones are here (they come quickly from an overview) */
  private hold = false;
  private lastView: [View, ImageInfo, AnnStyle] | null = null;

  constructor(readonly info: LayerInfo, private requests: RequestQueue = annotationQueue) {
    requests.add(this);
  }

  /** The layer's overview became available, or is gone. */
  setOverview(o: LayerInfo["overview"]) {
    const was = this.overview;
    this.overview = o;
    if (!!was !== !!o && this.lastView) this.setView(...this.lastView);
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

  /** The shapes, block by block; the first `countFrom(areas, cutoff)` of each are drawn at the
   * current zoom (for tests and measurements). */
  get shapes(): GroupShapes[] {
    return [...this.drawnBlocks()].flatMap((b) => [...b.shapes.values()]);
  }

  /** The pixels, block by block; a polygon large enough at the current zoom is not drawn as one
   * (for tests and measurements). */
  get pixels(): PointBuffers[] {
    return [...this.drawnBlocks()].flatMap((b) => b.pixels ?? []);
  }

  private drawnBlocks(): Block[] {
    return [...this.blocks.values(), ...(this.shared ? [this.shared] : [])];
  }

  get layerId() {
    return this.info.id;
  }

  setView(view: View, image: ImageInfo, style: AnnStyle) {
    this.lastView = [view, image, style];
    if (!style.visible) return this.rest();
    const level = levelAt(view.zoom), pml = this.info.polygon_max_level;
    const cutoff = areaCutoff(style.minShapeArea, 2 ** view.zoom);
    if (cutoff !== this.cutoff) {
      this.cutoff = cutoff;
      this.tally();
      this.makeShapes();
    }
    // zoomed in: whole level-3 tiles; zoomed out: centres only for what is a pixel at every zoom of the level
    const least = style.minShapeArea * 4 ** level;
    const split = level > pml;
    const simple = split && !!this.overview?.levels.includes(level) && style.minShapeArea >= this.overview.min_area;
    const grid = simple ? level : split ? Math.min(level, image.levels.length - 1) : pml;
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
    const key = `${grid}/${c0}-${c1}/${r0}-${r1}/${simple ? "overview" : split ? least : ""}`;
    if (key === this.neededKey) return;
    this.neededKey = key;
    this.hold = simple;
    const cc = (c0 + c1) / 2, rc = (r0 + r1) / 2, want: [TileEntry, number][] = [];
    const large = `max_vertices=${MAX_TILE_VERTICES}`, t = ++this.clock;
    for (let c = c0; c <= c1; c++)
      for (let r = r0; r <= r1; r++)
        for (const url of simple ? ["shapes", "centres"].map((k) => `overview/${level}/${c}/${r}/${k}`)
          : split ? [`tiles/${grid}/${c}/${r}?min_area=${least}&${large}`, `tiles/${grid}/${c}/${r}?max_area=${least}`]
            : [`tiles/${grid}/${c}/${r}?${large}`])
          want.push([{ key: url, level: simple ? level : undefined, state: "queued", used: t, large: [], tries: 0,
                       square: [c * side, r * side, (c + 1) * side, (r + 1) * side] }, (c - cc) ** 2 + (r - rc) ** 2]);
    want.sort((a, b) => a[1] - b[1]);
    this.needed = want.map(([e]) => e.key);
    const keep = new Set(this.needed);
    for (const [made] of want) {
      const e = this.entries.get(made.key);
      if (!e) this.entries.set(made.key, made);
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

  /** Hidden: fetch nothing. What is loaded stays, for when the layer is shown again. */
  private rest() {
    if (!this.neededKey) return;
    this.neededKey = "";
    this.needed = [];
    for (const [k, e] of this.entries)
      if (e.state === "queued" || e.state === "loading") {
        this.entries.delete(k);
        e.ac?.abort();
      }
    this.dropLarge();
    this.count();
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
    for (const [k, e] of this.large) if (!listed.has(k) && !kept.has(e.batch)) this.large.delete(k);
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
      return this.fetch([e], k, (r) => {
        e.tile = r?.tile ?? NO_TILE;
        if (e.level !== undefined && e.tile.kind === "shapes") e.tile.margin = 2 ** e.level;
        for (const [id, vertices] of r?.omitted ?? []) {
          const key = `${e.level ?? ""}/${id}`;
          e.large.push(key);
          if (!this.large.has(key)) this.large.set(key, { id, vertices, level: e.level, state: "queued", tries: 0 });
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
    const at = batch[0].level; // all are of the tiles in view
    return this.fetch(batch, `${at === undefined ? "" : `overview/${at}/`}polygons?ids=${batch.map((e) => e.id).join(",")}`, (r) => {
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
      if (r.status === 410 && !ac.signal.aborted) return this.setOverview(null); // the store changed: the exact tiles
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
      + (this.dirty || this.waiting ? 1 : 0);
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
    // nothing of the new set yet, or not all of it where it comes quickly: keep drawing the old one
    const wait = this.hold && this.needed.some((k) => ["queued", "loading"].includes(this.entries.get(k)!.state));
    if ((!tiles.length || wait) && this.drawn) {
      this.dirty = false;
      return this.count();
    }
    const t0 = performance.now();
    const stampOf = (key: string) => String(this.unhide.get(key) ?? 0);
    const next = new Map<string, Block>(), shared: TileEntry[] = [];
    let late = false;
    /** the block of a tile or batch, up to date, or none yet when this frame's time is up */
    const block = (key: string, make: () => Block) => {
      const old = this.blocks.get(key), stamp = stampOf(key);
      if (old?.stamp === stamp) return void next.set(key, old);
      // an existing block changes only when an object goes to the editor or comes back: at once
      if (!old && this.built >= BLOCKS_PER_FRAME) {
        late = true;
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
        block(e.key, () => t.kind === "centres" ? this.build([], [t], e.square) : this.build(this.rows(t, e.square, false), [], e.square));
        // what crosses the tile's border goes with the tile
        if (next.has(e.key) && t.kind === "shapes") shared.push(e);
      }
    }
    const batches = new Set(this.neededLarge().map((e) => e.batch).filter((b): b is LargeBatch => !!b));
    for (const b of batches) block(b.key, () => this.build(this.rows(b.tile, null, false), []));
    const stamp = shared.map((e) => `${e.key}/${this.unhide.get(e.key) ?? 0}`).join(" ");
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
    this.stats.tiles = tiles.length;
    this.stats.blocks = this.drawnBlocks().length;
    this.stats.rebuildMs = performance.now() - t0;
    this.stats.rebuilds++;
    this.tally();
    this.makeShapes();
    this.count();
    this.onChange?.();
  }

  /** Make the shapes of groups that have one to draw at the current zoom: a frame's worth now,
   * tiles in view first, the rest in the next frames. */
  private makeShapes() {
    let vertices = 0;
    const blocks = this.drawnBlocks().sort((a, b) => +this.isInView(b) - +this.isInView(a));
    let made = false, waiting = false;
    for (const b of blocks)
      for (const [g, m] of b.members) {
        if (b.shapes.has(g) || !(m.areas[0] >= this.cutoff)) continue;
        if (vertices >= SHAPE_VERTICES) {
          waiting = true;
          continue;
        }
        const s = this.shapesOf(b, g, m);
        b.shapes.set(g, s);
        b.deck = undefined;
        vertices += s.positions.length / 2;
        made = true;
      }
    const more = waiting && !this.waiting;
    this.waiting = waiting;
    if (made) this.onChange?.();
    if (more) this.shapesLater();
    this.count();
  }

  private shapesLater() {
    requestAnimationFrame(() => {
      if (this.destroyed || !this.waiting) return;
      this.waiting = false;
      this.makeShapes();
    });
  }

  /** Count what is drawn at the current zoom. */
  private tally() {
    let all = 0, shapes = 0;
    for (const b of this.drawnBlocks()) {
      all += b.pixels?.count ?? 0;
      for (const m of b.members.values()) shapes += countFrom(m.areas, this.cutoff);
    }
    Object.assign(this.stats, { polygons: all, shapes, pixels: all - shapes });
  }

  /** A tile's polygons that are not hidden: those only it has (`shared` false), those that
   * may be in other tiles too (`shared` true), or `all`. */
  private rows(t: ShapeTile, square: Square | null, shared: boolean, all = false): Row[] {
    const { crosses } = boxes(t, square), out: Row[] = [], hidden = this.hidden;
    for (let j = 0; j < t.n; j++)
      if ((all || !!crosses[j] === shared) && !(hidden.size && hidden.has(t.idn[j]))) out.push([t, j]);
    return out;
  }

  /** Buffers for polygons, and for the tiles of centres (smaller than any shape). */
  private build(rows: Row[], tiles: CentreTile[], square: Square | null = null): Block {
    const n = ++this.blockNumber, members = new Map<number, Members>();
    const area = Float32Array.from(rows, ([t, j]) => t.box!.area[j]);
    const byGroup: number[][] = [];
    rows.forEach(([t, j], i) => (byGroup[t.groups[j]] ??= []).push(i));
    byGroup.forEach((list, g) => {
      const mine = Uint32Array.from(list).sort((a, b) => area[b] - area[a]);
      members.set(g, { rows: mine, areas: Float32Array.from(mine, (i) => area[i]) });
    });
    return { n, stamp: "", square, members, shapes: new Map(), rows, ...this.mergePixels(rows, tiles, n, square) };
  }

  /** The pixels of a block, in an order that puts the most frequent group on top where they share one. */
  private mergePixels(rows: Row[], tiles: CentreTile[], block: number, square: Square | null): Pick<Block, "pixels" | "order"> {
    const hidden = this.hidden, most = tiles.reduce((a, t) => a + t.n, rows.length);
    let pos = new Float32Array(2 * most), groups = new Uint32Array(most), ids = new Float64Array(most), areas = new Float32Array(most);
    const given = tiles.some((t) => t.counts) ? new Uint32Array(most) : null;
    let i = 0;
    for (const [t, j] of rows) {
      const box = t.box!;
      pos[2 * i] = box.cx[j]; pos[2 * i + 1] = box.cy[j];
      groups[i] = t.groups[j];
      areas[i] = box.area[j];
      ids[i++] = t.idn[j];
    }
    for (const t of tiles)
      for (let j = 0; j < t.n; j++) {
        if (hidden.size && hidden.has(t.idn[j])) continue;
        pos[2 * i] = t.x[j]; pos[2 * i + 1] = t.y[j];
        groups[i] = t.groups[j];
        if (given) given[i] = t.counts![j];
        ids[i++] = t.idn[j];
      }
    if (!i) return { pixels: null, order: null };
    const n = i;
    let counts = given?.subarray(0, n), order: Uint32Array | null = null;
    if (rows.length || tiles.length > 1 || !counts) {
      const cell = 2 * this.side / TILE;
      const f = frequencyOrder((k) => pos[2 * k], (k) => pos[2 * k + 1], groups, n, cell, this.info.groups.length, square, counts);
      const o = (order = f.order);
      const p = new Float32Array(2 * n);
      for (let k = 0; k < n; k++) { p[2 * k] = pos[2 * o[k]]; p[2 * k + 1] = pos[2 * o[k] + 1]; }
      [pos, groups, ids, areas, counts] = [p, o.map((k) => groups[k]), Float64Array.from(o, (k) => ids[k]), Float32Array.from(o, (k) => areas[k]), o.map((k) => f.counts[k])];
    }
    return { order, pixels: new PointBuffers(this.info, `pixels-${this.info.id}-${block}`, "polygon", pos, groups, ids, areas, counts) };
  }

  /** Buffers of the shapes of a block's polygons of one group. */
  private shapesOf(b: Block, g: number, { rows: mine, areas }: Members): GroupShapes {
    const { rows } = b, n = mine.length;
    let nVert = 0, nIdx = 0, nRing = 0;
    for (const i of mine) {
      const [t, j] = rows[i];
      nVert += (t.coords.offsets[j + 1] - t.coords.offsets[j]) / 2;
      nIdx += t.tris.offsets[j + 1] - t.tris.offsets[j];
      nRing += 1 + t.holes.offsets[j + 1] - t.holes.offsets[j];
    }
    const positions = new Float32Array(2 * nVert), starts = new Uint32Array(n + 1);
    const indices = new Uint32Array(nIdx), triangles = new Uint32Array(n + 1);
    const objectIds = new Float64Array(n);
    const ringStarts = new Uint32Array(nRing + 1), ringPolygon = new Uint32Array(nRing), polygonRings = new Uint32Array(n + 1);
    let v = 0, ix = 0, ring = 0;
    mine.forEach((i, p) => {
      const [t, j] = rows[i], c0 = t.coords.offsets[j], c1 = t.coords.offsets[j + 1];
      positions.set(t.coords.values.subarray(c0, c1), 2 * v);
      starts[p] = v;
      objectIds[p] = t.idn[j];
      triangles[p] = ix;
      for (let q = t.tris.offsets[j]; q < t.tris.offsets[j + 1]; q++) indices[ix++] = v + t.tris.values[q];
      polygonRings[p] = ring;
      ringStarts[ring] = v;
      ringPolygon[ring++] = p;
      for (let q = t.holes.offsets[j]; q < t.holes.offsets[j + 1]; q++) {
        ringStarts[ring] = v + t.holes.values[q];
        ringPolygon[ring++] = p;
      }
      v += (c1 - c0) / 2;
    });
    starts[n] = v;
    triangles[n] = ix;
    ringStarts[ring] = v;
    polygonRings[n] = ring;
    return { group: g, count: n, approx: !!rows[mine[0]][0].area, areas, positions, starts, indices, triangles, objectIds, ringPolygon, polygonRings,
               rings: { group: g, positions, starts: ringStarts, objectIds, count: ring } };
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
      const groups = new Map([...b.shapes.values()].filter((s) => !hidden.has(s.group)).map((s) => [s.group, this.shapeLayers(b, s, ctx)]));
      b.deck = { style, key, call, groups, pixels: b.pixels?.count ? [b.pixels.layer(ctx, this.isInView(b))] : [] };
    }
    return [...this.info.groups.flatMap((g) => blocks.flatMap((b) => b.deck!.groups.get(g.index) ?? [])),
            ...blocks.flatMap((b) => b.deck!.pixels)];
  }

  private isInView(b: Block): boolean {
    if (!b.square) return true;
    // the block may be of another grid than `inView` for a moment after a zoom step: compare in its own tiles
    const [x0, y0, x1, y1] = b.square, side = this.side, v = this.inView;
    return x1 > v[0] * side && y1 > v[1] * side && x0 < (v[2] + 1) * side && y0 < (v[3] + 1) * side;
  }

  private shapeLayers(b: Block, s: GroupShapes, { style, mpp, band }: DrawContext): Layer[] {
    const c = rgb(groupColor(style, s.group)), id = this.deckId(b, s.group), out: Layer[] = [];
    const { areas } = s, { minShapeArea } = style;
    if (style.fillOpacity > 0)
      out.push(new ShapeFillLayer({
        id,
        areas, minShapeArea, ends: s.triangles,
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
    if (style.outline) {
      const outline = (s.outline ??= closedRings(s.rings));
      out.push(new ShapeOutlineLayer({
        id: `${id}-outline`,
        areas, minShapeArea, ends: (s.outlineStarts ??= s.polygonRings.map((r) => outline.starts[r])),
        visible: this.isInView(b),
        data: pathData(outline) as never,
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
    return out;
  }

  pick(deckLayerId: string, index: number): ObjectPick | null {
    for (const b of this.drawnBlocks()) {
      if (b.pixels?.owns(deckLayerId)) {
        const p = b.pixels.pick(index), row = b.order ? b.order[index] : index;
        // the shape is here too, unless it came in a tile of centres
        if (row >= b.rows.length) return p;
        const [t, j] = b.rows[row];
        return { ...p, shape: { paths: ringsOf(t, j), closed: true }, approx: !!t.area };
      }
      if (!deckLayerId.startsWith(`poly-${this.info.id}-${b.n}-`)) continue;
      for (const s of b.shapes.values()) {
        const id = this.deckId(b, s.group);
        const p = deckLayerId === id ? index : deckLayerId === `${id}-outline` ? s.ringPolygon[index] ?? -1 : -1;
        if (p >= 0 && p < s.count) return this.shapePick(s, p);
      }
    }
    return null;
  }

  private shapePick(s: GroupShapes, p: number): ObjectPick {
    const paths: Float32Array[] = [];
    for (let r = s.polygonRings[p]; r < s.polygonRings[p + 1]; r++)
      paths.push(s.positions.slice(2 * s.rings.starts[r], 2 * s.rings.starts[r + 1]));
    const [x, y] = bboxCentre(paths[0]);
    return { layerId: this.info.id, objectId: s.objectIds[p], group: s.group, kind: "polygon", x, y, shape: { paths, closed: true }, approx: s.approx };
  }

  destroy() {
    this.destroyed = true;
    this.requests.remove(this);
    for (const e of [...this.entries.values(), ...this.large.values()]) e.ac?.abort();
  }
}
