import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeLanguage,
  normalizeMediaMetadata,
  normalizeProvider,
  normalizeQuality,
  sortLecteursDeterministic,
  validateExternalUrl,
} from './normalizer.ts';
import {
  extractPlayersFromHtml,
  filterSitemapEntries,
  parseHlsResolution,
  parseSitemapXml,
  probeEmbedAvailability,
} from './extractor.ts';
import { clampAutopilotSettings, detectSystemRamMb, resolvePowerProfile } from './power.ts';

test('normalizeMediaMetadata detects film, serie, anime and cle_tri', () => {
  const film = normalizeMediaMetadata(
    'https://site.example/films/dune-deuxieme-partie-2024',
    'Dune: Deuxième Partie (2024)',
    'tmdb_id=693134'
  );
  assert.equal(film.media_type, 'film');
  assert.equal(film.annee, 2024);
  assert.equal(film.tmdb_id, '693134');
  assert.equal(film.cle_tri, 'dune-deuxieme-partie#0000');

  const serie = normalizeMediaMetadata(
    'https://site.example/series/severance/saison-1-episode-3',
    'Severance S01E03',
    ''
  );
  assert.equal(serie.media_type, 'serie');
  assert.equal(serie.saison, 1);
  assert.equal(serie.episode, 3);
  assert.equal(serie.code_episode, 'S01E03');
  assert.equal(serie.cle_tri, 'severance#S01E03');

  const anime = normalizeMediaMetadata(
    'https://site.example/animes/frieren/episode-12',
    'Frieren Episode 12 VOSTFR',
    ''
  );
  assert.equal(anime.media_type, 'anime');
  assert.equal(anime.saison, 1);
  assert.equal(anime.episode, 12);
  assert.equal(anime.code_episode, 'S01E12');
});

test('normalizeProvider, language, quality, and deterministic sort', () => {
  assert.equal(normalizeProvider('https://vidmoly.to/embed-123.html'), 'Vidmoly');
  assert.equal(normalizeProvider('https://video.sibnet.ru/shell.php?videoid=1'), 'Sibnet');
  assert.equal(normalizeLanguage('Lecteur 1 VOSTFR HD'), 'VOSTFR');
  assert.equal(normalizeLanguage('Version VF 1080p'), 'VF');
  assert.equal(normalizeQuality('Stream 4K UHD'), '4K');
  assert.equal(normalizeQuality('Full HD 1080p'), '1080p');

  const sorted = sortLecteursDeterministic([
    { qualite: '720p', langue: 'VOSTFR', nom_serveur: 'Lecteur 2' },
    { qualite: '4K', langue: 'VF', nom_serveur: 'Lecteur 3' },
    { qualite: '1080p', langue: 'VF', nom_serveur: 'Lecteur 1' },
  ]);
  assert.equal(sorted[0].qualite, '4K');
  assert.equal(sorted[1].qualite, '1080p');
  assert.equal(sorted[2].qualite, '720p');
});

test('validateExternalUrl blocks SSRF private and local hosts', () => {
  assert.doesNotThrow(() => validateExternalUrl('https://catalogue.example.org/film/1'));
  assert.throws(() => validateExternalUrl('http://127.0.0.1:3000/secret'));
  assert.throws(() => validateExternalUrl('http://localhost/admin'));
  assert.throws(() => validateExternalUrl('http://169.254.169.254/latest/meta-data'));
  assert.throws(() => validateExternalUrl('http://192.168.1.10/'));
  assert.throws(() => validateExternalUrl('javascript:alert(1)'));
});

test('parseSitemapXml and filterSitemapEntries exclude editorial and parent showcase URLs', () => {
  const indexXml = `<?xml version="1.0" encoding="UTF-8"?>
  <sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    <sitemap><loc>https://site.example/post-sitemap.xml</loc></sitemap>
  </sitemapindex>`;
  const idx = parseSitemapXml(indexXml, 'https://site.example/sitemap_index.xml');
  assert.deepEqual(idx.subSitemaps, ['https://site.example/post-sitemap.xml']);

  const urlsetXml = `<?xml version="1.0" encoding="UTF-8"?>
  <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    <url><loc>https://site.example/category/action</loc></url>
    <url><loc>https://site.example/series/severance</loc></url>
    <url><loc>https://site.example/series/severance/saison-1-episode-1</loc><lastmod>2026-11-01</lastmod></url>
    <url><loc>https://site.example/films/inception</loc><lastmod>2026-11-02</lastmod></url>
  </urlset>`;
  const parsed = parseSitemapXml(urlsetXml, 'https://site.example/post-sitemap.xml');
  const filtered = filterSitemapEntries(parsed.entries);
  const urls = filtered.map((e) => e.url);
  assert.equal(urls.includes('https://site.example/category/action'), false);
  assert.equal(urls.includes('https://site.example/series/severance'), false);
  assert.equal(urls.includes('https://site.example/series/severance/saison-1-episode-1'), true);
  assert.equal(urls.includes('https://site.example/films/inception'), true);
});

test('extractPlayersFromHtml extracts iframes, lazy attrs, noscript, buttons, and JS sources', () => {
  const html = `<!doctype html>
  <html><head><title>Sample Anime Episode 4</title></head>
  <body>
    <iframe data-lazy-src="https://vidmoly.example.net/embed-1.html" data-lang="VOSTFR" data-quality="1080p"></iframe>
    <noscript><iframe src="https://uqload.example.net/embed-2.html"></iframe></noscript>
    <button data-iframe="https://filemoon.example.net/e/3" data-lang="VF" data-quality="720p">Filemoon</button>
    <script>
      var thisChapterSources = [
        { server: "Voe", lang: "MULTI", quality: "4K", url: "https://voe.example.net/e/4" }
      ];
      var resolver = "/wp-json/mediaplayer/v1/resolve?id=99";
    </script>
  </body></html>`;

  const extracted = extractPlayersFromHtml(html, 'https://site.example/animes/demo/episode-4');
  assert.equal(extracted.lecteurs.length, 4);
  assert.equal(extracted.lecteurs[0].qualite, '4K');
  assert.equal(extracted.resolveEndpoints.length, 1);
  assert.equal(
    extracted.resolveEndpoints[0],
    'https://site.example/wp-json/mediaplayer/v1/resolve?id=99'
  );
});

test('probeEmbedAvailability and parseHlsResolution never mark links dead and parse m3u8', () => {
  assert.equal(probeEmbedAvailability(404, 'Not Found'), 'warning');
  assert.equal(probeEmbedAvailability(410, 'Gone'), 'warning');
  assert.equal(probeEmbedAvailability(200, 'Sorry, this video was deleted by owner.'), 'warning');
  assert.equal(probeEmbedAvailability(403, 'Cloudflare'), 'deferred');
  assert.equal(probeEmbedAvailability(429, 'Rate limited'), 'deferred');
  assert.equal(probeEmbedAvailability(503, 'Service unavailable'), 'deferred');
  assert.equal(probeEmbedAvailability(200, '<video src="ok.mp4"></video>'), 'ok');

  const m3u8 = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720
720p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080
1080p.m3u8`;
  assert.equal(parseHlsResolution(m3u8), '1080p');
});

test('resolvePowerProfile and clampAutopilotSettings scale from Render Free to Pro and enforce seconds', () => {
  const freeAuto = resolvePowerProfile('auto', { isRenderEnv: true, systemRamMb: 512, envRenderPlan: '' });
  assert.equal(freeAuto.effectivePlan, 'free');
  assert.equal(freeAuto.maxConcurrency, 4);
  assert.equal(freeAuto.memoryCircuitBreakerMb, 380);

  const proAuto = resolvePowerProfile('auto', { isRenderEnv: true, systemRamMb: 4096, envRenderPlan: '' });
  assert.equal(proAuto.effectivePlan, 'pro');
  assert.equal(proAuto.maxConcurrency, 50);
  assert.equal(proAuto.memoryCircuitBreakerMb, 3200);

  const standard = clampAutopilotSettings({
    power_plan: 'standard',
    interval_seconds: 0.01,
    concurrency: 15,
    delay_ms: 50,
  });
  assert.equal(standard.interval_seconds, 0.1);
  assert.equal(standard.concurrency, 15);
  assert.equal(standard.delay_ms, 50);

  const halfSec = clampAutopilotSettings({
    power_plan: 'free',
    interval_seconds: 0.5,
    concurrency: 20,
    delay_ms: 0,
  });
  assert.equal(halfSec.concurrency, 4);
  assert.equal(halfSec.interval_seconds, 0.5);
});

test('detectSystemRamMb respects Linux container cgroup limits (512 MB Render Free)', () => {
  const ramCgroupV2 = detectSystemRamMb({
    hostTotalBytes: 32 * 1024 * 1024 * 1024, // 32 GB physical host
    readFileSync: (p) => {
      if (p === '/sys/fs/cgroup/memory.max') return String(512 * 1024 * 1024);
      throw new Error('ENOENT');
    },
  });
  assert.equal(ramCgroupV2, 512);

  const autoOnRenderFree = resolvePowerProfile('auto', {
    isRenderEnv: true,
    systemRamMb: ramCgroupV2,
    envRenderPlan: '',
  });
  assert.equal(autoOnRenderFree.effectivePlan, 'free');
  assert.equal(autoOnRenderFree.sqliteCacheKb, 2000);
  assert.equal(autoOnRenderFree.memoryCircuitBreakerMb, 380);

  const ramUnlimited = detectSystemRamMb({
    hostTotalBytes: 4 * 1024 * 1024 * 1024,
    readFileSync: () => 'max\n',
  });
  assert.equal(ramUnlimited, 4096);
});

test('parseSitemapXml decodes XML entities/CDATA and filterSitemapEntries scales O(N) on 25,000 URLs', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    <url><loc><![CDATA[https://site.example/animes/one-piece]]></loc></url>
    <url><loc>https://site.example/animes/one-piece/episode-1?a=1&amp;b=2</loc><lastmod>2026-12-01</lastmod></url>
  </urlset>`;
  const parsed = parseSitemapXml(xml, 'https://site.example/sitemap.xml');
  assert.equal(parsed.entries.length, 2);
  assert.equal(parsed.entries[1].url, 'https://site.example/animes/one-piece/episode-1?a=1&b=2');

  const bigBatch: Array<{ url: string; lastmod: string | null }> = [];
  for (let i = 0; i < 5000; i++) {
    bigBatch.push({ url: `https://site.example/animes/serie-${i}`, lastmod: null });
    for (let ep = 1; ep <= 4; ep++) {
      bigBatch.push({ url: `https://site.example/animes/serie-${i}/episode-${ep}`, lastmod: '2026-12-01' });
    }
  }
  const t0 = Date.now();
  const filtered = filterSitemapEntries(bigBatch);
  const elapsedMs = Date.now() - t0;

  assert.equal(filtered.length, 20000);
  assert.ok(elapsedMs < 1500, `Expected O(N) filter under 1500ms, got ${elapsedMs}ms`);
});
