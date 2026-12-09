import * as cheerio from 'cheerio';
import type { ExtractedMediaResult, ExtractedPlayerCandidate, HostSelectOption, QualiteType } from './types.ts';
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
  'youtube.com',
  'youtube-nocookie.com',
  'youtu.be',
  'player.vimeo.com',
  'vimeo.com/video',
  'dailymotion.com/embed/video',
];

const EDITORIAL_URL_PATTERNS = [
  /\/(?:category|categories|categorie|tag|tags|genre|genres|actor|acteurs|author|page|wp-content|wp-includes|feed|comments|contact|dmca|about|a-propos|mentions-legales|politique)(?:\/|\?|$)/i,
  /\/(?:login|register|account|profil|recherche|search)(?:\/|\?|$)/i,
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

const NON_MEDIA_SITEMAP_RE =
  /\/(?:category|categories|tag|post_tag|tags|genre|genres|author|users|page|wp-sitemap-users|wp-sitemap-taxonomies|wp-manga-genre|wp-manga-release|wp-manga-author|wp-manga-artist)[^/]*\.xml/i;
const CHAPTER_EPISODE_SITEMAP_RE = /(?:chapters?|episodes?)-sitemap\d*\.xml/i;
const SERIES_OVERVIEW_SITEMAP_RE = /\/(?:wp-)?(?:manga|series?|animes?)-sitemap\d*\.xml/i;

/**
 * Drops taxonomy/editorial sitemaps and skips series-overview sitemaps (which only hold trailers)
 * whenever chapter/episode sitemaps are present, sorting episode/film sitemaps first.
 */
export function prioritizeAndFilterSubSitemaps(subSitemaps: string[]): string[] {
  const unique = Array.from(new Set(subSitemaps));
  const nonTaxonomy = unique.filter((u) => !NON_MEDIA_SITEMAP_RE.test(u));
  const hasEpisodeSitemaps = nonTaxonomy.some((u) => CHAPTER_EPISODE_SITEMAP_RE.test(u));

  const filtered = hasEpisodeSitemaps
    ? nonTaxonomy.filter((u) => !SERIES_OVERVIEW_SITEMAP_RE.test(u))
    : nonTaxonomy;

  return filtered.sort((a, b) => {
    const score = (u: string) => {
      if (CHAPTER_EPISODE_SITEMAP_RE.test(u)) return 0;
      if (/(?:film|movie|post|video)-sitemap/i.test(u)) return 1;
      return 2;
    };
    return score(a) - score(b);
  });
}

const TRAILER_CONTEXT_RE = /\b(trailer|bande[-_\s]?annonce|teaser|promo|preview)\b/i;
const NON_PLAYER_URL_RE =
  /\.(?:js|css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|otf|json|xml|txt|pdf)(?:[?#]|$)|\/(?:wp-content|wp-includes|wp-admin|wp-json|feed|comments)\b/i;
const EMBED_LIKE_URL_RE =
  /\/(?:embed[^/]*|e|v|f|d|player|video|stream|watch)\/|embed-[a-z0-9_-]+|shell\.php\?videoid=/i;

function decodeBase64Safe(raw: string): string | null {
  const cleaned = raw.trim();
  if (cleaned.length < 12 || cleaned.length > 4000 || /[^A-Za-z0-9+/=_ -]/.test(cleaned)) {
    return null;
  }
  try {
    const decoded = Buffer.from(cleaned, 'base64').toString('utf8');
    if (/^https?:\/\/[^\s"'<>]+$/i.test(decoded.trim()) || /<iframe\b/i.test(decoded)) {
      return decoded;
    }
    return null;
  } catch {
    return null;
  }
}

function unescapeJsStringLiterals(code: string): string {
  return code
    .replace(/\\\//g, '/')
    .replace(/\\u002f/gi, '/')
    .replace(/\\u003c|\\x3c/gi, '<')
    .replace(/\\u003e|\\x3e/gi, '>')
    .replace(/\\u0026/gi, '&')
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'");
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
  const hostOptions: HostSelectOption[] = [];

  let pageHost = '';
  let pagePathname = '';
  try {
    const parsedPage = new URL(pageUrl);
    pageHost = parsedPage.hostname.toLowerCase();
    pagePathname = parsedPage.pathname.replace(/[-_]/g, ' ');
  } catch {
    pageHost = '';
    pagePathname = '';
  }

  const pushCandidate = (
    rawUrl: string | undefined,
    serverHint?: string,
    langHint?: string,
    qualHint?: string
  ) => {
    if (!rawUrl) return;
    const decodedB64 = decodeBase64Safe(rawUrl);
    if (decodedB64) {
      if (/<iframe\b/i.test(decodedB64)) {
        const $b = cheerio.load(decodedB64);
        $b('iframe').each((_, f) => {
          pushCandidate($b(f).attr('src') || $b(f).attr('data-src'), serverHint, langHint, qualHint);
        });
        return;
      }
      rawUrl = decodedB64.trim();
    }

    const resolved = resolveSafeUrl(rawUrl, pageUrl);
    if (!resolved) return;
    if (NON_PLAYER_URL_RE.test(resolved)) return;

    // Skip links pointing back to regular navigation pages on the same source host unless explicitly an embed/player route
    try {
      const targetHost = new URL(resolved).hostname.toLowerCase();
      if (targetHost === pageHost && !/embed|player|resolve|ajax/i.test(resolved)) {
        return;
      }
    } catch {
      return;
    }

    // If it looks like a resolve API endpoint (e.g., wp-json/.../resolve), queue it
    if (/\/wp-json\/.*resolve|\/api\/.*player|ajax.*player/i.test(resolved)) {
      if (!resolveEndpoints.includes(resolved)) {
        resolveEndpoints.push(resolved);
      }
      return;
    }

    const fournisseur = normalizeProvider(resolved, serverHint);
    const langue = normalizeLanguage(`${langHint || ''} ${serverHint || ''} ${rawTitle} ${pagePathname}`);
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

  // 1. Direct iframe elements (skipping trailer / promo containers)
  $('iframe').each((_, el) => {
    const $el = $(el);
    const src =
      $el.attr('src') ||
      $el.attr('data-src') ||
      $el.attr('data-lazy-src') ||
      $el.attr('data-litespeed-src');
    const trailerAttr = `${$el.attr('id') || ''} ${$el.attr('class') || ''} ${$el.attr('title') || ''} ${
      $el.closest('[id*="trailer" i], [class*="trailer" i], [class*="bande-annonce" i]').attr('class') || ''
    }`;
    if (TRAILER_CONTEXT_RE.test(trailerAttr) && !$el.closest('.reading-content, .player-wrap, .video-container').length) {
      return;
    }
    const parentText = $el.closest('[data-lang], [data-server], .player-wrap, .video-container').text();
    const langAttr = $el.attr('data-lang') || $el.closest('[data-lang]').attr('data-lang');
    const qualAttr = $el.attr('data-quality') || $el.closest('[data-quality]').attr('data-quality');
    const serverAttr = $el.attr('title') || $el.attr('data-server') || $el.attr('name');
    pushCandidate(src, serverAttr, langAttr || parentText.slice(0, 120), qualAttr);
  });

  // 2. <noscript> & <template> iframe fallbacks
  $('noscript, template').each((_, el) => {
    const inner = $(el).html() || '';
    if (inner.includes('<iframe') || inner.includes('data-src')) {
      const $inner = cheerio.load(inner);
      $inner('iframe').each((__, iframeEl) => {
        const src = $inner(iframeEl).attr('src') || $inner(iframeEl).attr('data-src');
        pushCandidate(src, $inner(iframeEl).attr('title'));
      });
    }
  });

  // 3. Player selector buttons / tabs / data attributes (including JSON data-hosts / data-sources)
  $(
    '[data-src]:not(iframe):not(img):not(script), [data-url], [data-embed], [data-iframe], [data-link], [data-player-url], [data-hosts], [data-sources], .player-option, .server-item'
  ).each((_, el) => {
    const $el = $(el);
    const rawJsonAttr = $el.attr('data-hosts') || $el.attr('data-sources');
    if (rawJsonAttr) {
      for (const item of tryParseJsonArrayOrObject(rawJsonAttr)) {
        if (typeof item === 'string') pushCandidate(item);
        else if (item && typeof item === 'object') {
          const obj = item as Record<string, unknown>;
          pushCandidate(
            (obj.url || obj.src || obj.iframe || obj.embed || obj.link) as string | undefined,
            (obj.server || obj.host || obj.name || obj.label) as string | undefined,
            (obj.lang || obj.langue) as string | undefined,
            (obj.quality || obj.qualite) as string | undefined
          );
        }
      }
    }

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

  // 4. Multi-host <select> / <option> selectors (e.g., Madara select.selectpicker.host-select)
  $('select').each((_, selEl) => {
    const $sel = $(selEl);
    const cls = ($sel.attr('class') || '').toLowerCase();
    const nameAttr = ($sel.attr('name') || '').toLowerCase();
    const isChapterSelect = cls.includes('chapter') || cls.includes('episode') || nameAttr.includes('chapter');
    if (isChapterSelect) return;

    const $opts = $sel.find('option');
    if ($opts.length === 0) return;

    const optionTexts = $opts
      .map((__, o) => $(o).text().trim())
      .get()
      .join(' ');
    const isHostSelector =
      /host|server|player|lecteur|mirror|source/i.test(`${cls} ${nameAttr} ${optionTexts}`);
    if (!isHostSelector) return;

    const paramName = ($sel.attr('name') || 'host').trim() || 'host';
    const seenOptionVals = new Set<string>();

    $opts.each((__, optEl) => {
      const $opt = $(optEl);
      const label = $opt.text().replace(/\s+/g, ' ').trim();
      const val = ($opt.attr('value') || label).trim();
      const attribs = optEl.attribs || {};

      // Inspect every attribute on <option> for direct embed URLs, base64, embedded iframes, or same-host switcher URLs
      for (const [attrKey, attrVal] of Object.entries(attribs)) {
        if (!attrVal) continue;
        if (/^https?:\/\//i.test(attrVal) || attrVal.startsWith('//') || /^aHR0c|^PGlmcmFtZQ/i.test(attrVal)) {
          const resolvedOpt = resolveSafeUrl(attrVal, pageUrl);
          let isSameHostPage = false;
          if (resolvedOpt && pageHost) {
            try {
              const oh = new URL(resolvedOpt).hostname.toLowerCase();
              if (oh === pageHost && !/embed|player|resolve|ajax/i.test(resolvedOpt)) {
                isSameHostPage = true;
              }
            } catch {
              isSameHostPage = false;
            }
          }
          if (isSameHostPage && resolvedOpt && !seenOptionVals.has(resolvedOpt)) {
            seenOptionVals.add(resolvedOpt);
            hostOptions.push({ paramName: '__url__', value: resolvedOpt, label: label || attrKey });
          } else {
            pushCandidate(attrVal, label || attrKey, label, label);
          }
        } else if (attrVal.includes('<iframe')) {
          const $frag = cheerio.load(attrVal);
          $frag('iframe').each((___, f) => pushCandidate($frag(f).attr('src'), label));
        }
      }

      if (val && !seenOptionVals.has(val) && !/^https?:\/\//i.test(val) && !$opt.is('[selected]')) {
        seenOptionVals.add(val);
        hostOptions.push({ paramName, value: val, label: label || val });
      }
    });
  });

  // 5. Deep <script> extraction: JSON objects, unescaped slashes, base64 atob(), inline iframes & embed URLs
  $('script').each((_, el) => {
    const rawCode = $(el).html() || '';
    if (!rawCode) return;

    const code = unescapeJsStringLiterals(rawCode);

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

    // 5a. Decode atob("...") base64 payloads inside scripts
    const atobRe = /atob\s*\(\s*["']([A-Za-z0-9+/=]{12,})["']\s*\)/g;
    let bMatch: RegExpExecArray | null;
    while ((bMatch = atobRe.exec(code)) !== null) {
      pushCandidate(bMatch[1]);
    }

    // 5b. Inline <iframe ... src="..."> HTML strings inside scripts
    const inlineIframeRe = /<iframe[^>]+src=["']([^"']+)["'][^>]*>/gi;
    let ifMatch: RegExpExecArray | null;
    while ((ifMatch = inlineIframeRe.exec(code)) !== null) {
      const startCtx = Math.max(0, ifMatch.index - 80);
      const nearby = code.slice(startCtx, ifMatch.index + ifMatch[0].length);
      const hintMatch = nearby.match(/(?:LECTEUR|PLAYER|SERVER)\s+[A-Z0-9_-]+/i);
      pushCandidate(ifMatch[1], hintMatch?.[0]);
    }

    // 5c. Named & generic JS object/array assignments holding player objects
    const varRegex =
      /(?:thisChapterSources|playerSources|videoSources|lecteurs|embeds|sources|hosts|servers|players|chapterHosts)\s*=\s*(\[[\s\S]*?\]|\{[\s\S]*?\})\s*(?:;|\n|$)/gi;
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
          const srv = (obj.server as string) || (obj.host as string) || (obj.name as string) || (obj.label as string);
          const lng = (obj.lang as string) || (obj.language as string) || (obj.langue as string);
          const ql = (obj.quality as string) || (obj.qualite as string);
          pushCandidate(urlVal, srv, lng, ql);
        }
      }
    }

    // 5d. Key-value host pairs ("LECTEUR MOON": "https://...") or external embed URLs inside player scripts
    const hostPairRe = /["']((?:LECTEUR|PLAYER|SERVER|HOST)[^"']{0,32})["']\s*[:=]\s*["'](https?:\/\/[^"']+)["']/gi;
    let hpMatch: RegExpExecArray | null;
    while ((hpMatch = hostPairRe.exec(code)) !== null) {
      pushCandidate(hpMatch[2], hpMatch[1]);
    }

    if (/host-select|LECTEUR|embed|iframe|player|switchHost|changeHost|chapter/i.test(code)) {
      const urlMatches = code.match(/https?:\/\/[^\s"'<>\\`]+/g) || [];
      for (const u of urlMatches) {
        if (EMBED_LIKE_URL_RE.test(u)) {
          pushCandidate(u);
        }
      }
    }
  });

  return {
    ...media,
    url_source: pageUrl,
    lecteurs: deduplicatePlayers(candidates),
    resolveEndpoints,
    hostOptions,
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
