// The size rule for polygons (decision D6): one whose bounding box covers
// less than `minShapeArea` screen px^2 is drawn as a single pixel at the
// centre of its box, any other as its contour and fill.
//
// The rule follows the zoom continuously without touching a buffer. Shapes
// are stored largest first, so those to draw at a zoom are the first few of
// their buffers: the layers below only shorten the draw call. Pixels are
// stored for every polygon with its area, and the shader drops those that are
// shapes now. Both sides compare the same float32 numbers (`areaCutoff`), so
// a polygon is always exactly one of the two.

import { PathLayer, ScatterplotLayer, SolidPolygonLayer } from "@deck.gl/layers";

/** Bounding-box area (level-0 px^2, float32) from which a polygon is a shape, at a
 * scale of `scale` screen px per level-0 px. */
export function areaCutoff(minShapeArea: number, scale: number): number {
  return Math.fround(minShapeArea / (scale * scale));
}

/** How many of `areas` (float32, largest first) are at least `cutoff`. */
export function countFrom(areas: Float32Array, cutoff: number): number {
  let lo = 0, hi = areas.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (areas[mid] >= cutoff) lo = mid + 1; else hi = mid;
  }
  return lo;
}

interface Prefix {
  /** areas of the polygons, largest first */
  areas: Float32Array;
  /** where each polygon starts in what is drawn (triangle indices, or outline vertices), length n + 1 */
  ends: Uint32Array;
  minShapeArea: number;
}

type DrawArgs = { uniforms: unknown };

/** Fills: triangles of the polygons that are shapes at the current zoom. */
export class ShapeFillLayer extends SolidPolygonLayer<unknown, Prefix> {
  static layerName = "ShapeFillLayer";

  draw(args: DrawArgs) {
    const { areas, ends, minShapeArea } = this.props;
    const n = ends[countFrom(areas, areaCutoff(minShapeArea, this.context.viewport.scale))];
    if (!n) return;
    const t = (this.state as { polygonTesselator: { vertexCount: number } }).polygonTesselator, all = t.vertexCount;
    t.vertexCount = n;
    super.draw(args as never);
    t.vertexCount = all;
  }
}

/** Outlines of the polygons that are shapes at the current zoom. */
export class ShapeOutlineLayer extends PathLayer<unknown, Prefix> {
  static layerName = "ShapeOutlineLayer";

  draw(args: DrawArgs) {
    const { areas, ends, minShapeArea } = this.props;
    const n = ends[countFrom(areas, areaCutoff(minShapeArea, this.context.viewport.scale))];
    if (!n) return;
    (this.state as { model?: { setInstanceCount(n: number): void } }).model?.setInstanceCount(n);
    super.draw(args as never);
  }
}

/** size of a pixel mark for the cursor and while highlighted, CSS px */
const PICK_PX = 5;

const VERTEX_END = `
  if (instanceRadius >= scatterplot.radiusScale) {
    gl_Position = vec4(0.0); // a shape at this zoom
  } else {
    // a square of whole device pixels, 1 CSS px wide; wider to pick it, and while highlighted
    float ratio = project.devicePixelRatio;
    bool wide = bool(picking.isActive) || isVertexHighlighted(picking_normalizeColor(geometry.pickingColor));
    float n = max(1.0, floor(ratio * (wide ? ${PICK_PX}.0 : 1.0) + 0.5));
    vec2 at = floor((gl_Position.xy / gl_Position.w * 0.5 + 0.5) * project.viewportSize) - floor(n * 0.5);
    at += (positions.xy * 0.5 + 0.5) * n;
    pixel_offset = positions.xy * n * 0.5;
    gl_Position.xy = (at / project.viewportSize * 2.0 - 1.0) * gl_Position.w;
  }
  project_ratio = project.devicePixelRatio;
  layer_index = scatterplot.lineWidthScale;
  unitPosition = vec2(0.0);
  innerUnitRadius = 1.0;
  outerRadiusPixels = 1.0;
`;

/** Marks are wider for picking and overlap: the one nearest to the cursor wins (and among equals the
 * one drawn last, as on screen). Only these layers use the
 * depth buffer (see points.ts): layers are flat, and drawn in order. Layers keep that order here
 * too, 100 steps apart. */
const FRAGMENT_START = `
  gl_FragDepth = gl_FragCoord.z;
  if (bool(picking.isActive))
    gl_FragDepth = 0.9 + (20.0 * max(abs(pixel_offset.x), abs(pixel_offset.y)) / project_ratio - 100.0 * layer_index) / 65535.0;
`;

/** One crisp pixel per polygon that is not a shape at the current zoom. The
 * polygon's area comes in as `getRadius`, the cutoff in the unused `radiusScale`. */
export class PixelLayer extends ScatterplotLayer<unknown, { minShapeArea: number; smallest: number }> {
  static layerName = "PixelLayer";

  getShaders() {
    const s = super.getShaders();
    return { ...s, inject: { ...s.inject, "vs:#decl": "out vec2 pixel_offset;\nflat out float project_ratio;\nflat out float layer_index;\n",
      "fs:#decl": "in vec2 pixel_offset;\nflat in float project_ratio;\nflat in float layer_index;\n", "fs:#main-start": FRAGMENT_START,
      "vs:#main-end": VERTEX_END + (s.inject?.["vs:#main-end"] ?? "") } };
  }

  draw({ uniforms }: { uniforms: { layerIndex?: number } }) {
    const { minShapeArea, smallest } = this.props;
    const cutoff = areaCutoff(minShapeArea, this.context.viewport.scale);
    if (smallest >= cutoff) return;
    const model = (this.state as { model: { shaderInputs: { setProps(p: object): void }; draw(p: unknown): void } }).model;
    model.shaderInputs.setProps({ scatterplot: {
      stroked: false, filled: true, billboard: true, antialiasing: false, radiusUnits: 2, radiusScale: cutoff,
      radiusMinPixels: 0, radiusMaxPixels: 0, // corners at the centre: the shader places them
      lineWidthUnits: 2, lineWidthScale: uniforms.layerIndex ?? 0, // unused by filled marks: tells the shader the layer's place
      lineWidthMinPixels: 0, lineWidthMaxPixels: 0,
    } });
    model.draw(this.context.renderPass);
  }
}
