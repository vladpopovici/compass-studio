"""Annotation work that holds Python's lock for long (SQLite rows to arrays,
WKB decoding, triangulation, Arrow encoding), as plain functions of a store,
and the pool of processes that runs them.

In threads of the server this work slowed down image tiles, and itself: with
8 threads a set of dense tiles took longer than with one. The processes only
read: each opens its own read-only connections. Commits stay in the server
process; a worker notices them by the sidecar's revision before each task.
"""

import asyncio
import multiprocessing
import os
import signal
import threading
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from concurrent.futures import ProcessPoolExecutor
from concurrent.futures.process import BrokenProcessPool
from pathlib import Path

import pyarrow as pa

from .store import (AnnotationStore, centroid_tile, encode_ipc, line_layer, point_layer, polygon_set,
                    polygon_tile)

# ----------------------------------------------------------------------
# The work
# ----------------------------------------------------------------------


def shapes(store: AnnotationStore, lid: int, bbox, min_area: float | None, max_vertices: int,
           meta: dict) -> tuple[bytes, list[tuple[int, int]]]:
    """polygon-tile v1 of the polygons of at most ``max_vertices``, and
    (object id, vertices) of the larger ones in the tile."""
    b, large = store.polygons_upto(lid, bbox, max_vertices, min_area=min_area)
    return encode_ipc(polygon_tile(b, store.group_index(lid, b.group_ids), **meta)), large


def centres(store: AnnotationStore, lid: int, bbox, max_area: float | None, meta: dict) -> bytes:
    ids, gids, xy = store.centroids(lid, bbox, max_area=max_area)
    return encode_ipc(centroid_tile(ids, store.group_index(lid, gids), xy, **meta))


def polygon(store: AnnotationStore, lid: int, object_id: int) -> bytes | None:
    """polygon-set v1 of one polygon; None if the layer has no such polygon."""
    b = store.polygons_by_id(lid, [object_id])
    return encode_ipc(polygon_set(b, store.group_index(lid, b.group_ids))) if len(b) else None


def points(store: AnnotationStore, lid: int, meta: dict) -> bytes:
    ids, gids, xy = store.points(lid)
    return encode_ipc(point_layer(ids, store.group_index(lid, gids), xy, **meta))


def lines(store: AnnotationStore, lid: int, meta: dict) -> bytes:
    ids, gids, xy, starts = store.polylines(lid)
    return encode_ipc(line_layer(ids, store.group_index(lid, gids), xy, starts, **meta))


def read_ipc(body: bytes) -> pa.Table:
    return pa.ipc.open_stream(body).read_all()


# ----------------------------------------------------------------------
# The processes
# ----------------------------------------------------------------------

_stores: dict[str, AnnotationStore] = {}  # in a worker: the stores it has opened


def _store(path: str) -> AnnotationStore:
    s = _stores.get(path)
    if s is None:
        s = _stores[path] = AnnotationStore(path)
    return s


def _init() -> None:
    """In a new worker: leave Ctrl+C to the server, and end with it however it ends."""
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    parent = multiprocessing.parent_process()

    def follow() -> None:
        parent.join()
        os._exit(0)
    if parent is not None:
        threading.Thread(target=follow, daemon=True).start()


def _open(paths: list[str]) -> None:
    for p in paths:
        _store(p)


def _call(fn, path: str, sync: bool, args: tuple):
    s = _store(path)
    if sync:
        s.sync()
    return fn(s, *args)


class Workers:
    """Runs the functions above in ``n`` processes, or with ``n = 0`` through
    ``in_threads`` (an async function running a callable in the server's threads)."""

    def __init__(self, n: int, in_threads: Callable[[Callable], Awaitable]):
        self.n, self._in_threads = n, in_threads
        self._pool: ProcessPoolExecutor | None = None
        self._closed = False

    def start(self, paths: list[Path]) -> None:
        """Start the processes now and open the stores, so the first tiles do not wait for it."""
        if self.n:
            for _ in range(self.n):
                self._executor().submit(_open, [str(p) for p in paths])

    def _executor(self) -> ProcessPoolExecutor:
        if self._closed:
            raise RuntimeError("the server is shutting down")
        if self._pool is None:
            # spawn: the server has threads and open SQLite connections, which must not be forked
            self._pool = ProcessPoolExecutor(self.n, mp_context=multiprocessing.get_context("spawn"),
                                             initializer=_init)
        return self._pool

    async def run(self, fn, store: AnnotationStore, *args, sync: bool = False):
        """``fn(store, *args)``; ``sync`` for sidecars, whose layers can change."""
        if not self.n:
            return await self._in_threads(lambda: fn(store, *args))
        loop = asyncio.get_running_loop()
        for last in (False, True):
            pool = self._executor()
            try:
                return await loop.run_in_executor(pool, _call, fn, str(store.path), sync, args)
            except BrokenProcessPool:  # a worker was killed (out of memory): start again, once
                if self._pool is pool:
                    self._pool = None
                if last:
                    raise

    def close(self) -> None:
        """Stop at once: the workers only read, so nothing is lost with a task."""
        self._closed = True
        pool, self._pool = self._pool, None
        if pool is None:
            return
        procs = list((getattr(pool, "_processes", None) or {}).values())
        pool.shutdown(wait=False, cancel_futures=True)
        for p in procs:
            p.terminate()
        for p in procs:
            p.join(5)


class PolygonCache:
    """Encoded large polygons by (store, revision, layer, object id), least recently
    used first out above ``max_bytes``. Requests for one polygon share one computation."""

    def __init__(self, max_bytes: int = 256 << 20):
        self.max_bytes, self.bytes = max_bytes, 0
        self._d: OrderedDict[tuple, asyncio.Future] = OrderedDict()
        self._sizes: dict[tuple, int] = {}

    def __len__(self) -> int:
        return len(self._d)

    async def get(self, key: tuple, make: Callable[[], Awaitable[bytes | None]]) -> bytes | None:
        f = self._d.get(key)
        if f is None:
            f = self._d[key] = asyncio.ensure_future(make())
            f.add_done_callback(lambda f: self._done(key, f))
        else:
            self._d.move_to_end(key)
        # a client that goes away must not cancel the work others wait for
        return await asyncio.shield(f)

    def _done(self, key: tuple, f: asyncio.Future) -> None:
        if f.cancelled() or f.exception() is not None or f.result() is None:
            self._d.pop(key, None)
            return
        self._sizes[key] = len(f.result())
        self.bytes += self._sizes[key]
        while self.bytes > self.max_bytes:
            k = next(x for x in self._d if x in self._sizes)  # least recently used, computed
            del self._d[k]
            self.bytes -= self._sizes.pop(k)
