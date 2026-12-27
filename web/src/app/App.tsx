// Application: image picker, pan/zoom viewer, sidebar (annotation layers,
// label maps), inspector for selected objects, status bar.
// URL: /?image=<id>&x=&y=&z=#token=<token>  (position kept on reload; the
// token stays in the fragment, which the browser never sends).

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getJSON, type ImageInfo } from "@/api";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { TooltipProvider } from "@/components/ui/tooltip";
import { DEFAULT_STYLE, type LabelStyle } from "@/viewer/labels";
import { ASSUMED_MPP, bandAt, DEFAULT_ANN_STYLE, type ObjectPick } from "@/viewer/annstyle";
import { DRAW_TOOLS, editorLayer, featurePick, type Tool } from "@/viewer/edits";
import type { Geometry } from "@/viewer/geometry";
import type { View, Viewer } from "@/viewer/viewer";
import { useAnnotations, useObjects } from "./annotations";
import { ChannelPanel } from "./ChannelPanel";
import { useChannels } from "./channels";
import { Busy, DiscardDialog, EditBar, ForkDialog, NewLayerDialog, Toast, TOOLS, WorkChip } from "./EditBar";
import { useEditing } from "./editing";
import { Inspector, objectKey } from "./Inspector";
import { LabelPanel, type LabelMapState } from "./LabelPanel";
import { LayersPanel, layerName, type Work } from "./LayersPanel";
import { Live, useStable } from "./live";
import { Sidebar } from "./Sidebar";
import { StatusBar } from "./StatusBar";
import { Toolbar } from "./Toolbar";
import { ViewerPane } from "./ViewerPane";

type Load = { state: "loading" } | { state: "error"; message: string } | { state: "ready"; images: ImageInfo[] };

function initialView() {
  const q = new URLSearchParams(location.search);
  const num = (k: string) => (q.has(k) && Number.isFinite(+q.get(k)!) ? +q.get(k)! : undefined);
  return { image: q.get("image"), x: num("x"), y: num("y"), zoom: num("z") };
}

function writeUrl(image: string, v: View | null) {
  const q = new URLSearchParams({ image });
  if (new URLSearchParams(location.search).has("debug")) q.set("debug", "");
  if (v) {
    q.set("x", v.x.toFixed(0));
    q.set("y", v.y.toFixed(0));
    q.set("z", v.zoom.toFixed(2));
  }
  history.replaceState(null, "", `?${q}${location.hash}`);
}

export function App() {
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [viewer, setViewer] = useState<Viewer | null>(null);
  const [imageId, setImageId] = useState<string | null>(null);
  // per-frame values: only the status bar and the zoom readout subscribe (live.ts)
  const live = useMemo(() => ({
    view: new Live<View | null>(null), cursor: new Live<[number, number] | null>(null), hover: new Live<ObjectPick | null>(null),
  }), []);
  /** the zoom once the view settles (or crosses a size band): for the panels, which need not follow every frame */
  const [zoom, setZoom] = useState(0);
  const [styles, setStyles] = useState<Record<string, LabelStyle>>({});
  const [values, setValues] = useState<Record<string, number[]>>({});
  /** opacity of the image itself; kept when switching images */
  const [imageOpacity, setImageOpacity] = useState(1);
  const [left, setLeft] = useState(true);
  const [right, setRight] = useState(false);
  const [tab, setTab] = useState<string | null>(null);
  const [selection, setSelection] = useState<ObjectPick[]>([]);
  const restore = useRef(initialView());

  useEffect(() => {
    getJSON<ImageInfo[]>("images").then(
      (images) => {
        setLoad({ state: "ready", images });
        const want = restore.current.image;
        const slides = images.filter((i) => i.role !== "labels");
        setImageId(slides.find((i) => i.id === want)?.id ?? slides[0]?.id ?? null);
      },
      (e: Error) => setLoad({
        state: "error",
        message: e.message.endsWith("401") ? "Session token missing or wrong: open the URL the server printed." : e.message,
      }));
  }, []);

  const all = useMemo(() => (load.state === "ready" ? load.images : []), [load]);
  const images = useMemo(() => all.filter((i) => i.role !== "labels"), [all]);
  const image = images.find((i) => i.id === imageId) ?? null;
  const multi = image?.display === "channels" ? image : null;
  const labelInfos = useMemo(() => all.filter((i) => i.role === "labels" && i.aligned_to === imageId), [all, imageId]);
  const maps: LabelMapState[] = useMemo(() => labelInfos.map((info) => ({
    info, style: styles[info.id] ?? DEFAULT_STYLE, values: values[info.id] ?? [],
  })), [labelInfos, styles, values]);

  // the URL and the settled zoom follow the view 300 ms after it stops
  const urlImage = useRef<string | null>(null);
  urlImage.current = image?.id ?? null;
  const mppRef = useRef(ASSUMED_MPP);
  mppRef.current = image?.mpp || ASSUMED_MPP;
  const zoomRef = useRef(zoom);
  const settleTimer = useRef(0);
  const onView = useCallback((v: View) => {
    live.view.set(v);
    const settle = () => {
      if (zoomRef.current !== v.zoom) setZoom((zoomRef.current = v.zoom));
    };
    if (bandAt(mppRef.current, zoomRef.current).id !== bandAt(mppRef.current, v.zoom).id) settle();
    clearTimeout(settleTimer.current);
    settleTimer.current = window.setTimeout(() => {
      settle();
      if (urlImage.current) writeUrl(urlImage.current, v);
    }, 300);
  }, [live]);

  useEffect(() => {
    if (!viewer) return;
    const r = restore.current;
    const keep = image && r.image === image.id;
    viewer.setImage(image, keep ? { x: r.x, y: r.y, zoom: r.zoom } : undefined);
  }, [viewer, image]);

  useEffect(() => {
    viewer?.setImageOpacity(imageOpacity);
  }, [viewer, imageOpacity]);

  const ch = useChannels(image);
  useEffect(() => {
    viewer?.setChannels(ch.settings);
  }, [viewer, ch.settings]);

  useEffect(() => {
    if (!viewer) return;
    viewer.setLabels(labelInfos.map((info) => ({ info, style: styles[info.id] ?? DEFAULT_STYLE })));
    // maps without a class table: list the values found on the coarsest level
    for (const info of labelInfos) {
      if (info.classes?.length || values[info.id]) continue;
      viewer.labelSource(info.id)?.discover().then(
        (v) => setValues((old) => ({ ...old, [info.id]: v })),
        () => setValues((old) => ({ ...old, [info.id]: [] })));
    }
  }, [viewer, labelInfos, styles, values]);

  const setStyle = useCallback((id: string, s: LabelStyle) => setStyles((old) => ({ ...old, [id]: s })), []);

  const ann = useAnnotations(image?.id ?? null);
  // ?debug exposes the viewer for end-to-end measurements
  useEffect(() => {
    if (viewer && new URLSearchParams(location.search).has("debug"))
      (window as unknown as { __cs?: unknown }).__cs = { viewer, ann, edit };
  });
  const { objects, invalidate } = useObjects(selection);
  const layerById = useMemo(() => new Map(ann.layers.map((l) => [l.info.id, l.info])), [ann.layers]);
  const edit = useEditing({ imageId: image?.id ?? null, ann, selection, setSelection, invalidate, zoom });
  const canEdit = ann.stores.some((s) => s.editable);
  // the working layer: on top, the only one pickable, the others dimmed
  const [work, setWork] = useState<Work | null>(null);
  const lockWork = useCallback((w: Work | null) => {
    setWork(w);
    if (!w) return;
    const l = ann.layers.find((x) => x.info.id === w);
    if (l && !l.style.visible) ann.setStyle(l.info.id, { ...l.style, visible: true });
    if (canEdit && l?.info.groups.length && edit.target?.layerId !== w) edit.setTarget({ layerId: w, group: l.info.groups[0].index });
    setSelection((sel) => sel.filter((p) => p.layerId === w));
  }, [ann, canEdit, edit]);
  // it follows its layer to a fork, and is released when the layer goes
  useEffect(() => {
    if (!work || layerById.has(work) || !ann.layers.length) return;
    const fork = ann.layers.find((l) => l.info.forked_from === work);
    setWork(fork ? fork.info.id : null);
  }, [work, layerById, ann.layers]);
  useEffect(() => {
    viewer?.setFocus(work);
  }, [viewer, work]);
  const workInfo = work ? layerById.get(work) : undefined;
  const releaseWork = useCallback(() => setWork(null), []);
  const workName = workInfo ? layerName(workInfo) : null;
  const workChip = useMemo(() => (workName ? <WorkChip layer={workName} onRelease={releaseWork} /> : null), [workName, releaseWork]);
  const [newLayer, setNewLayer] = useState(false);
  /** "Discard changes" (true) or "Discard edits" of a layer (its id) waiting for confirmation */
  const [discardAsk, setDiscardAsk] = useState<boolean | string>(false);
  const [names, setNames] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    Promise.all(ann.stores.map((s) => getJSON<{ attributes: string[] }>(`stores/${encodeURIComponent(s.id)}/attributes`)))
      .then((r) => live && setNames([...new Set(r.flatMap((x) => x.attributes))].sort()), () => {});
    return () => {
      live = false;
    };
  }, [ann.stores]);
  const drawn = useMemo(() => [...ann.drawn, ...edit.overlayEntries], [ann.drawn, edit.overlayEntries]);
  useEffect(() => {
    viewer?.setAnnotations(drawn);
  }, [viewer, drawn]);
  // objects being edited are drawn by the editor, not outlined as selected
  useEffect(() => {
    const busy = new Set(edit.checkout?.features.map((f) => `${edit.checkout!.layerId}|${f.id}`));
    viewer?.setSelection(busy.size ? selection.filter((p) => !busy.has(objectKey(p))) : selection);
  }, [viewer, selection, edit.checkout]);
  // the editor layer: drawing (pending objects shown until saved) or the checked-out selection
  const { tool, checkout, pending, onEdit, drawTick, targetInfo } = edit;
  useEffect(() => {
    if (!viewer) return;
    if (tool === "select" || (tool === "modify" && !checkout)) {
      viewer.setEditor(null);
      return;
    }
    const info = tool === "modify" ? layerById.get(checkout!.layerId) ?? null : targetInfo;
    const style = info ? ann.layers.find((l) => l.info.id === info.id)?.style ?? DEFAULT_ANN_STYLE : null;
    viewer.setEditor(editorLayer({ tool, features: tool === "modify" ? checkout!.features : pending, style, info, onEdit,
                                   zoom, mpp: image?.mpp ?? null }), DRAW_TOOLS.has(tool));
  }, [viewer, tool, checkout, pending, onEdit, drawTick, targetInfo, layerById, ann.layers]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    setSelection([]);
    live.hover.set(null);
    setWork(null);
  }, [imageId, live]);

  const onHover = useCallback((p: [number, number] | null, pickInfo: ObjectPick | null) => {
    live.cursor.set(p);
    live.hover.set(pickInfo);
  }, [live]);
  const toolRef = useRef<Tool>("select");
  toolRef.current = edit.tool;
  const onClick = useCallback((pk: ObjectPick | null, add: boolean) => {
    if (DRAW_TOOLS.has(toolRef.current)) return; // clicks draw
    if (!pk) {
      if (!add) setSelection([]);
      return;
    }
    setSelection((old) => {
      const k = objectKey(pk);
      if (!add) return [pk];
      return old.some((o) => objectKey(o) === k) ? old.filter((o) => objectKey(o) !== k) : [...old, pk];
    });
    setRight(true);
  }, []);

  // a polygon picked far out is known only by its centre or a simplified outline: get the exact one
  useEffect(() => {
    const ac = new AbortController();
    const want = new Map<string, number[]>();
    for (const p of selection) if (p.kind === "polygon" && (!p.shape || p.approx)) want.set(p.layerId, [...(want.get(p.layerId) ?? []), p.objectId]);
    for (const [layerId, ids] of want)
      getJSON<{ features: { id: number; geometry: Geometry; properties: { group: number } }[] }>(
        `layers/${encodeURIComponent(layerId)}/features?ids=${ids.slice(0, 1000).join(",")}`, ac.signal).then((r) => {
        const got = new Map(r.features.map((f) => [f.id, featurePick(layerId, { id: f.id, group: f.properties.group, geometry: f.geometry })]));
        setSelection((old) => old.map((p) => (p.layerId === layerId && (!p.shape || p.approx) && got.get(p.objectId)) || p));
      }, () => undefined); // the mark at its centre stays
    return () => ac.abort();
  }, [selection]);

  // what is drawn under the cursor changes with label styles and channel settings
  const drawnUnder = useMemo(() => [styles, ch.settings], [styles, ch.settings]);

  // stable callbacks for the memoized panels
  const zoomBy = useStable((d: number) => viewer?.zoomBy(d));
  const fit = useStable(() => viewer?.fit());
  const oneToOne = useStable(() => viewer?.zoomTo(0));
  const toggleLeft = useCallback(() => setLeft((v) => !v), []);
  const toggleRight = useCallback(() => setRight((v) => !v), []);
  const onWork = useStable(lockWork);
  const saveLayer = useStable((id: string) => void edit.saveLayer(id));
  const layerEdit = useMemo(() => (canEdit ? { onSave: saveLayer, onDiscard: (id: string) => setDiscardAsk(id) } : undefined),
                            [canEdit, saveLayer]);
  const setTool = useStable(edit.setTool);
  const setTarget = useStable(edit.setTarget);
  const undo = useStable(() => void edit.undo());
  const redo = useStable(() => void edit.redo());
  const deleteSelected = useStable(() => void edit.deleteSelected());
  const askDiscard = useCallback(() => setDiscardAsk(true), []);
  const askNewLayer = useCallback(() => setNewLayer(true), []);
  const setObjectGroup = useStable((p: ObjectPick[], g: number) => void edit.setGroup(p, g));
  const setObjectValues = useStable((p: ObjectPick[], v: Parameters<typeof edit.setValues>[1]) => void edit.setValues(p, v));
  const inspectorEdit = useMemo(() => (canEdit ? { onGroup: setObjectGroup, onValues: setObjectValues, onDelete: deleteSelected, names } : undefined),
                                [canEdit, setObjectGroup, setObjectValues, deleteSelected, names]);
  const clearSelection = useCallback(() => setSelection([]), []);
  const closeInspector = useCallback(() => setRight(false), []);
  const removeFromSelection = useCallback((p: ObjectPick) => setSelection((old) => old.filter((o) => objectKey(o) !== objectKey(p))), []);

  // a picked image opens fitted; only the image in the initial URL restores its view
  const pick = useCallback((id: string) => {
    restore.current.image = null;
    setImageId(id);
  }, []);

  useEffect(() => {
    if (!viewer) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t?.closest("input, textarea, select, [role=listbox], [contenteditable], [role=dialog]")) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey && canEdit) {
        const k = e.key.toLowerCase();
        if (k === "z" || k === "y") {
          e.preventDefault();
          if (k === "y" || e.shiftKey) void edit.redo();
          else void edit.undo();
        }
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (canEdit && !e.shiftKey) {
        const tl = TOOLS.find((x) => x.key === e.key);
        if (tl) {
          e.preventDefault();
          edit.setTool(tl.tool);
          return;
        }
        if (e.key === "Delete" || e.key === "Backspace") {
          e.preventDefault();
          if (!(e.key === "Backspace" && edit.removeLastVertex()) && !DRAW_TOOLS.has(edit.tool)) void edit.deleteSelected();
          return;
        }
      }
      const step = e.shiftKey ? 0.5 : 0.2;
      const actions: Record<string, () => void> = {
        ArrowLeft: () => viewer.panBy(-step, 0), ArrowRight: () => viewer.panBy(step, 0),
        ArrowUp: () => viewer.panBy(0, -step), ArrowDown: () => viewer.panBy(0, step),
        "+": () => viewer.zoomBy(1), "=": () => viewer.zoomBy(1), "-": () => viewer.zoomBy(-1),
        "0": () => viewer.fit(), f: () => viewer.fit(), "1": () => viewer.zoomTo(0),
        PageDown: () => cycle(1), PageUp: () => cycle(-1),
        Escape: () => (edit.tool !== "select" ? edit.setTool("select") : setSelection([])),
        "[": () => setLeft((v) => !v), "]": () => setRight((v) => !v),
        g: () => {
          const last = selection[selection.length - 1];
          if (work) lockWork(null);
          else if (last) lockWork(last.layerId);
        },
        l: () => setStyles((old) => {
          const anyVisible = labelInfos.some((i) => (old[i.id] ?? DEFAULT_STYLE).visible);
          return Object.fromEntries(labelInfos.map((i) => [i.id, { ...(old[i.id] ?? DEFAULT_STYLE), visible: !anyVisible }]));
        }),
        o: () => setStyles((old) => {
          const anyOutline = labelInfos.some((i) => (old[i.id] ?? DEFAULT_STYLE).outline);
          return Object.fromEntries(labelInfos.map((i) => [i.id, { ...(old[i.id] ?? DEFAULT_STYLE), outline: !anyOutline }]));
        }),
      };
      const cycle = (d: number) => {
        if (!images.length) return;
        const i = images.findIndex((x) => x.id === imageId);
        pick(images[(i + d + images.length) % images.length].id);
      };
      const a = actions[e.key];
      if (a) {
        e.preventDefault();
        a();
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [viewer, images, imageId, pick, labelInfos, canEdit, edit, selection, work, lockWork]);

  return (
    <TooltipProvider>
      <div className="flex h-full flex-col">
        <Toolbar images={images} image={image} view={live.view} onImage={pick}
                 onZoomBy={zoomBy} onFit={fit} onOneToOne={oneToOne}
                 opacity={imageOpacity} onOpacity={setImageOpacity}
                 left={left} onLeft={toggleLeft} right={right} onRight={toggleRight} />
        <div className="flex min-h-0 flex-1">
          {left && (
            <Sidebar side="left" label="Sidebar">
              <Tabs value={tab && (tab !== "channels" || multi) ? tab
                             : multi && !ann.layers.length ? "channels" : ann.layers.length || !maps.length ? "layers" : "labels"}
                    onValueChange={setTab}
                    className="flex min-h-0 flex-1 flex-col">
                <TabsList>
                  <TabsTrigger value="layers">Layers <span className="text-muted-foreground">{ann.layers.length}</span></TabsTrigger>
                  <TabsTrigger value="labels">Labels <span className="text-muted-foreground">{maps.length}</span></TabsTrigger>
                  {multi && <TabsTrigger value="channels">Channels <span className="text-muted-foreground">{multi.channels.length}</span></TabsTrigger>}
                </TabsList>
                <TabsContent value="layers">
                  {ann.error && <p className="p-2 text-red-400">{ann.error}</p>}
                  <LayersPanel stores={ann.stores} layers={ann.layers} mpp={image?.mpp} zoom={zoom}
                               onChange={ann.setStyle} work={work} onWork={onWork} edit={layerEdit} />
                </TabsContent>
                <TabsContent value="labels"><LabelPanel maps={maps} onChange={setStyle} /></TabsContent>
                {multi && <TabsContent value="channels"><ChannelPanel info={multi} ch={ch} /></TabsContent>}
              </Tabs>
            </Sidebar>
          )}
          <main className="relative min-w-0 flex-1">
            <ViewerPane onReady={setViewer} onView={onView} onHover={onHover} onClick={onClick} />
            {canEdit && image && (
              <EditBar tool={edit.tool} onTool={setTool} canUndo={edit.canUndo} canRedo={edit.canRedo}
                       onUndo={undo} onRedo={redo}
                       canDelete={selection.length > 0} onDelete={deleteSelected}
                       sessionEdits={edit.sessionEdits} onDiscard={askDiscard}
                       layers={ann.layers} target={edit.target} onTarget={setTarget}
                       canCreate={canEdit} onNewLayer={askNewLayer} work={workChip} />
            )}
            {!canEdit && workChip && (
              <div className="absolute top-2 left-1/2 z-10 -translate-x-1/2 rounded-md border border-border bg-background/90 p-0.5 shadow">{workChip}</div>
            )}
            {edit.message && <Toast key={edit.message.id} message={edit.message} />}
            {load.state !== "ready" || !image ? (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-sm text-muted-foreground">
                {load.state === "loading" ? "Loading…" : load.state === "error" ? load.message : "No images served."}
              </div>
            ) : null}
          </main>
          {right && (
            <Sidebar side="right" label="Inspector">
              <Inspector selection={selection} layers={layerById} objects={objects} mpp={image?.mpp} edit={inspectorEdit}
                         onClear={clearSelection} onClose={closeInspector} onRemove={removeFromSelection} />
            </Sidebar>
          )}
        </div>
        {edit.forkAsk && <ForkDialog ask={edit.forkAsk} />}
        {edit.busy && <Busy text={edit.busy} />}
        {discardAsk === true && (
          <DiscardDialog count={edit.sessionEdits} onCancel={() => setDiscardAsk(false)}
                         onConfirm={() => {
                           setDiscardAsk(false);
                           void edit.discard();
                         }} />
        )}
        {typeof discardAsk === "string" && (
          <DiscardDialog count={layerById.get(discardAsk)?.unsaved ?? 0} layer={layerById.get(discardAsk)?.name}
                         onCancel={() => setDiscardAsk(false)}
                         onConfirm={() => {
                           const id = discardAsk;
                           setDiscardAsk(false);
                           void edit.discardLayer(id);
                         }} />
        )}
        {newLayer && (
          <NewLayerDialog stores={ann.stores.filter((s) => s.editable)} initial={edit.targetInfo?.store_id}
                          onCancel={() => setNewLayer(false)}
                          onCreate={(st, n, g) => {
                            setNewLayer(false);
                            void edit.createLayer(st, n, g);
                          }} />
        )}
        <StatusBar viewer={viewer} image={image} view={live.view} cursor={live.cursor} hover={live.hover}
                   layers={layerById} drawn={drawnUnder} />
      </div>
    </TooltipProvider>
  );
}
