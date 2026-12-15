import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TM_DOMAINS = ['com', 'co.uk', 'us', 'de', 'fr', 'es', 'it', 'nl'];
const GT_GEOS = ['GB', 'US', 'DE', 'FR', 'ES', 'IT', 'CA', 'AU'];
const HISTORY_WINDOW_MS = 36 * 60 * 60 * 1000;
const DEDUP_WINDOW_MS = 10 * 60 * 1000;
const MAX_SNAPSHOTS = 60;

function decodeXmlEntities(str) {
  if (!str || typeof str !== 'string') return '';
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .trim();
}

function parseApproxTraffic(text) {
  if (!text || typeof text !== 'string') return 0;
  const cleaned = text.replace(/,/g, '').trim().toUpperCase();
  const match = cleaned.match(/(\d+(?:\.\d+)?)\s*([KM])?/);
  if (!match) return 0;
  const num = parseFloat(match[1]);
  if (!Number.isFinite(num)) return 0;
  if (match[2] === 'M') return Math.round(num * 1000000);
  if (match[2] === 'K') return Math.round(num * 1000);
  return Math.round(num);
}

function extractTagValue(block, tagName) {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const m = block.match(re);
  return m ? decodeXmlEntities(m[1]) : '';
}

function parseGoogleTrendsRss(xml, geo) {
  if (!xml || typeof xml !== 'string') return [];
  const items = [];
  const itemMatches = xml.match(/<item>[\s\S]*?<\/item>/gi) || [];
  for (const block of itemMatches) {
    const query = extractTagValue(block, 'title');
    const normQuery = normalizeSearchText(query);
    if (!query || !normQuery) continue;
    const trafficText = extractTagValue(block, 'ht:approx_traffic') || '0+';
    const trafficNum = parseApproxTraffic(trafficText);
    const headlines = [];
    const newsBlocks = block.match(/<ht:news_item>[\s\S]*?<\/ht:news_item>/gi) || [];
    for (const nb of newsBlocks) {
      const title = extractTagValue(nb, 'ht:news_item_title');
      if (title && !headlines.includes(title)) {
        headlines.push(title);
        if (headlines.length >= 2) break;
      }
    }
    items.push({ query, normQuery, trafficText, trafficNum, geo, headlines });
    if (items.length >= 20) break;
  }
  return items;
}

async function fetchGoogleTrendsSnapshot() {
  const all = [];
  await Promise.all(
    GT_GEOS.map(async (geo) => {
      try {
        const res = await fetch(`https://trends.google.com/trending/rss?geo=${encodeURIComponent(geo)}`, {
          headers: { 'User-Agent': HEADERS['User-Agent'] },
        });
        if (!res.ok) return;
        const xml = await res.text();
        all.push(...parseGoogleTrendsRss(xml, geo));
      } catch {
        // Ignore single geo RSS failure
      }
    })
  );
  return all;
}

const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Accept: 'application/json',
  Origin: 'https://www.transfermarkt.com',
  Referer: 'https://www.transfermarkt.com/',
};

function normalizeSearchText(str) {
  if (!str || typeof str !== 'string') return '';
  return str
    .replace(/ı/g, 'i')
    .replace(/İ/g, 'i')
    .replace(/[øØ]/g, 'o')
    .replace(/[łŁ]/g, 'l')
    .replace(/[đĐ]/g, 'd')
    .replace(/ß/g, 'ss')
    .replace(/[æÆ]/g, 'ae')
    .replace(/[œŒ]/g, 'oe')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatMarketValue(mvDetails) {
  const c = mvDetails?.current?.compact;
  if (c && c.content) {
    return `${c.prefix || ''}${c.content}${c.suffix || ''}`;
  }
  const num = Number(mvDetails?.current?.value);
  if (Number.isFinite(num) && num > 0) {
    if (num >= 1000000) return `€${(num / 1000000).toFixed(2)}M`;
    if (num >= 1000) return `€${Math.round(num / 1000)}K`;
  }
  return null;
}

async function fetchLiveSnapshot() {
  const ranksByPlayerId = new Map();
  let successDomains = 0;

  await Promise.all(
    TM_DOMAINS.map(async (tld) => {
      try {
        const url = `https://tmapi.transfermarkt.technology/statistic/player/most-viewed?topLevelDomain=${encodeURIComponent(
          tld
        )}`;
        const res = await fetch(url, { headers: HEADERS });
        if (!res.ok) return;
        const json = await res.json();
        const ids = Array.isArray(json?.data?.playerIds) ? json.data.playerIds : [];
        if (ids.length === 0) return;
        successDomains += 1;
        ids.forEach((rawId, idx) => {
          const id = String(rawId || '').trim();
          if (!id) return;
          if (!ranksByPlayerId.has(id)) {
            ranksByPlayerId.set(id, {});
          }
          ranksByPlayerId.get(id)[tld] = idx + 1;
        });
      } catch {
        // Ignore single TLD failure
      }
    })
  );

  const playerIds = Array.from(ranksByPlayerId.keys());
  if (playerIds.length === 0 || successDomains === 0) {
    throw new Error('Transfermarkt most-viewed endpoints returned no players.');
  }

  const playerMetaById = new Map();
  for (let i = 0; i < playerIds.length; i += 50) {
    const chunk = playerIds.slice(i, i + 50);
    const qs = chunk.map((id) => `ids[]=${encodeURIComponent(id)}`).join('&');
    const url = `https://tmapi.transfermarkt.technology/players?${qs}`;
    const res = await fetch(url, { headers: HEADERS });
    if (!res.ok) continue;
    const json = await res.json();
    for (const p of json?.data || []) {
      if (p?.id != null) {
        playerMetaById.set(String(p.id), p);
      }
    }
  }

  const players = [];
  for (const id of playerIds) {
    const meta = playerMetaById.get(id);
    const name = typeof meta?.name === 'string' ? meta.name.trim() : '';
    const normName = normalizeSearchText(name);
    if (!name || !normName) continue;
    players.push({
      tmId: id,
      name,
      normName,
      marketValue: formatMarketValue(meta.marketValueDetails),
      relativeUrl: typeof meta.relativeUrl === 'string' ? meta.relativeUrl : null,
      ranks: ranksByPlayerId.get(id),
    });
  }

  if (players.length === 0) {
    throw new Error('Failed to resolve player names from Transfermarkt /players.');
  }

  return {
    snapshot: {
      ts: Date.now(),
      source: 'cloud',
      players,
    },
    successDomains,
  };
}

function mergeHistory(existingSnapshots, newSnapshot, nowMs = Date.now()) {
  const minTs = nowMs - HISTORY_WINDOW_MS;
  const all = [...(existingSnapshots || []), newSnapshot].filter(
    (s) =>
      s &&
      Number.isFinite(Number(s.ts)) &&
      s.ts >= minTs &&
      s.ts <= nowMs + DEDUP_WINDOW_MS &&
      Array.isArray(s.players) &&
      s.players.length > 0
  );

  all.sort((a, b) => a.ts - b.ts);
  const deduped = [];
  for (const snap of all) {
    const last = deduped[deduped.length - 1];
    if (last && snap.ts - last.ts <= DEDUP_WINDOW_MS) {
      if (snap.players.length >= last.players.length) {
        deduped[deduped.length - 1] = snap;
      }
    } else {
      deduped.push(snap);
    }
  }

  deduped.sort((a, b) => b.ts - a.ts);
  const snapshots = deduped.slice(0, MAX_SNAPSHOTS);
  return {
    version: 1,
    updatedAt: snapshots[0]?.ts || null,
    snapshots,
  };
}

function stripTags(str) {
  return decodeXmlEntities(String(str || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
}

const REDDIT_NOISE_TITLE_RE =
  /\b(daily discussion|free talk|match thread|post[- ]match thread|pre[- ]match thread|line-?up|starting xi|monday moaning|tactics tuesday)\b/i;
const REDDIT_CLIP_TITLE_RE =
  /great goal|great assist|great skill|great save|solo goal|nutmeg|bicycle|volley|free kick|rabona|overhead|backheel|curler|screamer|\bvs\b|\bhighlights\b|\[\d+\]\s*-\s*\d+|\d+\s*-\s*\[\d+\]/i;

async function fetchRedditSoccerSnapshot() {
  try {
    const res = await fetch('https://www.reddit.com/r/soccer/top.json?t=day&limit=50&raw_json=1', {
      headers: { 'User-Agent': HEADERS['User-Agent'], Accept: 'application/json' },
    });
    if (res.ok) {
      const json = await res.json();
      const children = json?.data?.children;
      if (Array.isArray(children) && children.length > 0) {
        const posts = [];
        for (const child of children) {
          const d = child?.data;
          if (!d || d.stickied) continue;
          const title = typeof d.title === 'string' ? decodeXmlEntities(d.title) : '';
          const normTitle = normalizeSearchText(title);
          if (!title || !normTitle || REDDIT_NOISE_TITLE_RE.test(title)) continue;
          const permalink = typeof d.permalink === 'string' ? d.permalink : '';
          const rawUrl = permalink
            ? `https://www.reddit.com${permalink.startsWith('/') ? permalink : `/${permalink}`}`
            : typeof d.url === 'string'
              ? d.url
              : '';
          const flair = String(d.link_flair_text || '');
          posts.push({
            id: String(d.id || normTitle).slice(0, 40),
            title: title.slice(0, 180),
            normTitle,
            score: Math.max(0, Math.round(Number(d.score) || 0)),
            comments: Math.max(0, Math.round(Number(d.num_comments) || 0)),
            createdUtc: Number(d.created_utc) || 0,
            url: /^https:\/\//i.test(rawUrl) ? rawUrl : '',
            isClip: REDDIT_CLIP_TITLE_RE.test(title) || /media|highlight|mirror|goal|clip/i.test(flair),
          });
          if (posts.length >= 45) break;
        }
        if (posts.length > 0) return posts;
      }
    }
  } catch {
    // Fallback to RSS below
  }

  try {
    const rssRes = await fetch('https://www.reddit.com/r/soccer/hot.rss?limit=40', {
      headers: { 'User-Agent': HEADERS['User-Agent'] },
    });
    if (!rssRes.ok) return [];
    const xml = await rssRes.text();
    const entries = xml.match(/<entry>[\s\S]*?<\/entry>/gi) || [];
    const posts = [];
    for (const block of entries) {
      const title = stripTags(extractTagValue(block, 'title'));
      const normTitle = normalizeSearchText(title);
      if (!title || !normTitle || REDDIT_NOISE_TITLE_RE.test(title)) continue;
      const linkMatch = block.match(/<link[^>]*href="([^"]+)"/i);
      const rawUrl = linkMatch ? decodeXmlEntities(linkMatch[1]) : '';
      const updatedStr = extractTagValue(block, 'updated') || extractTagValue(block, 'published');
      const parsedMs = updatedStr ? Date.parse(updatedStr) : NaN;
      posts.push({
        id: String(extractTagValue(block, 'id') || rawUrl || normTitle).slice(0, 60),
        title: title.slice(0, 180),
        normTitle,
        score: 0,
        comments: 0,
        createdUtc: Number.isFinite(parsedMs) ? Math.round(parsedMs / 1000) : 0,
        url: /^https:\/\//i.test(rawUrl) ? rawUrl : '',
        isClip: REDDIT_CLIP_TITLE_RE.test(title),
      });
      if (posts.length >= 45) break;
    }
    return posts;
  } catch {
    return [];
  }
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const historyPath = path.resolve(scriptDir, '..', 'tm-history.json');

  let existing = { version: 1, updatedAt: null, snapshots: [] };
  try {
    const raw = await fs.readFile(historyPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.snapshots)) {
      existing = parsed;
    }
  } catch {
    // Missing or fresh file
  }

  const [{ snapshot, successDomains }, googleTrends, redditPosts] = await Promise.all([
    fetchLiveSnapshot(),
    fetchGoogleTrendsSnapshot().catch(() => []),
    fetchRedditSoccerSnapshot().catch(() => []),
  ]);
  if (googleTrends.length > 0) {
    snapshot.googleTrends = googleTrends;
  }
  if (redditPosts.length > 0) {
    snapshot.redditPosts = redditPosts;
  }
  const nextHistory = mergeHistory(existing.snapshots, snapshot, snapshot.ts);

  console.log(
    JSON.stringify({
      dryRun,
      successDomains,
      capturedPlayers: snapshot.players.length,
      capturedGoogleTrends: googleTrends.length,
      capturedRedditPosts: redditPosts.length,
      totalSnapshots: nextHistory.snapshots.length,
      sampleTop5: snapshot.players.slice(0, 5).map((p) => `${p.name} (${p.marketValue || 'n/a'})`),
    })
  );

  if (!dryRun) {
    await fs.writeFile(historyPath, `${JSON.stringify(nextHistory, null, 2)}\n`, 'utf8');
  }
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
