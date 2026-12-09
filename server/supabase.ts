import type { FilmRecord, LecteurRecord, SitemapEntry, SupabaseStatusSummary } from './types.ts';
import {
  db,
  getLocalCounts,
  insertHydratedFilmsBatch,
  insertHydratedLecteursBatch,
  insertSitemapEntriesBatch,
  invalidateStatsCache,
  markExistingFilmsAsScanned,
  walCheckpointTruncate,
} from './db.ts';

const PAGE_SIZE = 500;
const MEMORY_GC_THRESHOLD_MB = 200;
const MEMORY_CIRCUIT_BREAKER_MB = 380;

export function getSupabaseConfig(): {
  configured: boolean;
  url: string;
  key: string;
  urlHost: string | null;
} {
  const url = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  let urlHost: string | null = null;
  if (url) {
    try {
      urlHost = new URL(url).hostname;
    } catch {
      urlHost = url;
    }
  }
  return {
    configured: Boolean(url && key),
    url,
    key,
    urlHost,
  };
}

function getHeaders(key: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    ...extra,
  };
}

export function getRssMb(): number {
  return Math.round(process.memoryUsage().rss / (1024 * 1024));
}

function maybeRunGcAndCheckCircuitBreaker(
  onLog?: (level: 'warn' | 'info', msg: string) => void,
  gcThresholdMb = MEMORY_GC_THRESHOLD_MB,
  circuitBreakerMb = MEMORY_CIRCUIT_BREAKER_MB
): boolean {
  const rssMb = getRssMb();
  if (rssMb > gcThresholdMb && typeof (globalThis as { gc?: () => void }).gc === 'function') {
    (globalThis as { gc: () => void }).gc();
  }
  const afterGcMb = getRssMb();
  if (afterGcMb > circuitBreakerMb) {
    onLog?.(
      'warn',
      `Coupe-circuit mémoire déclenché (${afterGcMb} Mo RSS > ${circuitBreakerMb} Mo) pour éviter un OOM 502.`
    );
    return true; // abort
  }
  return false;
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function fetchRemoteCount(url: string, key: string, table: string): Promise<number | null> {
  try {
    const res = await fetch(`${url}/rest/v1/${table}?select=id&limit=1`, {
      method: 'HEAD',
      headers: getHeaders(key, { Prefer: 'count=exact' }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const range = res.headers.get('content-range');
    if (!range) return null;
    const total = range.split('/')[1];
    const parsed = parseInt(total || '', 10);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function testSupabaseConnection(
  hydrating = false,
  hydrationMessage: string | null = null
): Promise<SupabaseStatusSummary> {
  const cfg = getSupabaseConfig();
  const localCounts = getLocalCounts();
  if (!cfg.configured) {
    return {
      configured: false,
      urlHost: null,
      connected: false,
      lastCheckedAt: new Date().toISOString(),
      error: 'Variables SUPABASE_URL ou SUPABASE_SERVICE_ROLE_KEY non configurées.',
      remoteCounts: { films: null, lecteurs: null, sitemap_entries: null },
      localCounts,
      hydrating,
      hydrationMessage,
    };
  }

  try {
    const res = await fetch(`${cfg.url}/rest/v1/films?select=id&limit=1`, {
      method: 'GET',
      headers: getHeaders(cfg.key),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      const txt = await res.text();
      return {
        configured: true,
        urlHost: cfg.urlHost,
        connected: false,
        lastCheckedAt: new Date().toISOString(),
        error: `HTTP ${res.status}: ${txt.slice(0, 140)}`,
        remoteCounts: { films: null, lecteurs: null, sitemap_entries: null },
        localCounts,
        hydrating,
        hydrationMessage,
      };
    }

    const [filmsCount, lecteursCount, sitemapCount] = await Promise.all([
      fetchRemoteCount(cfg.url, cfg.key, 'films'),
      fetchRemoteCount(cfg.url, cfg.key, 'lecteurs'),
      (async () => {
        try {
          const r = await fetch(`${cfg.url}/rest/v1/sitemap_entries?select=url&limit=1`, {
            method: 'HEAD',
            headers: getHeaders(cfg.key, { Prefer: 'count=exact' }),
            signal: AbortSignal.timeout(8000),
          });
          const range = r.headers.get('content-range');
          const n = parseInt(range?.split('/')[1] || '', 10);
          return Number.isFinite(n) ? n : null;
        } catch {
          return null;
        }
      })(),
    ]);

    return {
      configured: true,
      urlHost: cfg.urlHost,
      connected: true,
      lastCheckedAt: new Date().toISOString(),
      error: null,
      remoteCounts: {
        films: filmsCount,
        lecteurs: lecteursCount,
        sitemap_entries: sitemapCount,
      },
      localCounts,
      hydrating,
      hydrationMessage,
    };
  } catch (err) {
    return {
      configured: true,
      urlHost: cfg.urlHost,
      connected: false,
      lastCheckedAt: new Date().toISOString(),
      error: err instanceof Error ? err.message : 'Erreur réseau Supabase',
      remoteCounts: { films: null, lecteurs: null, sitemap_entries: null },
      localCounts,
      hydrating,
      hydrationMessage,
    };
  }
}

/**
 * Non-blocking cursor-based hydration (id=gt.X, NEVER OFFSET) in 500-row batches,
 * with explicit array cleanup, setImmediate yields, GC calls >200MB, and 380MB RSS circuit breaker.
 */
export async function hydrateFromSupabase(callbacks: {
  onProgress: (p: { films: number; lecteurs: number; sitemap: number; message: string }) => void;
  onLog: (level: 'info' | 'warn' | 'error' | 'success', msg: string) => void;
  gcThresholdMb?: number;
  circuitBreakerMb?: number;
}): Promise<{ abortedByMemoryLimit: boolean; films: number; lecteurs: number; sitemap: number }> {
  const cfg = getSupabaseConfig();
  if (!cfg.configured) {
    return { abortedByMemoryLimit: false, films: 0, lecteurs: 0, sitemap: 0 };
  }

  const gcMb = callbacks.gcThresholdMb ?? MEMORY_GC_THRESHOLD_MB;
  const breakerMb = callbacks.circuitBreakerMb ?? MEMORY_CIRCUIT_BREAKER_MB;
  let filmsLoaded = 0;
  let lecteursLoaded = 0;
  let sitemapLoaded = 0;
  let aborted = false;

  // 1. Hydrate films via keyset cursor id=gt.X
  let lastFilmId = 0;
  while (true) {
    if (maybeRunGcAndCheckCircuitBreaker(callbacks.onLog, gcMb, breakerMb)) {
      aborted = true;
      break;
    }
    const endpoint = `${cfg.url}/rest/v1/films?select=*&id=gt.${lastFilmId}&order=id.asc&limit=${PAGE_SIZE}`;
    const res = await fetch(endpoint, {
      headers: getHeaders(cfg.key),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`Hydratation films HTTP ${res.status}`);
    let rows = (await res.json()) as FilmRecord[];
    if (!Array.isArray(rows) || rows.length === 0) break;

    lastFilmId = Number(rows[rows.length - 1].id);
    insertHydratedFilmsBatch(rows);
    filmsLoaded += rows.length;
    const batchLen = rows.length;
    rows.length = 0; // release reference immediately

    callbacks.onProgress({
      films: filmsLoaded,
      lecteurs: lecteursLoaded,
      sitemap: sitemapLoaded,
      message: `Restauration films (${filmsLoaded})…`,
    });
    await yieldEventLoop();
    if (batchLen < PAGE_SIZE) break;
  }

  // 2. Hydrate sitemap_entries BEFORE lecteurs so sitemap queue is always restored even on 512MB plans
  let lastSitemapUrl: string | null = null;
  while (!aborted) {
    if (maybeRunGcAndCheckCircuitBreaker(callbacks.onLog, gcMb, breakerMb)) {
      aborted = true;
      break;
    }
    const filter = lastSitemapUrl ? `&url=gt.${encodeURIComponent(lastSitemapUrl)}` : '';
    const endpoint = `${cfg.url}/rest/v1/sitemap_entries?select=url,lastmod${filter}&order=url.asc&limit=${PAGE_SIZE}`;
    const res = await fetch(endpoint, {
      headers: getHeaders(cfg.key),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`Hydratation sitemap HTTP ${res.status}`);
    let rows = (await res.json()) as Array<{ url: string; lastmod: string | null }>;
    if (!Array.isArray(rows) || rows.length === 0) break;

    lastSitemapUrl = rows[rows.length - 1].url;
    insertSitemapEntriesBatch(rows);
    sitemapLoaded += rows.length;
    const batchLen = rows.length;
    rows.length = 0;

    callbacks.onProgress({
      films: filmsLoaded,
      lecteurs: lecteursLoaded,
      sitemap: sitemapLoaded,
      message: `Restauration sitemap (${sitemapLoaded})…`,
    });
    await yieldEventLoop();
    if (batchLen < PAGE_SIZE) break;
  }

  markExistingFilmsAsScanned();

  // 3. Hydrate lecteurs via keyset cursor id=gt.X
  let lastLecteurId = 0;
  while (!aborted) {
    if (maybeRunGcAndCheckCircuitBreaker(callbacks.onLog, gcMb, breakerMb)) {
      aborted = true;
      break;
    }
    const endpoint = `${cfg.url}/rest/v1/lecteurs?select=*&id=gt.${lastLecteurId}&order=id.asc&limit=${PAGE_SIZE}`;
    const res = await fetch(endpoint, {
      headers: getHeaders(cfg.key),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`Hydratation lecteurs HTTP ${res.status}`);
    let rows = (await res.json()) as LecteurRecord[];
    if (!Array.isArray(rows) || rows.length === 0) break;

    lastLecteurId = Number(rows[rows.length - 1].id);
    insertHydratedLecteursBatch(rows);
    lecteursLoaded += rows.length;
    const batchLen = rows.length;
    rows.length = 0;

    callbacks.onProgress({
      films: filmsLoaded,
      lecteurs: lecteursLoaded,
      sitemap: sitemapLoaded,
      message: `Restauration lecteurs (${lecteursLoaded})…`,
    });
    await yieldEventLoop();
    if (batchLen < PAGE_SIZE) break;
  }

  walCheckpointTruncate();
  invalidateStatsCache();
  return {
    abortedByMemoryLimit: aborted,
    films: filmsLoaded,
    lecteurs: lecteursLoaded,
    sitemap: sitemapLoaded,
  };
}

/**
 * Checks in small REST batches whether candidate URLs already exist in Supabase `films`
 * (including trailing-slash variants), preventing re-extraction after redeploy even with
 * SKIP_INITIAL_HYDRATION=true or partial memory hydration.
 */
export async function fetchExistingFilmUrlsInSupabase(urls: string[]): Promise<Set<string>> {
  const existingInputUrls = new Set<string>();
  const cfg = getSupabaseConfig();
  if (!cfg.configured || urls.length === 0) return existingInputUrls;

  // Map every normalized variant (deduplicated) back to the candidate input URL(s)
  const variantToInputs = new Map<string, string[]>();
  const uniqueVariants: string[] = [];
  for (const raw of urls) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const noSlash = trimmed.replace(/\/+$/, '');
    const variants = Array.from(new Set([trimmed, noSlash, `${noSlash}/`]));
    for (const v of variants) {
      const list = variantToInputs.get(v);
      if (list) {
        if (!list.includes(raw)) list.push(raw);
      } else {
        variantToInputs.set(v, [raw]);
        uniqueVariants.push(v);
      }
    }
  }

  const slices: string[][] = [];
  for (let i = 0; i < uniqueVariants.length; i += 35) {
    slices.push(uniqueVariants.slice(i, i + 35));
  }

  let sliceIdx = 0;
  const worker = async () => {
    while (sliceIdx < slices.length) {
      const slice = slices[sliceIdx++];
      const inList = slice.map((u) => `"${u.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',');
      try {
        const endpoint = `${cfg.url}/rest/v1/films?select=url_source&url_source=in.(${encodeURIComponent(inList)})`;
        const res = await fetch(endpoint, {
          headers: getHeaders(cfg.key),
          signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) continue;
        const rows = (await res.json()) as Array<{ url_source?: string }>;
        if (Array.isArray(rows)) {
          for (const r of rows) {
            if (!r?.url_source) continue;
            const matchedInputs = variantToInputs.get(r.url_source) || [];
            for (const inp of matchedInputs) {
              existingInputUrls.add(inp);
            }
          }
        }
      } catch {
        // Non-fatal: fall back to local SQLite check
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(4, Math.max(1, slices.length)) }, () => worker()));
  return existingInputUrls;
}

export async function pushFilmsAndLecteursToSupabase(
  films: FilmRecord[],
  lecteurs: LecteurRecord[]
): Promise<void> {
  const cfg = getSupabaseConfig();
  if (!cfg.configured) return;

  if (films.length > 0) {
    const filmMap = new Map<string, FilmRecord>();
    for (const f of films) {
      if (f?.url_source) {
        filmMap.set(f.url_source.trim(), f);
      }
    }
    const dedupedFilms = Array.from(filmMap.values());

    if (dedupedFilms.length > 0) {
      const res = await fetch(`${cfg.url}/rest/v1/films?on_conflict=url_source`, {
        method: 'POST',
        headers: getHeaders(cfg.key, { Prefer: 'resolution=merge-duplicates' }),
        body: JSON.stringify(dedupedFilms),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`Supabase sync films HTTP ${res.status}${detail ? ` (${detail.slice(0, 120)})` : ''}`);
      }
    }
  }

  if (lecteurs.length > 0) {
    const lecteurMap = new Map<string, LecteurRecord>();
    for (const l of lecteurs) {
      if (l?.film_id && l?.url_iframe) {
        lecteurMap.set(`${l.film_id}::${l.url_iframe.trim()}`, l);
      }
    }
    const dedupedLecteurs = Array.from(lecteurMap.values());

    if (dedupedLecteurs.length > 0) {
      const res = await fetch(`${cfg.url}/rest/v1/lecteurs?on_conflict=film_id,url_iframe`, {
        method: 'POST',
        headers: getHeaders(cfg.key, { Prefer: 'resolution=merge-duplicates' }),
        body: JSON.stringify(dedupedLecteurs),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`Supabase sync lecteurs HTTP ${res.status}${detail ? ` (${detail.slice(0, 120)})` : ''}`);
      }
    }
  }
}

export async function pushSitemapBatchToSupabase(
  entries: Array<{ url: string; lastmod: string | null }>
): Promise<void> {
  const cfg = getSupabaseConfig();
  if (!cfg.configured || entries.length === 0) return;

  for (let i = 0; i < entries.length; i += 500) {
    const slice = entries.slice(i, i + 500);
    const res = await fetch(`${cfg.url}/rest/v1/sitemap_entries?on_conflict=url`, {
      method: 'POST',
      headers: getHeaders(cfg.key, { Prefer: 'resolution=merge-duplicates' }),
      body: JSON.stringify(slice),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      throw new Error(`Supabase sync sitemap HTTP ${res.status}`);
    }
    await yieldEventLoop();
  }
}

/**
 * Streams all local SQLite records in 500-row cursor batches to Supabase without loading full DB in RAM.
 */
export async function fullSyncLocalToSupabase(
  onLog: (level: 'info' | 'warn' | 'error' | 'success', msg: string) => void
): Promise<{ filmsSynced: number; lecteursSynced: number; sitemapSynced: number }> {
  const cfg = getSupabaseConfig();
  if (!cfg.configured) {
    throw new Error('Supabase non configuré (SUPABASE_URL ou SUPABASE_SERVICE_ROLE_KEY manquant).');
  }

  let filmsSynced = 0;
  let lastFilmId = 0;
  while (true) {
    const batch = db
      .prepare('SELECT * FROM films WHERE id > ? ORDER BY id ASC LIMIT 500')
      .all(lastFilmId) as unknown as FilmRecord[];
    if (batch.length === 0) break;
    lastFilmId = batch[batch.length - 1].id;
    await pushFilmsAndLecteursToSupabase(batch, []);
    filmsSynced += batch.length;
    await yieldEventLoop();
  }
  onLog('info', `Synchronisation Supabase : ${filmsSynced} fiches envoyées.`);

  let lecteursSynced = 0;
  let lastLecteurId = 0;
  while (true) {
    const batch = db
      .prepare('SELECT * FROM lecteurs WHERE id > ? ORDER BY id ASC LIMIT 500')
      .all(lastLecteurId) as unknown as LecteurRecord[];
    if (batch.length === 0) break;
    lastLecteurId = batch[batch.length - 1].id;
    await pushFilmsAndLecteursToSupabase([], batch);
    lecteursSynced += batch.length;
    await yieldEventLoop();
  }
  onLog('info', `Synchronisation Supabase : ${lecteursSynced} lecteurs envoyés.`);

  let sitemapSynced = 0;
  let lastUrl = '';
  while (true) {
    const batch = db
      .prepare('SELECT url, lastmod FROM sitemap_entries WHERE url > ? ORDER BY url ASC LIMIT 500')
      .all(lastUrl) as Array<{ url: string; lastmod: string | null }>;
    if (batch.length === 0) break;
    lastUrl = batch[batch.length - 1].url;
    await pushSitemapBatchToSupabase(batch);
    sitemapSynced += batch.length;
    await yieldEventLoop();
  }
  onLog('success', `Synchronisation complète terminée (${filmsSynced} fiches, ${lecteursSynced} lecteurs, ${sitemapSynced} URLs).`);

  return { filmsSynced, lecteursSynced, sitemapSynced };
}

export function getSupabaseSchemaSql(): string {
  return `-- Schéma PostgreSQL / Supabase identique à SQLite MediaIndex (I-fram-detec)
CREATE TABLE IF NOT EXISTS public.films (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  media_type TEXT NOT NULL CHECK (media_type IN ('film', 'serie', 'anime')),
  titre TEXT NOT NULL,
  titre_serie TEXT NOT NULL DEFAULT '',
  saison INTEGER NOT NULL DEFAULT 0,
  episode INTEGER NOT NULL DEFAULT 0,
  code_episode TEXT NOT NULL DEFAULT '',
  annee INTEGER,
  slug TEXT NOT NULL DEFAULT '',
  cle_tri TEXT NOT NULL DEFAULT '',
  tmdb_id TEXT,
  url_source TEXT NOT NULL UNIQUE,
  lastmod TEXT,
  date_ajout TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.lecteurs (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  film_id BIGINT NOT NULL REFERENCES public.films(id) ON DELETE CASCADE,
  nom_serveur TEXT NOT NULL,
  fournisseur TEXT NOT NULL,
  langue TEXT NOT NULL DEFAULT 'Inconnue',
  qualite TEXT NOT NULL DEFAULT 'Inconnue',
  url_iframe TEXT NOT NULL,
  statut TEXT NOT NULL DEFAULT 'actif',
  date_verification TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(film_id, url_iframe)
);

CREATE TABLE IF NOT EXISTS public.sitemap_entries (
  url TEXT PRIMARY KEY,
  lastmod TEXT,
  discovered_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_films_url_source ON public.films(url_source);
CREATE INDEX IF NOT EXISTS idx_films_media_type_id ON public.films(media_type, id);
CREATE INDEX IF NOT EXISTS idx_films_cle_tri ON public.films(cle_tri);
CREATE INDEX IF NOT EXISTS idx_films_serie_saison_ep ON public.films(titre_serie, saison, episode);
CREATE INDEX IF NOT EXISTS idx_lecteurs_film_statut ON public.lecteurs(film_id, statut);
CREATE INDEX IF NOT EXISTS idx_lecteurs_film_date ON public.lecteurs(film_id, date_verification);
CREATE INDEX IF NOT EXISTS idx_lecteurs_qualite ON public.lecteurs(qualite);

CREATE OR REPLACE VIEW public.catalogue_complet AS
SELECT
  f.id AS film_id,
  f.media_type,
  f.titre,
  f.titre_serie,
  f.saison,
  f.episode,
  f.code_episode,
  f.annee,
  f.slug,
  f.tmdb_id,
  f.url_source,
  l.id AS lecteur_id,
  l.nom_serveur,
  l.fournisseur,
  l.langue,
  l.qualite,
  l.url_iframe,
  l.statut,
  l.date_verification
FROM public.films f
JOIN public.lecteurs l ON l.film_id = f.id
ORDER BY f.media_type ASC, f.titre_serie ASC, f.saison ASC, f.episode ASC, l.id ASC;

GRANT USAGE ON SCHEMA public TO postgres, anon, authenticated, service_role;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO postgres, service_role;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO postgres, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO postgres, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO postgres, service_role;`;
}
