import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { logger } from './logger';

export type CacheOptions = {
  path: string;
};

export type Cache = {
  get(currentDesc: string, priorDesc: string): boolean | undefined;
  set(currentDesc: string, priorDesc: string, value: boolean): void;
  flush(): Promise<void>;
  size(): number;
};

type CacheEntry = {
  current_desc: string;
  prior_desc: string;
  relevant: boolean;
};

// Pure function of descriptions only — excludes patient_id / patient_name /
// dates per SPEC §10. The NUL byte separator removes the theoretical collision
// path where ("AB", "CD") and ("ABCD", "") would share a hash.
function keyOf(currentDesc: string, priorDesc: string): string {
  return createHash('sha256').update(currentDesc).update('\0').update(priorDesc).digest('hex');
}

function isCacheEntry(value: unknown): value is CacheEntry {
  if (value === null || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.current_desc === 'string' &&
    typeof v.prior_desc === 'string' &&
    typeof v.relevant === 'boolean'
  );
}

function makeCache(
  entries: ReadonlyArray<CacheEntry>,
  path: string,
): Cache {
  const map = new Map<string, boolean>();
  // Descriptions kept in a parallel map so flush() can serialize back the
  // original strings — we don't want to reverse a sha256 (can't) and we don't
  // want to force callers to re-supply descriptions on flush.
  const descs = new Map<string, { cd: string; pd: string }>();
  for (const e of entries) {
    const k = keyOf(e.current_desc, e.prior_desc);
    map.set(k, e.relevant);
    descs.set(k, { cd: e.current_desc, pd: e.prior_desc });
  }

  // Pending writes are tracked by key so repeated set()s of the same pair
  // coalesce to one line on disk.
  const pending = new Map<string, CacheEntry>();

  return {
    get(currentDesc, priorDesc) {
      return map.get(keyOf(currentDesc, priorDesc));
    },
    set(currentDesc, priorDesc, value) {
      const k = keyOf(currentDesc, priorDesc);
      const prev = map.get(k);
      map.set(k, value);
      descs.set(k, { cd: currentDesc, pd: priorDesc });
      // Only queue a write if this pair is new or the value changed —
      // re-writing a known-identical pair would bloat the JSONL for no gain.
      if (prev !== value) {
        pending.set(k, { current_desc: currentDesc, prior_desc: priorDesc, relevant: value });
      }
    },
    async flush() {
      if (pending.size === 0) return;
      await mkdir(dirname(path), { recursive: true });
      const payload = [...pending.values()]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n';
      // appendFile is atomic at the OS level for small writes; each line is
      // self-contained so even a mid-write crash leaves at most one truncated
      // line — handled by loadCache's per-line tolerance.
      await appendFile(path, payload, 'utf8');
      pending.clear();
    },
    size() {
      return map.size;
    },
  };
}

export async function createCache(opts: CacheOptions): Promise<Cache> {
  return makeCache([], opts.path);
}

export async function loadCache(opts: CacheOptions): Promise<Cache> {
  let raw: string;
  try {
    raw = await readFile(opts.path, 'utf8');
  } catch (err: unknown) {
    const code = (err as { code?: string }).code;
    if (code === 'ENOENT') return makeCache([], opts.path);
    throw err;
  }

  const entries: CacheEntry[] = [];
  let corrupt = 0;
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isCacheEntry(parsed)) {
        entries.push(parsed);
      } else {
        corrupt += 1;
      }
    } catch {
      corrupt += 1;
    }
  }

  if (corrupt > 0) {
    logger.warn(
      { event: 'cache_load_corrupt_lines', path: opts.path, corrupt, kept: entries.length },
      'skipped corrupt JSONL lines in cache',
    );
  }

  return makeCache(entries, opts.path);
}
