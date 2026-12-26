// Which group shows where many small polygons share a screen pixel (decision D6).

/** entries of a counting table (4 bytes each); beyond, a map or a plain sort is used */
const MAX_TABLE = 1 << 22;

/** Draw order of pixels, for "the most frequent group wins": ascending by how many of the
 * same group are in the cell around each, so that among those on one screen pixel the most
 * frequent group ends on top, whichever groups are hidden. Equal counts: earlier groups on top.
 * `cell` (level-0 px) is one screen pixel at the coarsest zoom the pixels are for. */
export function frequencyOrder(x: (i: number) => number, y: (i: number) => number, groups: ArrayLike<number>, n: number,
                               cell: number, nGroups: number, square: readonly number[] | null, given?: Uint32Array) {
  const counts = given?.slice() ?? new Uint32Array(n), key = new Float64Array(n), side = square ? Math.ceil((square[2] - square[0]) / cell) : 0;
  // those without a count given (drawn as contours nearer) are counted among themselves
  if (given) {
    for (let i = 0; i < n; i++) counts[i] ||= 1;
  } else if (square && side * side * nGroups <= MAX_TABLE) {
    const table = new Uint32Array(side * side * nGroups), at = new Uint32Array(n);
    const clamp = (v: number) => Math.min(side - 1, Math.max(0, Math.floor(v / cell)));
    for (let i = 0; i < n; i++) table[(at[i] = (clamp(y(i) - square[1]) * side + clamp(x(i) - square[0])) * nGroups + groups[i])]++;
    for (let i = 0; i < n; i++) counts[i] = table[at[i]];
  } else {
    const table = new Map<number, number>(), at = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      at[i] = ((Math.floor(y(i) / cell) + 1) * 2 ** 24 + Math.floor(x(i) / cell) + 1) * nGroups + groups[i];
      table.set(at[i], (table.get(at[i]) ?? 0) + 1);
    }
    for (let i = 0; i < n; i++) counts[i] = table.get(at[i])!;
  }
  let most = 0;
  for (let i = 0; i < n; i++) {
    key[i] = counts[i] * nGroups + nGroups - 1 - groups[i];
    if (key[i] > most) most = key[i];
  }
  if (most > MAX_TABLE) return { counts, order: Uint32Array.from(key.keys()).sort((a, b) => key[a] - key[b] || a - b) };
  const next = new Uint32Array(most + 2), order = new Uint32Array(n); // counting sort, stable
  for (let i = 0; i < n; i++) next[key[i] + 1]++;
  for (let k = 1; k <= most; k++) next[k] += next[k - 1];
  for (let i = 0; i < n; i++) order[next[key[i]]++] = i;
  return { counts, order };
}
