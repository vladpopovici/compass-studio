import { Image, Maximize, PanelLeft, PanelRight, Ratio, ZoomIn, ZoomOut } from "lucide-react";
import { memo } from "react";
import type * as React from "react";
import type { ImageInfo } from "@/api";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { View } from "@/viewer/viewer";
import { magnification, zoomPercent } from "./format";
import { useLive, type Live } from "./live";

function Tip({ label, keys, children }: { label: string; keys?: string; children: React.ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent>{label}{keys && <kbd className="ml-2 font-mono text-muted-foreground">{keys}</kbd>}</TooltipContent>
    </Tooltip>
  );
}

/** Zoom and magnification; subscribes to the view itself. */
function ZoomReadout({ image, view: live }: { image: ImageInfo | null; view: Live<View | null> }) {
  const view = useLive(live);
  const mag = image && view ? magnification(image.objective_power, view.zoom) : null;
  return (
    <span className="w-24 text-center font-mono tabular-nums" title="Screen px per level-0 px; apparent magnification">
      {image && view ? zoomPercent(view.zoom) : "–"}{mag && <span className="text-muted-foreground"> {mag}</span>}
    </span>
  );
}

export const Toolbar = memo(function Toolbar(props: {
  images: ImageInfo[]; image: ImageInfo | null; view: Live<View | null>; onImage: (id: string) => void;
  onZoomBy: (d: number) => void; onFit: () => void; onOneToOne: () => void;
  opacity: number; onOpacity: (v: number) => void;
  left: boolean; onLeft: () => void; right: boolean; onRight: () => void;
}) {
  const { images, image, view } = props;
  return (
    <header className="flex h-9 shrink-0 items-center gap-1 border-b border-border px-2">
      <span className="mr-2 font-semibold tracking-tight">CompassStudio</span>
      <Select value={image?.id ?? ""} onValueChange={props.onImage} disabled={!images.length}>
        <SelectTrigger className="w-56" aria-label="Image"><SelectValue placeholder="No image" /></SelectTrigger>
        <SelectContent>
          {images.map((i) => (
            <SelectItem key={i.id} value={i.id}>
              {i.name ?? i.id}
              <span className="ml-2 text-muted-foreground">{i.width.toLocaleString()} × {i.height.toLocaleString()}</span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <div className="mx-2 h-4 w-px bg-border" />
      <Tip label="Zoom out" keys="−"><Button size="icon" aria-label="Zoom out" onClick={() => props.onZoomBy(-1)}><ZoomOut /></Button></Tip>
      <ZoomReadout image={image} view={view} />
      <Tip label="Zoom in" keys="+"><Button size="icon" aria-label="Zoom in" onClick={() => props.onZoomBy(1)}><ZoomIn /></Button></Tip>
      <Tip label="Fit to window" keys="0"><Button size="icon" aria-label="Fit" onClick={props.onFit}><Maximize /></Button></Tip>
      <Tip label="Actual pixels (1:1)" keys="1"><Button size="icon" aria-label="1:1" onClick={props.onOneToOne}><Ratio /></Button></Tip>
      <div className="mx-2 h-4 w-px bg-border" />
      <Tip label="Image at full opacity"><Button size="icon" aria-label="Image at full opacity" disabled={!image || props.opacity === 1}
        onClick={() => props.onOpacity(1)}><Image /></Button></Tip>
      <label className="flex items-center gap-2 text-muted-foreground"
             title="Opacity of the image: fade it to make annotations stand out. Annotations and label maps keep their own opacity.">
        <input type="range" min={0} max={1} step={0.05} value={props.opacity} disabled={!image} className="w-28 accent-primary"
               aria-label="Image opacity" onChange={(e) => props.onOpacity(+e.target.value)} />
        <span className="w-10 text-right font-mono tabular-nums">{Math.round(props.opacity * 100)} %</span>
      </label>
      <div className="flex-1" />
      <Tip label="Layers and label maps" keys="["><Button size="icon" aria-label="Sidebar" aria-pressed={props.left}
        onClick={props.onLeft} className={props.left ? "text-foreground" : undefined}><PanelLeft /></Button></Tip>
      <Tip label="Inspector" keys="]"><Button size="icon" aria-label="Inspector" aria-pressed={props.right}
        onClick={props.onRight} className={props.right ? "text-foreground" : undefined}><PanelRight /></Button></Tip>
    </header>
  );
});
