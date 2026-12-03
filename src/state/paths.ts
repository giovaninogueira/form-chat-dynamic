/**
 * Two path spellings share one syntax:
 *  - readable (for the LLM / users):  influenciadores[1].redes[0].url
 *  - internal (stable across removals): influenciadores[#V1StGXR8].redes[#a9f].url
 * Indexes shift when items are removed, so state only ever stores internal paths.
 */
export type Seg = { key: string } | { index: number } | { id: string };
export type Obj = Record<string, unknown>;
export type Item = Obj & { _id: string };

const SEG_RE = /([^.[\]]+)|\[(-?\d+|#[^\]]+)\]/g;

export function parsePath(path: string): Seg[] | null {
  if (!path) return [];
  const segs: Seg[] = [];
  let consumed = 0;
  for (const m of path.matchAll(SEG_RE)) {
    if (m[1] !== undefined) segs.push({ key: m[1] });
    else if (m[2].startsWith('#')) segs.push({ id: m[2].slice(1) });
    else segs.push({ index: Number(m[2]) });
    consumed += m[0].length;
  }
  const dots = (path.match(/\./g) ?? []).length;
  return consumed + dots === path.length ? segs : null;
}

export function formatPath(segs: Seg[]): string {
  let out = '';
  for (const s of segs) {
    if ('key' in s) out += out ? `.${s.key}` : s.key;
    else if ('id' in s) out += `[#${s.id}]`;
    else out += `[${s.index}]`;
  }
  return out;
}

export const schemaPathOf = (segs: Seg[]) => segs.filter((s): s is { key: string } => 'key' in s).map((s) => s.key).join('.');

export const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

/** Converts any spelling to internal (ids). Returns null when an item does not exist. */
export function toInternal(values: Obj, path: string | Seg[]): Seg[] | null {
  const segs = typeof path === 'string' ? parsePath(path) : path;
  if (!segs) return null;
  const out: Seg[] = [];
  let cur: unknown = values;
  for (const s of segs) {
    if ('key' in s) {
      out.push(s);
      cur = isObj(cur) ? cur[s.key] : undefined;
      continue;
    }
    if (!Array.isArray(cur)) return null;
    const arr = cur as Item[];
    const item = 'id' in s ? arr.find((it) => it._id === s.id) : arr[s.index < 0 ? arr.length + s.index : s.index];
    if (!item) return null;
    out.push({ id: item._id });
    cur = item;
  }
  return out;
}

export function toReadable(values: Obj, path: string | Seg[]): string | null {
  const segs = typeof path === 'string' ? parsePath(path) : path;
  if (!segs) return null;
  const out: Seg[] = [];
  let cur: unknown = values;
  for (const s of segs) {
    if ('key' in s) {
      out.push(s);
      cur = isObj(cur) ? cur[s.key] : undefined;
      continue;
    }
    if (!Array.isArray(cur)) return null;
    const arr = cur as Item[];
    const idx = 'id' in s ? arr.findIndex((it) => it._id === s.id) : s.index;
    if (idx < 0 || idx >= arr.length) return null;
    out.push({ index: idx });
    cur = arr[idx];
  }
  return formatPath(out);
}

export interface Located {
  /** Container objects from root to the node's immediate container. */
  chain: Obj[];
  holder: Obj | Item[];
  key: string | number;
}

/** Locates the holder of the last segment. With `create`, missing group objects are created. */
export function locate(values: Obj, segs: Seg[], create = false): Located | null {
  if (!segs.length) return null;
  const chain: Obj[] = [values];
  let cur: Obj = values;
  for (let i = 0; i < segs.length - 1; i++) {
    const s = segs[i];
    const next = segs[i + 1];
    if (!('key' in s)) return null;
    let child = cur[s.key];
    if ('key' in next) {
      if (child === undefined && create) child = cur[s.key] = {};
      if (!isObj(child)) return null;
      cur = child;
      chain.push(cur);
      continue;
    }
    if (!Array.isArray(child)) return null;
    const arr = child as Item[];
    const idx = 'id' in next ? arr.findIndex((it) => it._id === next.id) : next.index;
    if (i + 1 === segs.length - 1) return idx >= 0 && idx < arr.length ? { chain, holder: arr, key: idx } : null;
    if (idx < 0 || idx >= arr.length) return null;
    cur = arr[idx];
    chain.push(cur);
    i++;
  }
  const last = segs[segs.length - 1];
  if (!('key' in last)) return null;
  return { chain, holder: cur, key: last.key };
}

export function getAt(values: Obj, segs: Seg[]): unknown {
  const loc = locate(values, segs);
  if (!loc) return undefined;
  return (loc.holder as Record<string | number, unknown>)[loc.key];
}

export const isEmptyValue = (v: unknown) =>
  v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);

export const startsWithPath = (path: string, prefix: string) =>
  prefix === '' || path === prefix || path.startsWith(`${prefix}.`) || path.startsWith(`${prefix}[`);
