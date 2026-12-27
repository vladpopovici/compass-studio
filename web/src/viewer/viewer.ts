// Framework-free slide viewer: a deck.gl OrthographicView over level-0 pixel
// coordinates (y down) with the image tile layer. The React shell and the
// spike benches drive it through this class only.

import { Deck, LinearInterpolator, OrthographicView, type OrthographicViewState } from "@deck.gl/core";
import type { ImageInfo } from "../api";
import type { Layer } from "@deck.gl/core";
import { SolidPolygonLayer } from "@deck.gl/layers";
import { ChannelSource, type ChannelSetting } from "./channels";
import { LabelSource, type LabelStyle } from "./labels";
import {
  ASSUMED_MPP, bandAt, selectionLayers, type AnnSource, type AnnStyle, type BandId, type ObjectPick,
} from "./annstyle";
import { fitZoom, makeTileLayer, TILE_PRESETS, TileStats, type TileOptions } from "./tiles";

export interface View {
  /** level-0 px at the centre of the canvas */
  x: number;
  y: number;
  /** log2 of screen px per level-0 px (0 = 1:1) */
  zoom: number;
  /** canvas size in CSS px */
  width: number;
  height: number;
}

export interface ViewerOptions {
  onView?: (v: View) => void;
  /** cursor in level-0 px, and the annotation object under it */
  onHover?: (p: [number, number] | null, pick: ObjectPick | null) => void;
  /** click: the object under the cursor (null: none); `add` with Shift */
  onClick?: (pick: ObjectPick | null, add: boolean) => void;
  tiles?: TileOptions;
  /** zoom limits relative to 1:1; the lower limit is also bounded by fit - 1 */
  maxZoom?: number;
}

const ANIMATE_MS = 180;
// Wheel zoom applies at once (smooth: true animated each notch over about
// 250 ms, so the view trailed the wheel); a short glide after a drag.
const CONTROLLER = { inertia: 120, scrollZoom: { speed: 0.02, smooth: false }, keyboard: false, doubleClickZoom: true };
/** opacity factor of annotation layers other than the working layer */
const DIM = 0.35;

/** deck layer id of the editor (its picks are handles, not annotation objects) */
const EDITOR_ID = "edit";

/** Background of an element as RGB, whatever CSS colour space it is given in. */
function canvasColor(el: HTMLElement): [number, number, number] {
  const c = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  c.canvas.width = c.canvas.height = 1;
  c.fillStyle = getComputedStyle(el).backgroundColor;
  c.fillRect(0, 0, 1, 1);
  const [r, g, b] = c.getImageData(0, 0, 1, 1).data;
  return [r, g, b];
}

export class Viewer {
  readonly stats = new TileStats();
  /** frames rendered so far (for measurements) */
  frames = 0;
  private deck: Deck<OrthographicView>;
  private info: ImageInfo | null = null;
  private vs: OrthographicViewState = { target: [0, 0, 0], zoom: 0 };
  private size: [number, number] = [1, 1];
  private resize: ResizeObserver;
  private imageLayer: Layer | null = null;
  /** multichannel images: the channels and how they are shown */
  private channels: ChannelSource | null = null;
  private channelSettings: ChannelSetting[] = [];
  /** 1: as it is; 0: only the canvas behind it */
  private imageOpacity = 1;
  private labels = new Map<string, { source: LabelSource; style: LabelStyle }>();
  private annotations: { source: AnnSource; style: AnnStyle }[] = [];
  private selection: ObjectPick[] = [];
  /** size band at the current zoom; layers are rebuilt when it changes */
  private band: BandId | null = null;
  private renderQueued = false;
  /** editor layer (milestone 7), drawn on top */
  private overlay: Layer[] = [];
  private focus: string | null = null;
  /** counts changes of `focus` (dimmed layers are copies) */
  private epoch = 0;

  constructor(private parent: HTMLDivElement, private opts: ViewerOptions = {}) {
    this.deck = new Deck({
      // layers are flat and drawn in order; WebGL keeps the state of the layer before unless told
      parameters: { depthCompare: "always", depthWriteEnabled: false },
      parent,
      views: new OrthographicView({ id: "ortho", flipY: true }),
      viewState: this.vs,
      controller: CONTROLLER,
      onViewStateChange: ({ viewState }) => {
        this.setViewState(viewState as OrthographicViewState);
      },
      onHover: (info) => this.opts.onHover?.(info.coordinate ? [info.coordinate[0], info.coordinate[1]] : null,
                                              this.objectPick(info.layer?.id, info.index)),
      onClick: (info, ev) => {
        if (info.layer?.id === EDITOR_ID) return; // the editor handles its own clicks
        this.opts.onClick?.(this.objectPick(info.layer?.id, info.index), !!(ev.srcEvent as MouseEvent | undefined)?.shiftKey);
      },
      onAfterRender: () => {
        this.frames++;
        this.stats.markDrawn(performance.now());
      },
      getCursor: ({ isDragging, isHovering }) => (isDragging ? "grabbing" : isHovering ? "pointer" : "crosshair"),
    });
    this.resize = new ResizeObserver(() => {
      const r = parent.getBoundingClientRect();
      this.size = [Math.max(1, r.width), Math.max(1, r.height)];
      this.setViewState(this.vs);
    });
    this.resize.observe(parent);
    const r = parent.getBoundingClientRect();
    this.size = [Math.max(1, r.width), Math.max(1, r.height)];
  }

  get image() {
    return this.info;
  }

  /** Show an image; `view` restores a position (else fit). */
  setImage(info: ImageInfo | null, view?: Partial<Pick<View, "x" | "y" | "zoom">>) {
    this.info = info;
    this.channels?.destroy();
    const multi = info?.display === "channels";
    this.channels = info && multi ? new ChannelSource(info, this.stats, this.opts.tiles ?? TILE_PRESETS.tuned) : null;
    this.channelSettings = [];
    this.imageLayer = info && !multi ? makeTileLayer(info, this.stats, "", this.opts.tiles ?? TILE_PRESETS.tuned) : null;
    this.render();
    if (!info) return;
    const fit = this.fitZoom();
    this.setViewState({
      target: [view?.x ?? info.width / 2, view?.y ?? info.height / 2, 0],
      zoom: view?.zoom ?? fit,
    });
  }

  /** Label maps drawn over the image, bottom first; sources are kept while listed. */
  setLabels(entries: { info: ImageInfo; style: LabelStyle }[]) {
    const keep = new Set(entries.map((e) => e.info.id));
    for (const [id, l] of this.labels)
      if (!keep.has(id) || l.source.info.version !== entries.find((e) => e.info.id === id)!.info.version) {
        l.source.destroy();
        this.labels.delete(id);
      }
    const next = new Map<string, { source: LabelSource; style: LabelStyle }>();
    for (const { info, style } of entries) {
      const source = this.labels.get(info.id)?.source ?? new LabelSource(info, this.opts.tiles ?? TILE_PRESETS.tuned);
      source.setStyle(style);
      next.set(info.id, { source, style });
    }
    this.labels = next;
    this.render();
  }

  /** How the channels of a multichannel image are shown (one entry per channel). */
  setChannels(settings: ChannelSetting[]) {
    if (settings.length && settings.length !== this.info?.channels.length) return; // another image's
    this.channelSettings = settings;
    this.render();
  }

  /** Opacity of the image over the canvas colour; label maps and annotations keep theirs. */
  setImageOpacity(opacity: number) {
    if (opacity === this.imageOpacity) return;
    this.imageOpacity = opacity;
    this.render();
  }

  /** The canvas colour drawn over the image: the same picture as a transparent image, without
   * showing twice where tiles of two levels overlap while loading, and one layer for any image. */
  private veil(info: ImageInfo): Layer {
    const { width: w, height: h } = info;
    return new SolidPolygonLayer({
      id: `image-veil-${info.id}`,
      data: [[[0, 0], [w, 0], [w, h], [0, h]]],
      getPolygon: (d: number[][]) => d as never,
      // alpha here, not `opacity`, which deck applies with a gamma
      getFillColor: [...canvasColor(this.parent), Math.round(255 * (1 - this.imageOpacity))],
      pickable: false,
    });
  }

  /** Values of the shown channels under a level-0 point (multichannel images). */
  channelsAt(x: number, y: number): { channel: number; value: number }[] {
    if (!this.channels) return [];
    const level = Math.max(0, Math.floor(-(this.vs.zoom as number) + 1e-9));
    return this.channels.valuesAt(x, y, level, this.channelSettings);
  }

  /** Label values under a level-0 point, for visible maps (top first). */
  labelsAt(x: number, y: number): { info: ImageInfo; value: number }[] {
    const level = Math.max(0, Math.floor(-(this.vs.zoom as number) + 1e-9));
    const out: { info: ImageInfo; value: number }[] = [];
    for (const { source, style } of [...this.labels.values()].reverse()) {
      if (!style.visible) continue;
      const v = source.valueAt(x, y, level);
      if (v !== null) out.push({ info: source.info, value: v });
    }
    return out;
  }

  /** Annotation sources drawn above the label maps, bottom first. */
  setAnnotations(entries: { source: AnnSource; style: AnnStyle }[]) {
    const known = new Set(this.annotations.map((e) => e.source));
    this.annotations = entries;
    for (const { source, style } of entries) {
      if (!known.has(source)) source.onChange = () => this.queueRender();
      // styles can change what a tiled source fetches (polygon size cutoff)
      if (this.info) source.setView?.(this.view(), this.info, style);
    }
    this.render();
  }

  /** The editor layer (or none), drawn above everything; `drawing` turns off double-click zoom. */
  setEditor(layer: Layer | null, drawing = false) {
    this.overlay = layer ? [layer] : [];
    this.deck.setProps({ controller: { ...CONTROLLER, doubleClickZoom: !drawing } });
    this.render();
  }

  /** The working annotation layer: drawn above every other annotation, the
   * only one pickable; the others dimmed to `DIM`. `null`: none. */
  setFocus(focus: string | null) {
    if (focus !== this.focus) this.epoch++;
    this.focus = focus;
    this.render();
  }

  /** Selected objects, outlined. */
  setSelection(picks: ObjectPick[]) {
    this.selection = picks;
    this.render();
  }

  private objectPick(deckLayerId: string | undefined, index: number): ObjectPick | null {
    if (!deckLayerId || index < 0) return null;
    for (const { source } of this.annotations) {
      const p = source.pick(deckLayerId, index);
      if (p) return p;
    }
    return null;
  }

  /** Object under a canvas position (CSS px), as hover would pick it; for measurements. */
  pickAt(x: number, y: number): ObjectPick | null {
    const info = this.deck.pickObject({ x, y, radius: 0 });
    return info ? this.objectPick(info.layer?.id, info.index) : null;
  }

  labelSource(id: string): LabelSource | undefined {
    return this.labels.get(id)?.source;
  }

  private render() {
    const layers: Layer[] = this.imageLayer ? [this.imageLayer] : [];
    if (this.channels) layers.push(...this.channels.layers(this.channelSettings));
    if (this.info && this.imageOpacity < 1) layers.push(this.veil(this.info));
    for (const { source, style } of this.labels.values()) layers.push(source.layer(style));
    const mpp = this.info?.mpp || ASSUMED_MPP, zoom = this.vs.zoom as number;
    const band = (this.band = bandAt(mpp, zoom).id);
    const top: Layer[] = [], f = this.focus;
    for (const { source, style } of this.annotations) {
      const own = source.layers({ style, mpp, band, zoom, epoch: this.epoch });
      if (!f) layers.push(...own);
      else if (source.layerId === f) top.push(...own);
      else layers.push(...own.map((l) => l.clone({ opacity: (l.props.opacity ?? 1) * DIM, pickable: false })));
    }
    layers.push(...top);
    if (this.selection.length) {
      const size = Math.max(...this.annotations.map((p) => p.style.sizes[band]), 0);
      layers.push(...selectionLayers(this.selection, size, mpp));
    }
    layers.push(...this.overlay);
    this.deck.setProps({ layers });
  }

  /** Render on the next frame (sources changing data in bursts). */
  private queueRender() {
    if (this.renderQueued) return;
    this.renderQueued = true;
    requestAnimationFrame(() => {
      this.renderQueued = false;
      this.render();
    });
  }

  view(): View {
    const [x, y] = this.vs.target as number[];
    return { x, y, zoom: this.vs.zoom as number, width: this.size[0], height: this.size[1] };
  }

  fitZoom(): number {
    return this.info ? fitZoom(this.info, this.size[0] * 0.95, this.size[1] * 0.95) : 0;
  }

  fit() {
    if (!this.info) return;
    this.animate([this.info.width / 2, this.info.height / 2], this.fitZoom());
  }

  zoomTo(zoom: number, around?: [number, number]) {
    const v = this.view();
    let target: [number, number] = [v.x, v.y];
    if (around) {
      // keep the level-0 point `around` fixed on screen
      const k = 2 ** (v.zoom - this.clampZoom(zoom));
      target = [around[0] + (v.x - around[0]) * k, around[1] + (v.y - around[1]) * k];
    }
    this.animate(target, zoom);
  }

  zoomBy(delta: number) {
    this.zoomTo((this.vs.zoom as number) + delta);
  }

  /** Pan by a fraction of the canvas size. */
  panBy(fx: number, fy: number) {
    const v = this.view();
    const s = 2 ** v.zoom;
    this.animate([v.x + (fx * v.width) / s, v.y + (fy * v.height) / s], v.zoom);
  }

  destroy() {
    for (const l of this.labels.values()) l.source.destroy();
    this.channels?.destroy();
    for (const a of this.annotations) a.source.destroy?.();
    this.resize.disconnect();
    this.deck.finalize();
  }

  private clampZoom(z: number) {
    const lo = this.fitZoom() - 1, hi = this.opts.maxZoom ?? 6;
    return Math.min(hi, Math.max(Math.min(lo, hi), z));
  }

  private animate(target: [number, number], zoom: number) {
    this.setViewState({
      target: [target[0], target[1], 0], zoom,
      transitionDuration: ANIMATE_MS,
      transitionInterpolator: new LinearInterpolator(["target", "zoom"]),
    });
  }

  private setViewState(v: OrthographicViewState) {
    // Change deck's objects only where clamping changes a value: during a
    // transition deck compares the states we hand back with its own
    // (target arrays included) and restarts the transition on any difference.
    const zoom = this.clampZoom(v.zoom as number);
    const t = v.target as number[];
    let [x, y] = t;
    if (this.info) {
      // the view centre stays on the image
      x = Math.min(this.info.width, Math.max(0, x));
      y = Math.min(this.info.height, Math.max(0, y));
    }
    const target = (x === t[0] && y === t[1] ? t : t.length > 2 ? [x, y, t[2]] : [x, y]) as [number, number];
    const minZoom = this.clampZoom(-Infinity), maxZoom = this.clampZoom(Infinity);
    this.vs = target === t && zoom === v.zoom && v.minZoom === minZoom && v.maxZoom === maxZoom
      ? v : { ...v, target, zoom, minZoom, maxZoom };
    this.deck.setProps({ viewState: this.vs });
    if (this.info) for (const { source, style } of this.annotations) source.setView?.(this.view(), this.info, style);
    if (this.annotations.length && bandAt(this.info?.mpp || ASSUMED_MPP, zoom).id !== this.band) this.render();
    this.opts.onView?.(this.view());
  }
}
