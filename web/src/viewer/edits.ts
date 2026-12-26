// Editing in the viewer (milestone 7, decision D8).
//
// Bulk layers stay as fetched. Objects changed since (by this client or by
// any other writer of the sidecar) are hidden in them and drawn here, from
// their current GeoJSON, one OverlaySource per editable layer. Objects being
// edited are hidden in both and live in the editor layer
// (editable-layers' EditableGeoJsonLayer, CARTESIAN coordinates, S5).
//
// Changed polygons follow the size rule of the bulk layers (bysize.ts): small
// on screen, they are single pixels. There are few, so they are split here.

import { COORDINATE_SYSTEM, type Layer } from "@deck.gl/core";
import {
  CompositeMode, DrawLineStringMode, DrawPointMode, DrawPolygonByDraggingMode, DrawPolygonMode,
  DrawRectangleMode, EditableGeoJsonLayer, ModifyMode, TranslateMode,
} from "@deck.gl-community/editable-layers";
import { GeoJsonLayer } from "@deck.gl/layers";
import type { ImageInfo, LayerInfo } from "../api";
import { groupColor, rgb, type AnnSource, type AnnStyle, type DrawContext, type ObjectPick } from "./annstyle";
import { areaCutoff } from "./bysize";
import { PointBuffers } from "./points";
import type { View } from "./viewer";
import { centreOf, kindOf, outlineOf, type Geometry } from "./geometry";

/** An object's current state, as drawn by the overlay or edited. */
export interface EditFeature {
  id: number;
  group: number;
  geometry: Geometry;
}

export type Tool = "select" | "modify" | "polygon" | "lasso" | "rectangle" | "ellipse" | "point" | "line";
export const DRAW_TOOLS: ReadonlySet<Tool> = new Set(["polygon", "lasso", "rectangle", "ellipse", "point", "line"]);

/** Changed objects of one editable layer, drawn over its (hiding) bulk layers. */
export class OverlaySource implements AnnSource {
  onChange?: () => void;
  private features: EditFeature[] = [];
  private shown: EditFeature[] = [];
  private data: object | null = null;
  private dataKey = "";
  /** bounding-box areas of the changed polygons, smallest first */
  private areas: Float32Array = new Float32Array(0);
  private cutoff = 0;
  /** changed polygons under the cutoff */
  private small = 0;
  private pixels: { buffers: PointBuffers; features: EditFeature[] } | null = null;

  constructor(readonly info: LayerInfo) {}

  get layerId() {
    return this.info.id;
  }

  get deckId() {
    return `overlay-${this.info.id}`;
  }

  setFeatures(f: EditFeature[]) {
    this.features = f;
    this.areas = Float32Array.from(f.filter((x) => x.geometry.type === "Polygon"), (x) => boxArea(x.geometry)).sort();
    this.small = this.under();
    this.data = null;
    this.onChange?.();
  }

  get count() {
    return this.features.length;
  }

  private under(): number {
    const i = this.areas.findIndex((a) => a >= this.cutoff);
    return i < 0 ? this.areas.length : i;
  }

  setView(view: View, _image: ImageInfo, style: AnnStyle) {
    this.cutoff = areaCutoff(style.minShapeArea, 2 ** view.zoom);
    const n = this.under();
    if (n === this.small) return;
    this.small = n; // polygons moved between shapes and pixels
    this.data = null;
    this.onChange?.();
  }

  layers(ctx: DrawContext): Layer[] {
    const { style } = ctx;
    if (!style.visible || !this.features.length) return [];
    const key = style.hidden.join(",");
    if (!this.data || key !== this.dataKey) {
      const hidden = new Set(style.hidden);
      const all = this.features.filter((f) => !hidden.has(f.group));
      const small = all.filter((f) => f.geometry.type === "Polygon" && boxArea(f.geometry) < this.cutoff), tiny = new Set(small);
      this.shown = all.filter((f) => !tiny.has(f));
      this.pixels = small.length ? { features: small, buffers: new PointBuffers(
        this.info, `${this.deckId}-pixels`, "polygon", Float32Array.from(small.flatMap((f) => centreOf(f.geometry))),
        Uint32Array.from(small, (f) => f.group), small.map((f) => f.id), Float32Array.from(small, (f) => boxArea(f.geometry))) } : null;
      this.data = { type: "FeatureCollection", features: this.shown.map((f) => ({ type: "Feature", id: f.id, geometry: f.geometry, properties: f })) };
      this.dataKey = key;
    }
    return [this.layer(ctx, this.data), ...(this.pixels ? [this.pixels.buffers.layer(ctx)] : [])];
  }

  private layer({ style, mpp, band }: DrawContext, data: object) {
    const colors = this.info.groups.map((g) => rgb(groupColor(style, g.index)));
    const colorOf = (f: { properties: EditFeature }) => colors[f.properties.group] ?? [128, 128, 128];
    return new GeoJsonLayer({
      id: this.deckId,
      data: data as never,
      coordinateSystem: COORDINATE_SYSTEM.CARTESIAN,
      opacity: style.opacity,
      filled: true,
      stroked: true,
      pointType: "circle",
      getFillColor: (f) => {
        const ft = f as unknown as { properties: EditFeature };
        return [...colorOf(ft), ft.properties.geometry.type === "Point" ? 255 : Math.round(255 * style.fillOpacity)];
      },
      getLineColor: (f) => {
        const ft = f as unknown as { properties: EditFeature };
        const t = ft.properties.geometry.type;
        return [...colorOf(ft), t === "Point" || (t === "Polygon" && !style.outline) ? 0 : 255];
      },
      lineWidthUnits: "common",
      getLineWidth: style.widths[band] / mpp,
      lineWidthMinPixels: 1,
      lineCapRounded: true,
      lineJointRounded: true,
      pointRadiusUnits: "common",
      getPointRadius: style.sizes[band] / 2 / mpp,
      pointRadiusMinPixels: 1,
      pickable: true,
      autoHighlight: true,
      highlightColor: [255, 255, 255, 120],
      updateTriggers: {
        getFillColor: [colors.flat().join(), style.fillOpacity],
        getLineColor: [colors.flat().join(), style.outline],
      },
    });
  }

  pick(deckLayerId: string, index: number): ObjectPick | null {
    if (this.pixels?.buffers.owns(deckLayerId)) return featurePick(this.info.id, this.pixels.features[index]);
    if (deckLayerId !== this.deckId) return null;
    const f = this.shown[index];
    return f ? featurePick(this.info.id, f) : null;
  }
}

/** Area of a polygon's bounding box, level-0 px^2 (float32, as in the bulk layers). */
function boxArea(g: Geometry): number {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of (g as { coordinates: number[][][] }).coordinates[0]) {
    x0 = Math.min(x0, x); x1 = Math.max(x1, x);
    y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  return Math.fround((x1 - x0) * (y1 - y0));
}

export function featurePick(layerId: string, f: EditFeature): ObjectPick {
  const [x, y] = centreOf(f.geometry);
  return { layerId, objectId: f.id, group: f.group, kind: kindOf(f.geometry), x, y, shape: outlineOf(f.geometry) };
}

/** Is a pick (editable-layers) one of the editor's handles? */
type EditPick = { isGuide?: boolean; object?: { properties?: { editHandleType?: string } } };

/** Vertex editing: drag a vertex, drag or click an edge midpoint to add one, Alt+click a vertex to remove it. */
class VertexMode extends ModifyMode {
  handleClick(event: Parameters<ModifyMode["handleClick"]>[0], props: Parameters<ModifyMode["handleClick"]>[1]) {
    const existing = (event.picks as EditPick[]).some((p) => p.isGuide && p.object?.properties?.editHandleType === "existing");
    if (existing && !(event.sourceEvent as MouseEvent | undefined)?.altKey) return;
    super.handleClick(event, props);
  }
}

/** Moving whole objects: drag inside one, but not on a handle (those belong to VertexMode). */
class MoveMode extends TranslateMode {
  isSelectionPicked(picks: Parameters<TranslateMode["isSelectionPicked"]>[0], props: Parameters<TranslateMode["isSelectionPicked"]>[1]) {
    if ((picks as EditPick[] | undefined)?.some((p) => p.isGuide)) return false;
    return super.isSelectionPicked(picks, props);
  }
}

const MODES: Record<Exclude<Tool, "select">, () => object> = {
  modify: () => new CompositeMode([new VertexMode(), new MoveMode()]),
  polygon: () => new DrawPolygonMode(),
  lasso: () => new DrawPolygonByDraggingMode(),
  rectangle: () => new DrawRectangleMode(),
  ellipse: () => new DrawRectangleMode(),
  point: () => new DrawPointMode(),
  line: () => new DrawLineStringMode(),
};
const modeCache = new Map<Tool, object>();

export function modeFor(tool: Exclude<Tool, "select">): object {
  let m = modeCache.get(tool);
  if (!m) modeCache.set(tool, (m = MODES[tool]()));
  return m;
}

export interface EditEvent {
  updatedData: { type: "FeatureCollection"; features: { geometry: Geometry; properties?: Record<string, unknown> }[] };
  editType: string;
  editContext?: { featureIndexes?: number[] };
}

/** The editor layer: drawing (empty data) or editing checked-out features. */
export function editorLayer(opts: {
  tool: Exclude<Tool, "select">; features: EditFeature[]; style: AnnStyle | null; info: LayerInfo | null;
  onEdit: (e: EditEvent) => void; zoom: number;
  /** µm per level-0 px, for the length shown while drawing a line (null: px) */
  mpp: number | null;
}): Layer {
  const { tool, features, style, info } = opts;
  const colorOf = (g: number) => (style && info ? rgb(groupColor(style, g)) : [255, 255, 255]);
  const data = {
    type: "FeatureCollection",
    features: features.map((f) => ({ type: "Feature", id: f.id, geometry: f.geometry, properties: { id: f.id, group: f.group } })),
  };
  return new EditableGeoJsonLayer({
    id: "edit",
    data: data as never,
    mode: modeFor(tool) as never,
    selectedFeatureIndexes: tool === "modify" ? features.map((_, i) => i) : [],
    coordinateSystem: COORDINATE_SYSTEM.CARTESIAN,
    modeConfig: tool === "lasso" ? { throttleMs: 16 }
      : tool === "rectangle" || tool === "ellipse" ? { dragToDraw: true }
      : tool === "line" ? { formatTooltip: (d: number) => (opts.mpp ? `${(d * opts.mpp).toFixed(1)} µm` : `${d.toFixed(0)} px`) }
      : {},
    // characterSet "auto": the default atlas is ASCII only (no µ)
    _subLayerProps: { tooltips: { characterSet: "auto", getSize: 13, background: true, getBackgroundColor: [0, 0, 0, 170], getColor: [255, 255, 255, 255],
                                  getPixelOffset: [0, -14] } },
    onEdit: opts.onEdit as never,
    pickingRadius: 6,
    getFillColor: ((f: { properties?: { group?: number } }) => [...colorOf(f.properties?.group ?? 0), 70]) as never,
    getLineColor: ((f: { properties?: { group?: number } }) => [...colorOf(f.properties?.group ?? 0), 255]) as never,
    getTentativeFillColor: [255, 255, 255, 40],
    getTentativeLineColor: [255, 255, 255, 230],
    getLineWidth: 2,
    lineWidthUnits: "pixels",
    getRadius: 5,
    pointRadiusUnits: "pixels",
    editHandlePointRadius: 4,
    getEditHandlePointColor: [255, 255, 255, 255],
    getEditHandlePointOutlineColor: [20, 20, 20, 255],
  } as never);
}

/** Remove the last clicked vertex of a polygon or line being drawn; false if there is none. */
export function popVertex(tool: Tool): boolean {
  if (tool !== "polygon" && tool !== "line") return false;
  const m = modeCache.get(tool) as { getClickSequence?: () => unknown[] } | undefined;
  const seq = m?.getClickSequence?.();
  if (!seq?.length) return false;
  seq.pop();
  return true;
}
