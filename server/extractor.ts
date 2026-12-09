import * as cheerio from 'cheerio';
import type { ExtractedMediaResult, ExtractedPlayerCandidate, QualiteType } from './types.ts';
import {
  deduplicatePlayers,
  normalizeLanguage,
  normalizeMediaMetadata,
  normalizeProvider,
  normalizeQuality,
  normalizeServerName,
} from './normalizer.ts';

export interface ParsedSitemapResult {
  subSitemaps: string[];
  entries: Array<{ url: string; lastmod: string | null }>;
}

const IGNORED_IFRAME_HOST_FRAGMENTS = [
  'googletagmanager.com',
  'google-analytics.com',
  'facebook.com/plugins',
  'disqus.com',
  'recaptcha',
  'hcaptcha.com',
  'challenges.cloudflare.com',
  'doubleclick.net',
  'googlesyndication.com',
];

const EDITORIAL_URL_PATTERNS = [
  /\/(category|categories|categorie|tag|tags|genre|genres|actor|acteurs|author|page|wp-content|wp-includes|feed|comments|contact|dmca|about|a-propos|mentions-legales|politique)\b/i,
  /\/(login|register|account|profil|recherche|search)\b/i,
];

const DEAD_PAGE_PATTERNS = [
  /video\s+(?:not\s+found|has\s+been\s+removed|was\s+deleted|is\s+no\s+longer\s+available|does\s+not\s+exist)/i,
  /file\s+(?:was\s+deleted|not\s+found|has\s+expired|is\s+no\s+longer\s+available)/i,
  /this\s+video\s+is\s+unavailable/i,
  /le\s+fichier\s+a\s+été\s+supprimé/i,
  /vidéo\s+introuvable|vidéo\s+supprimée/i,
  /404\s*[-–:]?\s*not\s+found/i,
  /media\s+not\s+found/i,
];

function resolveSafeUrl(candidate: string, baseUrl: string): string | null {
  const raw = (candidate || '').trim();
  if (!raw || raw.startsWith('javascript:') || raw.startsWith('data:') || raw === '#' || raw === 'about:blank') {
    return null;
  }
  try {
    const normalized = raw.startsWith('//') ? `https:${raw}` : raw;
    const u = new URL(normalized, baseUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const lower = u.href.toLowerCase();
    if (IGNORED_IFRAME_HOST_FRAGMENTS.some((frag) => lower.includes(frag))) {
      return null;
    }
    return u.href;
  } catch {
    return null;
  }
}

function decodeXmlEntities(raw: string): string {
  const unwrapped = raw.replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i, '$1').trim();
  if (!unwrapped.includes('&')) return unwrapped;
  return unwrapped
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(Number(num)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function extractFirstXmlTag(block: string, tagName: string): string {
  const re = new RegExp(`<(?:[a-z0-9_-]+:)?${tagName}\\b[^>]*>([\\s\\S]*?)<\\/(?:[a-z0-9_-]+:)?${tagName}>`, 'i');
  const m = re.exec(block);
  return m ? decodeXmlEntities(m[1]) : '';
}

export function parseSitemapXml(xmlString: string, baseUrl: string): ParsedSitemapResult {
  const subSitemaps: string[] = [];
  const entries: Array<{ url: string; lastmod: string | null }> = [];

  // Lightweight streaming tag scan: avoids building multi-MB cheerio DOM trees in Node heap
  const sitemapRe = /<(?:[a-z0-9_-]+:)?sitemap\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?sitemap>/gi;
  let smMatch: RegExpExecArray | null;
  while ((smMatch = sitemapRe.exec(xmlString)) !== null) {
    const loc = extractFirstXmlTag(smMatch[1], 'loc');
    if (loc) {
      const resolved = resolveSafeUrl(loc, baseUrl);
      if (resolved) subSitemaps.push(resolved);
    }
  }

  const urlRe = /<(?:[a-z0-9_-]+:)?url\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?url>/gi;
  let urlMatch: RegExpExecArray | null;
  while ((urlMatch = urlRe.exec(xmlString)) !== null) {
    const block = urlMatch[1];
    const loc = extractFirstXmlTag(block, 'loc');
    if (!loc) continue;
    const resolved = resolveSafeUrl(loc, baseUrl);
    if (!resolved) continue;
    const lastmodRaw = extractFirstXmlTag(block, 'lastmod');
    entries.push({ url: resolved, lastmod: lastmodRaw || null });
  }

  return { subSitemaps, entries };
}

const CHILD_EPISODE_SUFFIX_RE = /(saison|season|episode|chapitre|ep-?\d|s\d+e\d+|\d+)/i;

/**
 * Excludes editorial/category pages and parent showcase pages when episode/chapter URLs exist under them.
 * Runs in O(N) via parent-prefix Set lookup so large sitemaps never block Node's event loop.
 */
export function filterSitemapEntries(
  entries: Array<{ url: string; lastmod: string | null }>
): Array<{ url: string; lastmod: string | null }> {
  const uniqueMap = new Map<string, { entry: { url: string; lastmod: string | null }; norm: string }>();
  const normSet = new Set<string>();

  for (const item of entries) {
    const trimmed = item.url.replace(/\/+$/, '');
    if (!trimmed) continue;
    if (EDITORIAL_URL_PATTERNS.some((re) => re.test(trimmed))) continue;
    try {
      const u = new URL(item.url);
      if (u.pathname === '/' || u.pathname === '') continue;
    } catch {
      continue;
    }
    if (!uniqueMap.has(item.url)) {
      const norm = trimmed.toLowerCase();
      uniqueMap.set(item.url, { entry: item, norm });
      normSet.add(norm);
    }
  }

  const parentUrlsToExclude = new Set<string>();
  for (const { norm } of uniqueMap.values()) {
    const schemeIdx = norm.indexOf('://');
    if (schemeIdx === -1) continue;
    const firstPathSlash = norm.indexOf('/', schemeIdx + 3);
    if (firstPathSlash === -1) continue;

    let pos = norm.indexOf('/', firstPathSlash + 1);
    while (pos !== -1) {
      const prefix = norm.slice(0, pos);
      if (normSet.has(prefix) && CHILD_EPISODE_SUFFIX_RE.test(norm.slice(pos))) {
        parentUrlsToExclude.add(prefix);
      }
      pos = norm.indexOf('/', pos + 1);
    }
  }

  const result: Array<{ url: string; lastmod: string | null }> = [];
  for (const { entry, norm } of uniqueMap.values()) {
    if (!parentUrlsToExclude.has(norm)) {
      result.push(entry);
    }
  }
  return result;
}

function tryParseJsonArrayOrObject(raw: string): unknown[] {
  const results: unknown[] = [];
  const trimmed = raw.trim();
  if (!trimmed) return results;

  const extractFromParsed = (parsed: unknown): unknown[] => {
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === 'object') {
      const collected: unknown[] = [];
      for (const val of Object.values(parsed as Record<string, unknown>)) {
        if (Array.isArray(val)) collected.push(...val);
        else if (val && typeof val === 'object') collected.push(val);
      }
      return collected.length > 0 ? collected : [parsed];
    }
    return [];
  };

  try {
    return extractFromParsed(JSON.parse(trimmed));
  } catch {
    // Normalize common JS object literal syntax (unquoted keys, single quotes, trailing commas)
    try {
      const normalized = trimmed
        .replace(/,\s*([\]}])/g, '$1')
        .replace(/([{,]\s*)([a-zA-Z0-9_]+)\s*:/g, '$1"$2":')
        .replace(/'([^'\\]*)'/g, '"$1"');
      return extractFromParsed(JSON.parse(normalized));
    } catch {
      // Fallback regex extraction of URLs inside JS object literals
      const urlMatches = trimmed.match(/https?:\/\/[^\s"'<>\\]+/g) || [];
      for (const u of urlMatches) {
        results.push({ url: u });
      }
    }
  }
  return results;
}

export function extractPlayersFromHtml(html: string, pageUrl: string): ExtractedMediaResult {
  const $ = cheerio.load(html);
  const rawTitle =
    $('meta[property="og:title"]').attr('content') ||
    $('h1').first().text() ||
    $('title').first().text() ||
    '';
  const metaDesc =
    $('meta[name="description"]').attr('content') ||
    $('meta[property="og:description"]').attr('content') ||
    '';
  const bodyContext = `${metaDesc} ${$('[data-tmdb], [data-tmdb-id]').attr('data-tmdb') || ''}`;

  const media = normalizeMediaMetadata(pageUrl, rawTitle, bodyContext);
  const candidates: ExtractedPlayerCandidate[] = [];
  const resolveEndpoints: string[] = [];

  const pushCandidate = (
    rawUrl: string | undefined,
    serverHint?: string,
    langHint?: string,
    qualHint?: string
  ) => {
    if (!rawUrl) return;
    const resolved = resolveSafeUrl(rawUrl, pageUrl);
    if (!resolved) return;

    // If it looks like a resolve API endpoint (e.g., wp-json/.../resolve), queue it
    if (/\/wp-json\/.*resolve|\/api\/.*player|ajax.*player/i.test(resolved)) {
      if (!resolveEndpoints.includes(resolved)) {
        resolveEndpoints.push(resolved);
      }
      return;
    }

    const fournisseur = normalizeProvider(resolved, serverHint);
    const langue = normalizeLanguage(`${langHint || ''} ${serverHint || ''} ${rawTitle}`);
    const qualite = normalizeQuality(`${qualHint || ''} ${serverHint || ''} ${resolved}`);
    const nom_serveur = normalizeServerName(serverHint, fournisseur, candidates.length);

    candidates.push({
      nom_serveur,
      fournisseur,
      langue,
      qualite,
      url_iframe: resolved,
    });
  };

  // 1. Direct iframe elements (src, data-src, data-lazy-src, data-litespeed-src)
  $('iframe').each((_, el) => {
    const $el = $(el);
    const src =
      $el.attr('src') ||
      $el.attr('data-src') ||
      $el.attr('data-lazy-src') ||
      $el.attr('data-litespeed-src');
    const parentText = $el.closest('[data-lang], [data-server], .player-wrap, .video-container').text();
    const langAttr = $el.attr('data-lang') || $el.closest('[data-lang]').attr('data-lang');
    const qualAttr = $el.attr('data-quality') || $el.closest('[data-quality]').attr('data-quality');
    const serverAttr = $el.attr('title') || $el.attr('data-server') || $el.attr('name');
    pushCandidate(src, serverAttr, langAttr || parentText.slice(0, 120), qualAttr);
  });

  // 2. <noscript> iframe fallbacks
  $('noscript').each((_, el) => {
    const inner = $(el).html() || '';
    if (inner.includes('<iframe')) {
      const $inner = cheerio.load(inner);
      $inner('iframe').each((__, iframeEl) => {
        const src = $inner(iframeEl).attr('src') || $inner(iframeEl).attr('data-src');
        pushCandidate(src, $inner(iframeEl).attr('title'));
      });
    }
  });

  // 3. Player selector buttons / tabs / data attributes
  $(
    '[data-src]:not(iframe):not(img):not(script), [data-url], [data-embed], [data-iframe], [data-link], .player-option, .server-item, [data-player-url]'
  ).each((_, el) => {
    const $el = $(el);
    const url =
      $el.attr('data-iframe') ||
      $el.attr('data-embed') ||
      $el.attr('data-player-url') ||
      $el.attr('data-url') ||
      $el.attr('data-src') ||
      $el.attr('data-link');
    const label = $el.attr('data-server') || $el.text().replace(/\s+/g, ' ').trim();
    const lang = $el.attr('data-lang') || $el.attr('data-language') || label;
    const qual = $el.attr('data-quality') || label;
    pushCandidate(url, label, lang, qual);
  });

  // 4. Embedded JS variables (thisChapterSources, playerSources, sources, lecteurs, embeds)
  $('script').each((_, el) => {
    const code = $(el).html() || '';
    if (!code) return;

    // Detect wp-json or ajax resolve endpoints inside scripts
    const resolveMatches =
      code.match(/(?:https?:\/\/[^\s"'`]*)?\/(?:wp-json\/[^\s"'`]*resolve|api\/[^\s"'`]*player)[^\s"'`]*/gi) ||
      [];
    for (const ep of resolveMatches) {
      const fullEp = resolveSafeUrl(ep, pageUrl);
      if (fullEp && !resolveEndpoints.includes(fullEp)) {
        resolveEndpoints.push(fullEp);
      }
    }

    const varRegex =
      /(?:thisChapterSources|playerSources|videoSources|lecteurs|embeds|sources)\s*=\s*(\[[\s\S]*?\]|\{[\s\S]*?\})\s*(?:;|\n|$)/gi;
    let m: RegExpExecArray | null;
    while ((m = varRegex.exec(code)) !== null) {
      const items = tryParseJsonArrayOrObject(m[1]);
      for (const item of items) {
        if (typeof item === 'string') {
          pushCandidate(item);
        } else if (item && typeof item === 'object') {
          const obj = item as Record<string, unknown>;
          const urlVal =
            (obj.url as string) ||
            (obj.src as string) ||
            (obj.iframe as string) ||
            (obj.embed as string) ||
            (obj.link as string);
          const srv = (obj.server as string) || (obj.name as string) || (obj.label as string);
          const lng = (obj.lang as string) || (obj.language as string) || (obj.langue as string);
          const ql = (obj.quality as string) || (obj.qualite as string);
          pushCandidate(urlVal, srv, lng, ql);
        }
      }
    }
  });

  return {
    ...media,
    url_source: pageUrl,
    lecteurs: deduplicatePlayers(candidates),
    resolveEndpoints,
  };
}

export function probeEmbedAvailability(
  status: number,
  bodyText: string
): 'ok' | 'warning' | 'deferred' {
  if (status === 404 || status === 410 || DEAD_PAGE_PATTERNS.some((re) => re.test(bodyText))) {
    return 'warning';
  }
  if (status === 403 || status === 429 || status >= 500 || status === 0) {
    return 'deferred';
  }
  return 'ok';
}

export function parseHlsResolution(m3u8Text: string): QualiteType {
  let maxHeight = 0;
  const resRegex = /RESOLUTION=\d+x(\d+)/gi;
  let m: RegExpExecArray | null;
  while ((m = resRegex.exec(m3u8Text)) !== null) {
    const h = parseInt(m[1], 10);
    if (h > maxHeight) maxHeight = h;
  }
  if (maxHeight >= 2160) return '4K';
  if (maxHeight >= 1080) return '1080p';
  if (maxHeight >= 720) return '720p';
  if (maxHeight >= 480) return '480p';
  if (maxHeight >= 360) return '360p';
  return 'Inconnue';
}

export function detectQualityFromHtml(html: string): {
  quality: QualiteType;
  m3u8Urls: string[];
} {
  const m3u8Urls: string[] = [];
  const m3u8Matches = html.match(/https?:\/\/[^\s"'<>\\]+\.m3u8[^\s"'<>\\]*/gi) || [];
  for (const url of m3u8Matches) {
    if (!m3u8Urls.includes(url)) m3u8Urls.push(url);
  }
  const quality = normalizeQuality(html);
  return { quality, m3u8Urls };
}
