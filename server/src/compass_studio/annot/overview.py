"""Zoomed-out overview of a store's polygons (decision D6): a derived cache,
one SQLite file per store, that can be deleted at any time. It is never the
COMPASS store itself, which stays untouched.

Above ``polygon_max_level`` a view covers so much of the slide that reading
it from the store takes seconds. The overview holds, per layer and level,
ready-made payloads on the grid of the live tiles (``512 * 2**level``
level-0 px):

- *Centres* (``overview-centres`` v1) of the polygons whose bounding box covers
  less than ``MIN_AREA`` screen px^2 at the start of the level: single
  pixels at every zoom of the level. They are thinned to one per group and
  cell of ``CELL`` screen px, the one with the highest object id. Ids and
  positions are real. ``count`` is the number of small polygons of the
  group in the surrounding cell of ``COUNT_CELL`` px (one screen pixel at
  the end of the level). The payload is in ascending order of it, so when it
  is drawn in order the most frequent group shown ends on top, whichever
  groups are hidden; equal counts: the first group in the layer's list.
- *Shapes* (``overview-shapes`` v1): every other polygon, with rings
  simplified to half a screen pixel at the start of the level and holes
  under 1 screen px^2 dropped, triangulated, with the area of its bounding
  box. The client draws each as a contour or as a pixel, so its size setting
  needs no other cache (from ``MIN_AREA`` up).
- Shapes with many vertices left are stored once by id and listed by tiles.

The file is keyed to the store (size, times, schema and overview version)
and is written under another name first, so a file with the final name is
always complete. It is built by one process of low priority.
"""

import contextlib
import hashlib
import json
import math
import multiprocessing
import os
import re
import sqlite3
import sys
import threading
import time
from pathlib import Path

import numpy as np
import pyarrow as pa
import shapely

from .schema import SCHEMA_VERSION
from .store import (POLYGON, AnnotationStore, CODE_TYPE, PolygonBatch, centroid_tile, decode_polygons,
                    encode_ipc, polygon_schema, polygon_tile)
from .triangulate import triangulate

OVERVIEW_VERSION = 1  # raise when the content changes: older files are then built again
SHAPES_VERSION = CENTRES_VERSION = "1"
SUFFIX = ".overview-cache.sqlite"
TILE = 512
FIRST_LEVEL = 4       # the first level above POLYGON_MAX_LEVEL
MIN_AREA = 4          # screen px^2 at the start of a level: smaller polygons are centres
CELL = 0.5            # screen px at the start of a level
COUNT_CELL = 2
TOLERANCE = 0.5       # of simplified rings, screen px at the start of a level
LARGE_VERTICES = 1000  # shapes with more are stored once, not in every tile

_DDL = """
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE tiles (layer INTEGER, level INTEGER, kind TEXT, col INTEGER, row INTEGER, body BLOB NOT NULL,
                    PRIMARY KEY (layer, level, kind, col, row));
CREATE TABLE polygons (layer INTEGER, level INTEGER, object_id INTEGER, body BLOB NOT NULL,
                       PRIMARY KEY (layer, level, object_id));
"""


def identity(store: Path) -> dict:
    """What an overview is valid for. A write-ahead log with content holds changes not in the file itself."""
    st = store.stat()
    try:
        w = Path(f"{store}-wal").stat()
        wal = [w.st_size, w.st_mtime_ns] if w.st_size else None
    except OSError:
        wal = None
    return {"overview": OVERVIEW_VERSION, "schema": SCHEMA_VERSION, "size": st.st_size, "mtime_ns": st.st_mtime_ns,
            "wal": wal}


def cache_name(store: Path) -> str:
    return store.name.removesuffix(".sqlite").removesuffix(".ann") + SUFFIX


def user_cache_path(store: Path) -> Path:
    """For stores whose folder is not written to: in the user's cache folder, named by a hash of the path."""
    base = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache")
    return base / "compass-studio" / "overview" / (hashlib.sha256(str(store.resolve()).encode()).hexdigest()[:24] + SUFFIX)


# ----------------------------------------------------------------------
# Reading
# ----------------------------------------------------------------------

class Overview:
    """A complete overview file, opened read-only (no lock or helper files beside it)."""

    def __init__(self, path: Path):
        self.path = path
        self._conn = sqlite3.connect(path.resolve().as_uri() + "?mode=ro&immutable=1", uri=True, check_same_thread=False)
        self._lock = threading.Lock()
        try:
            meta = dict(self._conn.execute("SELECT key, value FROM meta"))
            self.key = json.loads(meta["key"])
            self.levels: dict[int, list[int]] = {int(k): v for k, v in json.loads(meta["levels"]).items()}
            self.counts: dict[int, dict[str, int]] = {int(k): v for k, v in json.loads(meta["counts"]).items()}
        except (sqlite3.Error, KeyError, ValueError) as e:
            self._conn.close()
            raise ValueError(f"not an overview: {e}") from None

    def tile(self, layer: int, level: int, kind: str, col: int, row: int) -> bytes | None:
        with self._lock:
            r = self._conn.execute("SELECT body FROM tiles WHERE layer = ? AND level = ? AND kind = ? AND col = ? AND row = ?",
                                   (layer, level, kind, col, row)).fetchone()
        return r and r[0]

    def polygons(self, layer: int, level: int, object_ids: list[int]) -> list[bytes]:
        q = ",".join("?" * len(object_ids))
        with self._lock:
            return [b for (b,) in self._conn.execute(
                f"SELECT body FROM polygons WHERE layer = ? AND level = ? AND object_id IN ({q})", (layer, level, *object_ids))]

    def close(self) -> None:
        with self._lock:
            self._conn.close()


def load(path: Path, store: Path) -> Overview | None:
    """The overview at ``path`` if it is there and belongs to the store as it is now."""
    try:
        if not path.is_file():
            return None
        o = Overview(path)
        if o.key == identity(store):
            return o
        o.close()
    except (OSError, ValueError, sqlite3.Error):
        pass
    return None


class OverviewCache:
    """The overview of one store in a running server: found in ``places``, or
    built into the first of them by a :class:`Builder`."""

    def __init__(self, store: Path, places: list[Path]):
        self.store, self.places = store, places
        self.builder: Builder | None = None
        self._open: Overview | None = None
        self._lock = threading.Lock()

    def get(self) -> Overview | None:
        """The overview, if there is one for the store as it is now."""
        with self._lock:
            o = self._open
            try:
                if o is not None:
                    # a replaced one is left to the garbage collector: another thread may be reading it
                    if o.key == identity(self.store):
                        return o
                    self._open = None
            except OSError:
                return None
            for p in self.places:
                self._open = load(p, self.store)
                if self._open:
                    break
            return self._open

    def state(self) -> str:
        """``ready``, ``building`` or ``off`` (none, and none is being made)."""
        if self.get():
            return "ready"
        if self.builder is not None and self.builder.busy(self.store):
            return "building"
        return "ready" if self.get() else "off"  # it may have been finished in between


# ----------------------------------------------------------------------
# Building
# ----------------------------------------------------------------------

def _columns(cur: sqlite3.Cursor, types: list) -> list[np.ndarray]:
    parts: list[list[np.ndarray]] = [[np.zeros(0, t)] for t in types]
    while rows := cur.fetchmany(200_000):
        for p, col, t in zip(parts, zip(*rows), types):
            p.append(np.array(col, t))
    return [np.concatenate(p) for p in parts]


def _batch(store: AnnotationStore, ids: np.ndarray, gids: np.ndarray) -> PolygonBatch:
    """Polygons by id (sorted), decoded."""
    wkb: dict[int, bytes] = {}
    for i in range(0, len(ids), 500):
        part = ids[i:i + 500].tolist()
        wkb.update(store._conn.execute(
            f"SELECT object_id, wkb FROM objects WHERE object_id IN ({','.join('?' * len(part))})", part))
    return decode_polygons([(i, g, wkb[i]) for i, g in zip(ids.tolist(), gids.tolist())])


def _ring_areas(xy: np.ndarray, starts: np.ndarray) -> np.ndarray:
    """|area| of rings (not closed) given by vertex offsets."""
    n = np.diff(starts)
    nxt = np.arange(1, len(xy) + 1)
    nxt[starts[1:][n > 0] - 1] = starts[:-1][n > 0]
    o = xy[np.repeat(starts[:-1], n)] if len(xy) else xy  # relative to a vertex: large coordinates cancel badly
    a, b = xy - o, xy[nxt] - o
    c = np.concatenate([[0.0], np.cumsum(a[:, 0] * b[:, 1] - a[:, 1] * b[:, 0])])
    return np.abs(c[starts[1:]] - c[starts[:-1]]) / 2


def simplify(b: PolygonBatch, px: float) -> tuple[PolygonBatch, tuple[np.ndarray, np.ndarray]]:
    """Rings simplified for a screen pixel of ``px`` level-0 px; with triangles.
    An exterior that collapses becomes its bounding box. Holes under a pixel are left
    out of the triangles only (`_small_holes`)."""
    n = len(b)
    hs = b.hole_starts or [np.zeros(0, np.uint32)] * n
    first = np.concatenate([[0], np.cumsum([1 + len(h) for h in hs])]).astype(np.int64)  # ring of each exterior
    starts = np.concatenate([np.concatenate([[s], s + h.astype(np.int64)]) for s, h in zip(b.starts[:-1], hs)]
                            + [b.starts[-1:]]).astype(np.int64)
    owner = np.repeat(np.arange(n), np.diff(first))
    size = np.diff(starts)
    # each ring closed: its vertices, then the first again
    rid = np.repeat(np.arange(len(size)), size + 1)
    at = np.arange(len(rid)) - rid
    ends = np.cumsum(size + 1) - 1
    at[ends] = starts[:-1]
    lines = shapely.linestrings(b.xy[at], indices=rid)
    thin = shapely.simplify(lines, TOLERANCE * px, preserve_topology=False)
    exterior = np.zeros(len(size), bool)
    exterior[first[:-1]] = True
    flat = shapely.get_num_coordinates(thin) < 4
    gone = np.flatnonzero(flat & exterior)
    if len(gone):
        thin[gone] = shapely.get_exterior_ring(shapely.box(*shapely.bounds(lines[gone]).T))
    xy, of = shapely.get_coordinates(thin, return_index=True)
    last = np.append(of[1:] != of[:-1], True) if len(of) else np.zeros(0, bool)
    xy, of = xy[~last], of[~last]
    rs = np.concatenate([[0], np.cumsum(np.bincount(of, minlength=len(size)))]).astype(np.int64)
    area = _ring_areas(xy, rs)
    keep = exterior | (~flat & (area >= px * px) & ~np.isin(owner, owner[gone]))
    small = np.flatnonzero(~keep & ~np.isin(owner, owner[gone]))
    small = _small_holes(lines[small], thin[small], owner[small], px)
    xy = xy[keep[of]]
    count = np.diff(rs)[keep]
    owner, area, exterior = owner[keep], area[keep], exterior[keep]
    rs = np.concatenate([[0], np.cumsum(count)]).astype(np.int64)
    ring0 = np.append(np.flatnonzero(exterior), len(count))
    poly = rs[ring0]
    holes = [(rs[ring0[i] + 1:ring0[i + 1]] - poly[i]).astype(np.uint32) for i in range(n)]
    out = PolygonBatch(b.object_ids, b.group_ids, xy, poly, holes if len(count) > n else None)
    idx, off = triangulate(out.xy, out.starts, out.hole_starts)
    # rings simplified one by one can cross: then the triangles do not add up to the polygon
    want = np.bincount(owner, np.where(exterior, area, -area), n)
    tri = out.xy[idx.astype(np.int64) + np.repeat(poly[:-1], np.diff(off))].reshape(-1, 3, 2)
    d1, d2 = tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0]
    got = np.bincount(np.repeat(np.arange(n), np.diff(off) // 3), np.abs(d1[:, 0] * d2[:, 1] - d1[:, 1] * d2[:, 0]) / 2, n)
    bad = np.flatnonzero(np.abs(got - want) > np.maximum(0.02 * np.abs(want), px * px))
    if not len(bad):
        return _add_holes(out, small), (idx, off)
    fixed = {}
    for i in bad:
        # without the holes under a pixel first: this is slow with tens of thousands of them
        own = np.arange(first[i], first[i + 1])[keep[first[i]:first[i + 1]]]
        rings = [b.xy[starts[r]:starts[r + 1]] for r in own]
        g = shapely.simplify(shapely.Polygon(rings[0], [r for r in rings[1:] if len(r) > 2]), TOLERANCE * px)
        if g.geom_type == "Polygon" and not g.is_empty:
            big = [h for h in g.interiors if shapely.Polygon(h).area >= px * px]
            fixed[i] = decode_polygons([(0, 0, shapely.Polygon(g.exterior, big).wkb)])
        else:
            at = np.cumsum([0] + [len(r) for r in rings])
            fixed[i] = PolygonBatch(b.object_ids[i:i + 1], b.group_ids[i:i + 1], np.concatenate(rings), at[[0, -1]], [at[1:-1].astype(np.uint32)])
    parts = [fixed[i] if i in fixed else PolygonBatch(out.object_ids[i:i + 1], out.group_ids[i:i + 1],
                                                      out.xy[poly[i]:poly[i + 1]], np.array([0, poly[i + 1] - poly[i]]), [holes[i]])
             for i in range(n)]
    out = PolygonBatch(b.object_ids, b.group_ids, np.concatenate([p.xy for p in parts]),
                       np.concatenate([[0], np.cumsum([len(p.xy) for p in parts])]).astype(np.int64),
                       [(p.hole_starts or [np.zeros(0, np.uint32)])[0] for p in parts])
    return _add_holes(out, small), triangulate(out.xy, out.starts, out.hole_starts)


def _small_holes(lines: np.ndarray, thin: np.ndarray, owner: np.ndarray, px: float) -> dict[int, list[np.ndarray]]:
    """Rings for holes under a pixel, by polygon. The outline drawn around them is wider than
    they are, so they show; the fill below it does not. One per half pixel is enough."""
    out: dict[int, list[np.ndarray]] = {}
    if not len(lines):
        return out
    x0, y0, x1, y1 = shapely.bounds(lines).T
    cell = np.floor(np.stack([(x0 + x1) / px, (y0 + y1) / px], 1)).astype(np.int64)
    dot = np.maximum(x1 - x0, y1 - y0) < px
    cell[~dot] = np.stack([-1 - np.flatnonzero(~dot)] * 2, 1)  # longer ones all stay
    _, first = np.unique(np.column_stack([owner, cell]), axis=0, return_index=True)
    first = np.sort(first)
    # the narrowest rectangle around it: a slit drawn there and back would get long pointed corners
    for i, rect in zip(first.tolist(), shapely.oriented_envelope(lines[first])):
        c = shapely.get_coordinates(rect)[:-1]
        if len(c) != 4 or min(np.hypot(*(c[1] - c[0])), np.hypot(*(c[2] - c[1]))) > px:
            c = shapely.get_coordinates(thin[i])[:-1]  # bent
        if len(c) < 3:
            c = np.array([[x0[i], y0[i]], [x1[i], y0[i]], [x1[i], y1[i]], [x0[i], y1[i]]])
        out.setdefault(int(owner[i]), []).append(c)
    return out


def _add_holes(b: PolygonBatch, more: dict[int, list[np.ndarray]]) -> PolygonBatch:
    """Rings after the others of their polygon, so triangle indices stay valid."""
    if not more:
        return b
    xy, holes, size = [], [], np.diff(b.starts).astype(np.int64)
    for i in range(len(b)):
        rings = more.get(i, [])
        at = size[i] + np.cumsum([0] + [len(r) for r in rings])
        holes.append(np.concatenate([b.hole_starts[i] if b.hole_starts else [], at[:-1]]).astype(np.uint32))
        xy += [b.xy[b.starts[i]:b.starts[i + 1]], *rings]
        size[i] = at[-1]
    return PolygonBatch(b.object_ids, b.group_ids, np.concatenate(xy), np.concatenate([[0], np.cumsum(size)]).astype(np.int64), holes)


def shapes_schema(metadata: dict[bytes, bytes] | None = None) -> pa.Schema:
    return polygon_schema(metadata).append(pa.field("area", pa.float32()))


def _shapes(store: AnnotationStore, layer: int, b: PolygonBatch, area: np.ndarray, px: float) -> pa.Table:
    if not len(b):
        return shapes_schema().empty_table()
    s, tri = simplify(b, px)
    t = pa.Table.from_batches([polygon_tile(s, store.group_index(layer, s.group_ids), tri)])
    return t.append_column(pa.field("area", pa.float32()), pa.array(area.astype(np.float32))).replace_schema_metadata(None)


def build(store_path: Path, out: Path) -> None:
    """Write the overview of a store to ``out`` (complete, or not at all)."""
    before = identity(store_path)
    if not out.parent.is_dir():
        out.parent.mkdir(parents=True, exist_ok=True)
        out.parent.chmod(0o700)  # it is made only in the user's cache folder or for sidecars
    for old in out.parent.glob(out.name + ".tmp-*"):  # of a build that was killed
        pid = re.fullmatch(r".*\.tmp-(\d+)", old.name)
        if pid and not _alive(int(pid[1])):
            old.unlink(missing_ok=True)
    tmp = out.with_name(f"{out.name}.tmp-{os.getpid()}")
    tmp.unlink(missing_ok=True)
    store = AnnotationStore(store_path)
    db = sqlite3.connect(tmp, isolation_level=None)
    try:
        db.execute("PRAGMA journal_mode = OFF")
        db.execute("PRAGMA synchronous = OFF")
        db.executescript(_DDL)
        db.execute("BEGIN")
        levels, counts = _fill(store, db)
        db.executemany("INSERT INTO meta VALUES (?, ?)", [("key", json.dumps(before)), ("levels", json.dumps(levels)),
                                                          ("counts", json.dumps(counts))])
        db.execute("COMMIT")
        db.close()
        if identity(store_path) != before:
            raise RuntimeError("the store changed while its overview was built")
        with open(tmp, "rb") as f:
            os.fsync(f.fileno())
        os.replace(tmp, out)
    finally:
        db.close()
        store.close()
        tmp.unlink(missing_ok=True)


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except OSError:
        pass
    return True


def _fill(store: AnnotationStore, db: sqlite3.Connection) -> tuple[dict, dict]:
    conn = store._conn
    ids, code = _columns(conn.execute("SELECT object_id, type_code FROM objects INDEXED BY idx_objects_type"), [np.int64, np.int8])
    order = np.argsort(ids)
    ids, code = ids[order], code[order]
    gid = np.full(len(ids), np.iinfo(np.int64).max)
    oid, g = _columns(conn.execute("SELECT object_id, group_id FROM object_groups"), [np.int64, np.int64])
    if len(ids):
        np.minimum.at(gid, np.searchsorted(ids, oid), g)  # an object in several groups counts for the smallest
    del oid, g, order
    box = np.zeros((4, len(ids)))
    for rid, *b in _chunks(conn.execute("SELECT object_id, min_x, min_y, max_x, max_y FROM objects_rtree")):
        box[:, np.searchsorted(ids, rid)] = b
    levels: dict[int, list[int]] = {}
    counts: dict[int, dict[str, int]] = {}
    for layer in store.layers:
        gs = np.array([x.id for x in store.groups[layer]], np.int64)
        mine = np.isin(gid, gs) if len(gs) else np.zeros(len(ids), bool)
        codes, n = np.unique(code[mine], return_counts=True)
        counts[layer] = {CODE_TYPE.get(int(t), str(t)): int(k) for t, k in zip(codes, n)}
        mine = np.flatnonzero(mine & (code == POLYGON))
        if len(mine):
            levels[layer] = _layer(store, db, layer, ids[mine], gid[mine], box[:, mine])
    return levels, counts


def _chunks(cur: sqlite3.Cursor):
    while rows := cur.fetchmany(200_000):
        a = np.array(rows)
        yield a[:, 0].astype(np.int64), a[:, 1], a[:, 2], a[:, 3], a[:, 4]


def _layer(store: AnnotationStore, db: sqlite3.Connection, layer: int, ids: np.ndarray, gids: np.ndarray,
           box: np.ndarray) -> list[int]:
    x0, y0, x1, y1 = box
    area, cx, cy = (x1 - x0) * (y1 - y0), (x0 + x1) / 2, (y0 + y1) / 2
    group = store.group_index(layer, gids).astype(np.int64)
    try:
        w, h = float(store.meta["image_width"]), float(store.meta["image_height"])
    except (KeyError, ValueError):
        w, h = float(x1.max()), float(y1.max())
    # one level more than the slide needs to fit one tile
    levels = list(range(FIRST_LEVEL, max(FIRST_LEVEL, math.ceil(math.log2(max(w, h, 1) / TILE))) + 2))

    # large outlines one at a time, for every level: thousands of vertices each
    large = np.flatnonzero(area >= MIN_AREA * 4 ** FIRST_LEVEL)
    heavy: dict[int, dict[int, pa.Table]] = {lv: {} for lv in levels}  # what is small enough for tiles when simplified
    omitted: dict[int, dict[int, int]] = {lv: {} for lv in levels}
    is_heavy = np.zeros(len(ids), bool)
    for i in _with_many_vertices(store, ids, large):
        is_heavy[i] = True
        b = _batch(store, ids[i:i + 1], gids[i:i + 1])
        for lv in levels:
            if area[i] < MIN_AREA * 4 ** lv:
                break
            t = _shapes(store, layer, b, area[i:i + 1], 2.0 ** lv)
            n = len(t["coords"].chunk(0).values) // 2
            if n > LARGE_VERTICES:
                db.execute("INSERT INTO polygons VALUES (?, ?, ?, ?)", (layer, lv, int(ids[i]), _encode(t, layer, lv)))
                omitted[lv][int(ids[i])] = n
            else:
                heavy[lv][int(ids[i])] = t

    for lv in levels:
        side, px = TILE * 2 ** lv, 2.0 ** lv
        cols, rows = max(1, math.ceil(w / side)), max(1, math.ceil(h / side))
        small = area < MIN_AREA * 4 ** lv
        # centres: the highest id of each cell and group
        s = np.flatnonzero(small & (cx >= 0) & (cy >= 0) & (cx < cols * side) & (cy < rows * side))
        _, inverse, n = np.unique(_cells(cx[s], cy[s], group[s], COUNT_CELL * px, cols * side), return_inverse=True, return_counts=True)
        _, last = np.unique(_cells(cx[s], cy[s], group[s], CELL * px, cols * side)[::-1], return_index=True)
        last = len(s) - 1 - last
        count = n[inverse[last]]
        order = np.lexsort((ids[s[last]], -group[s[last]], count))
        s, count = s[last[order]], count[order]
        for (c, r), k in _by_tile((cx[s] // side).astype(np.int64), (cy[s] // side).astype(np.int64), rows):
            j = s[k]
            db.execute("INSERT INTO tiles VALUES (?, ?, 'centres', ?, ?, ?)",
                       (layer, lv, c, r, encode_centres(ids[j], group[j], np.stack([cx[j], cy[j]], 1), count[k], {"level": lv, "col": c, "row": r})))
        # shapes: in every tile their box meets
        s = np.flatnonzero(~small)
        c0, c1 = (np.clip(v[s] // side, 0, cols - 1).astype(np.int64) for v in (x0, x1))
        r0, r1 = (np.clip(v[s] // side, 0, rows - 1).astype(np.int64) for v in (y0, y1))
        nc, nr = c1 - c0 + 1, r1 - r0 + 1
        rep = np.repeat(np.arange(len(s)), nc * nr)
        nth = np.arange(len(rep)) - np.repeat(np.cumsum(nc * nr) - nc * nr, nc * nr)
        for (c, r), k in _by_tile(c0[rep] + nth // nr[rep], r0[rep] + nth % nr[rep], rows):
            j = np.sort(s[rep[k]])
            plain = j[~is_heavy[j]]
            special = ids[j[is_heavy[j]]].tolist()
            parts = [_shapes(store, layer, _batch(store, ids[p], gids[p]), area[p], px)
                     for p in np.split(plain, range(20_000, len(plain), 20_000))]
            parts += [heavy[lv][i] for i in special if i in heavy[lv]]
            t = pa.concat_tables(parts)
            t = t.take(pa.array(np.argsort(t["object_id"].to_numpy(), kind="stable")))
            out = [[i, omitted[lv][i]] for i in special if i in omitted[lv]]
            db.execute("INSERT INTO tiles VALUES (?, ?, 'shapes', ?, ?, ?)", (layer, lv, c, r, _encode(t, layer, lv, col=c, row=r, omitted=json.dumps(out))))
    return levels


def _with_many_vertices(store: AnnotationStore, ids: np.ndarray, among: np.ndarray) -> np.ndarray:
    found = []
    for k in range(0, len(among), 500):
        part = ids[among[k:k + 500]].tolist()
        found += [i for (i,) in store._conn.execute(
            f"SELECT object_id FROM objects WHERE object_id IN ({','.join('?' * len(part))}) AND length(wkb) > ?",
            (*part, 16 * LARGE_VERTICES + 15))]
    return np.searchsorted(ids, np.sort(np.array(found, np.int64)))


def _by_tile(col: np.ndarray, row: np.ndarray, rows: int):
    """((col, row), indices) of each tile that has any."""
    key = col * rows + row
    order = np.argsort(key, kind="stable")
    ks, at = np.unique(key[order], return_index=True)
    for k, part in zip(ks.tolist(), np.split(order, at[1:])):
        yield divmod(k, rows), part


def _metadata(schema: str, version: str, meta: dict) -> dict[bytes, bytes]:
    return {b"schema": schema.encode(), b"version": version.encode(), **{k.encode(): str(v).encode() for k, v in meta.items()}}


def _cells(x: np.ndarray, y: np.ndarray, group: np.ndarray, cell: float, width: float) -> np.ndarray:
    """One number per cell and group."""
    if not len(x):
        return np.zeros(0, np.int64)
    at = np.floor(y / cell).astype(np.int64) * (int(width / cell) + 1) + np.floor(x / cell).astype(np.int64)
    return at * (int(group.max()) + 1) + group


def encode_centres(ids: np.ndarray, groups: np.ndarray, xy: np.ndarray, count: np.ndarray, meta: dict) -> bytes:
    """overview-centres v1: the columns of centroid-tile, and count."""
    b = centroid_tile(ids, groups.astype(np.uint16), xy).append_column("count", pa.array(count.astype(np.uint32)))
    return encode_ipc(b.replace_schema_metadata(_metadata("overview-centres", CENTRES_VERSION, meta)))


def _encode(t: pa.Table, layer: int, level: int, **meta) -> bytes:
    return encode(t, {"level": level, **meta})


def encode(t: pa.Table, meta: dict) -> bytes:
    """overview-shapes v1, one record batch."""
    t = t.cast(shapes_schema()).replace_schema_metadata(_metadata("overview-shapes", SHAPES_VERSION, meta)).combine_chunks()
    return encode_ipc(t.to_batches()[0] if len(t) else pa.RecordBatch.from_pylist([], schema=t.schema))


# ----------------------------------------------------------------------
# In the background
# ----------------------------------------------------------------------

def _run(jobs: list[tuple[str, str]], done) -> None:
    """In the building process: one store after another, giving way to everything else."""
    from .work import _init
    _init()
    try:
        os.nice(19)
    except (AttributeError, OSError):
        pass
    pa.set_cpu_count(1)
    for i, (store, out) in enumerate(jobs):
        try:
            build(Path(store), Path(out))
        except Exception as e:  # noqa: BLE001 - whatever is wrong with one store, the live tiles still work
            print(f"  note: no overview for {Path(store).name}: {e or type(e).__name__}", file=sys.stderr, flush=True)
        done.value = i + 1


class Builder:
    """Builds missing overviews in one process, in order."""

    def __init__(self, caches: list[OverviewCache]):
        self._jobs = [(c.store, c.places[0]) for c in caches if c.get() is None]
        for c in caches:
            c.builder = self
        ctx = multiprocessing.get_context("spawn")
        self._done = ctx.Value("i", 0)
        self._proc = None
        if self._jobs:
            self._proc = ctx.Process(target=_run, args=([(str(a), str(b)) for a, b in self._jobs], self._done),
                                     name="overview", daemon=True)
            self._proc.start()

    def busy(self, store: Path) -> bool:
        """Is this store's overview still to come?"""
        return (self._proc is not None and self._proc.is_alive()
                and any(s == store for s, _ in self._jobs[self._done.value:]))

    def close(self) -> None:
        if self._proc is None:
            return
        self._proc.terminate()
        self._proc.join(5)
        for _, out in self._jobs:
            with contextlib.suppress(OSError):
                Path(f"{out}.tmp-{self._proc.pid}").unlink()
        self._proc = None


def build_now(caches: list[tuple[str, OverviewCache]]) -> bool:
    """Build missing overviews here and say how it went (``--build-overviews``)."""
    ok = True
    for name, c in caches:
        if o := c.get():
            print(f"  {name}: up to date ({o.path.stat().st_size / 1e6:.0f} MB)", flush=True)
            continue
        t = time.perf_counter()
        try:
            build(c.store, c.places[0])
            print(f"  {name}: {c.places[0].stat().st_size / 1e6:.0f} MB in {time.perf_counter() - t:.1f} s: {c.places[0]}", flush=True)
        except Exception as e:  # noqa: BLE001
            print(f"  {name}: failed: {e or type(e).__name__}", flush=True)
            ok = False
    return ok
