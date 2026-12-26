// One limit for the annotation tile requests of all polygon layers.
//
// Browsers open about 6 connections per host over HTTP/1.1, shared by image
// tiles, annotations and the event stream (which keeps one). Requests beyond
// that wait in the browser in the order they were made, so annotation tiles,
// which can take seconds, held up the image. With a small shared limit there
// are always connections left for image tiles.

/** Annotation tile requests running at once, over all layers. */
export const MAX_ANNOTATION_REQUESTS = 2;

export interface Requester {
  /** Start the most wanted request, if any; settles (never rejects) when it is over. */
  next(): Promise<void> | null;
}

export class RequestQueue {
  running = 0;
  private sources: Requester[] = [];

  constructor(public limit = MAX_ANNOTATION_REQUESTS) {}

  add(s: Requester) {
    this.sources.push(s);
  }

  remove(s: Requester) {
    this.sources = this.sources.filter((x) => x !== s);
  }

  /** Start requests up to the limit, the sources taking turns. */
  pump() {
    let idle = 0;
    while (this.running < this.limit && idle < this.sources.length) {
      const s = this.sources.shift()!;
      this.sources.push(s);
      const p = s.next();
      if (!p) {
        idle++;
        continue;
      }
      idle = 0;
      this.running++;
      void p.finally(() => {
        this.running--;
        this.pump();
      });
    }
  }
}

export const annotationQueue = new RequestQueue();
