// server/liveScores.ts
import express, { NextFunction, Request, Response } from "express";
import cors from "cors";
import fetch, { Response as FetchResponse } from "node-fetch";
import AbortController from "abort-controller";
import compression from "compression";
import crypto from "crypto";
import webpush from "web-push";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
// Pure, so scripts/check_fcs_names.mjs can verify the Kalshi join against the
// real FBS + FCS school lists without booting this server.
import { cfbNameKey, pairKeyOf } from "./cfbNames.js";
import { cbbNameKey, cbbPairKeyOf } from "./cbbNames.js";
import { registerSimbook } from "./simbook.js";
import { registerEtsy } from "./etsy.js";
// ACCOUNTS (docs/ACCOUNTS_DESIGN.md): the SERVICE-ROLE client. It exists to do
// three things and nothing else — verify JWTs, write app_orders rows, and read
// allowlists. It is never exposed to a client and its key is never logged.
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

type Sport = "cfb" | "cbb" | "mlb";

interface ScoreboardPayload {
  // We don't care about the exact ESPN shape here; treat as any.
  [key: string]: any;
}

interface CacheEntry {
  sport: Sport;
  date: string;
  payload: ScoreboardPayload;
  fetchedAt: number;
  liveCount: number;
}

interface LiveClient {
  id: string;
  res: Response;
  sport: Sport;
  date: string;
}

const app = express();
/** Process start, reported by /api/health so a stalled deploy is obvious. */
const STARTED_AT = new Date().toISOString();
app.use(cors());
app.use(compression());
// JSON body parser for transcription ingest (small payloads; cap at 128 KB)
app.use(express.json({ limit: "128kb" }));

// LOCAL PREVIEW = READ-ONLY (2026-10-16). `scripts/preview_refresh.mjs` starts
// this server with MVPEAV_PREVIEW=1 and an env holding no Kalshi, portal,
// Supabase or push secret at all. Absent credentials already make every
// portfolio route answer 503 (portalGate: no accounts, no linked user); this
// is the second, independent wall: every request that is not a read is refused
// before any route sees it. Production never sets the variable, so this is
// inert there.
if (process.env.MVPEAV_PREVIEW === "1") {
  console.log("[preview] MVPEAV_PREVIEW=1: read-only, every non-GET request is refused");
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();
    res.status(403).json({ error: "preview_read_only" });
  });
}

const PORT = process.env.PORT || 8080;

// ----------------------------------------------------------------------------
// Process-level safety net
//
// Every 502 this box has served traces back to the process dying, not to a
// route returning an error: one rejected upstream fetch inside an async route
// (or worse, inside the /api/live setInterval, which nothing could ever catch)
// becomes an unhandledRejection, and Node >= 15 turns that into an exit. The
// host restarts us, but every in-flight request in that window is a 502 from
// the edge proxy. Log and keep serving instead — a degraded endpoint beats a
// dead server, and /healthz below makes the degradation visible.
// ----------------------------------------------------------------------------

process.on("unhandledRejection", (reason: any) => {
  console.error(
    "[unhandledRejection]",
    reason?.stack || reason?.message || reason
  );
});

process.on("uncaughtException", (err: any) => {
  console.error("[uncaughtException]", err?.stack || err?.message || err);
});

/** Wrap an async route so a rejection becomes next(err), not a process exit. */
function asyncRoute(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>
) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

// Liveness/readiness probe. Cheap, never touches an upstream, and reports the
// counters that historically preceded an OOM kill.
app.get("/healthz", (_req: Request, res: Response) => {
  const mem = process.memoryUsage();
  res.set("Cache-Control", "no-store");
  res.json({
    ok: true,
    uptime_s: Math.round(process.uptime()),
    rss_mb: Math.round(mem.rss / 1048576),
    heap_mb: Math.round(mem.heapUsed / 1048576),
    scoreboard_cache: SCOREBOARD_CACHE.size,
    scoreboard_inflight: SCOREBOARD_INFLIGHT.size,
    sse_clients: sseClients,
    tx_entries: txEntries.length,
    now: new Date().toISOString(),
  });
});

// ----------------------------------------------------------------------------
// NASCAR scanner transcription — ingested from user's local PC, served to browsers
// ----------------------------------------------------------------------------
//
// Flow: user's PC runs Whisper on each driver's HLS feed and POSTs transcripts
// here. Browsers (including mobile) poll GET to receive them. Transcripts are
// ephemeral — we keep the most recent N entries per stream_number in memory.
// No database; if the server restarts, scrollback is lost but live keeps flowing.

interface TxEntry {
  id: number;              // monotonic per-server entry id (for "since" queries)
  streamNumber: number;    // matches NASCAR audio_config.stream_number
  text: string;
  timestamp: number;       // ms since epoch, wall clock on the PC worker
  series: number;          // 1=cup, 2=xfinity, 3=trucks
}

const TX_INGEST_TOKEN = process.env.TX_INGEST_TOKEN || "";
const TX_MAX_ENTRIES = 500;        // ring buffer size across all streams
const TX_MAX_AGE_MS = 30 * 60_000; // drop anything older than 30 min

const txEntries: TxEntry[] = [];
let txNextId = 1;

function pruneOldTx() {
  const cutoff = Date.now() - TX_MAX_AGE_MS;
  // Single pass: drop old and trim to cap
  let writeIdx = 0;
  for (let i = 0; i < txEntries.length; i++) {
    if (txEntries[i].timestamp >= cutoff) {
      txEntries[writeIdx++] = txEntries[i];
    }
  }
  txEntries.length = writeIdx;
  if (txEntries.length > TX_MAX_ENTRIES) {
    txEntries.splice(0, txEntries.length - TX_MAX_ENTRIES);
  }
}

// POST /api/tx/ingest   body: { streamNumber, text, timestamp?, series }
// Auth: header "x-tx-token" must match TX_INGEST_TOKEN env var
app.post("/api/tx/ingest", (req, res) => {
  if (!TX_INGEST_TOKEN) {
    return res.status(503).json({ error: "ingest_not_configured" });
  }
  const token = req.header("x-tx-token") || "";
  if (token !== TX_INGEST_TOKEN) {
    return res.status(401).json({ error: "unauthorized" });
  }

  const body = req.body as Partial<TxEntry> | Partial<TxEntry>[] | undefined;
  const items = Array.isArray(body) ? body : body ? [body] : [];
  if (items.length === 0) {
    return res.status(400).json({ error: "empty_body" });
  }

  let accepted = 0;
  for (const raw of items) {
    const streamNumber = Number(raw?.streamNumber);
    const text = typeof raw?.text === "string" ? raw.text.trim() : "";
    const series = Number(raw?.series);
    const timestamp = Number(raw?.timestamp) || Date.now();
    if (!Number.isFinite(streamNumber) || !text || !Number.isFinite(series)) continue;
    if (text.length > 1000) continue; // sanity cap per entry
    txEntries.push({
      id: txNextId++,
      streamNumber,
      text,
      timestamp,
      series,
    });
    accepted++;
  }
  pruneOldTx();
  res.json({ accepted, total: txEntries.length, lastId: txNextId - 1 });
});

// GET /api/tx/stream?since=<id>&series=<1|2|3>&streams=<csv of stream_numbers>
// Returns transcripts with id > since, filtered by series and (optionally) streams.
app.get("/api/tx/stream", (req, res) => {
  const since = Number(req.query.since) || 0;
  const series = Number(req.query.series) || 0;
  const streamsRaw = String(req.query.streams || "").trim();
  const streamFilter = streamsRaw
    ? new Set(streamsRaw.split(",").map((s) => Number(s)).filter(Number.isFinite))
    : null;

  pruneOldTx();

  const out: TxEntry[] = [];
  for (const e of txEntries) {
    if (e.id <= since) continue;
    if (series && e.series !== series) continue;
    if (streamFilter && !streamFilter.has(e.streamNumber)) continue;
    out.push(e);
  }

  // Cap response size
  const MAX_RETURN = 200;
  const trimmed = out.length > MAX_RETURN ? out.slice(-MAX_RETURN) : out;
  const lastId = txEntries.length > 0 ? txEntries[txEntries.length - 1].id : since;

  res.set("Cache-Control", "no-store");
  res.json({ entries: trimmed, lastId });
});

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------


function allEventsFromScoreboard(sb: any): any[] {
  const direct = Array.isArray(sb?.events) ? sb.events : [];
  const leagueLists = Array.isArray(sb?.leagues)
    ? sb.leagues.flatMap((L: any) => (Array.isArray(L?.events) ? L.events : []))
    : [];

  // If leagues[].events has more, prefer that; otherwise fall back to events.
  const raw = leagueLists.length >= direct.length ? leagueLists : direct;

  // Dedupe by event id
  const seen = new Set<string>();
  const out: any[] = [];
  for (const ev of raw) {
    const id = String(ev?.id ?? "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(ev);
  }
  return out;
}

function normalizeScoreboardPayload(sb: any): any {
  if (!sb || typeof sb !== "object") return sb;
  const all = allEventsFromScoreboard(sb);
  // Only replace if we actually expanded the list
  if (Array.isArray(sb.events)) {
    sb.events = all;
  } else if (all.length) {
    sb.events = all;
  }
  return sb;
}


// liveScores.ts
type IndexGame = {
  game_id: string;
  start_utc?: string;
  A_espn?: { espn_id?: string };
  B_espn?: { espn_id?: string };
};

type GameIndex = Record<string, IndexGame[]>; // key: "123-987" (sorted pair), value: possible matches (rarely >1)

// Build a sorted pair key from two ESPN team IDs
const pairKey = (a?: string, b?: string) => {
  if (!a || !b) return '';
  const [x, y] = [String(a), String(b)].sort();
  return `${x}-${y}`;
};

// Build a lookup map from index.json contents
export function buildIndexByEspnPair(indexGames: IndexGame[]): GameIndex {
  const map: GameIndex = {};
  for (const g of indexGames) {
    const A = g.A_espn?.espn_id;
    const B = g.B_espn?.espn_id;
    if (A && B) {
      const k = pairKey(A, B);
      if (!k) continue;
      (map[k] ||= []).push(g);
    }
  }
  return map;
}

// Fallback: single-team key, to handle entries where one side lacks ESPN metadata
const singleKey = (id?: string) => (id ? `t:${id}` : '');

export function buildIndexBySingleTeam(indexGames: IndexGame[]): Record<string, IndexGame[]> {
  const map: Record<string, IndexGame[]> = {};
  for (const g of indexGames) {
    const A = g.A_espn?.espn_id;
    const B = g.B_espn?.espn_id;
    if (A) (map[singleKey(A)] ||= []).push(g);
    if (B) (map[singleKey(B)] ||= []).push(g);
  }
  return map;
}


function toSport(q: any): Sport {
  const s = String(q || "cfb").toLowerCase();
  if (s === "cbb") return "cbb";
  if (s === "mlb") return "mlb";
  return "cfb";
}

// ----------------------------------------------------------------------------
// Query sanitizers.
//
// sport/date/groups/limit all feed the scoreboard cache key. Left raw, any
// caller can mint unlimited distinct keys (each holding a multi-MB ESPN
// payload) and walk us into an OOM kill. Normalizing them bounds the key space
// to something the LRU below can actually hold.
// ----------------------------------------------------------------------------

/** YYYYMMDD, or today in ET if the caller sent anything else. */
function normDate(raw: any): string {
  const d = String(raw ?? "").replace(/-/g, "").trim();
  return /^\d{8}$/.test(d) ? d : currentETDate();
}

/** ESPN group ids are digits and commas; anything else is dropped. */
function normGroups(raw: any): string | undefined {
  const g = String(raw ?? "").trim();
  if (!g) return undefined;
  return /^[0-9]{1,4}(,[0-9]{1,4}){0,8}$/.test(g) ? g : undefined;
}

// ESPN silently answers an over-cap `limit` with its default page of 25 events
// (limit=500 -> 46 FBS games on 2026-10-10; 900, 1000 or 3000 -> 25), and
// page=2 just repeats page 1. At 3000, every Saturday lost its late games.
const ESPN_MAX_LIMIT = 500;

function clampLimit(raw: any, dflt = ESPN_MAX_LIMIT): number {
  const n = Number(raw ?? dflt);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(ESPN_MAX_LIMIT, Math.max(1, Math.trunc(n)));
}

// replace the existing espnUrl with:
function espnUrl(
    sport: Sport,
    dateYYYYMMDD: string,
    opts?: { groups?: string; limit?: number }
  ): string {
    const d = String(dateYYYYMMDD).replace(/-/g, "");
    const groups = opts?.groups;
    const limit  = String(Math.min(opts?.limit ?? ESPN_MAX_LIMIT, ESPN_MAX_LIMIT));

    if (sport === "cbb") {
      const g = groups ?? "50"; // Men's D-I
      return `https://site.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball/scoreboard?dates=${d}&groups=${g}&limit=${limit}`;
    }

    if (sport === "mlb") {
      return `https://site.api.espn.com/apis/site/v2/sports/baseball/mlb/scoreboard?dates=${d}&limit=${limit}`;
    }

    // CFB
    const g = groups ?? "80,81"; // FBS + FCS
    return `https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard?dates=${d}&groups=${g}&limit=${limit}`;
  }


function countLiveGames(payload: ScoreboardPayload): number {
  try {
    const events: any[] = allEventsFromScoreboard(payload);
    return events.filter((e) => e?.status?.type?.state === "in").length;
  } catch {
    return 0;
  }
}

function withParam(u: string, k: string, v: string | number) {
  const url = new URL(u);
  url.searchParams.set(k, String(v));
  return url.toString();
}

// Safely coerce possibly-missing arrays to real arrays
function collectArrays<T = any>(v: any): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}


/** Fetch page 1..N and merge. Stops when:
 *  - page has 0 events, or
 *  - no new event ids appear, or
 *  - maxPages is reached (safety)
 */
async function fetchAllPages(baseUrl: string, maxPages = 8): Promise<any> {
  let merged: any = null;
  const seen = new Set<string>();

  for (let page = 1; page <= maxPages; page++) {
    const url = withParam(baseUrl, "page", page);
    const raw = await fetchJsonWithTimeout(url);
    const norm = normalizeScoreboardPayload(raw);
    const evs = collectArrays<any>(norm.events);

    // First page: take the whole object as the scaffold
    if (!merged) merged = norm;
    // Merge events (dedupe by id)
    const fresh: any[] = [];
    for (const ev of evs) {
      const id = String(ev?.id ?? "");
      if (!id || seen.has(id)) continue;
      seen.add(id);
      fresh.push(ev);
    }
    // If this page yielded nothing new, we’re done
    if (fresh.length === 0) break;

    // Append to merged.events
    merged.events = [...collectArrays<any>(merged.events), ...fresh];

    // Heuristic: ESPN often returns <=25 per page; if we got <25, assume last page
    if (evs.length < 25) break;
  }

  // Ensure final shape is normalized (events deduped, etc.)
  return normalizeScoreboardPayload(merged ?? {});
}



/** Fetch one group's pages, recording ESPN 403 sightings (and recoveries)
 *  into the negative cache below so a persistent Akamai block quiets down
 *  instead of retrying -- and re-logging a stack trace -- on every viewer
 *  poll. Declared here (ahead of its definition further down the file) is
 *  fine: these are hoisted function declarations. */
async function fetchGroupPages(url: string): Promise<any> {
  try {
    const result = await fetchAllPages(url);
    noteEspnReachable();
    return result;
  } catch (err: any) {
    if (err?.status === 403) noteEspn403();
    throw err;
  }
}

/**
 * ESPN's multi-group scoreboard (`groups=80,81`) returns STUB events — `{}`,
 * no id, no competitors — whenever one of the groups has no games that date.
 * Observed 2026-08-27, an FCS-only Thursday: `groups=81` alone answered all
 * 22 games fully populated while `80,81` served 22 empty objects (any limit,
 * range form included). fetchAllPages drops id-less events, so the merged
 * payload came back EMPTY on exactly the nights only one division plays —
 * FCS Thursdays/Fridays. Fetch each group separately and merge instead.
 */
async function fetchScoreboardMerged(
  sport: Sport,
  dateYYYYMMDD: string,
  opts?: { groups?: string; limit?: number }
): Promise<any> {
  const effGroups = sport === "cfb" ? opts?.groups ?? "80,81" : opts?.groups;
  const parts = (effGroups ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (sport !== "cfb" || parts.length <= 1) {
    const url = espnUrl(sport, dateYYYYMMDD, opts);
    console.log("[scoreboard fetch base]", url);
    return fetchGroupPages(url);
  }

  const walks = await Promise.all(
    parts.map(async (g) => {
      const url = espnUrl(sport, dateYYYYMMDD, { ...opts, groups: g });
      console.log("[scoreboard fetch group]", url);
      try {
        return await fetchGroupPages(url);
      } catch (err: any) {
        // 403s are already recorded + logged (once, on transition) by
        // fetchGroupPages -> noteEspn403; a full stack trace here would be
        // exactly the per-group wallpaper this fix removes. Every other
        // failure (timeout, 5xx, parse error) is a real signal and keeps its
        // full trace.
        if (err?.status !== 403) {
          console.warn(`[scoreboard] group ${g} walk failed:`, err);
        }
        return null;
      }
    })
  );

  let scaffold: any = null;
  const events: any[] = [];
  const seen = new Set<string>();
  for (const p of walks) {
    if (!p) continue;
    if (!scaffold) scaffold = p;
    for (const ev of collectArrays<any>(p.events)) {
      const id = String(ev?.id ?? "");
      if (!id || seen.has(id)) continue;
      seen.add(id);
      events.push(ev);
    }
  }
  if (!scaffold) throw new Error("scoreboard: every group walk failed");

  // Kickoff order, so the merged slate is stable across group boundaries.
  events.sort((a, b) => String(a?.date ?? "").localeCompare(String(b?.date ?? "")));
  scaffold.events = events;
  return scaffold;
}

function ttlFor(liveCount: number): number {
  // Shorter TTL when there are live games, longer when there aren't.
  return liveCount > 0 ? 20_000 : 120_000;
}

// ESPN date helper – returns YYYYMMDD in America/New_York
function currentETDate(): string {
  const now = new Date();
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = fmt.formatToParts(now);
  const y = parts.find((p) => p.type === "year")?.value ?? "0000";
  const m = parts.find((p) => p.type === "month")?.value ?? "01";
  const d = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${y}${m}${d}`;
}

/**
 * fetch() with a hard deadline. node-fetch has no default timeout, so without
 * this a hung upstream socket pins a request open until the edge proxy gives
 * up on us — which the browser sees as a 502/504.
 */
async function fetchWithTimeout(
  url: string,
  init: Record<string, any> = {},
  ms = 15_000
): Promise<FetchResponse> {
  const ctrl = new AbortController();
  const id = setTimeout(() => ctrl.abort(), ms);
  try {
    return (await fetch(url, { ...init, signal: ctrl.signal as any })) as FetchResponse;
  } finally {
    clearTimeout(id);
  }
}

async function fetchJsonWithTimeout(url: string, ms = 10_000): Promise<any> {
  const resp = await fetchWithTimeout(
    url,
    {
      headers: {
        "cache-control": "no-cache",
        "user-agent": "Mozilla/5.0",
      },
    },
    ms
  );
  if (!resp.ok) {
    // .status is load-bearing: it lets callers distinguish a known,
    // permanent-until-unblocked 403 (Akamai blocking this egress IP) from a
    // real signal (timeout, 5xx, etc.) without re-parsing the message string.
    const err: any = new Error(`HTTP ${resp.status}`);
    err.status = resp.status;
    throw err;
  }
  return await resp.json();
}

// ----------------------------------------------------------------------------
// ESPN 403 negative cache
//
// ESPN's Akamai edge blocks this host's egress IP outright for the scoreboard
// endpoint (documented in docs/AGENT_BRIEF.md "LIVE data") -- a known,
// persistent-until-the-host-changes condition, not a transient blip. Before
// this, every blocked viewer poll re-walked every group/date and logged a
// full stack trace per attempt (6+ traces per poll cycle), wallpapering the
// Render logs on game days for a failure mode that is already handled
// correctly one layer up (useLiveScoreboard's fetchServer treats any non-ok
// /api/scoreboard response as "fall through to the snapshot tier"). Once a
// 403 is seen, skip upstream entirely for 10 minutes and answer /api/scoreboard
// with the SAME error shape/status a genuine upstream failure already used, so
// the client contract does not change. After the window, the next request
// tries upstream for real -- self-heal if the IP is ever unblocked. Any OTHER
// failure (timeout, 5xx, parse error) is a real signal and is untouched: it
// keeps its full existing logging below.
// ----------------------------------------------------------------------------
const ESPN_403_COOLDOWN_MS = 10 * 60 * 1000;
let espnBlockedUntil: number | null = null;
// Tracks the episode (not just the current cooldown window) so the one-line
// entry/recovery logs fire only on genuine transitions, even if ESPN keeps
// 403'ing across several cooldown windows in a row.
let espnBlockEpisodeActive = false;

/** True while a 403 was seen within the last 10 minutes. */
function espnBlockActive(): boolean {
  if (espnBlockedUntil === null) return false;
  if (Date.now() >= espnBlockedUntil) {
    espnBlockedUntil = null;
    return false;
  }
  return true;
}

/** Record a 403 sighting; logs once per transition into the blocked state. */
function noteEspn403(): void {
  espnBlockedUntil = Date.now() + ESPN_403_COOLDOWN_MS;
  if (!espnBlockEpisodeActive) {
    espnBlockEpisodeActive = true;
    console.warn(
      "[scoreboard] ESPN 403 from this egress (known Akamai block) — fast-failing for 10m; blocked clients use the snapshot tier"
    );
  }
}

/** Record a successful upstream fetch; logs once on self-heal. */
function noteEspnReachable(): void {
  espnBlockedUntil = null;
  if (espnBlockEpisodeActive) {
    espnBlockEpisodeActive = false;
    console.log(
      "[scoreboard] ESPN reachable again from this egress — resuming normal upstream fetches"
    );
  }
}


// ----------------------------------------------------------------------------
// Bounded in-memory cache for scoreboard payloads
//
// Was an unbounded Map keyed on user-supplied query params, holding merged
// multi-MB ESPN payloads forever. Now: insertion-order LRU with a hard cap,
// plus in-flight coalescing so a cold cache under load runs ONE upstream page
// walk instead of one per concurrent request (the stampede that used to get us
// rate-limited by ESPN, which then threw, which then killed the process).
// ----------------------------------------------------------------------------

const SCOREBOARD_CACHE = new Map<string, CacheEntry>();
const SCOREBOARD_CACHE_MAX = 24;
const SCOREBOARD_INFLIGHT = new Map<string, Promise<ScoreboardPayload>>();

function scoreboardCacheSet(key: string, entry: CacheEntry): void {
  if (SCOREBOARD_CACHE.has(key)) SCOREBOARD_CACHE.delete(key);
  SCOREBOARD_CACHE.set(key, entry);
  while (SCOREBOARD_CACHE.size > SCOREBOARD_CACHE_MAX) {
    const oldest = SCOREBOARD_CACHE.keys().next().value;
    if (oldest === undefined) break;
    SCOREBOARD_CACHE.delete(oldest);
  }
}

// add param
async function getScoreboard(
  sport: Sport,
  dateYYYYMMDD: string,
  force = false,
  opts?: { groups?: string; limit?: number }
): Promise<ScoreboardPayload> {
  const cacheKey = `${sport}:${dateYYYYMMDD}:${opts?.groups ?? ""}:${opts?.limit ?? ""}`;
  const existing = SCOREBOARD_CACHE.get(cacheKey);
  const now = Date.now();

  if (!force && existing) {
    const age = now - existing.fetchedAt;
    const ttl = ttlFor(existing.liveCount);
    if (age < ttl) return existing.payload;
  }

  // Someone else is already walking this exact key upstream — ride along.
  const pending = SCOREBOARD_INFLIGHT.get(cacheKey);
  if (pending) return pending;

  const work = (async () => {
    // Per-group walk + merge (see fetchScoreboardMerged for the ESPN stub bug
    // this works around).
    let payload = await fetchScoreboardMerged(sport, dateYYYYMMDD, opts);

    // Retry only on a genuinely empty first walk. The old condition (<= 25
    // events) refetched every small slate, doubling cold-start latency and
    // upstream load for no gain.
    if ((payload?.events?.length ?? 0) === 0) {
      console.log("[scoreboard refetch] empty result; retrying pages");
      payload = await fetchScoreboardMerged(sport, dateYYYYMMDD, opts);
    }

    const liveCount = countLiveGames(payload);
    scoreboardCacheSet(cacheKey, {
      sport,
      date: dateYYYYMMDD,
      payload,
      fetchedAt: Date.now(),
      liveCount,
    });
    return payload;
  })();

  SCOREBOARD_INFLIGHT.set(cacheKey, work);
  try {
    return await work;
  } catch (err) {
    // Serve a stale payload rather than an error when we have one: a blip at
    // ESPN should degrade the scoreboard, not blank it.
    if (existing) {
      console.warn(
        `[scoreboard] upstream failed for ${cacheKey}, serving stale (${Math.round(
          (Date.now() - existing.fetchedAt) / 1000
        )}s old):`,
        (err as any)?.message ?? err
      );
      return existing.payload;
    }
    throw err;
  } finally {
    SCOREBOARD_INFLIGHT.delete(cacheKey);
  }
}



// ----------------------------------------------------------------------------
// SSE helpers
// ----------------------------------------------------------------------------

/** Write one SSE frame. Never throws — a dead socket is not an exception. */
function sseSend(res: Response, data: any): boolean {
  try {
    return res.write(`data: ${JSON.stringify(data)}\n\n`);
  } catch (err: any) {
    console.warn("[sse] write failed:", err?.message ?? err);
    return false;
  }
}

const clients: LiveClient[] = [];

// Bound the number of open SSE streams. Each one owns two timers and a 20s
// upstream poll; unbounded, a crawler holding connections open multiplies our
// ESPN traffic until we get throttled.
const SSE_MAX_CLIENTS = 50;
let sseClients = 0;

// ----------------------------------------------------------------------------
// REST: /api/scoreboard
// ----------------------------------------------------------------------------

// app.get("/api/scoreboard", async (req: Request, res: Response) => {
//   try {
//     const sport = toSport(req.query.sport);
//     const date = (req.query.date as string) || currentETDate();

//     const payload = await getScoreboard(sport, date);
//     res.json({
//       sport,
//       date,
//       payload,
//       cached_at: new Date().toISOString(),
//     });
//   } catch (err: any) {
//     console.error("GET /api/scoreboard error", err?.message || err);
//     res.status(500).json({ error: "failed_to_fetch_scoreboard" });
//   }
// });

// NOTE: asyncRoute is load-bearing. This handler used to be a bare `async` fn,
// so any ESPN failure (timeout, 5xx, rate limit) rejected with nothing
// attached -> unhandledRejection -> process exit -> 502 on every route,
// including the /api/data proxy the CFB scoreboard page depends on.
app.get(
  "/api/scoreboard",
  asyncRoute(async (req, res) => {
    const sport = toSport(req.query.sport);
    const date = normDate(req.query.date);
    const force = String(req.query.fresh || "") === "1";
    const groups = normGroups(req.query.groups);
    const limit = clampLimit(req.query.limit);

    // Fast-fail while ESPN's Akamai edge is blocking this egress IP (negative
    // cache above) -- no upstream attempt at all. Same error shape/status as
    // the genuine-failure branch below, so useLiveScoreboard's fetchServer
    // (which only checks resp.ok before falling through to the snapshot
    // tier) sees an identical contract either way.
    if (espnBlockActive()) {
      res.status(502).json({ error: "scoreboard_upstream_error", sport, date });
      return;
    }

    try {
      const payload = await getScoreboard(sport, date, force, { groups, limit });
      res.json({ sport, date, payload, cached_at: new Date().toISOString() });
    } catch (err: any) {
      const timedOut = err?.name === "AbortError";
      console.error(
        `[/api/scoreboard] ${sport} ${date} failed:`,
        err?.message ?? err
      );
      res.status(timedOut ? 504 : 502).json({
        error: timedOut ? "scoreboard_upstream_timeout" : "scoreboard_upstream_error",
        sport,
        date,
      });
    }
  })
);


// ----------------------------------------------------------------------------
// SSE: /api/live
// ----------------------------------------------------------------------------

// This route was the single most reliable way to kill the process:
//   1. the `await getScoreboard(...)` snapshot rejected with no catch, and
//   2. the setInterval callback was `async`, so its rejection could not be
//      caught by ANYTHING — it fired every 20s per connected client forever.
// It also never sent SSE headers (the `// ...headers...` stub), so
// compression() buffered the stream and the edge proxy eventually 502'd the
// hung response. Both are fixed below.
/**
 * Which build is actually live?
 *
 * Added 2026-08-28 after an hour was spent rebuilding candidate commits and
 * diffing minified bundle hashes to answer that question — and still only
 * narrowing it to "one of two commits", because the two differed by an
 * internal refactor with no observable marker. Render exposes the deployed
 * SHA in the environment; publishing it turns a forensic exercise into a
 * curl. No auth: it is the same commit that is already public in the repo.
 */
app.get("/api/health", (_req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  res.json({
    ok: true,
    commit: process.env.RENDER_GIT_COMMIT ?? null,
    branch: process.env.RENDER_GIT_BRANCH ?? null,
    service: process.env.RENDER_SERVICE_NAME ?? null,
    started: STARTED_AT,
    now: new Date().toISOString(),
  });
});

app.get("/api/live", (req: Request, res: Response) => {
  const sport = toSport(req.query.sport);
  const date = normDate(req.query.date);
  const force = String(req.query.fresh || "") === "1";
  const groups = normGroups(req.query.groups);
  const limit = clampLimit(req.query.limit);

  if (sseClients >= SSE_MAX_CLIENTS) {
    res.status(503).json({ error: "too_many_live_clients" });
    return;
  }

  // `no-transform` tells compression() to leave the stream alone;
  // `X-Accel-Buffering: no` does the same for an nginx front end.
  res.status(200).set({
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();
  sseClients++;

  let closed = false;
  let timer: NodeJS.Timeout | null = null;
  let heartbeat: NodeJS.Timeout | null = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    sseClients = Math.max(0, sseClients - 1);
    if (timer) clearInterval(timer);
    if (heartbeat) clearInterval(heartbeat);
    timer = null;
    heartbeat = null;
  };

  req.on("close", cleanup);
  req.on("error", cleanup);
  res.on("close", cleanup);
  res.on("error", cleanup);

  const push = async (type: "hello" | "tick") => {
    if (closed) return;
    try {
      const payload = await getScoreboard(sport, date, type === "hello" && force, {
        groups,
        limit,
      });
      if (!closed) sseSend(res, { type, meta: { sport, date }, payload });
    } catch (err: any) {
      // Report upstream trouble down the stream; the client falls back to
      // /api/scoreboard on its own. Do NOT let this escape.
      console.error(`[/api/live] ${type} failed (${sport} ${date}):`, err?.message ?? err);
      if (!closed) {
        sseSend(res, {
          type: "error",
          meta: { sport, date },
          error: String(err?.message ?? err),
        });
      }
    }
  };

  void push("hello");
  timer = setInterval(() => { void push("tick"); }, 20_000);
  // Keeps idle proxies from reaping the connection at 30-60s.
  heartbeat = setInterval(() => {
    if (closed) return;
    try {
      res.write(": ping\n\n");
    } catch {
      cleanup();
    }
  }, 25_000);
});


// ---- FINALS, COMPACT (2026-11-02) ----
// GET /api/finals?sport=cfb&dates=20261031,20261101 -> { dates: { "20261031": [[eventId, homeTeamId, homeScore, awayTeamId, awayScore], ...] } }
// Completed games only, reduced from the cached ESPN scoreboard so the CFB home
// tile can grade a whole season without pulling ~1 MB of scoreboard per date into the
// browser. A date that is entirely final and at least two days old is kept for the life of
// the process; anything else rides the scoreboard cache's own TTL.
const FINALS_PERM = new Map<string, any[]>();
app.get("/api/finals", async (req: Request, res: Response) => {
  try {
    const sport = toSport(req.query.sport);
    const dates = String(req.query.dates || "").split(",").map((d) => d.replace(/-/g, "").trim())
      .filter((d) => /^\d{8}$/.test(d)).slice(0, 14);
    const today = currentETDate();
    const out: Record<string, any[]> = {};
    await Promise.all(dates.map(async (d) => {
      const key = `${sport}:${d}`;
      const hit = FINALS_PERM.get(key);
      if (hit) { out[d] = hit; return; }
      const payload: any = await getScoreboard(sport, d);
      const events: any[] = (payload?.events ?? []).filter((e: any) => e?.id);
      const rows: any[] = [];
      let allFinal = events.length > 0;
      for (const e of events) {
        const t = e?.status?.type ?? e?.competitions?.[0]?.status?.type ?? {};
        const done = Boolean(t.completed) || String(t.state || "").toLowerCase() === "post";
        if (!done) { allFinal = false; continue; }
        const comp = e?.competitions?.[0];
        const h = comp?.competitors?.find((c: any) => c.homeAway === "home");
        const a = comp?.competitors?.find((c: any) => c.homeAway === "away");
        const hs = Number(h?.score), as = Number(a?.score);
        if (!h || !a || !Number.isFinite(hs) || !Number.isFinite(as)) continue;
        rows.push([String(e.id), String(h?.team?.id), hs, String(a?.team?.id), as]);
      }
      out[d] = rows;
      const ageDays = (Date.parse(`${today.slice(0, 4)}-${today.slice(4, 6)}-${today.slice(6, 8)}`) -
        Date.parse(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`)) / 86_400_000;
      if (allFinal && ageDays >= 2) FINALS_PERM.set(key, rows);
    }));
    res.set("Cache-Control", "public, max-age=60").json({ sport, dates: out });
  } catch (err: any) {
    console.error("GET /api/finals error:", err?.message || err);
    res.status(502).json({ error: "finals_upstream_error" });
  }
});

// ---- EXACT ESPN PASS-THROUGH (no cache, no wrapping) ----
app.get("/api/espn/scoreboard", async (req: Request, res: Response) => {
  try {
    // Accept both "date" (20251126 or 2025-11-26) and ESPN's "dates"
    const datesRaw = (req.query.dates as string) || (req.query.date as string) || currentETDate();
    const dates = String(datesRaw).replace(/-/g, "");

    // Allow caller to override groups/limit; default to men's D-I and 357 cap
    const groups = (req.query.groups as string) ?? "50";
    const limit  = (req.query.limit  as string) ?? "357";

    // Build ESPN URL 1:1
    const url = new URL("https://site.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball/scoreboard");
    url.searchParams.set("dates", dates);
    url.searchParams.set("groups", groups);
    url.searchParams.set("limit",  limit);

    // Fetch and return **exact** body (no mutation)
    const r = await fetchWithTimeout(
      url.toString(),
      {
        headers: {
          // ESPN sometimes behaves better with a UA; also disable upstream caching hints
          "user-agent": "Mozilla/5.0",
          "cache-control": "no-cache",
        },
      },
      15_000
    );

    const body = await r.text(); // keep text to avoid JSON re-stringify differences
    res
      .status(r.status)
      .set("Content-Type", r.headers.get("content-type") || "application/json")
      .set("Cache-Control", "no-store") // do not let proxies cache our proxy
      .send(body);

  } catch (err: any) {
    console.error("GET /api/espn/scoreboard error:", err?.message || err);
    if (res.headersSent) { res.end(); return; }
    const timedOut = err?.name === "AbortError";
    res
      .status(timedOut ? 504 : 502)
      .json({ error: timedOut ? "espn_upstream_timeout" : "espn_upstream_error" });
  }
});


// ---- NFL scoreboard for the /nfl ticker (2026-10-20) ----
// This week's NFL games from ESPN, served from our own origin with a 30s
// in-memory cache, so a reader's browser never depends on reaching ESPN and
// ESPN sees one request per 30s, not one per reader.
let nflCache: { at: number; status: number; body: string } | null = null;
app.get("/api/nfl/scoreboard", async (_req: Request, res: Response) => {
  try {
    if (!nflCache || Date.now() - nflCache.at > 30_000) {
      const r = await fetchWithTimeout(
        "https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard",
        { headers: { "user-agent": "Mozilla/5.0", "cache-control": "no-cache" } },
        15_000
      );
      const body = await r.text();
      if (r.ok) nflCache = { at: Date.now(), status: r.status, body };
      else if (!nflCache) { res.status(502).json({ error: "espn_upstream_error" }); return; }
    }
    res.status(200).set("Content-Type", "application/json").set("Cache-Control", "public, max-age=30").send(nflCache!.body);
  } catch (err: any) {
    console.error("GET /api/nfl/scoreboard error:", err?.message || err);
    if (res.headersSent) { res.end(); return; }
    if (nflCache) { res.status(200).set("Content-Type", "application/json").send(nflCache.body); return; }
    res.status(err?.name === "AbortError" ? 504 : 502).json({ error: "espn_upstream_error" });
  }
});


// ----------------------------------------------------------------------------
// Hugging Face dataset pass-through
//
// Some school/office networks block huggingface.co outright. Serving the data
// from our own origin means a visitor who can load the site can always load the
// data. Repos are allowlisted so this cannot be used as an open relay.
// ----------------------------------------------------------------------------

const HF_OWNER = "mvpeav";

// Frozen archives -> cache forever. Live-season repos -> short TTL.
const HF_ARCHIVE_REPOS = new Set<string>([
  "cfb-sims-2025",
]);
const HF_LIVE_REPOS = new Set<string>([
  // 2026 CFB sims: in-season, re-uploaded weekly -> live set (5-min TTL).
  // 2025 stays in HF_ARCHIVE_REPOS above and is cached forever.
  "cfb-sims-2026",
  // FCS 2026 sims: separate public dataset, root dir "fcs-2026". The client
  // passes the namespace "fcs-2026" wherever a season goes, which makes
  // repoForSeason() produce this name — no other fetch-layer change needed.
  "cfb-sims-fcs-2026",
  "cfb-playoff-compacts-2026",
  "cbb-sims-2026",
  // 2026-27 CBB sims (season 2027 in the basketball project): the daily
  // chain's mirror of the football layout, read by /cbb/scoreboard.
  "cbb-sims-2027",
  "mlb-sims-2026",
  "nascar-predictions",
  "tennis-predictions",
]);

/** TTFB deadline for the Hub. Cleared once headers land so a slow large CSV
 *  body is never cut off mid-stream. */
const HF_TTFB_TIMEOUT_MS = 15_000;

app.get(
  "/api/data/:repo/*",
  asyncRoute(async (req: Request, res: Response) => {
    const repo = String(req.params.repo || "");
    const isArchive = HF_ARCHIVE_REPOS.has(repo);
    if (!isArchive && !HF_LIVE_REPOS.has(repo)) {
      res.status(404).json({ error: "unknown_dataset", repo });
      return;
    }

    // Everything after /api/data/<repo>/ is the path inside the dataset.
    const rest = (req.params as Record<string, string>)[0] || "";
    if (rest.includes("..") || rest.startsWith("/")) {
      res.status(400).json({ error: "bad_path" });
      return;
    }

    const upstream =
      `https://huggingface.co/datasets/${HF_OWNER}/${repo}/resolve/main/` +
      rest.split("/").map(encodeURIComponent).join("/");

    try {
      const headers: Record<string, string> = { "user-agent": "monte-site-proxy" };
      // Let the browser revalidate instead of re-downloading unchanged files.
      const inm = req.headers["if-none-match"];
      if (typeof inm === "string") headers["if-none-match"] = inm;

      const r = await fetchWithTimeout(
        upstream,
        { headers, redirect: "follow" },
        HF_TTFB_TIMEOUT_MS
      );

      if (r.status === 304) {
        res.status(304).end();
        return;
      }
      if (!r.ok) {
        // Forward upstream 4xx as-is. A dataset that has not been published
        // (or is still private) answers 401/403/404 — that is "not there",
        // not a gateway fault, and the client's season fallback depends on
        // being able to tell the difference. 5xx/network still map to 502.
        const status = r.status >= 400 && r.status < 500 ? r.status : 502;
        res
          .status(status)
          .json({ error: "dataset_upstream_error", status: r.status, path: rest });
        return;
      }

      const ct = r.headers.get("content-type");
      if (ct) res.set("Content-Type", ct);
      const etag = r.headers.get("etag");
      if (etag) res.set("ETag", etag);
      // Deliberately not forwarding Content-Length/Content-Encoding: the Hub
      // gzips these CSVs and node-fetch decompresses them, so the upstream length
      // describes bytes we are no longer sending. Let compression() re-encode.

      res.set(
        "Cache-Control",
        isArchive
          ? "public, max-age=31536000, immutable"
          : "public, max-age=300, stale-while-revalidate=600"
      );

      if (!r.body) {
        res.end();
        return;
      }

      // pipe() with no 'error' listener on either side is an uncaught
      // exception waiting to happen: a Hub reset mid-body, or an EPIPE when
      // the browser navigates away, used to take the whole process down.
      const body = r.body as unknown as NodeJS.ReadableStream;

      body.on("error", (err: any) => {
        console.error(`[/api/data] upstream body error ${repo}/${rest}:`, err?.message ?? err);
        if (res.headersSent) res.destroy(err);
        else res.status(502).json({ error: "dataset_stream_error", path: rest });
      });

      res.on("error", (err: any) => {
        console.warn(`[/api/data] client stream error ${repo}/${rest}:`, err?.message ?? err);
        (body as any).destroy?.();
      });

      // Client hung up (tab closed, navigation) — stop pulling from the Hub.
      res.on("close", () => {
        if (!res.writableEnded) (body as any).destroy?.();
      });

      body.pipe(res);
    } catch (err: any) {
      console.error(`GET /api/data/${repo}/${rest} error:`, err?.message || err);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const timedOut = err?.name === "AbortError";
      res.status(timedOut ? 504 : 502).json({
        error: timedOut ? "dataset_upstream_timeout" : "dataset_upstream_error",
        path: rest,
      });
    }
  })
);

// ----------------------------------------------------------------------------
// Kalshi CFB market data
//
// Read-only market data for the current CFB slate, mapped onto OUR game slugs
// so the scoreboard can print market-implied numbers beside the sim's.
//
// AUTH: none for THIS section. Kalshi's market-data endpoints (/series,
// /events, /markets) serve unauthenticated, which is all this route needs.
// (Historical note: this repo once guaranteed "no credentials anywhere"; the
// owner-only portfolio portal below deliberately amended that on 2026-08-26 —
// creds live in deployment env vars only, never in code, and market data here
// remains credential-free.) If Kalshi ever gates these endpoints this route
// degrades to {available:false, reason:"upstream_unavailable"}.
//
// Three series carry a game (all share one event suffix, e.g. 26AUG29UNCTCU):
//   KXNCAAFGAME-<suffix>    one binary market per team  -> winner
//   KXNCAAFTOTAL-<suffix>   ladder of "Over X.5 points" -> total
//   KXNCAAFSPREAD-<suffix>  ladder of "<Team> wins by over X.5" -> spread
// ----------------------------------------------------------------------------

const KALSHI_BASE = "https://api.elections.kalshi.com/trade-api/v2";
const KALSHI_GAME_SERIES = "KXNCAAFGAME";
const KALSHI_TTL_MS = 45_000;

type KalshiSide = { line: number | null; yes_price: number | null };

/**
 * One rung of a strike ladder.
 *
 * total:  line = points, yes_price = P(total OVER line)
 * spread: line is HOME-perspective (negative = home favored),
 *         yes_price = P(home covers that line)
 *
 * The client needs the whole ladder, not just the market's own line, so it can
 * price the exact bet the BOOK is offering rather than whichever rung Kalshi
 * happens to be centred on.
 */
type KalshiRung = {
  line: number;
  yes_price: number;
  /** Both book sides + the ticker: the Suggested Bets card needs a real
   *  bid/ask to do maker/taker math, and the ticker to skip markets the
   *  owner already holds. `yes_price` stays for every existing caller. */
  ticker?: string;
  yes_bid?: number | null;
  yes_ask?: number | null;
  /**
   * TRUE when this rung's YES is the RAW market's NO.
   *
   * The spread ladder is normalised to home perspective, so a rung whose
   * market names the away team is mirrored: line flips sign, price -> 1-p,
   * and the book becomes (1 - yes_ask, 1 - yes_bid). Everything reading a
   * PRICE can ignore this. Anything that PLACES an order cannot: buying this
   * rung's YES means sending a NO order on `ticker`, and getting that
   * backwards is the opposite bet at the same price. Reported explicitly
   * rather than re-derived, because the old price-comparison test for
   * "mirrored" is degenerate at exactly 50c.
   */
  mirrored?: boolean;
};

/**
 * Per-team STAT ladders (KXNCAAFTEAM*), added 2026-08-28 so the Team Stats
 * panel prices LIVE instead of off a daily published snapshot.
 *
 * `stat` is our team_stats.json key, so the client joins by (stat, side,
 * strike) and never re-derives a probability. Both sides of the book travel
 * because the panel's quality gate is "is this book real?" — a one-sided
 * quote or a >30c spread suppresses the edge badge — and a midpoint alone
 * cannot answer that.
 *
 * KXNCAAFTEAMTD / TEAMFG / TEAMTO are deliberately EXCLUDED: team-TD counts
 * defensive and return scores the sim does not produce (our number is only a
 * floor), and FG / turnovers are not simulated at all.
 */
const KALSHI_STAT_SERIES: Record<string, string> = {
  // Team points. Already fetched above for the game-level total, but this is
  // the PER-TEAM ladder and it is the most-traded of the lot — the panel's
  // first row would otherwise be the only one with no live prices at all.
  KXNCAAFTEAMTOTAL: "points",
  KXNCAAFTEAMRECYDS: "rec_yards",
  KXNCAAFTEAMRSHYDS: "rush_yards",
  KXNCAAFTEAMYDS: "total_yards",
  KXNCAAFTEAMREC: "receptions",
  KXNCAAFTEAMRSHATT: "rush_att",
  KXNCAAFTEAMRSHTD: "rush_td",
  KXNCAAFTEAMRECTD: "rec_td",
  KXNCAAFTEAMSACK: "def_sacks",
  KXNCAAFTEAMINT: "def_ints",
};

/* ---------------------------------------------------------------------------
 * Per-series FEE PARAMETERS, read from Kalshi rather than hardcoded.
 *
 * This matters more than it looks. Checked 2026-08-28, every per-team family
 * (KXNCAAFTEAMTOTAL and all nine stat ladders) is `fee_type: "quadratic"` —
 * TAKER FEES ONLY, no maker fee — while the game-line families (GAME, TOTAL,
 * SPREAD) are `quadratic_with_maker_fees`. A blanket "maker fee = taker/4"
 * therefore OVERSTATES the cost of resting an order on exactly the markets
 * this site cares about, and would suppress marginal edges that are real.
 *
 * Series metadata is effectively static, so it is fetched on a 6h TTL: 13
 * calls twice a day, which is nothing next to the 45s quote poll.
 * ------------------------------------------------------------------------ */
type KalshiFeeParams = { fee_type: string; fee_multiplier: number };
const FEE_TTL_MS = 6 * 60 * 60 * 1000;
// Keyed by the requested series list: football and basketball ask for
// different series, and one shared slot would hand either sport the other's
// fee params for six hours.
const FEE_CACHE = new Map<string, { at: number; params: Record<string, KalshiFeeParams> }>();
const FEE_INFLIGHT = new Map<string, Promise<Record<string, KalshiFeeParams>>>();

async function kalshiFeeParams(series: string[]): Promise<Record<string, KalshiFeeParams>> {
  const feeKey = series.join(",");
  const cached = FEE_CACHE.get(feeKey);
  if (cached && Date.now() - cached.at < FEE_TTL_MS) return cached.params;
  const pending = FEE_INFLIGHT.get(feeKey);
  if (pending) return pending;
  const work = (async () => {
    const out: Record<string, KalshiFeeParams> = {};
    const settled = await Promise.allSettled(
      series.map((s) => kalshiJson(`/series/${s}`))
    );
    for (const [i, r] of settled.entries()) {
      if (r.status !== "fulfilled") {
        console.warn(`[kalshi] series meta ${series[i]} failed:`, r.reason?.message ?? r.reason);
        continue;
      }
      const meta = (r.value as any)?.series ?? r.value;
      if (meta?.fee_type) {
        out[series[i]] = {
          fee_type: String(meta.fee_type),
          fee_multiplier: Number(meta.fee_multiplier ?? 1) || 1,
        };
      }
    }
    // Only cache a useful answer, so a total outage retries next request
    // instead of pinning an empty map for six hours.
    if (Object.keys(out).length) FEE_CACHE.set(feeKey, { at: Date.now(), params: out });
    return out;
  })().finally(() => { FEE_INFLIGHT.delete(feeKey); });
  FEE_INFLIGHT.set(feeKey, work);
  return work;
}

/** The school a stat-market subtitle names, with the strike phrase stripped. */
function statMarketTeam(subTitle: unknown): string {
  const s = String(subTitle ?? "").trim();
  const colon = s.indexOf(":");
  if (colon > 0) return s.slice(0, colon);
  const over = s.match(/^(.+?)\s+over\s+[\d.]+\s+points scored$/i);
  return over ? over[1] : s;
}

type KalshiStatQuote = {
  /** team_stats.json stat key. */
  stat: string;
  /** Kalshi market ticker — joins to the owner's positions/resting orders. */
  ticker: string;
  /** Which side of THIS game — resolved server-side, so no client name join. */
  side: "A" | "B";
  strike: number;
  yes_bid: number | null;
  yes_ask: number | null;
};

/**
 * One side of the game-WINNER market (KXNCAAFGAME), with the ticker and both
 * book sides.
 *
 * `winner.teamX_price` is a midpoint and always has been — enough to show a
 * price, useless for maker/taker math and unusable for order entry. Suggested
 * Bets needs the same three things it needs from a stat quote: a real bid/ask
 * to price against, and a ticker to skip a market the owner already holds and
 * to place on. Kalshi lists a market per team, so both sides travel; the dog
 * is reachable either as its own market's YES or as the favourite's NO, which
 * is how the maker pipeline prices it.
 */
type KalshiWinnerQuote = {
  side: "A" | "B";
  ticker: string;
  yes_bid: number | null;
  yes_ask: number | null;
};

type KalshiGame = {
  slug: string;
  event_ticker: string;
  winner: { teamA_price: number | null; teamB_price: number | null };
  /** Both winner markets with tickers + books; [] when none are listed. */
  winner_quotes: KalshiWinnerQuote[];
  total: KalshiSide;
  spread: KalshiSide;
  /** Full ladders, so the client can match the book's line exactly. */
  total_ladder: KalshiRung[];
  spread_ladder: KalshiRung[];
  /** Live per-team stat-market quotes; [] when Kalshi lists none. */
  stat_quotes: KalshiStatQuote[];
};
type KalshiPayload = {
  available: boolean;
  updated: string;
  reason?: string;
  season?: string;
  week?: string;
  /** CBB only: the slate day (YYYY-MM-DD); `week` carries the same value. */
  day?: string;
  matched?: number;
  unmatched?: string[];
  /** Stat series that failed this build; their quotes are simply absent. */
  degraded_series?: string[];
  /** Set when this payload is a retained older one served after a failure. */
  stale?: boolean;
  /** series ticker -> Kalshi's own fee params. Never hardcode these. */
  fee_params?: Record<string, { fee_type: string; fee_multiplier: number }>;
  games: KalshiGame[];
};

// cfbNameKey / KALSHI_TEAM_ALIASES / pairKeyOf now live in ./cfbNames.ts —
// pure and unit-checkable (scripts/check_fcs_names.mjs), because the FCS slate
// joins to Kalshi through exactly this normalization and a collision there
// would price the wrong game.

const MONTH3 = ["JAN","FEB","MAR","APR","MAY","JUN","JUL","AUG","SEP","OCT","NOV","DEC"];

/** "2026-08-29" -> "26AUG29", matching Kalshi's event-ticker date segment. */
function kalshiDateToken(isoDate?: string): string | null {
  const m = String(isoDate || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  return `${m[1].slice(2)}${MONTH3[Number(m[2]) - 1]}${m[3]}`;
}

/** Kalshi publishes prices as decimal-dollar strings ("0.7400"). */
const dollars = (v: any): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Mid of the book when both sides quote, else the last trade. */
function marketPrice(m: any): number | null {
  const bid = dollars(m?.yes_bid_dollars);
  const ask = dollars(m?.yes_ask_dollars);
  if (bid !== null && ask !== null && (bid > 0 || ask > 0)) return (bid + ask) / 2;
  const last = dollars(m?.last_price_dollars);
  return last !== null && last > 0 ? last : null;
}

const openInterest = (m: any): number => Number(m?.open_interest_fp ?? 0) || 0;

/**
 * Pick the rung of a strike ladder that represents "the market's line".
 *
 * Neither obvious criterion works alone. Pure "closest to 50c" picks a thin
 * rung one tick off the real line. Pure "most open interest" picked a 32.5
 * total priced at 91c for EMU/Sacramento St. — a deep contract that had simply
 * accumulated the most volume, which is not a line at all.
 *
 * So: restrict to rungs actually priced like a line (25c-75c) when any exist,
 * then take the most-traded of those, tie-broken toward a coin flip.
 */
const LINE_BAND_LO = 0.25;
const LINE_BAND_HI = 0.75;

function pickLadderRung(markets: any[]): any | null {
  const priced = markets
    .map((m) => ({ m, price: marketPrice(m) as number, oi: openInterest(m) }))
    .filter((x) => x.price !== null);
  if (!priced.length) return null;

  const inBand = priced.filter((x) => x.price >= LINE_BAND_LO && x.price <= LINE_BAND_HI);
  const pool = inBand.length ? inBand : priced;

  pool.sort((a, b) => b.oi - a.oi || Math.abs(a.price - 0.5) - Math.abs(b.price - 0.5));
  return pool[0];
}

/** Prices this far out are noise, not a line; keeps the payload small too. */
const LADDER_MIN_PRICE = 0.03;
const LADDER_MAX_PRICE = 0.97;

/** Every usefully-priced rung of a ladder, ascending by line. */
function buildLadder(
  markets: any[],
  toLine: (m: any) => number | null,
  toPrice: (m: any, price: number) => number | null,
  /** Does this market get flipped to our orientation? Declared by the CALLER
   *  (which knows why), never inferred from the numbers: the old
   *  `|yes - price| > 1e-9` test cannot tell a mirrored 50c rung from an
   *  unmirrored one, and order entry needs the answer to be exact. */
  isMirrored: (m: any) => boolean = () => false
): KalshiRung[] {
  const out: KalshiRung[] = [];
  for (const m of markets) {
    const price = marketPrice(m);
    if (price === null || price < LADDER_MIN_PRICE || price > LADDER_MAX_PRICE) continue;
    const line = toLine(m);
    const yes = toPrice(m, price);
    if (line === null || yes === null) continue;
    // 3dp keeps a 30-rung ladder small; ticker + book sides are what the
    // Suggested Bets card prices against.
    //
    // ORIENTATION: `toPrice` may MIRROR a rung (the spread ladder flips a
    // rung that names the away team to home perspective, price -> 1-p). The
    // book must flip with it or the card would quote a maker price against
    // the wrong side of the market. A mirrored rung's YES is the raw
    // market's NO, whose bid/ask is (1 - yes_ask, 1 - yes_bid).
    const rawBid = dollars(m?.yes_bid_dollars);
    const rawAsk = dollars(m?.yes_ask_dollars);
    const mirrored = isMirrored(m);
    out.push({
      line, yes_price: Math.round(yes * 1000) / 1000,
      ticker: String(m?.ticker ?? ""),
      yes_bid: mirrored ? (rawAsk === null ? null : 1 - rawAsk) : rawBid,
      yes_ask: mirrored ? (rawBid === null ? null : 1 - rawBid) : rawAsk,
      mirrored,
    });
  }
  out.sort((a, b) => a.line - b.line);
  // Collapse duplicate strikes (defensive: one rung per line).
  return out.filter((r, i) => i === 0 || r.line !== out[i - 1].line);
}

/** The account whose key signs PUBLIC market-data calls (rate bucket only —
 *  the data is account-independent). Declared before kalshiJson and assigned
 *  when the portal's account registry builds, further down; until then the
 *  calls simply go unsigned, exactly like a box with no creds at all. */
let marketSignerAcct: PortalAccount | null = null;

async function kalshiJson(path: string, signal?: AbortSignal): Promise<any> {
  // Signed whenever portal creds exist: authenticated requests draw on
  // the API key's rate bucket instead of the shared egress IP's anonymous
  // one. Production incident 2026-08-26: once the portal added signed calls
  // from the same IP, these anonymous market-data calls started 429ing and
  // every card's Kalshi column (and the portal's slate join) went blank.
  // Market-data endpoints accept signed requests (RFQ dashboard precedent).
  for (let attempt = 0; ; attempt++) {
    const headers: Record<string, string> = {
      accept: "application/json", "user-agent": "monte-site",
    };
    const acct = marketSignerAcct;
    const key = acct ? portalPrivateKey(acct) : null;
    if (key && acct && acct.keyId) {
      const ts = String(Date.now());
      const sig = crypto.sign("sha256",
        Buffer.from(ts + "GET" + "/trade-api/v2" + path.split("?", 1)[0]), {
          key,
          padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
          saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
        });
      headers["KALSHI-ACCESS-KEY"] = acct.keyId;
      headers["KALSHI-ACCESS-SIGNATURE"] = sig.toString("base64");
      headers["KALSHI-ACCESS-TIMESTAMP"] = ts;
    }
    const r = await fetchWithTimeout(`${KALSHI_BASE}${path}`, { headers, signal }, 12_000);
    if (r.status === 429 && attempt < 2) {
      await new Promise((ok) => setTimeout(ok, 700 * (attempt + 1)));
      continue;
    }
    if (!r.ok) throw new Error(`kalshi ${path} -> HTTP ${r.status}`);
    return r.json();
  }
}

/** All open events in a series, following the cursor. */
async function kalshiEvents(series: string): Promise<any[]> {
  const out: any[] = [];
  let cursor = "";
  for (let page = 0; page < 10; page++) {
    const q = `/events?series_ticker=${series}&limit=200&status=open${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const j = await kalshiJson(q);
    out.push(...(j?.events ?? []));
    cursor = j?.cursor || "";
    if (!cursor) break;
  }
  return out;
}

/**
 * Every open market in a series, grouped by event ticker.
 *
 * Deliberately bulk rather than one request per game: fetching each game's
 * three series separately was ~25 calls per refresh, and Kalshi rate-limited
 * the tail of them — which showed up as games silently missing their prices
 * while the first few looked fine. Whole-series paging is 5 calls for the
 * entire slate.
 */
async function kalshiMarketsBySeries(series: string): Promise<Map<string, any[]>> {
  const byEvent = new Map<string, any[]>();
  let cursor = "";
  for (let page = 0; page < 8; page++) {
    const q = `/markets?series_ticker=${series}&status=open&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const j = await kalshiJson(q);
    for (const m of j?.markets ?? []) {
      const ev = String(m?.event_ticker ?? "");
      if (!ev) continue;
      const list = byEvent.get(ev);
      if (list) list.push(m);
      else byEvent.set(ev, [m]);
    }
    cursor = j?.cursor || "";
    if (!cursor) break;
  }
  return byEvent;
}

/** Our slate for a season/week, straight from the dataset week index. */
async function ourWeekGames(season: string, week: string): Promise<
  { slug: string; teamA: string; teamB: string; date?: string }[]
> {
  // `season` is a dataset NAMESPACE, not necessarily a year: "2026" -> repo
  // cfb-sims-2026 / root dir 2026, "fcs-2026" -> cfb-sims-fcs-2026 / fcs-2026.
  // Both layouts are identical below this line.
  const repo = `cfb-sims-${season}`;
  if (!HF_ARCHIVE_REPOS.has(repo) && !HF_LIVE_REPOS.has(repo)) return [];

  // Same dual probe the client uses: 2026 publishes the new index at
  // weeks/<id>/index.json, 2025 at weeks/<id>/games/index.json.
  for (const rel of [`weeks/${week}/index.json`, `weeks/${week}/games/index.json`]) {
    try {
      const url = `https://huggingface.co/datasets/${HF_OWNER}/${repo}/resolve/main/${season}/${rel}`;
      const r = await fetchWithTimeout(url, { headers: { "user-agent": "monte-site-proxy" }, redirect: "follow" }, 12_000);
      if (!r.ok) continue;
      const j: any = await r.json();
      const games = (j?.games ?? [])
        .map((g: any) => ({
          slug: String(g?.slug ?? ""),
          teamA: String(g?.teamA ?? ""),
          teamB: String(g?.teamB ?? ""),
          date: g?.date ? String(g.date) : undefined,
        }))
        .filter((g: any) => g.slug && g.teamA && g.teamB);
      if (games.length) return games;
    } catch {
      /* try the next candidate */
    }
  }
  return [];
}

type SlateGame = { slug: string; teamA: string; teamB: string; date?: string };

/**
 * Sport-agnostic Kalshi <-> slate join. Football (KXNCAAF*) and men's college
 * basketball (KXNCAAMB*) list the same market shapes — a two-market winner
 * event titled "<away> vs <home>", "Over X.5 points" total rungs and
 * "<Team> wins by over X.5" spread rungs — so the only per-sport inputs are
 * the slate, the three series tickers, the stat families and the name key.
 */
type KalshiJoinSpec = {
  season: string;
  /** Period id echoed into the payload as `week` (a YYYY-MM-DD day for CBB). */
  week: string;
  loadSlate: () => Promise<SlateGame[]>;
  gameSeries: string;
  totalSeries: string;
  spreadSeries: string;
  /** series ticker -> stat name; {} when the sport has no stat families. */
  statSeries: Record<string, string>;
  nameKey: (s: string) => string;
  pairKey: (a: string, b: string) => string;
  /** Extra payload fields appended after `week` (football passes none). */
  extra?: Record<string, unknown>;
};

async function buildKalshiCfb(season: string, week: string): Promise<KalshiPayload> {
  return buildKalshiJoin({
    season,
    week,
    loadSlate: () => ourWeekGames(season, week),
    gameSeries: KALSHI_GAME_SERIES,
    totalSeries: "KXNCAAFTOTAL",
    spreadSeries: "KXNCAAFSPREAD",
    statSeries: KALSHI_STAT_SERIES,
    nameKey: cfbNameKey,
    pairKey: pairKeyOf,
  });
}

async function buildKalshiJoin(spec: KalshiJoinSpec): Promise<KalshiPayload> {
  const { season, week, gameSeries, totalSeries, spreadSeries, extra } = spec;
  const cfbNameKey = spec.nameKey;
  const pairKeyOf = spec.pairKey;
  const STAT_SERIES = spec.statSeries;
  const updated = new Date().toISOString();

  const ours = await spec.loadSlate();
  if (!ours.length) {
    return { available: false, reason: "no_slate", updated, season, week, ...extra, games: [] };
  }

  const events = await kalshiEvents(gameSeries);
  if (!events.length) {
    return { available: false, reason: "no_markets_listed", updated, season, week, ...extra, games: [] };
  }

  // Index Kalshi events by unordered team pair + date. Titles read
  // "<away> vs <home>"; the date lives in the ticker (…-26AUG29UNCTCU).
  const byPair = new Map<string, any>();
  for (const e of events) {
    const title = String(e?.title ?? "");
    const parts = title.split(/\s+vs\.?\s+/i);
    if (parts.length !== 2) continue;
    const dateTok = (String(e?.event_ticker ?? "").match(/-(\d{2}[A-Z]{3}\d{2})/) || [])[1] || "";
    byPair.set(`${pairKeyOf(parts[0], parts[1])}@${dateTok}`, e);
  }

  const matches: { slug: string; ev: any; teamA: string; teamB: string }[] = [];
  const unmatched: string[] = [];
  for (const g of ours) {
    const tok = kalshiDateToken(g.date) || "";
    const ev =
      byPair.get(`${pairKeyOf(g.teamA, g.teamB)}@${tok}`) ??
      // Kalshi can shift a listing by a day for late kicks; retry undated.
      [...byPair.entries()].find(([k]) => k.startsWith(`${pairKeyOf(g.teamA, g.teamB)}@`))?.[1];
    if (ev) matches.push({ slug: g.slug, ev, teamA: g.teamA, teamB: g.teamB });
    else unmatched.push(`${g.teamB} @ ${g.teamA}`);
  }

  if (unmatched.length) {
    console.log(`[kalshi] ${matches.length}/${ours.length} matched; unmatched: ${unmatched.join(" | ")}`);
  }

  // Bulk series paging only — one /markets call per series per TTL window,
  // never per market. Adding the stat families grows the fan-out by 9 cheap
  // calls per 45s (a staged-empty family is a single empty page), which is
  // what keeps this route clear of the shared-IP 429 episode of 2026-08-26.
  const statSeries = Object.keys(STAT_SERIES);
  const [winBy, totBy, sprBy] = await Promise.all([
    kalshiMarketsBySeries(gameSeries),
    kalshiMarketsBySeries(totalSeries),
    kalshiMarketsBySeries(spreadSeries),
  ]);

  // The stat families fan out INDEPENDENTLY (allSettled, not all). Going from
  // 3 series to 13 multiplied the chance that one of them 429s or times out,
  // and under Promise.all a single bad series took down the whole feed —
  // every card on the page would lose its Kalshi column because one staged-
  // empty stat ladder hiccuped. Now a failed series costs only its own stat,
  // and it is LOGGED rather than swallowed, because the 2026-08-26 incident
  // was expensive precisely because it was invisible.
  const feeParamsP = kalshiFeeParams([
    gameSeries, totalSeries, spreadSeries, ...statSeries,
  ]).catch(() => ({} as Record<string, KalshiFeeParams>));
  const statSettled = await Promise.allSettled(
    statSeries.map((s) => kalshiMarketsBySeries(s))
  );
  const statBy = statSettled.map((r) =>
    r.status === "fulfilled" ? r.value : new Map<string, any[]>()
  );
  const failedSeries = statSeries.filter((_, i) => statSettled[i].status === "rejected");
  if (failedSeries.length) {
    for (const [i, r] of statSettled.entries()) {
      if (r.status === "rejected") {
        console.error(`[kalshi] series ${statSeries[i]} failed:`,
          (r as PromiseRejectedResult).reason?.message ?? r);
      }
    }
  }

  // 2026-10-15: Kalshi now dates the GAME (and 1H) event one day EARLIER than
  // the SPREAD / TOTAL / TEAMTOTAL / stat events for the same game (week 7:
  // KXNCAAFGAME-26OCT16FLATEX vs KXNCAAFSPREAD-26OCT17FLATEX — 25 of 52
  // Saturday games). Keying every other series off the GAME event's suffix
  // therefore returned EMPTY ladders for those games (Texas–Florida showed
  // only the winner market). Resolve each series by exact key first, then by
  // the same team code within ±2 days.
  const codeOf = (suffix: string) => suffix.replace(/^\d{2}[A-Z]{3}\d{2}/, "");
  const dayOf = (suffix: string): number | null => {
    const m = suffix.match(/^(\d{2})([A-Z]{3})(\d{2})/);
    if (!m) return null;
    const mon = ["JAN","FEB","MAR","APR","MAY","JUN","JUL","AUG","SEP","OCT","NOV","DEC"].indexOf(m[2]);
    if (mon < 0) return null;
    return Date.UTC(2000 + Number(m[1]), mon, Number(m[3])) / 86_400_000;
  };
  const seriesMarkets = (by: Map<string, any[]>, series: string, suffix: string): any[] => {
    const exact = by.get(`${series}-${suffix}`);
    if (exact?.length) return exact;
    const code = codeOf(suffix);
    const day = dayOf(suffix);
    if (!code || day === null) return [];
    let best: any[] = [];
    let bestGap = Infinity;
    for (const [k, list] of by) {
      if (!k.startsWith(`${series}-`)) continue;
      const suf = k.slice(series.length + 1);
      if (codeOf(suf) !== code) continue;
      const d = dayOf(suf);
      if (d === null) continue;
      const gap = Math.abs(d - day);
      if (gap <= 2 && gap < bestGap) { best = list; bestGap = gap; }
    }
    return best;
  };

  const games = matches.map(({ slug, ev, teamA, teamB }): KalshiGame => {
    const suffix = String(ev.event_ticker).replace(new RegExp(`^${gameSeries}-`), "");
    const out: KalshiGame = {
      slug,
      event_ticker: ev.event_ticker,
      winner: { teamA_price: null, teamB_price: null },
      winner_quotes: [],
      total: { line: null, yes_price: null },
      spread: { line: null, yes_price: null },
      total_ladder: [],
      spread_ladder: [],
      stat_quotes: [],
    };

    const keyA = cfbNameKey(teamA);
    const keyB = cfbNameKey(teamB);

    // Per-team stat ladders. Subtitle is "<Team>: <K>+" (verified live on
    // RECYDS / RSHTD / RECTD), and floor_strike is the K the rung settles
    // over — the same half-integer grid team_stats.json publishes rungs on,
    // so the client joins by strike with no interpolation anywhere.
    for (let i = 0; i < statSeries.length; i++) {
      const stat = STAT_SERIES[statSeries[i]];
      for (const m of seriesMarkets(statBy[i], statSeries[i], suffix)) {
        // Two live subtitle shapes, both verified 2026-08-26/28:
        //   "North Carolina: 300+"                  (the stat ladders)
        //   "North Carolina over 6.5 points scored" (the team-points ladder)
        const who = cfbNameKey(statMarketTeam(m?.yes_sub_title));
        const side = who === keyA ? "A" : who === keyB ? "B" : null;
        const strike = dollars(m?.floor_strike);
        if (!side || strike === null) continue;
        out.stat_quotes.push({
          stat, side, strike, ticker: String(m?.ticker ?? ""),
          yes_bid: dollars(m?.yes_bid_dollars),
          yes_ask: dollars(m?.yes_ask_dollars),
        });
      }
    }

    // Winner: one binary market per team, identified by yes_sub_title.
    for (const m of seriesMarkets(winBy, gameSeries, suffix)) {
      const k = cfbNameKey(m?.yes_sub_title ?? "");
      const price = marketPrice(m);
      const side = k === keyA ? "A" : k === keyB ? "B" : null;
      if (!side) continue;
      if (side === "A") out.winner.teamA_price = price;
      else out.winner.teamB_price = price;
      // Never price-filtered the way ladder rungs are: a 2c longshot winner
      // market is exactly where a take-side edge lives (wk0 had one at
      // sim 0.099 vs a 2c ask), and there is no ladder here to keep small.
      out.winner_quotes.push({
        side, ticker: String(m?.ticker ?? ""),
        yes_bid: dollars(m?.yes_bid_dollars),
        yes_ask: dollars(m?.yes_ask_dollars),
      });
    }

    // Total: "Over X.5 points scored"; floor_strike is the line.
    const totalMarkets = seriesMarkets(totBy, totalSeries, suffix);
    const spreadMarkets = seriesMarkets(sprBy, spreadSeries, suffix);

    // Totals: floor_strike is the line, yes = P(over).
    out.total_ladder = buildLadder(
      totalMarkets,
      (m) => dollars(m?.floor_strike),
      (_m, price) => price
    );

    // Spreads: each rung reads "<Team> wins by over X.5". Normalise to
    // home-perspective so a rung is always "P(home covers line)":
    // a rung naming the away team is mirrored (line flips sign, price -> 1-p).
    const spreadNamesHome = (m: any) =>
      cfbNameKey(String(m?.yes_sub_title ?? "").split(/\s+wins\s+by\s+/i)[0] ?? "") === keyA;
    out.spread_ladder = buildLadder(
      spreadMarkets,
      (m) => {
        const floor = dollars(m?.floor_strike);
        if (floor === null) return null;
        return spreadNamesHome(m) ? -floor : floor;
      },
      (m, price) => (spreadNamesHome(m) ? price : 1 - price),
      (m) => !spreadNamesHome(m)
    );

    const totRung = pickLadderRung(totalMarkets);
    if (totRung) {
      out.total.line = dollars(totRung.m?.floor_strike);
      out.total.yes_price = totRung.price;
    }

    // Spread: "<Team> wins by over X.5". Reported HOME-perspective to match
    // the sim's convention (negative = home favored), so a rung naming the
    // away team flips sign.
    const sprRung = pickLadderRung(spreadMarkets);
    if (sprRung) {
      const floor = dollars(sprRung.m?.floor_strike);
      const who = cfbNameKey(String(sprRung.m?.yes_sub_title ?? "").split(/\s+wins\s+by\s+/i)[0] ?? "");
      if (floor !== null) out.spread.line = who === keyA ? -floor : floor;
      out.spread.yes_price = sprRung.price;
    }

    return out;
  });

  return {
    available: games.length > 0,
    reason: games.length ? undefined : "no_games_matched",
    updated,
    season,
    week,
    ...extra,
    matched: games.length,
    unmatched,
    // Named so a degraded feed is visible to whoever is looking at the JSON,
    // not just to the server log.
    degraded_series: failedSeries.length ? failedSeries : undefined,
    fee_params: await feeParamsP,
    games,
  };
}

// 45s TTL + in-flight coalescing, same discipline as the scoreboard cache.
const KALSHI_CACHE = new Map<string, { at: number; payload: KalshiPayload }>();
const KALSHI_INFLIGHT = new Map<string, Promise<KalshiPayload>>();

app.get(
  "/api/kalshi/cfb",
  asyncRoute(async (req: Request, res: Response) => {
    // "2026" or the FCS namespace "fcs-2026". Accepting only \d{4} here used
    // to be a silent trap: an fcs-2026 request fell back to "2026" and came
    // back with the FBS slate's prices keyed by FBS slugs, which the client
    // would then have shown against FCS games.
    const season = /^(?:fcs-)?\d{4}$/.test(String(req.query.season || ""))
      ? String(req.query.season)
      : "2026";
    const week = /^week\d{2}$/.test(String(req.query.week || "")) ? String(req.query.week) : "week00";
    const key = `${season}:${week}`;

    res.set("Cache-Control", "public, max-age=45");

    const hit = KALSHI_CACHE.get(key);
    if (hit && Date.now() - hit.at < KALSHI_TTL_MS) {
      res.json(hit.payload);
      return;
    }

    let work = KALSHI_INFLIGHT.get(key);
    if (!work) {
      work = buildKalshiCfb(season, week)
        .then((payload) => {
          KALSHI_CACHE.set(key, { at: Date.now(), payload });
          if (KALSHI_CACHE.size > 8) {
            const oldest = KALSHI_CACHE.keys().next().value;
            if (oldest !== undefined) KALSHI_CACHE.delete(oldest);
          }
          return payload;
        })
        .finally(() => KALSHI_INFLIGHT.delete(key));
      KALSHI_INFLIGHT.set(key, work);
    }

    try {
      res.json(await work);
    } catch (err: any) {
      console.error("[/api/kalshi/cfb] failed:", err?.message ?? err);
      // STALE-IF-ERROR: a transient upstream failure should not blank every
      // price on the page. The last good payload is worth far more than an
      // empty one for the minute it takes Kalshi to answer again, so serve
      // it (flagged `stale`) and only fall back to empty when we have never
      // had a good build for this week.
      const stale = KALSHI_CACHE.get(key);
      if (stale) {
        console.warn(`[/api/kalshi/cfb] serving stale payload for ${key} ` +
          `(${Math.round((Date.now() - stale.at) / 1000)}s old)`);
        res.json({ ...stale.payload, stale: true, reason: "upstream_unavailable" });
        return;
      }
      // Never throw at the client: an unavailable market feed just hides the row.
      res.json({
        available: false,
        reason: "upstream_unavailable",
        updated: new Date().toISOString(),
        season,
        week,
        games: [],
      });
    }
  })
);

// ----------------------------------------------------------------------------
// Men's college basketball (KXNCAAMB*) — same join, day-keyed slate.
//
// The CBB dataset (mvpeav/cbb-sims-<yr>, root <yr>/days/<YYYY-MM-DD>/) has
// the football index shape (teamA = HOME, ET `date`), and Kalshi's ticker
// date token equals that ET date, so the football join runs unchanged with
// a basketball name overlay (./cbbNames.ts) and no stat families.
// ----------------------------------------------------------------------------
async function ourCbbDayGames(season: string, day: string): Promise<SlateGame[]> {
  const m = season.match(/^cbb-(\d{4})$/);
  if (!m || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return [];
  const yr = m[1];
  const repo = `cbb-sims-${yr}`;
  if (!HF_ARCHIVE_REPOS.has(repo) && !HF_LIVE_REPOS.has(repo)) return [];
  try {
    const url = `https://huggingface.co/datasets/${HF_OWNER}/${repo}/resolve/main/${yr}/days/${day}/index.json`;
    const r = await fetchWithTimeout(url, { headers: { "user-agent": "monte-site-proxy" }, redirect: "follow" }, 12_000);
    if (!r.ok) return [];
    const j: any = await r.json();
    return (j?.games ?? [])
      .map((g: any) => ({
        slug: String(g?.slug ?? ""),
        teamA: String(g?.teamA ?? ""),
        teamB: String(g?.teamB ?? ""),
        date: g?.date ? String(g.date) : undefined,
      }))
      .filter((g: any) => g.slug && g.teamA && g.teamB);
  } catch {
    return [];
  }
}

export async function buildKalshiCbb(season: string, day: string): Promise<KalshiPayload> {
  return buildKalshiJoin({
    season,
    week: day,
    loadSlate: () => ourCbbDayGames(season, day),
    gameSeries: "KXNCAAMBGAME",
    totalSeries: "KXNCAAMBTOTAL",
    spreadSeries: "KXNCAAMBSPREAD",
    statSeries: {},
    nameKey: cbbNameKey,
    pairKey: cbbPairKeyOf,
    extra: { day },
  });
}

app.get(
  "/api/kalshi/cbb",
  asyncRoute(async (req: Request, res: Response) => {
    // Basketball namespace ("cbb-2027") + a slate DAY. Both are validated
    // strictly and a bad value is refused rather than defaulted: a default
    // would hand the client some other day's prices under its own slugs.
    const season = String(req.query.season || "");
    const day = String(req.query.day || "");
    if (!/^cbb-\d{4}$/.test(season) || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      res.status(400).json({ available: false, reason: "bad_request", updated: new Date().toISOString(), games: [] });
      return;
    }
    const key = `cbb:${season}:${day}`;

    res.set("Cache-Control", "public, max-age=45");

    const hit = KALSHI_CACHE.get(key);
    if (hit && Date.now() - hit.at < KALSHI_TTL_MS) {
      res.json(hit.payload);
      return;
    }

    let work = KALSHI_INFLIGHT.get(key);
    if (!work) {
      work = buildKalshiCbb(season, day)
        .then((payload) => {
          KALSHI_CACHE.set(key, { at: Date.now(), payload });
          if (KALSHI_CACHE.size > 8) {
            const oldest = KALSHI_CACHE.keys().next().value;
            if (oldest !== undefined) KALSHI_CACHE.delete(oldest);
          }
          return payload;
        })
        .finally(() => KALSHI_INFLIGHT.delete(key));
      KALSHI_INFLIGHT.set(key, work);
    }

    try {
      res.json(await work);
    } catch (err: any) {
      console.error("[/api/kalshi/cbb] failed:", err?.message ?? err);
      // STALE-IF-ERROR: a transient upstream failure should not blank every
      // price on the page. The last good payload is worth far more than an
      // empty one for the minute it takes Kalshi to answer again, so serve
      // it (flagged `stale`) and only fall back to empty when we have never
      // had a good build for this week.
      const stale = KALSHI_CACHE.get(key);
      if (stale) {
        console.warn(`[/api/kalshi/cbb] serving stale payload for ${key} ` +
          `(${Math.round((Date.now() - stale.at) / 1000)}s old)`);
        res.json({ ...stale.payload, stale: true, reason: "upstream_unavailable" });
        return;
      }
      // Never throw at the client: an unavailable market feed just hides the row.
      res.json({
        available: false,
        reason: "upstream_unavailable",
        updated: new Date().toISOString(),
        season,
        week: day,
        day,
        games: [],
      });
    }
  })
);

// ----------------------------------------------------------------------------
// DraftKings Predictions (DKeX) — a SECOND VENUE, read-only (owner 2026-10-12)
//
// GET /api/dk/cfb?season=&week=  -> per game: DK's event id + page URL and
// every listed CFB market with its side-specific book top (ask, ask incl. fee,
// bid, fee, depth at the ask, raw selection id). The Bets tab prints ONE chip
// per rung row — DK's fee-inclusive ask — linking to the event page so the
// owner places the trade BY HAND in their own logged-in browser.
//
// NOTHING HERE PLACES ANYTHING. DK's trade flow is a cookie session with
// GeoComply attestation and no public trading API; scripting it is what DK's
// terms prohibit (cfb-props-sim docs/ops/dk_predictions_api.md §5). This route
// only reads the two anonymous endpoints the public web client itself reads:
//
//   board  GET  sportsbook-nash.draftkings.com/.../leagueSubcategory/v1/markets
//               one call per subcategory, top=100 = the whole slate
//   book   POST predictions.draftkings.com/en/resource-route/calculate-trades-by-selections
//               ≤50 selection ids per call, both sides' book per ticker
//
// The Akamai gate is the web client's x-pe-* tags (no cookie, no login).
//
// SIDE SEMANTICS. Each board selection resolves to (ticker, tickerSide) and
// the book carries BOTH sides of that ticker, so a selection's own price is
// purchase[tickerSide]. Over/Under of one total and the two sides of one
// spread are ONE ticker — so only one selection of each such pair is
// resolved and its partner is the opposite side of the same answer (halves
// the fan-out). Moneylines are two tickers and resolve separately.
//
// SPREAD CONVENTION matches the Kalshi feed: `line` is HOME-perspective
// (negative = home favored). DK's selection `points` is that selection's own
// handicap, so a home selection's points IS the home line and an away
// selection at p sits on home line −p.
//
// FALLBACK. DK sits behind Akamai, which already blocks this host's egress
// for ESPN. When the live fetch fails the route reads the same event list
// from the HF dataset (<season>/weeks/<week>/dk_markets.json, published daily
// by cfb-props-sim scripts/dk_markets_publish.py from the local pullers) and
// marks the payload `source: "snapshot"` with its as-of time.
// ----------------------------------------------------------------------------

const DK_LEAGUE_ID = "87637"; // College Football on DK Predictions
const DK_BOARD_BASE =
  "https://sportsbook-nash.draftkings.com/sites/PREDICT/api/sportscontent" +
  "/controldata/home/leagueSubcategory/v1/markets";
const DK_BOOK_URL =
  "https://predictions.draftkings.com/en/resource-route/calculate-trades-by-selections";
const DK_TTL_MS = 60_000;
const DK_BOOK_BATCH = 50;     // 100 -> HTTP 500 (probed 2026-10-12)
const DK_BOOK_PARALLEL = 4;
/** Ladder rungs priced outside this band are not resolved: the Bets tab never
 *  shows a Kalshi rung that deep, and they are most of the alt ladders. */
const DK_P_LO = 0.03;
const DK_P_HI = 0.97;

const DK_SUBCATS: Record<string, string> = {
  "4518": "game_lines",
  "13195": "alt_spread",
  "13196": "alt_total",
  "4631": "halves",
  "4632": "quarters",
  "16719": "team_totals",
  "12438": "anytime_td",
};

const DK_HEADERS: Record<string, string> = {
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36",
  accept: "application/json",
  origin: "https://predictions.draftkings.com",
  referer: "https://predictions.draftkings.com/",
  "x-pe-cn": "predict-web",
  "x-pe-cv": "1.12.0",
  "x-pe-ep": "PR",
  "x-pe-loc": "US-GA",
};

/** One side of one DK contract, dollars per $1 contract. */
type DkQuote = {
  sel: string;
  ticker: string;
  side: "yes" | "no";
  ask: number | null;
  /** What a buy actually costs per contract: ask + DK's technology fee. */
  ask_fee: number | null;
  bid: number | null;
  fee: number | null;
  /** Shares available at the ask. */
  depth: number | null;
};
type DkLineRung = { line: number; main?: boolean; [side: string]: any };
type DkPeriod = {
  moneyline: { home: DkQuote | null; away: DkQuote | null };
  /** Home-perspective line; quotes keyed home / away. */
  spread: DkLineRung[];
  /** quotes keyed over / under. */
  total: DkLineRung[];
};
/** One DK event, before it is joined to our slate. The HF snapshot file holds
 *  exactly a list of these, so live and fallback share the join below. */
type DkEvent = {
  event_id: string;
  event_seo: string | null;
  url: string;
  start: string | null;
  status: string | null;
  home: string;
  away: string;
  game: DkPeriod;
  first_half: DkPeriod;
  first_quarter: DkPeriod;
  /** quotes keyed over / under, per team. */
  team_total: { home: DkLineRung[]; away: DkLineRung[] };
  anytime_td: { player: string; quote: DkQuote }[];
};
type DkGame = DkEvent & { slug: string };
type DkPayload = {
  available: boolean;
  reason?: string;
  updated: string;
  season: string;
  week: string;
  source?: "live" | "snapshot";
  /** As-of of the prices (pull time) — the snapshot can be hours old. */
  as_of?: string;
  matched?: number;
  unmatched?: string[];
  stale?: boolean;
  games: DkGame[];
};

const dkUrlFor = (seo: string | null, id: string) =>
  seo
    ? `https://predictions.draftkings.com/en/event/${seo}/${id}`
    : `https://predictions.draftkings.com/en/event/${id}`;

async function dkBoardSub(sub: string): Promise<{ events: any[]; markets: any[]; selections: any[] }> {
  const eq = `$filter=leagueId eq '${DK_LEAGUE_ID}' AND clientMetadata/Subcategories/any(s: s/Id eq '${sub}')`;
  const mq = `$filter=clientMetadata/subCategoryId eq '${sub}' AND tags/all(t: t ne 'SportcastBetBuilder')`;
  const out = { events: [] as any[], markets: [] as any[], selections: [] as any[] };
  let cursor: string | null = null;
  for (let page = 0; page < 10; page++) {
    let url =
      `${DK_BOARD_BASE}?isBatchable=false&eventsQuery=${encodeURIComponent(eq)}` +
      `&marketsQuery=${encodeURIComponent(mq)}&include=Events&entity=events&top=100`;
    if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
    const r = await fetchWithTimeout(url, { headers: DK_HEADERS }, 15_000);
    if (!r.ok) throw new Error(`dk board ${sub} -> HTTP ${r.status}`);
    const j: any = await r.json();
    out.events.push(...(j?.events ?? []));
    out.markets.push(...(j?.markets ?? []));
    out.selections.push(...(j?.selections ?? []));
    cursor = j?.nextCursor ?? null;
    if (!cursor) break;
  }
  return out;
}

async function dkBookBatch(ids: string[]): Promise<any[]> {
  const r = await fetchWithTimeout(
    DK_BOOK_URL,
    {
      method: "POST",
      headers: { ...DK_HEADERS, "content-type": "application/json" },
      body: JSON.stringify({ selectionIds: ids, intent: "purchase" }),
    },
    20_000
  );
  if (!r.ok) throw new Error(`dk book -> HTTP ${r.status}`);
  const j: any = await r.json();
  return Array.isArray(j?.resolvedSelections) ? j.resolvedSelections : [];
}

const dkNum = (v: any): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** A selection's quote on `side` of the resolved ticker. */
function dkQuoteFrom(sel: string, session: any, side: "yes" | "no"): DkQuote | null {
  const ticker = String(session?.ticker ?? "");
  const p = session?.pricingData?.purchase?.[side];
  if (!ticker || !p) return null;
  return {
    sel, ticker, side,
    ask: dkNum(p.askPrice),
    ask_fee: dkNum(p.sharePriceWithFeesInDollars),
    bid: dkNum(p.bidPrice),
    fee: dkNum(p.totalFeesPerContract),
    depth: dkNum(p.maxAvailableShares),
  };
}

const emptyPeriod = (): DkPeriod => ({ moneyline: { home: null, away: null }, spread: [], total: [] });

type DkSlot = {
  sel: string;
  ev: string;
  period: "game" | "first_half" | "first_quarter";
  family: "ml" | "spread" | "total" | "tt" | "td";
  side: string;
  line: number | null;
  main: boolean;
  pair: string | null;
  p: number | null;
  teamRole?: "home" | "away";
  player?: string;
};

/** Board + book -> DkEvent[]. Throws when DK refuses the board outright. */
async function buildDkEventsLive(): Promise<DkEvent[]> {
  const subs = Object.keys(DK_SUBCATS);
  const settled = await Promise.allSettled(subs.map((s) => dkBoardSub(s)));
  if (!settled.some((r) => r.status === "fulfilled")) {
    throw new Error((settled[0] as PromiseRejectedResult).reason?.message ?? "board unavailable");
  }
  settled.forEach((r, i) => {
    if (r.status === "rejected") console.error(`[dk] board ${subs[i]} failed:`, r.reason?.message ?? r.reason);
  });

  const events = new Map<string, any>();
  const markets = new Map<string, any>();
  const sels: { s: any; sub: string }[] = [];
  settled.forEach((r, i) => {
    if (r.status !== "fulfilled") return;
    for (const e of r.value.events) events.set(String(e.id), e);
    for (const m of r.value.markets) markets.set(String(m.id), m);
    for (const s of r.value.selections) sels.push({ s, sub: DK_SUBCATS[subs[i]] });
  });

  // Classify every selection into (event, period, family, line, side).
  const slots: DkSlot[] = [];
  for (const { s, sub } of sels) {
    const m = markets.get(String(s?.marketId));
    if (!m) continue;
    const ev = String(m?.eventId ?? "");
    const sel = String(s?.id ?? "");
    if (!events.has(ev) || !sel) continue;
    const mtype = String(m?.marketType?.name ?? m?.name ?? "");
    const period: DkSlot["period"] = /1st Half/i.test(mtype)
      ? "first_half" : /1st Quarter/i.test(mtype) ? "first_quarter" : "game";
    const outcome = String(s?.outcomeType ?? "");
    const pts = dkNum(s?.points);
    const main = Array.isArray(s?.tags) && s.tags.includes("MainPointLine");
    const tOdds = dkNum(s?.trueOdds);
    const p = tOdds && tOdds > 0 ? 1 / tOdds : null;
    const base = { sel, ev, period, main, p };
    if (sub === "anytime_td") {
      slots.push({ ...base, family: "td", side: "yes", line: null, pair: null,
        player: String(s?.label ?? s?.participants?.[0]?.name ?? "") });
    } else if (/Team Total/i.test(mtype)) {
      const role = /^Home/i.test(mtype) ? "home" : /^Away/i.test(mtype) ? "away" : null;
      if (!role || pts === null || (outcome !== "Over" && outcome !== "Under")) continue;
      slots.push({ ...base, family: "tt", teamRole: role, side: outcome.toLowerCase(),
        line: pts, pair: `${m.id}|${pts}` });
    } else if (/Moneyline/i.test(mtype)) {
      if (outcome !== "Home" && outcome !== "Away") continue;
      slots.push({ ...base, family: "ml", side: outcome.toLowerCase(), line: null, pair: null });
    } else if (/Spread/i.test(mtype)) {
      if (pts === null || (outcome !== "Home" && outcome !== "Away")) continue;
      const homeLine = outcome === "Home" ? pts : -pts;
      slots.push({ ...base, family: "spread", side: outcome.toLowerCase(), line: homeLine,
        pair: `${m.id}|${homeLine}` });
    } else if (/Total/i.test(mtype)) {
      if (pts === null || (outcome !== "Over" && outcome !== "Under")) continue;
      slots.push({ ...base, family: "total", side: outcome.toLowerCase(), line: pts,
        pair: `${m.id}|${pts}` });
    }
  }

  // Which selections to resolve: one representative per pair (the home /
  // over side), only inside the price band unless it is a main line; every
  // moneyline and TD selection.
  const pairs = new Map<string, DkSlot[]>();
  for (const sl of slots) if (sl.pair) {
    const a = pairs.get(sl.pair);
    if (a) a.push(sl); else pairs.set(sl.pair, [sl]);
  }
  const toResolve: DkSlot[] = [];
  for (const sl of slots) {
    if (!sl.pair) { toResolve.push(sl); continue; }
    const grp = pairs.get(sl.pair)!;
    const rep = grp.find((x) => x.side === "home" || x.side === "over") ?? grp[0];
    if (rep !== sl) continue;
    const inBand = grp.some((x) => x.p !== null && x.p >= DK_P_LO && x.p <= DK_P_HI);
    if (grp.some((x) => x.main) || inBand) toResolve.push(sl);
  }

  const ids = toResolve.map((x) => x.sel);
  const sessions = new Map<string, any>();
  const batches: string[][] = [];
  for (let i = 0; i < ids.length; i += DK_BOOK_BATCH) batches.push(ids.slice(i, i + DK_BOOK_BATCH));
  let failed = 0;
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(DK_BOOK_PARALLEL, batches.length) }, async () => {
    while (next < batches.length) {
      const b = batches[next++];
      try {
        const res = await dkBookBatch(b);
        // The resolver answers in request order.
        b.forEach((id, k) => { if (res[k]?.session) sessions.set(id, res[k].session); });
      } catch (err: any) {
        failed++;
        if (failed === 1) console.error("[dk] book batch failed:", err?.message ?? err);
      }
    }
  }));
  if (!sessions.size) throw new Error(`dk book unavailable (${failed}/${batches.length} batches failed)`);
  if (failed) console.warn(`[dk] ${failed}/${batches.length} book batches failed; those rungs are absent`);

  // Assemble per event.
  const out = new Map<string, DkEvent>();
  const evOf = (id: string): DkEvent => {
    const have = out.get(id);
    if (have) return have;
    const raw = events.get(id);
    const parts: any[] = raw?.participants ?? [];
    const role = (r: string) => String(parts.find((p) => p?.venueRole === r)?.name ?? "");
    const seo = raw?.seoIdentifier ? String(raw.seoIdentifier) : null;
    const e: DkEvent = {
      event_id: id, event_seo: seo, url: dkUrlFor(seo, id),
      start: raw?.startEventDate ?? null, status: raw?.status ?? null,
      home: role("Home"), away: role("Away"),
      game: emptyPeriod(), first_half: emptyPeriod(), first_quarter: emptyPeriod(),
      team_total: { home: [], away: [] }, anytime_td: [],
    };
    out.set(id, e);
    return e;
  };
  const upsertRung = (arr: DkLineRung[], line: number, main: boolean): DkLineRung => {
    let r = arr.find((x) => x.line === line);
    if (!r) { r = { line }; arr.push(r); }
    if (main) r.main = true;
    return r;
  };

  for (const rep of toResolve) {
    const session = sessions.get(rep.sel);
    if (!session) continue;
    const repSide: "yes" | "no" = session?.tickerSide === "no" ? "no" : "yes";
    const e = evOf(rep.ev);
    if (rep.family === "td") {
      const q = dkQuoteFrom(rep.sel, session, repSide);
      if (q) e.anytime_td.push({ player: rep.player ?? "", quote: q });
      continue;
    }
    if (rep.family === "ml") {
      const q = dkQuoteFrom(rep.sel, session, repSide);
      if (q) e[rep.period].moneyline[rep.side as "home" | "away"] = q;
      continue;
    }
    // Paired families: fill both sides from the ONE answer.
    const grp = pairs.get(rep.pair!) ?? [rep];
    const main = grp.some((x) => x.main);
    const rung = rep.family === "tt"
      ? upsertRung(e.team_total[rep.teamRole!], rep.line!, main)
      : upsertRung(e[rep.period][rep.family as "spread" | "total"], rep.line!, main);
    for (const x of grp) {
      const side: "yes" | "no" = x === rep ? repSide : repSide === "yes" ? "no" : "yes";
      const q = dkQuoteFrom(x.sel, session, side);
      if (q) rung[x.side] = q;
    }
  }

  // Main lines only for halves/quarters (the chip never reads their ladders);
  // everything sorted by line.
  for (const e of out.values()) {
    for (const per of [e.first_half, e.first_quarter]) {
      if (per.spread.some((r) => r.main)) per.spread = per.spread.filter((r) => r.main);
      if (per.total.some((r) => r.main)) per.total = per.total.filter((r) => r.main);
    }
    for (const per of [e.game, e.first_half, e.first_quarter]) {
      per.spread.sort((a, b) => a.line - b.line);
      per.total.sort((a, b) => a.line - b.line);
    }
    e.team_total.home.sort((a, b) => a.line - b.line);
    e.team_total.away.sort((a, b) => a.line - b.line);
  }
  return [...out.values()].filter((e) => e.home && e.away);
}

/** The board is slate-independent: one build serves every season/week key. */
let DK_EVENTS_CACHE: { at: number; events: DkEvent[] } | null = null;
let DK_EVENTS_INFLIGHT: Promise<DkEvent[]> | null = null;
function dkEventsLiveCached(): Promise<DkEvent[]> {
  if (DK_EVENTS_CACHE && Date.now() - DK_EVENTS_CACHE.at < DK_TTL_MS) {
    return Promise.resolve(DK_EVENTS_CACHE.events);
  }
  if (!DK_EVENTS_INFLIGHT) {
    DK_EVENTS_INFLIGHT = buildDkEventsLive()
      .then((events) => { DK_EVENTS_CACHE = { at: Date.now(), events }; return events; })
      .finally(() => { DK_EVENTS_INFLIGHT = null; });
  }
  return DK_EVENTS_INFLIGHT;
}

/** The daily snapshot cfb-props-sim publishes for when DK refuses this host. */
async function dkEventsSnapshot(
  season: string, week: string,
): Promise<{ events: DkEvent[]; as_of: string | null } | null> {
  const repo = `cfb-sims-${season}`;
  if (!HF_LIVE_REPOS.has(repo)) return null;
  const url = `https://huggingface.co/datasets/${HF_OWNER}/${repo}/resolve/main/${season}/weeks/${week}/dk_markets.json`;
  try {
    const r = await fetchWithTimeout(url, { headers: { "user-agent": "monte-site-proxy" }, redirect: "follow" }, 12_000);
    if (!r.ok) return null;
    const j: any = await r.json();
    const events = Array.isArray(j?.events) ? (j.events as DkEvent[]) : [];
    return events.length ? { events, as_of: j?.as_of ? String(j.as_of) : null } : null;
  } catch {
    return null;
  }
}

/** Swap home/away on one event (spread lines re-signed). */
function dkFlip(e: DkEvent): DkEvent {
  const per = (p: DkPeriod): DkPeriod => ({
    moneyline: { home: p.moneyline.away, away: p.moneyline.home },
    spread: p.spread
      .map((r) => ({ ...r, line: -r.line, home: r.away, away: r.home }))
      .sort((a, b) => a.line - b.line),
    total: p.total,
  });
  return {
    ...e, home: e.away, away: e.home,
    game: per(e.game), first_half: per(e.first_half), first_quarter: per(e.first_quarter),
    team_total: { home: e.team_total.away, away: e.team_total.home },
  };
}

async function buildDkCfb(season: string, week: string): Promise<DkPayload> {
  const updated = new Date().toISOString();
  const ours = await ourWeekGames(season, week);
  if (!ours.length) return { available: false, reason: "no_slate", updated, season, week, games: [] };

  let events: DkEvent[];
  let source: "live" | "snapshot" = "live";
  let as_of: string | undefined = updated;
  try {
    events = await dkEventsLiveCached();
  } catch (err: any) {
    console.warn("[dk] live board unavailable:", err?.message ?? err, "- trying the HF snapshot");
    const snap = await dkEventsSnapshot(season, week);
    if (!snap) return { available: false, reason: "upstream_unavailable", updated, season, week, games: [] };
    events = snap.events;
    source = "snapshot";
    as_of = snap.as_of ?? undefined;
  }

  // Same join as the Kalshi feed: unordered team pair; nearest kickoff when a
  // pair repeats (the board can carry a later week's listing too).
  const byPair = new Map<string, DkEvent[]>();
  for (const e of events) {
    const k = pairKeyOf(e.home, e.away);
    const a = byPair.get(k);
    if (a) a.push(e); else byPair.set(k, [e]);
  }
  const games: DkGame[] = [];
  const unmatched: string[] = [];
  for (const g of ours) {
    const cands = byPair.get(pairKeyOf(g.teamA, g.teamB)) ?? [];
    let best: DkEvent | undefined = cands[0];
    if (cands.length > 1 && g.date) {
      const t = Date.parse(`${g.date}T16:00:00Z`);
      const dist = (e: DkEvent) => Math.abs(Date.parse(String(e.start)) - t) || 0;
      best = cands.reduce((a, b) => (dist(a) <= dist(b) ? a : b));
    }
    if (!best) { unmatched.push(`${g.teamB} @ ${g.teamA}`); continue; }
    // Our teamA is HOME. A neutral-site listing DK flipped is swapped here so
    // the client can trust home = teamA everywhere.
    const flipped = cfbNameKey(best.home) !== cfbNameKey(g.teamA);
    games.push({ ...(flipped ? dkFlip(best) : best), slug: g.slug });
  }
  if (unmatched.length) {
    console.log(`[dk] ${games.length}/${ours.length} matched; unmatched: ${unmatched.join(" | ")}`);
  }
  return {
    available: games.length > 0,
    reason: games.length ? undefined : "no_games_matched",
    updated, season, week, source, as_of,
    matched: games.length, unmatched, games,
  };
}

const DK_CACHE = new Map<string, { at: number; payload: DkPayload }>();
const DK_INFLIGHT = new Map<string, Promise<DkPayload>>();

app.get(
  "/api/dk/cfb",
  asyncRoute(async (req: Request, res: Response) => {
    const season = /^(?:fcs-)?\d{4}$/.test(String(req.query.season || ""))
      ? String(req.query.season)
      : "2026";
    const week = /^week\d{2}$/.test(String(req.query.week || "")) ? String(req.query.week) : "week00";
    const key = `${season}:${week}`;
    res.set("Cache-Control", "public, max-age=60");

    const hit = DK_CACHE.get(key);
    if (hit && Date.now() - hit.at < DK_TTL_MS) { res.json(hit.payload); return; }

    let work = DK_INFLIGHT.get(key);
    if (!work) {
      work = buildDkCfb(season, week)
        .then((payload) => {
          DK_CACHE.set(key, { at: Date.now(), payload });
          if (DK_CACHE.size > 8) {
            const oldest = DK_CACHE.keys().next().value;
            if (oldest !== undefined) DK_CACHE.delete(oldest);
          }
          return payload;
        })
        .finally(() => DK_INFLIGHT.delete(key));
      DK_INFLIGHT.set(key, work);
    }
    try {
      res.json(await work);
    } catch (err: any) {
      // Log, never throw at the client: no DK feed just means no DK chips.
      console.error("[/api/dk/cfb] failed:", err?.message ?? err);
      const stale = DK_CACHE.get(key);
      if (stale) { res.json({ ...stale.payload, stale: true }); return; }
      res.json({
        available: false, reason: "upstream_unavailable",
        updated: new Date().toISOString(), season, week, games: [],
      });
    }
  })
);

// ----------------------------------------------------------------------------
// Static React build
// ----------------------------------------------------------------------------

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const staticDir = path.resolve(__dirname, "../../dist");

// ============================================================================
// My-Kalshi portfolio portal (password-gated, PASSWORD = ACCOUNT)
//
// Resting orders + fills on the NCAAF market families, so the scoreboard can
// pin and badge the games the logged-in trader has money on. This deliberately
// amends the older "no credentials anywhere in this repo" stance (user
// decision 2026-08-26): credentials are still never in CODE — they arrive only
// through deployment env vars.
//
// MULTI-ACCOUNT (user decision 2026-08-31, "get Roth trading"): the portal
// serves MORE THAN ONE Kalshi account, and the LOGIN PASSWORD IS the account
// selector — each password maps to exactly one account, and a session only
// ever sees and trades the account its password names. The registry mirrors
// kalshi-rfq's config/accounts.json env_suffix convention:
//
//   base account (the owner, suffix ""):
//     CFB_PORTAL_PASSWORD       login password  (CFB_PORTFOLIO_TOKEN = alias)
//     KALSHI_API_KEY_ID         the API key id
//     KALSHI_PRIVATE_KEY_PATH   path to the PEM — THE production pattern
//                               (owner-proven): upload the key as a host
//                               Secret File and point here, e.g.
//                               KALSHI_PRIVATE_KEY_PATH=/etc/secrets/kalshi.pem.
//                               Inline PEMs in env vars mangle newlines.
//     KALSHI_PRIVATE_KEY        inline PEM fallback ("\n"-escaped)
//     CFB_ORDERS_LIVE           "1" = order entry live (else dry-run staged)
//
//   every additional account (suffix _X, discovered from its password var):
//     CFB_PORTAL_PASSWORD_X, KALSHI_API_KEY_ID_X, KALSHI_PRIVATE_KEY_PATH_X
//     (or KALSHI_PRIVATE_KEY_X inline), CFB_ORDERS_LIVE_X — an added account
//     is STAGED (dry-run) until ITS OWN flag says "1". Deliberately NOT
//     inherited from the base flag: the base is live in production, and a
//     freshly added trader going live as a side effect of four env vars
//     landing is exactly the accident staging exists to prevent. Going live
//     is its own, separate, deliberate env change.
//     e.g. ROTH: CFB_PORTAL_PASSWORD_ROTH + KALSHI_API_KEY_ID_ROTH +
//     KALSHI_PRIVATE_KEY_PATH_ROTH=/etc/secrets/kalshi_roth.pem.
//
// No accounts configured means the route family answers 503, never a stack
// trace and never an open portal. The token check is timing-safe and runs
// against EVERY registered password on every attempt (no early exit), so
// response time does not say which passwords exist. This route family is
// where order entry lives, so the auth gate sits BEFORE every mutating
// endpoint.
// ============================================================================

/** One Kalshi account the portal can serve. `key` is the lazy-loaded private
 *  key: undefined = not tried yet, null = tried and unavailable. */
type PortalAccount = {
  id: string;         // "mp" for the base account, else the env suffix, lowercased
  label: string;      // client-facing name, shown in the My Book header
  password: string;   // this account's portal login
  keyId: string;
  pemInline: string;
  pemPath: string;
  key?: crypto.KeyObject | null;
  ordersLive: boolean;
};

// Login secrets are PASSWORDS OF THE TRADER'S CHOOSING (user 2026-08-26: a
// random token is unusable at login time). A human-chosen password is
// guessable in a way a token is not, so failures rate-limit: 5 consecutive
// misses lock the whole route family for 60s (a handful of humans — a
// legitimate user never hits that; a script does immediately).
function portalBuildAccounts(): PortalAccount[] {
  const out: PortalAccount[] = [];
  const baseLive = process.env.CFB_ORDERS_LIVE === "1";
  const basePw =
    process.env.CFB_PORTAL_PASSWORD || process.env.CFB_PORTFOLIO_TOKEN || "";
  if (basePw) {
    out.push({
      id: "mp", label: "MVPeav", password: basePw,
      keyId: process.env.KALSHI_API_KEY_ID || "",
      pemInline: process.env.KALSHI_PRIVATE_KEY || "",
      pemPath: process.env.KALSHI_PRIVATE_KEY_PATH || "",
      ordersLive: baseLive,
    });
  }
  // Suffixed accounts, discovered from their password var — adding one is
  // env-only, no code edit, same contract as the RFQ account registry.
  for (const k of Object.keys(process.env).sort()) {
    const m = k.match(/^CFB_PORTAL_PASSWORD_([A-Z0-9]+)$/);
    const pw = m ? process.env[k] || "" : "";
    if (!m || !pw) continue;
    const sfx = `_${m[1]}`;
    const acct: PortalAccount = {
      id: m[1].toLowerCase(), label: m[1], password: pw,
      keyId: process.env[`KALSHI_API_KEY_ID${sfx}`] || "",
      pemInline: process.env[`KALSHI_PRIVATE_KEY${sfx}`] || "",
      pemPath: process.env[`KALSHI_PRIVATE_KEY_PATH${sfx}`] || "",
      // Staged until ITS OWN flag flips — never inherited (see header).
      ordersLive: process.env[`CFB_ORDERS_LIVE${sfx}`] === "1",
    };
    // A shared password cannot select an account. Refuse to REGISTER the
    // later one (boot-visible, loud) rather than silently serving whichever
    // matched first at login time.
    if (out.some((a) => a.password === acct.password)) {
      console.error(
        `[portal] account ${acct.label} DROPPED: its password duplicates an ` +
        "earlier account's — every portal password must be unique");
      continue;
    }
    out.push(acct);
  }
  return out;
}
const PORTAL_ACCOUNTS = portalBuildAccounts();
if (PORTAL_ACCOUNTS.length) {
  console.log("[portal] accounts registered:",
    PORTAL_ACCOUNTS.map((a) => `${a.id}${a.ordersLive ? " (orders LIVE)" : " (staged)"}`).join(", "));
}

// FRIEND PAIRS — mutual read-only visibility ("see what your friend takes",
// owner ask 2026-09-01, full stakes + P&L by owner decision). CFB_FRIENDS
// lists id:id pairs ("mp:roth,mp:tp"); UNSET defaults to mp:roth when both
// are registered (the pair the feature shipped for) — set CFB_FRIENDS=""
// to run with none. Pairs are symmetric. Read-only BY CONSTRUCTION: the
// friend route reuses the same cached payload builders the account's own
// reads use and registers no write surface — order entry stays gated to the
// session's own account, untouched. This is the ONE sanctioned crossing of
// the portal's account-isolation line; anything wider needs its own review.
const PORTAL_FRIENDS = new Map<string, string[]>();
{
  const raw = process.env.CFB_FRIENDS ?? "mp:roth";
  const have = new Set(PORTAL_ACCOUNTS.map((a) => a.id));
  for (const pair of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    const [a, b] = pair.split(":").map((s) => (s || "").trim().toLowerCase());
    if (!a || !b || a === b || !have.has(a) || !have.has(b)) {
      // The default pair staying dark (e.g. ROTH not configured yet) is
      // normal staging, not a config error — only warn on an EXPLICIT env.
      if (process.env.CFB_FRIENDS !== undefined) {
        console.warn(`[portal] friend pair "${pair}" DROPPED (malformed or unknown account id)`);
      }
      continue;
    }
    if (!(PORTAL_FRIENDS.get(a) ?? []).includes(b)) {
      PORTAL_FRIENDS.set(a, [...(PORTAL_FRIENDS.get(a) ?? []), b]);
    }
    if (!(PORTAL_FRIENDS.get(b) ?? []).includes(a)) {
      PORTAL_FRIENDS.set(b, [...(PORTAL_FRIENDS.get(b) ?? []), a]);
    }
  }
  if (PORTAL_FRIENDS.size) {
    console.log("[portal] friend pairs:",
      [...PORTAL_FRIENDS.entries()].map(([k, v]) => `${k}<->${v.join("+")}`).join(", "));
  }
}
// Public market-data calls sign with the FIRST account that has creds (see
// kalshiJson) — one rate bucket, account-independent data. Falls back to a
// creds-only pseudo-account when Kalshi env creds exist WITHOUT a portal
// password (the pre-portal deployment shape): market-data signing predates
// the portal and must not stop working because no login is configured. The
// pseudo-account is NOT in PORTAL_ACCOUNTS — an empty password must never be
// loggable-into (an empty x-cfb-token would timing-safe-match it).
marketSignerAcct =
  PORTAL_ACCOUNTS.find((a) => a.keyId && (a.pemInline || a.pemPath)) ??
  (process.env.KALSHI_API_KEY_ID
    ? {
        id: "mp", label: "MVPeav", password: "",
        keyId: process.env.KALSHI_API_KEY_ID,
        pemInline: process.env.KALSHI_PRIVATE_KEY || "",
        pemPath: process.env.KALSHI_PRIVATE_KEY_PATH || "",
        ordersLive: false,
      }
    : null);
// ============================================================================
// ACCOUNTS — Supabase JWT verification and the app_orders mirror
//
// See docs/ACCOUNTS_DESIGN.md. Three rules govern everything below:
//
//  1. FEATURE-FLAGGED BY ENV. Without SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY
//     `supa` is null, `supabaseAuth` sets no user, `CFB_PORTAL_OWNERS` names
//     nobody, and every route in this file behaves EXACTLY as it did before
//     accounts existed — the legacy `x-cfb-token` password is then the only
//     way in, which is also the cutover state the owner trades in today.
//  2. TRADING AUTHORITY IS UNCHANGED. A verified user is not a trader. Only a
//     uid listed in CFB_PORTAL_OWNERS ("mp:<uuid>,roth:<uuid>") resolves to a
//     PortalAccount, and it resolves to THAT account and no other — the same
//     one-session-one-account isolation the password gives.
//  3. A SUPABASE FAILURE NEVER COSTS AN ORDER. The app_orders mirror is
//     written after the fact, asynchronously, retried once and then logged.
//     The JSONL audit line is still the durable record; this table is the
//     attributable, queryable copy.
// ============================================================================

// `blog`: the writers' desk roles from app_metadata.blog (only the service role can set app_metadata). 2026-10-21.
type SupaUser = { id: string; email: string | null; blog?: Record<string, unknown> | null };

const SUPABASE_URL = process.env.SUPABASE_URL || "";
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const supa: SupabaseClient | null =
  SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY
    ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
      })
    : null;

/** uid -> portal account id. Empty (and accounts unreachable) unless the env
 *  names them; a uid pointing at an account that is not registered is dropped
 *  loudly at boot rather than failing at login time. */
const PORTAL_OWNER_UIDS = new Map<string, string>();
{
  const raw = process.env.CFB_PORTAL_OWNERS || "";
  const have = new Set(PORTAL_ACCOUNTS.map((a) => a.id));
  for (const entry of raw.split(",").map((x) => x.trim()).filter(Boolean)) {
    const i = entry.indexOf(":");
    const id = (i < 0 ? "" : entry.slice(0, i)).trim().toLowerCase();
    const uid = (i < 0 ? "" : entry.slice(i + 1)).trim();
    if (!id || !uid || !have.has(id)) {
      console.warn(`[accounts] CFB_PORTAL_OWNERS entry "${entry}" DROPPED ` +
                   "(malformed, or names an unregistered account)");
      continue;
    }
    PORTAL_OWNER_UIDS.set(uid, id);
  }
}
if (supa) {
  console.log("[accounts] Supabase configured; portal owners:",
    PORTAL_OWNER_UIDS.size
      ? [...PORTAL_OWNER_UIDS.values()].join(", ")
      : "none (password login only)");
}

/** Verified tokens, keyed by a HASH of the token (never the token itself) so a
 *  heap dump or a stray log line cannot hand someone a live session. 60s TTL:
 *  long enough that a busy page costs one Auth call, short enough that a
 *  signed-out or deleted user stops being served within a minute. */
const SUPA_TOKEN_TTL_MS = 60_000;
const SUPA_TOKEN_CACHE_MAX = 500;
const supaTokenCache = new Map<string, { at: number; user: SupaUser | null }>();

async function supaVerify(jwt: string): Promise<SupaUser | null> {
  if (!supa || !jwt) return null;
  const k = crypto.createHash("sha256").update(jwt).digest("hex");
  const hit = supaTokenCache.get(k);
  if (hit && Date.now() - hit.at < SUPA_TOKEN_TTL_MS) return hit.user;
  let user: SupaUser | null = null;
  try {
    const { data, error } = await supa.auth.getUser(jwt);
    if (!error && data?.user) {
      const blog = (data.user.app_metadata as Record<string, unknown> | undefined)?.blog;
      user = { id: data.user.id, email: data.user.email ?? null,
               blog: blog && typeof blog === "object" && !Array.isArray(blog) ? (blog as Record<string, unknown>) : null };
    }
  } catch (err: any) {
    // A verification OUTAGE is not a rejection: do not cache it, so the next
    // request retries instead of locking a real user out for a minute.
    console.warn("[accounts] auth.getUser failed:", err?.message ?? err);
    return null;
  }
  if (supaTokenCache.size >= SUPA_TOKEN_CACHE_MAX) supaTokenCache.clear();
  supaTokenCache.set(k, { at: Date.now(), user });
  return user;
}

/**
 * Reads `Authorization: Bearer <jwt>` and, when it verifies, hangs the user on
 * the request. It NEVER rejects: authorisation is `portalGate`'s decision, and
 * a middleware that 401s would change the answer for every unauthenticated
 * read this family already serves on a password alone.
 */
async function supabaseAuth(req: Request, _res: Response, next: NextFunction) {
  if (!supa) { next(); return; }
  const h = String(req.header("authorization") || "");
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  if (m) {
    try { (req as any).supaUser = await supaVerify(m[1].trim()); }
    catch { /* never block a request on the accounts layer */ }
  }
  next();
}
// Mounted BEFORE any /api/portfolio route is registered, so portalGate can
// read the verified user synchronously.
app.use("/api/portfolio", supabaseAuth);

/** The verified user on a request, or null. */
function supaUserOf(req: Request): SupaUser | null {
  return ((req as any).supaUser as SupaUser | null) ?? null;
}

// ============================================================================
// USER-LINKED KALSHI ACCOUNTS — a signed-in user trading their OWN account
//
// Owner decision 2026-09-08. Until now the only traders were the env-declared
// PORTAL_ACCOUNTS (a password, or a uid named in CFB_PORTAL_OWNERS). A user
// may now link their own Kalshi API key from the dashboard, and every rail in
// this file then applies to them unchanged, keyed by the account id
// `u:<uid>`.
//
// FIVE rules, each of which is a way to lose someone else's money if it is
// wrong:
//
//  1. THE PEM IS ENCRYPTED AT REST AND NEVER LEAVES THE SERVER. AES-256-GCM
//     under KALSHI_CRED_SECRET (base64, 32 bytes), a fresh 12-byte IV per
//     write. No route returns it, in any form, to anyone — not even its
//     owner. The key id is returned MASKED (last 4).
//  2. NO SECRET, NO FEATURE. Without KALSHI_CRED_SECRET (or without Supabase)
//     the linking endpoints answer 503 and NOTHING else in this file changes:
//     no dynamic accounts exist, so the portal is exactly the env-declared
//     one it has always been.
//  3. A LINK IS PROVEN BEFORE IT IS STORED. The PEM must parse, and the pair
//     must fetch that account's own Kalshi balance. An unproven key would
//     otherwise sit in the database looking linked and fail at the worst
//     possible moment — the first order.
//  4. EVERY LINKED USER IS DRY-RUN until the owner flips ONE env switch
//     (CFB_ORDERS_LIVE_USERS=1), exactly like a new suffixed account waits on
//     its own CFB_ORDERS_LIVE_<SFX>. Staging is never inherited by accident.
//  5. CFB_PORTAL_OWNERS STILL WINS. A uid named there resolves to that
//     env-declared account and its credentials, whatever else it may have
//     linked — the owner's book must never be reachable through a row in a
//     table.
//
// The KeyObject is cached in memory per uid for 10 minutes. The PEM TEXT is
// never cached: it exists as a string for the few lines between decryption
// and crypto.createPrivateKey, and nowhere else.
// ============================================================================

const CRED_SECRET: Buffer | null = (() => {
  const raw = (process.env.KALSHI_CRED_SECRET || "").trim();
  if (!raw) return null;
  let b: Buffer;
  try { b = Buffer.from(raw, "base64"); } catch { b = Buffer.alloc(0); }
  if (b.length !== 32) {
    console.error("[link] KALSHI_CRED_SECRET is not 32 base64 bytes — " +
                  "user Kalshi linking stays DISABLED");
    return null;
  }
  return b;
})();
/** Linking is only possible with BOTH halves: a place to put the row and a
 *  key to encrypt it with. */
const LINK_ENABLED = Boolean(supa && CRED_SECRET);
if (supa) {
  console.log("[link] user Kalshi linking:",
    LINK_ENABLED
      ? `enabled (${process.env.CFB_ORDERS_LIVE_USERS === "1" ? "orders LIVE" : "staged"})`
      : "disabled (no KALSHI_CRED_SECRET)");
}

type CredRow = { key_id: string; pem_ct: string; iv: string; tag: string; created_at?: string };

function credEncrypt(plain: string): { pem_ct: string; iv: string; tag: string } {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", CRED_SECRET!, iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return {
    pem_ct: ct.toString("base64"),
    iv: iv.toString("base64"),
    tag: c.getAuthTag().toString("base64"),
  };
}

/** Throws on a wrong secret or a tampered row — GCM authenticates, so a
 *  silent wrong answer is not one of the outcomes. */
function credDecrypt(row: CredRow): string {
  const d = crypto.createDecipheriv("aes-256-gcm", CRED_SECRET!, Buffer.from(row.iv, "base64"));
  d.setAuthTag(Buffer.from(row.tag, "base64"));
  return Buffer.concat([
    d.update(Buffer.from(row.pem_ct, "base64")), d.final(),
  ]).toString("utf8");
}

/** Last 4 of the key id, and nothing else, ever. */
const maskKeyId = (k: string) => (k.length <= 4 ? "…" : "…" + k.slice(-4));

const LINK_CACHE_TTL_MS = 10 * 60_000;
/** uid -> the resolved account (KeyObject in memory), "unreadable" when the
 *  row will not decrypt, or null for "no link". */
const linkedCache = new Map<string, { at: number; acct: PortalAccount | "unreadable" | null }>();
const linkedCacheDrop = (uid: string) => { linkedCache.delete(uid); };

async function linkedAccountFor(uid: string): Promise<PortalAccount | "unreadable" | null> {
  if (!LINK_ENABLED || !uid) return null;
  const hit = linkedCache.get(uid);
  if (hit && Date.now() - hit.at < LINK_CACHE_TTL_MS) return hit.acct;

  let acct: PortalAccount | "unreadable" | null = null;
  try {
    const { data, error } = await supa!
      .from("kalshi_credentials")
      .select("key_id, pem_ct, iv, tag, created_at")
      .eq("user_id", uid)
      .maybeSingle();
    if (error) throw new Error(error.message);
    const row = data as CredRow | null;
    if (row) {
      let key: crypto.KeyObject | null = null;
      try {
        // The PEM lives as a string for exactly this one expression.
        key = crypto.createPrivateKey(credDecrypt(row));
      } catch (err: any) {
        console.error("[link] credential unreadable for", uid, "-", err?.message ?? err);
        key = null;
      }
      if (!key) {
        acct = "unreadable";
      } else {
        let label = "";
        try {
          const { data: prof } = await supa!
            .from("profiles").select("handle").eq("id", uid).maybeSingle();
          label = String((prof as any)?.handle || "");
        } catch { /* a missing label is cosmetic */ }
        acct = {
          // NOT in PORTAL_ACCOUNTS and never password-reachable: the gate's
          // timing-safe loop only walks that array, and this account's
          // password is "" — which nothing can send as a header and match.
          id: `u:${uid}`,
          label: label || `user ${uid.slice(0, 8)}`,
          password: "",
          keyId: row.key_id,
          pemInline: "", pemPath: "",
          key,
          ordersLive: process.env.CFB_ORDERS_LIVE_USERS === "1",
        };
      }
    }
  } catch (err: any) {
    // A lookup OUTAGE is not "no link": do not cache it, so the next request
    // retries instead of telling a linked trader for ten minutes that they
    // have no account.
    console.warn("[link] credential lookup failed:", err?.message ?? err);
    return null;
  }
  linkedCache.set(uid, { at: Date.now(), acct });
  return acct;
}

/**
 * Resolves the request's linked account BEFORE `portalGate` runs, because the
 * gate is synchronous and this read is not. Owners are skipped entirely: a uid
 * in CFB_PORTAL_OWNERS is that env account and nothing else (rule 5).
 */
async function portalLinkedUser(req: Request, _res: Response, next: NextFunction) {
  if (!LINK_ENABLED) { next(); return; }
  const uid = supaUserOf(req)?.id;
  if (uid && !PORTAL_OWNER_UIDS.has(uid)) {
    try { (req as any).portalLinked = await linkedAccountFor(uid); }
    catch { /* never block a request on the accounts layer */ }
  }
  next();
}
app.use("/api/portfolio", portalLinkedUser);

function portalLinkedOf(req: Request): PortalAccount | "unreadable" | null {
  return ((req as any).portalLinked as PortalAccount | "unreadable" | null) ?? null;
}

/* --------------------------- the linking endpoints ------------------------ */
// All three require a VERIFIED Supabase user and touch only that user's own
// row. They are mounted on /api/me, which gets the same JWT middleware the
// portal family does.
app.use("/api/me", supabaseAuth);

/* WHO IS THIS, FOR THE UI ONLY (2026-10-16). The legacy portal-password box
   must show only to an owner (a uid named in CFB_PORTAL_OWNERS); a signed-in
   friend should never be offered it. This answers that one boolean. It grants
   nothing: every portfolio route still runs portalGate, which re-derives the
   account from the password or the verified uid on each request. */
app.get("/api/me/role", (req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  const uid = supaUserOf(req)?.id ?? null;
  res.json({ signed_in: Boolean(uid), owner: Boolean(uid && PORTAL_OWNER_UIDS.has(uid)) });
});

// THE SIM BOOK (owner 2026-10-19): a private sportsbook where the sim is the
// house. Routes, pricing and grading live in server/simbook.ts.
const SIMBOOK_OWNER_UIDS = new Set(
  (process.env.SIMBOOK_OWNERS || "fe22741b-0e66-4ab6-ac40-5b2722a1faf0")   // mvpeav (owner)
    .split(",").map((x) => x.trim()).filter(Boolean));
app.use("/api/simbook", supabaseAuth);
registerSimbook(app, {
  supa,
  userOf: supaUserOf,
  // CFB_PORTAL_OWNERS drops the owner's `mvpeav` login on prod (see the
  // TRAFFIC_VIEWERS note), so the house is also named by Supabase uid.
  isOwner: (uid: string) => PORTAL_OWNER_UIDS.has(uid) || SIMBOOK_OWNER_UIDS.has(uid),
  hfOwner: HF_OWNER,
});

// ============================================================================
// FIRST-PARTY TRAFFIC ANALYTICS (owner 2026-10-18)
//
// POST /api/t          the browser reports one page view or key click (no auth).
// GET  /api/me/traffic owner-only summary for the hidden /stats page.
//
// Rows land in public.page_events (supabase/migrations/20261018_page_events.sql:
// RLS on, no policies, so ONLY this server's service role touches it). Stored:
// path, ?src= tag, referrer HOST, a random per-device id + per-tab session id,
// device class, Cloudflare's 2-letter country. NEVER stored: IP, user-agent,
// name, email, user id. Bots are dropped by user-agent; a device is capped at
// T_RATE_MAX events per 10 minutes. The endpoint always answers 204 at once and
// never reports an error to the page: analytics must not be able to break it.
// ============================================================================
const T_BOT_UA = /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|headless|lighthouse|python-requests|curl\/|wget|httpclient|axios|node-fetch/i;
const T_RATE_MAX = 150;
/** Who may read /api/me/traffic besides CFB_PORTAL_OWNERS. CFB_PORTAL_OWNERS
 *  drops an entry whose portal account is not registered on this host (seen on
 *  prod 2026-10-18: the owner's `mvpeav` login got "owner only"), so the stats
 *  page keys on the owner's Supabase uid directly. TRAFFIC_VIEWERS (comma list
 *  of uids) overrides the default. A uid is not a secret but cannot be forged:
 *  it comes from a JWT the server verified. */
const TRAFFIC_VIEWER_UIDS = new Set(
  (process.env.TRAFFIC_VIEWERS || "fe22741b-0e66-4ab6-ac40-5b2722a1faf0")   // mvpeav (owner)
    .split(",").map((x) => x.trim()).filter(Boolean));
const tRate = new Map<string, { at: number; n: number }>();

function tClip(v: unknown, n: number): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s ? s.slice(0, n) : null;
}

function tDevice(ua: string): "mobile" | "tablet" | "desktop" {
  if (/iPad|Tablet|PlayBook|Silk|(Android(?!.*Mobile))/i.test(ua)) return "tablet";
  if (/Mobi|iPhone|iPod|Android|IEMobile|Opera Mini/i.test(ua)) return "mobile";
  return "desktop";
}

function tRefHost(r: unknown): string | null {
  const s = tClip(r, 500);
  if (!s) return null;
  try {
    const h = new URL(s).hostname.toLowerCase().replace(/^www\./, "").replace(/^(old|m|np|amp)\.reddit\.com$/, "reddit.com");
    if (!h || /(^|\.)mvpeav\.com$/.test(h) || h === "localhost") return null;
    return h.slice(0, 120);
  } catch { return null; }
}

app.post("/api/t", (req: Request, res: Response) => {
  res.status(204).end();
  try {
    if (!supa) return;
    const ua = String(req.header("user-agent") || "");
    if (!ua || T_BOT_UA.test(ua)) return;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const kind = b.k === "click" ? "click" : b.k === "view" ? "view" : null;
    const vid = tClip(b.v, 40), sid = tClip(b.s, 40), path = tClip(b.p, 300);
    if (!kind || !vid || !sid || !path || !path.startsWith("/")) return;
    const now = Date.now();
    const r = tRate.get(vid);
    if (r && now - r.at < 600_000) { if (++r.n > T_RATE_MAX) return; }
    else { if (tRate.size > 20_000) tRate.clear(); tRate.set(vid, { at: now, n: 1 }); }
    const country = tClip(req.header("cf-ipcountry"), 2);
    const row = {
      kind, path,
      label: kind === "click" ? tClip(b.l, 120) : null,
      src: tClip(b.c, 60)?.toLowerCase().replace(/[^a-z0-9_.-]/g, "") || null,
      ref_host: tRefHost(b.r),
      vid, sid,
      is_new: b.n === true,
      device: tDevice(ua),
      country: country && /^[A-Z]{2}$/.test(country) && country !== "XX" ? country : null,
      signed_in: b.a === true,
    };
    void supa.from("page_events").insert(row).then(({ error }) => {
      if (error) console.warn("[traffic] insert failed:", error.message);
    });
  } catch (err: any) {
    console.warn("[traffic] dropped event:", err?.message ?? err);
  }
});

type TRow = { ts: string; kind: string; path: string; label: string | null; src: string | null;
  ref_host: string | null; vid: string; sid: string; is_new: boolean; device: string | null;
  country: string | null; signed_in: boolean };

/** Group a path for the "pages" table: blog posts by slug, game pages by game,
 *  query strings dropped. */
function tPageKey(p: string): string {
  const path = p.split("?")[0].split("#")[0].replace(/\/+$/, "") || "/";
  return path.length > 120 ? path.slice(0, 120) : path;
}

/** A session's SOURCE: its first tagged ?src= if any, else the first external
 *  referrer host, else "direct". Labels group the hosts people recognise. */
function tSourceOf(src: string | null, host: string | null): string {
  if (src) return `tag:${src}`;
  if (!host) return "direct / unknown";
  if (host === "t.co" || host === "x.com" || host === "twitter.com") return "x.com";
  if (host.endsWith("reddit.com")) return "reddit.com";
  if (/^(google|bing|duckduckgo|search\.yahoo|yandex)\./.test(host) || host.includes("google.")) return `search: ${host}`;
  return host;
}

app.get("/api/me/traffic", asyncRoute(async (req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  const uid = supaUserOf(req)?.id ?? null;
  if (!supa) { res.status(503).json({ error: "not_configured" }); return; }
  if (!uid) { res.status(401).json({ error: "sign_in_required" }); return; }
  if (!PORTAL_OWNER_UIDS.has(uid) && !TRAFFIC_VIEWER_UIDS.has(uid)) { res.status(403).json({ error: "owner_only" }); return; }
  const days =Math.min(90, Math.max(1, Number(req.query.days) || 7));
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const rows: TRow[] = [];
  const PAGE = 1000, MAX = 300_000;
  for (let from = 0; from < MAX; from += PAGE) {
    const { data, error } = await supa.from("page_events")
      .select("ts,kind,path,label,src,ref_host,vid,sid,is_new,device,country,signed_in")
      .gte("ts", since).order("ts", { ascending: true }).range(from, from + PAGE - 1);
    if (error) { res.status(500).json({ error: error.message }); return; }
    rows.push(...((data ?? []) as TRow[]));
    if (!data || data.length < PAGE) break;
  }

  // ---- sessions: source + landing page = the session's first event
  const sess = new Map<string, { source: string; landing: string; vid: string; views: number; clicks: number; betClicks: number }>();
  for (const r of rows) {
    let s = sess.get(r.sid);
    if (!s) {
      s = { source: tSourceOf(r.src, r.ref_host), landing: tPageKey(r.path), vid: r.vid, views: 0, clicks: 0, betClicks: 0 };
      sess.set(r.sid, s);
    } else if (s.source === "direct / unknown" && (r.src || r.ref_host)) {
      s.source = tSourceOf(r.src, r.ref_host);
    }
    if (r.kind === "view") s.views++;
    else if (/^(read|staff):/.test(String(r.label || ""))) { /* reading depth / owner mark, not a click */ }
    else { s.clicks++; if (r.label && /bet|kalshi|dk|draftkings|order|buy/i.test(r.label)) s.betClicks++; }
  }

  const views = rows.filter((r) => r.kind === "view");
  // read:50 / read:100 are reading-depth marks for the desk's Metrics, not clicks
  const clicks = rows.filter((r) => r.kind === "click" && !/^(read|staff):/.test(String(r.label || "")));
  const uniq = (xs: string[]) => new Set(xs).size;

  // ---- by day (ET calendar day)
  const dayKey = (ts: string) => new Date(ts).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const byDay = new Map<string, { views: number; vids: Set<string> }>();
  for (const r of views) {
    const k = dayKey(r.ts);
    const d = byDay.get(k) ?? { views: 0, vids: new Set<string>() };
    d.views++; d.vids.add(r.vid); byDay.set(k, d);
  }

  // ---- pages
  const pages = new Map<string, { views: number; vids: Set<string>; landings: number }>();
  for (const r of views) {
    const k = tPageKey(r.path);
    const p = pages.get(k) ?? { views: 0, vids: new Set<string>(), landings: 0 };
    p.views++; p.vids.add(r.vid); pages.set(k, p);
  }
  for (const s of sess.values()) { const p = pages.get(s.landing); if (p) p.landings++; }

  // ---- sources
  const sources = new Map<string, { sessions: number; vids: Set<string>; views: number; clicks: number; betClicks: number }>();
  for (const s of sess.values()) {
    const x = sources.get(s.source) ?? { sessions: 0, vids: new Set<string>(), views: 0, clicks: 0, betClicks: 0 };
    x.sessions++; x.vids.add(s.vid); x.views += s.views; x.clicks += s.clicks; x.betClicks += s.betClicks;
    sources.set(s.source, x);
  }

  const count = (xs: (string | null)[]) => {
    const m = new Map<string, number>();
    for (const x of xs) m.set(x ?? "unknown", (m.get(x ?? "unknown") ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([key, n]) => ({ key, n }));
  };

  // device / country per VISITOR (their first view), not per view
  const firstByVid = new Map<string, TRow>();
  for (const r of views) if (!firstByVid.has(r.vid)) firstByVid.set(r.vid, r);

  res.json({
    days, since, generated: new Date().toISOString(), rows: rows.length, truncated: rows.length >= MAX,
    totals: {
      views: views.length, visitors: uniq(views.map((r) => r.vid)), sessions: sess.size,
      new_visitors: uniq(views.filter((r) => r.is_new).map((r) => r.vid)),
      clicks: clicks.length,
      signed_in_visitors: uniq(views.filter((r) => r.signed_in).map((r) => r.vid)),
    },
    by_day: [...byDay.entries()].sort().map(([day, d]) => ({ day, views: d.views, visitors: d.vids.size })),
    pages: [...pages.entries()].map(([path, p]) => ({ path, views: p.views, visitors: p.vids.size, landings: p.landings }))
      .sort((a, b) => b.views - a.views).slice(0, 100),
    sources: [...sources.entries()].map(([source, x]) => ({ source, sessions: x.sessions, visitors: x.vids.size,
      views: x.views, pages_per_session: x.sessions ? +(x.views / x.sessions).toFixed(2) : 0,
      clicks: x.clicks, bet_clicks: x.betClicks }))
      .sort((a, b) => b.sessions - a.sessions),
    clicks: count(clicks.map((r) => r.label)).slice(0, 40),
    click_pages: count(clicks.map((r) => `${r.label ?? "?"} @ ${tPageKey(r.path)}`)).slice(0, 40),
    devices: count([...firstByVid.values()].map((r) => r.device)),
    countries: count([...firstByVid.values()].map((r) => r.country)).slice(0, 20),
  });
}));

/** 503 / 401 in one place, so no linking route can forget either. */
function linkGate(req: Request, res: Response): SupaUser | null {
  res.set("Cache-Control", "no-store");
  if (!LINK_ENABLED) {
    res.status(503).json({ error: "linking_not_configured" });
    return null;
  }
  const user = supaUserOf(req);
  if (!user) { res.status(401).json({ error: "sign_in_required" }); return null; }
  return user;
}

app.get("/api/me/kalshi", asyncRoute(async (req: Request, res: Response) => {
  const user = linkGate(req, res);
  if (!user) return;
  const { data, error } = await supa!
    .from("kalshi_credentials")
    .select("key_id, created_at")
    .eq("user_id", user.id)
    .maybeSingle();
  if (error) { res.status(500).json({ error: "lookup_failed" }); return; }
  const row = data as { key_id: string; created_at: string } | null;
  res.json({
    linked: Boolean(row),
    key_id_masked: row ? maskKeyId(row.key_id) : null,
    linked_at: row?.created_at ?? null,
    orders_live: process.env.CFB_ORDERS_LIVE_USERS === "1",
  });
}));

/** A PEM is a couple of kilobytes. Anything materially larger is not a key. */
const LINK_MAX_PEM = 16_000;

app.post("/api/me/kalshi", asyncRoute(async (req: Request, res: Response) => {
  const user = linkGate(req, res);
  if (!user) return;
  // The body parser is mounted app-wide at 128kb, so the small limit this
  // route wants is enforced here rather than by a second parser that would
  // find the body already read.
  const len = Number(req.header("content-length") || 0);
  if (len > 64_000) { res.status(413).json({ error: "too_large" }); return; }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const keyId = String(body.key_id ?? "").trim();
  const pem = String(body.pem ?? "");
  const label = body.label == null ? null : String(body.label).slice(0, 60);
  if (!keyId || keyId.length > 120) {
    res.status(400).json({ error: "bad_key_id" }); return;
  }
  if (!pem || pem.length > LINK_MAX_PEM || !pem.includes("BEGIN")) {
    res.status(400).json({ error: "bad_pem" }); return;
  }

  // 1. It has to BE a private key.
  let key: crypto.KeyObject;
  try {
    key = crypto.createPrivateKey(pem);
  } catch {
    res.status(400).json({ error: "bad_pem" }); return;
  }

  // 2. THE PAIR HAS TO WORK. One signed read of this account's own balance,
  //    through the same portalGet every other signed read uses — an unproven
  //    key would otherwise fail for the first time on an order.
  const probe: PortalAccount = {
    id: `u:${user.id}`, label: "probe", password: "",
    keyId, pemInline: "", pemPath: "", key,
    ordersLive: false,
  };
  try {
    await portalGet(probe, "/portfolio/balance");
  } catch (err: any) {
    console.warn("[link] balance probe rejected for", user.id, "-", err?.message ?? err);
    res.status(400).json({ error: "kalshi_rejected" });
    return;
  }

  // 3. Only now does anything get stored.
  const enc = credEncrypt(pem);
  const { error } = await supa!.from("kalshi_credentials").upsert({
    user_id: user.id, key_id: keyId, label,
    pem_ct: enc.pem_ct, iv: enc.iv, tag: enc.tag,
    updated_at: new Date().toISOString(),
  }, { onConflict: "user_id" });
  if (error) {
    console.error("[link] store failed:", error.message);
    res.status(500).json({ error: "store_failed" });
    return;
  }
  // is_trader is SERVER-set by design (the profiles trigger refuses a client
  // write), and this is the server saying so.
  const { error: tErr } = await supa!
    .from("profiles").update({ is_trader: true }).eq("id", user.id);
  if (tErr) console.warn("[link] is_trader update failed:", tErr.message);
  linkedCacheDrop(user.id);
  console.log(`[link] user ${user.id} linked key ${maskKeyId(keyId)}`);
  res.json({ linked: true, key_id_masked: maskKeyId(keyId), balance_ok: true });
}));

app.delete("/api/me/kalshi", asyncRoute(async (req: Request, res: Response) => {
  const user = linkGate(req, res);
  if (!user) return;
  const { error } = await supa!
    .from("kalshi_credentials").delete().eq("user_id", user.id);
  if (error) { res.status(500).json({ error: "unlink_failed" }); return; }
  const { error: tErr } = await supa!
    .from("profiles").update({ is_trader: false }).eq("id", user.id);
  if (tErr) console.warn("[link] is_trader update failed:", tErr.message);
  linkedCacheDrop(user.id);
  console.log(`[link] user ${user.id} unlinked`);
  res.json({ linked: false });
}));

const PORTAL_MAX_FAILS = 5;
const PORTAL_LOCK_MS = 60_000;
let portalFails = 0;
let portalLockUntil = 0;
const PORTAL_TTL_MS = 20_000;
const PORTAL_NCAAF = /^KXNCAAF/;
/** Multivariate combos (2+ legs picked in the Kalshi app). Kept when at
 *  least one leg is an NCAAF game market. */
const PORTAL_MVE = /^KXMVE/;
const portalKeep = (t: string) => PORTAL_NCAAF.test(t) || PORTAL_MVE.test(t);

/** ticker -> {legs, title}. Permanent: a combo's legs never change. A fetch
 *  error stays UNcached so the next poll retries. The cache is GLOBAL across
 *  accounts — a market's legs are facts about the market, not the holder;
 *  only the fetch is signed, with whichever account asked first. */
const portalMveCache = new Map<string, { legs: PortalLeg[]; title: string } | null>();

async function portalMveInfo(acct: PortalAccount, ticker: string) {
  if (portalMveCache.has(ticker)) return portalMveCache.get(ticker) ?? null;
  const body = await portalGet(acct, `/markets/${encodeURIComponent(ticker)}`);
  const m = body?.market || body || {};
  const legs: PortalLeg[] = (m.mve_selected_legs || [])
    .map((l: any) => ({
      market_ticker: String(l?.market_ticker || ""),
      side: String(l?.side || ""),
    }))
    .filter((l: PortalLeg) => l.market_ticker);
  const info = legs.length
    ? { legs, title: String(m.title || "") }
    : null;
  portalMveCache.set(ticker, info);
  return info;
}

/** Pass combo rows through leg resolution; drop combos with no NCAAF leg.
 *  A resolution FAILURE also drops the row for this poll (retried next). */
async function portalResolveMve<T extends { ticker: string; legs?: PortalLeg[]; title?: string }>(
  acct: PortalAccount,
  rows: T[],
): Promise<T[]> {
  const out: T[] = [];
  for (const r of rows) {
    if (!PORTAL_MVE.test(r.ticker)) { out.push(r); continue; }
    try {
      const info = await portalMveInfo(acct, r.ticker);
      if (info && info.legs.some((l) => PORTAL_NCAAF.test(l.market_ticker))) {
        out.push({ ...r, legs: info.legs, title: info.title });
      }
    } catch (err: any) {
      console.warn("[portal] mve leg fetch failed:", r.ticker, err?.message ?? err);
    }
  }
  return out;
}

/** Lazy per-account key load; null = tried and unavailable (missing/bad env). */
function portalPrivateKey(acct: PortalAccount): crypto.KeyObject | null {
  if (acct.key !== undefined) return acct.key;
  try {
    const pem = acct.pemInline.includes("BEGIN")
      ? acct.pemInline.replace(/\\n/g, "\n")
      : acct.pemPath ? fs.readFileSync(acct.pemPath, "utf8") : "";
    acct.key = pem ? crypto.createPrivateKey(pem) : null;
  } catch (err: any) {
    console.error(`[portal] private key load failed (${acct.id}):`, err?.message ?? err);
    acct.key = null;
  }
  return acct.key;
}

/** Signed GET against Kalshi's portfolio API (RSA-PSS-SHA256, query
 *  stripped from the signed path — same scheme as the RFQ dashboard),
 *  as the given account. */
async function portalGet(acct: PortalAccount, apiPath: string): Promise<any> {
  const key = portalPrivateKey(acct);
  if (!key || !acct.keyId) throw new Error("portal_credentials_missing");
  for (let attempt = 0; ; attempt++) {
    const ts = String(Date.now());
    const signPath = "/trade-api/v2" + apiPath.split("?", 1)[0];
    const sig = crypto.sign("sha256", Buffer.from(ts + "GET" + signPath), {
      key,
      padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
      saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
    });
    const r = await fetchWithTimeout(`${KALSHI_BASE}${apiPath}`, {
      headers: {
        "KALSHI-ACCESS-KEY": acct.keyId,
        "KALSHI-ACCESS-SIGNATURE": sig.toString("base64"),
        "KALSHI-ACCESS-TIMESTAMP": ts,
        accept: "application/json",
      },
    }, 10_000);
    if (r.status === 429 && attempt < 2) {
      await new Promise((ok) => setTimeout(ok, 600 * (attempt + 1)));
      continue;
    }
    if (!r.ok) throw new Error(`kalshi ${apiPath} -> HTTP ${r.status}`);
    return r.json();
  }
}

/** This API tier returns fixed-point STRINGS (count_fp, yes_price_dollars,
 *  fee_cost) — verified live 2026-08-26 on the first CFB maker fills. */
const portalNum = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = parseFloat(String(v));
  return Number.isFinite(n) ? n : null;
};

/** One leg of a multivariate combo (Kalshi "MVE" tickers are opaque shard
 *  hashes; the market object's mve_selected_legs carries the real per-game
 *  market tickers, which is what the client joins on). */
type PortalLeg = { market_ticker: string; side: string };

type PortalOrder = {
  ticker: string; order_id: string; side: string;
  yes_price: number | null; no_price: number | null;
  initial: number | null; filled: number | null; remaining: number | null;
  created_time: string;
  legs?: PortalLeg[]; title?: string;
  /** Live book on the entry's own market, refreshed with the payload. */
  mkt_yes_bid?: number | null; mkt_yes_ask?: number | null;
  /**
   * THIS APP placed it — the order's `client_order_id` carries ORDERS_TAG.
   *
   * Forwarded as a BOOLEAN, not as the raw client_order_id, so the tag has one
   * definition (ORDERS_TAG, below) and the client cannot drift from it. It is
   * what lets the UI offer a per-order ✕ and the resting-order review exactly
   * where the cancel/convert routes will actually act: the maker pipeline's
   * `cfbmk` book and the owner's hand-placed orders are visible here and
   * untouchable from the app.
   */
  app?: boolean;
};
type PortalFill = {
  ticker: string; side: string; action: string;
  count: number | null; yes_price: number | null; no_price: number | null;
  fee: number | null; is_taker: boolean; created_time: string;
};
/** Held contracts from /portfolio/positions — the ground truth for "what
 *  filled". position_fp is SIGNED (+yes / −no); exposure ÷ count = the held
 *  side's cost basis (verified: −3 @ $1.41 = NO bought at 47¢). Fills alone
 *  cannot reconstruct this: Kalshi logs a NO buy as a YES-book "sell". */
type PortalPosition = {
  ticker: string; side: string; count: number;
  avg_price: number | null; fees: number | null;
  legs?: PortalLeg[]; title?: string;
  mkt_yes_bid?: number | null; mkt_yes_ask?: number | null;
};
type PortalPayload = {
  fetched_at: string; orders: PortalOrder[]; fills: PortalFill[];
  positions: PortalPosition[];
  /** Order-entry staging state for THIS account (CFB_ORDERS_LIVE[_X]).
   *  Forwarded so the confirm popup can wear its DRY RUN badge BEFORE the
   *  user presses Confirm, rather than discovering the staging only in the
   *  response. */
  orders_live: boolean;
  /** Which account this book IS — the password picked it. The label renders
   *  in the My Book header so a trader always knows whose money is on
   *  screen. Absent on a server that predates multi-account. */
  account_id?: string;
  account_label?: string;
};

async function portalOrders(acct: PortalAccount): Promise<PortalOrder[]> {
  const out: PortalOrder[] = [];
  let cursor = "";
  // Cursor ALWAYS drained (kalshi-rfq's 2026-07-22 page-1-only incident).
  for (let page = 0; page < 10; page++) {
    const body = await portalGet(acct, "/portfolio/orders?status=resting&limit=200" +
      (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""));
    for (const o of body?.orders || []) {
      const t = String(o.ticker || "");
      if (!portalKeep(t)) continue;
      out.push({
        ticker: t,
        order_id: String(o.order_id || ""),
        app: String(o.client_order_id || "").startsWith(ORDERS_TAG),
        side: String(o.outcome_side || o.side || ""),
        yes_price: portalNum(o.yes_price_dollars),
        no_price: portalNum(o.no_price_dollars),
        initial: portalNum(o.initial_count_fp ?? o.initial_count),
        filled: portalNum(o.fill_count_fp ?? o.fill_count),
        remaining: portalNum(o.remaining_count_fp ?? o.remaining_count),
        created_time: String(o.created_time || ""),
      });
    }
    cursor = String(body?.cursor || "");
    if (!cursor) break;
  }
  return portalResolveMve(acct, out);
}

async function portalFills(acct: PortalAccount): Promise<PortalFill[]> {
  const out: PortalFill[] = [];
  let cursor = "";
  for (let page = 0; page < 3; page++) {
    const body = await portalGet(acct, "/portfolio/fills?limit=200" +
      (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""));
    for (const f of body?.fills || []) {
      const t = String(f.ticker || f.market_ticker || "");
      if (!PORTAL_NCAAF.test(t)) continue;
      out.push({
        ticker: t,
        side: String(f.outcome_side || f.side || ""),
        action: String(f.action || ""),
        count: portalNum(f.count_fp ?? f.count),
        yes_price: portalNum(f.yes_price_dollars),
        no_price: portalNum(f.no_price_dollars),
        fee: portalNum(f.fee_cost),
        is_taker: Boolean(f.is_taker),
        created_time: String(f.created_time || ""),
      });
    }
    cursor = String(body?.cursor || "");
    if (!cursor) break;
  }
  return out;
}

async function portalPositions(acct: PortalAccount): Promise<PortalPosition[]> {
  const out: PortalPosition[] = [];
  let cursor = "";
  for (let page = 0; page < 5; page++) {
    const body = await portalGet(acct, "/portfolio/positions?limit=200" +
      (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""));
    for (const p of body?.market_positions || body?.positions || []) {
      const t = String(p.ticker || "");
      if (!portalKeep(t)) continue;
      const pos = portalNum(p.position_fp ?? p.position) ?? 0;
      if (!pos) continue;
      const count = Math.abs(pos);
      const exposure = portalNum(p.market_exposure_dollars);
      out.push({
        ticker: t,
        side: pos > 0 ? "yes" : "no",
        count,
        avg_price: exposure !== null && count > 0 ? exposure / count : null,
        fees: portalNum(p.fees_paid_dollars),
      });
    }
    cursor = String(body?.cursor || "");
    if (!cursor) break;
  }
  return portalResolveMve(acct, out);
}

/**
 * ONE SETTLED MARKET — the owner's realised result, normalised to DOLLARS here
 * so the client never meets this endpoint's unit trap.
 *
 * Field shapes verified live against the real account 2026-08-29 (12 NCAAF
 * settlements). The endpoint returns:
 *
 *   revenue                 CENTS, as a NUMBER (5000 = $50.00). There is NO
 *                           `revenue_dollars` sibling on this endpoint — the
 *                           key list is exactly {event_ticker, exchange_index,
 *                           fee_cost, market_result, no_count_fp,
 *                           no_total_cost_dollars, revenue, settled_time,
 *                           ticker, value, yes_count_fp,
 *                           yes_total_cost_dollars}. A dollar sibling is still
 *                           PREFERRED if Kalshi ever adds one (same trap the
 *                           market endpoints sprang), which is what the
 *                           `?? cents/100` below expresses.
 *   *_count_fp              fixed-point STRINGS ("50.00")
 *   *_total_cost_dollars    decimal-dollar STRINGS ("28.000000")
 *   fee_cost                decimal-dollar STRING ("0.862400")
 *   market_result           "yes" | "no" | "scalar" — scalar happens in
 *                           practice (a spread that settled at an intermediate
 *                           `value`, e.g. LAF10 at value 20 paying 20c a
 *                           contract). Grading NEVER reads this field: the
 *                           only honest grade is the sign of the money.
 *
 * FEES ARE NOT INSIDE revenue OR cost — measured, not assumed: 50 NO contracts
 * with cost $27.50 is exactly 50 x 55c, and its fee_cost $0.2173 sits outside
 * that; the winning side's revenue is exactly count x $1.00. So `fees` is
 * carried as its own number and the UI itemises it separately, the same
 * convention `computePortalBets` already uses for held positions.
 */
type PortalSettlement = {
  ticker: string;
  event_ticker: string;
  /** Kalshi's own word for the outcome. Reported for the record, never used to
   *  decide a win — see above. */
  market_result: string;
  yes_count: number;
  no_count: number;
  /** DOLLARS. What settlement paid out on the held contracts. */
  revenue: number;
  /** DOLLARS. What those contracts cost (both sides summed — one of them is
   *  zero in every real row, but an account that bought both sides of one
   *  market still nets correctly this way). */
  cost: number;
  /** DOLLARS. Charged at FILL time, outside revenue and cost. */
  fees: number;
  settled_time: string;
  /** The EVENT's matchup title ("A vs B[: family]"), fetched here because a
   *  settled event has left the live feed (the feed pulls status=open only —
   *  found live 2026-08-28 when every Thursday settlement classified as
   *  off-slate and the record block hid itself). Null when the fetch fails;
   *  the client then simply cannot title-join that row. */
  event_title: string | null;
  /**
   * THIS APP placed the bet on this market — the account is SHARED with the
   * maker pipeline and with hand-placed orders, so a settled row is not
   * necessarily one the owner clicked here (found live 2026-08-29: a slate
   * record read 8-7 against a mental ledger of 8-5, and the two extra bets
   * were the pipeline's).
   *
   * Decided from the app's own orders audit log — see `appPlacedTickers`.
   * ABSENT (undefined) means attribution is UNAVAILABLE, not "not ours": the
   * audit log lives on Render's ephemeral disk and is empty after a restart,
   * and branding a whole account "auto" would be worse than saying nothing.
   */
  app?: boolean;
};

/** Settled events are immutable, so titles cache for the process lifetime. */
const settledTitleCache = new Map<string, string | null>();
async function settledEventTitle(eventTicker: string): Promise<string | null> {
  if (!eventTicker) return null;
  const hit = settledTitleCache.get(eventTicker);
  if (hit !== undefined) return hit;
  let title: string | null = null;
  try {
    const j = await kalshiJson(`/events/${encodeURIComponent(eventTicker)}`);
    const t = j?.event?.title;
    title = typeof t === "string" && t ? t : null;
  } catch { /* fetch failure -> null; retried next cache miss cycle */ }
  // A failed fetch is cached too: settlements refresh every 60s and hammering
  // a dead endpoint per row would be the pointless kind of retry. The cache
  // dies with the process, which is retry enough.
  settledTitleCache.set(eventTicker, title);
  return title;
}

/**
 * The owner's settled NCAAF markets, newest first.
 *
 * NCAAF-only, like `portalFills` — a KXMVE combo's settlement carries the
 * opaque shard ticker, which joins to no game and classifies to no bet type,
 * so including it could only ever add an uncountable row.
 *
 * Cap: 2 x 200 = 400 rows. The upstream list is global (every sport) and
 * strictly descending by settled_time — measured 2026-08-29, where 400 rows
 * reached back ~2 months and every NCAAF row sat in the first 13. A slate
 * record only ever needs the recent end.
 */
async function portalSettlements(acct: PortalAccount): Promise<PortalSettlement[]> {
  const out: PortalSettlement[] = [];
  let cursor = "";
  for (let page = 0; page < 2; page++) {
    const body = await portalGet(acct, "/portfolio/settlements?limit=200" +
      (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""));
    for (const s of body?.settlements || []) {
      const t = String(s.ticker || "");
      if (!PORTAL_NCAAF.test(t)) continue;
      const yes = portalNum(s.yes_count_fp ?? s.yes_count) ?? 0;
      const no = portalNum(s.no_count_fp ?? s.no_count) ?? 0;
      if (yes <= 0 && no <= 0) continue;      // nothing was held here
      const cents = portalNum(s.revenue);
      out.push({
        ticker: t,
        event_ticker: String(s.event_ticker || ""),
        market_result: String(s.market_result || ""),
        yes_count: yes,
        no_count: no,
        revenue: portalNum(s.revenue_dollars) ?? (cents === null ? 0 : cents / 100),
        cost: (portalNum(s.yes_total_cost_dollars) ?? 0) +
              (portalNum(s.no_total_cost_dollars) ?? 0),
        fees: portalNum(s.fee_cost) ?? 0,
        settled_time: String(s.settled_time || ""),
        event_title: null,   // filled below, once per unique event
      });
    }
    cursor = String(body?.cursor || "");
    if (!cursor) break;
  }
  // Title enrichment, one fetch per UNIQUE event (cached for the process
  // lifetime — settled events never change). Serial on purpose: a slate's
  // worth of unique events is small and this path is already behind a 60s
  // cache, so pacing beats parallel hammering.
  const uniq = [...new Set(out.map((s) => s.event_ticker).filter(Boolean))];
  for (const et of uniq) {
    const title = await settledEventTitle(et);
    if (title === null) continue;
    for (const s of out) if (s.event_ticker === et) s.event_title = title;
  }
  return out;
}

/** Per-account payload caches — one account's poll must never serve another
 *  account's book. Keyed by account id. */
const portalCaches = new Map<string, { at: number; payload: PortalPayload }>();
/** Settled money changes only when a market settles, so this cache is longer
 *  than the book's 20s: the client rides the SAME 30s portal poll and a
 *  freshly settled game shows up within a poll or two. */
const PORTAL_SETTLE_TTL_MS = 60_000;
const portalSettleCaches = new Map<string, { at: number; payload: { fetched_at: string; settlements: PortalSettlement[] } }>();

/**
 * THE auth gate for the whole portal family — reads AND writes.
 *
 * Extracted from the read route on 2026-08-28 for exactly one reason: the
 * first MUTATING endpoint (order entry, below) must be unable to drift away
 * from the gate the reads use. There is one implementation; every route in
 * this family calls it first, before parsing a body and before touching a
 * credential.
 *
 * Returns THE ACCOUNT the presented password names — the password IS the
 * account selector (see the registry above), and everything downstream of the
 * gate acts as that account and no other. Returns null when the caller is not
 * authorised, and has then ALREADY written the response — the caller must
 * simply return.
 *
 * The comparison runs against EVERY registered password with no early exit,
 * so a miss takes the same time whichever passwords exist. The failure
 * lockout is shared across accounts: one counter, one lock — a brute-force
 * script gets no second lane.
 */
function portalGate(req: Request, res: Response): PortalAccount | null {
  // Personal financial data: never cacheable by intermediaries.
  res.set("Cache-Control", "no-store");
  // A user who linked their OWN Kalshi key (resolved by portalLinkedUser
  // before this gate, because that lookup is async and this is not). A row
  // that will not decrypt is its own answer: telling someone who IS linked
  // that they are "not a trader" would send them hunting the wrong problem.
  const linked = portalLinkedOf(req);
  if (linked === "unreadable") {
    res.status(403).json({ error: "credentials_unreadable" });
    return null;
  }
  // A deployment with no env accounts is still a working portal for a linked
  // user — "not configured" is only true when there is no way in at all.
  if (!PORTAL_ACCOUNTS.length && !linked) {
    res.status(503).json({ error: "portal_not_configured" });
    return null;
  }
  if (Date.now() < portalLockUntil) {
    res.status(429).json({
      error: "locked",
      retry_in_s: Math.ceil((portalLockUntil - Date.now()) / 1000),
    });
    return null;
  }
  const got = Buffer.from(String(req.header("x-cfb-token") || ""), "utf8");
  let hit: PortalAccount | null = null;
  for (const a of PORTAL_ACCOUNTS) {
    const want = Buffer.from(a.password, "utf8");
    if (got.length === want.length && crypto.timingSafeEqual(got, want)) hit = a;
  }
  // ACCOUNTS CUTOVER (docs/ACCOUNTS_DESIGN.md): a VERIFIED Supabase user whose
  // uid is named in CFB_PORTAL_OWNERS is that account, exactly as its password
  // is. Checked only AFTER the password loop above has run in full, so the
  // timing-safe comparison's cost is unchanged whichever way a caller gets in.
  if (!hit) {
    const uid = supaUserOf(req)?.id;
    const acctId = uid ? PORTAL_OWNER_UIDS.get(uid) : undefined;
    if (acctId) hit = PORTAL_ACCOUNTS.find((a) => a.id === acctId) ?? null;
    // ...and only then their OWN linked account. CFB_PORTAL_OWNERS wins, so
    // the owner's book can never be reached through a row in a table.
    if (!hit && linked) hit = linked;
    if (!hit && uid) {
      // Signed in, but a trader on no account. Say so plainly and DO NOT
      // touch the lockout counter: a signed-in stranger polling this route
      // must never be able to lock the owner out of their own book.
      res.status(403).json({ error: "not_a_trader" });
      return null;
    }
  }
  if (!hit) {
    portalFails++;
    if (portalFails >= PORTAL_MAX_FAILS) {
      portalLockUntil = Date.now() + PORTAL_LOCK_MS;
      portalFails = 0;
      console.warn("[portal] too many failed logins — locked 60s");
    }
    res.status(401).json({ error: "bad_password" });
    return null;
  }
  portalFails = 0;
  return hit;
}

/** The one book-payload builder — the account's own read and the friend
 *  feed both come through here, so the cache, the live-book decoration and
 *  the field shapes can never diverge between the two views. */
async function portalPayloadFor(acct: PortalAccount): Promise<PortalPayload> {
  const cached = portalCaches.get(acct.id);
  if (cached && Date.now() - cached.at < PORTAL_TTL_MS) return cached.payload;
  const [orders, fills, positions] = await Promise.all([
    portalOrders(acct), portalFills(acct), portalPositions(acct),
  ]);
  // Live book per entry ticker, so the client can price EV off Kalshi NOW
  // (refreshes with every payload build, i.e. every page load past the TTL).
  const tickers = [...new Set([...orders, ...positions].map((e) => e.ticker))];
  const books = new Map<string, { bid: number | null; ask: number | null }>();
  await Promise.all(tickers.map(async (t) => {
    try {
      const body = await portalGet(acct, `/markets/${encodeURIComponent(t)}`);
      const m = body?.market || {};
      books.set(t, {
        bid: portalNum(m.yes_bid_dollars),
        ask: portalNum(m.yes_ask_dollars),
      });
    } catch { /* entry just ships without a live book this build */ }
  }));
  for (const e of [...orders, ...positions]) {
    const b = books.get(e.ticker);
    if (b) { e.mkt_yes_bid = b.bid; e.mkt_yes_ask = b.ask; }
  }
  const payload: PortalPayload = {
    fetched_at: new Date().toISOString(), orders, fills, positions,
    orders_live: acct.ordersLive,
    account_id: acct.id, account_label: acct.label,
  };
  portalCaches.set(acct.id, { at: Date.now(), payload });
  return payload;
}

app.get("/api/portfolio/cfb", asyncRoute(async (req: Request, res: Response) => {
  const acct = portalGate(req, res);
  if (!acct) return;
  res.json(await portalPayloadFor(acct));
}));

/**
 * The owner's SETTLED NCAAF markets — the realised half of the portal.
 *
 * Read-only and behind the same `portalGate` as every other portal read; it
 * adds no write surface and reaches no market the app could not already read.
 * The client rides its existing 30s portal poll to refresh this, so it opens
 * no new timer either.
 */
async function portalSettlementsFor(acct: PortalAccount): Promise<{
  fetched_at: string; settlements: PortalSettlement[];
}> {
  const cached = portalSettleCaches.get(acct.id);
  if (cached && Date.now() - cached.at < PORTAL_SETTLE_TTL_MS) {
    return cached.payload;
  }
  const settlements = await portalSettlements(acct);
  // ATTRIBUTION. The account is shared with the maker pipeline, so tag the
  // markets this app actually placed on — per ACCOUNT, or one trader's click
  // would tag another trader's settled row. Read here, on the settlements
  // cache MISS, so the disk is touched at most once per PORTAL_SETTLE_TTL_MS
  // and the tags refresh on exactly the same tick as the money they annotate.
  const mine = appPlacedTickers(acct);
  if (mine) for (const s of settlements) s.app = mine.has(s.ticker);
  const payload = { fetched_at: new Date().toISOString(), settlements };
  portalSettleCaches.set(acct.id, { at: Date.now(), payload });
  return payload;
}

app.get("/api/portfolio/cfb/settlements", asyncRoute(async (req: Request, res: Response) => {
  const acct = portalGate(req, res);
  if (!acct) return;
  res.json(await portalSettlementsFor(acct));
}));

/**
 * FRIEND FEED — the other half of a declared friend pair, read-only
 * ("see what your friend takes", owner ask 2026-09-01).
 *
 * Behind the SAME portalGate as every portal read; the session's account
 * selects which friends it may see via PORTAL_FRIENDS (env-declared,
 * symmetric). Reuses portalPayloadFor / portalSettlementsFor so a friend
 * sees exactly what the friend's own console shows — full stakes and P&L
 * (owner decision) — and rides the same per-account caches, so a pair of
 * friends polling costs Kalshi nothing extra. No write surface: order
 * entry remains gated to the session's own account.
 */
app.get("/api/portfolio/cfb/friends", asyncRoute(async (req: Request, res: Response) => {
  const acct = portalGate(req, res);
  if (!acct) return;
  const friends: Array<Record<string, unknown>> = [];
  for (const id of PORTAL_FRIENDS.get(acct.id) ?? []) {
    const f = PORTAL_ACCOUNTS.find((a) => a.id === id);
    if (!f) continue;
    try {
      const [payload, settled] = await Promise.all([
        portalPayloadFor(f), portalSettlementsFor(f),
      ]);
      friends.push({
        account_id: f.id, account_label: f.label, read_only: true,
        orders: payload.orders, fills: payload.fills,
        positions: payload.positions, settlements: settled.settlements,
      });
    } catch (err: any) {
      // One friend's Kalshi hiccup must not blank the caller's own console.
      console.warn(`[portal] friend book ${id} failed:`, err?.message ?? err);
    }
  }
  res.json({ fetched_at: new Date().toISOString(), friends });
}));

// ============================================================================
// ORDER ENTRY — the portal family's FIRST mutating endpoints (real money)
//
//   POST /api/portfolio/cfb/orders          place 1..N limit orders
//   POST /api/portfolio/cfb/orders/cancel   cancel this app's resting orders —
//                                           {all:true} or ONE {order_id}
//   POST /api/portfolio/cfb/orders/convert  one resting order -> a take
//                                           (cancel, confirm, then IOC)
//
// All three sit behind `portalGate` — the same timing-safe password + lockout
// the reads use, checked before a body is parsed and before a key is loaded.
// The gate predated this code by design; nothing here weakens it. The cancel
// and convert routes can only ever reach orders whose client_order_id carries
// ORDERS_TAG: the maker pipeline's `cfbmk` book and the owner's own
// hand-placed orders are unreachable from this app, by construction.
//
// ---------------------------------------------------------------------------
// EXECUTION POLICY (user decision 2026-08-28)
// ---------------------------------------------------------------------------
// AUTOMATED flows stay post-only-only: `scripts/fbs_maker_pipeline.py` and
// `kalshi_client_min.py` in cfb-props-sim have no taker code path and must not
// grow one. HUMAN-CONFIRMED orders from this app MAY take liquidity, because a
// human read the price and pressed Confirm — but ONLY as a LIMIT order at that
// confirmed price. There is no market-order path here and there must never be
// one: the confirmed price is a hard slippage bound.
//
// The client never sends `post_only`, `type` or `time_in_force`. It sends an
// intent — `mode: "rest" | "take"` — and the SERVER derives the wire fields:
//   rest  -> post_only true,  GTC                (cannot cross; exchange kills
//                                                 it rather than filling taker)
//   take  -> post_only false, immediate_or_cancel (fills at the standing price
//                                                 up to the confirmed limit, or
//                                                 not at all)
// A strict field allowlist rejects any body that tries to set those directly,
// so "taker semantics" can only ever be reached through the declared mode.
//
// immediate_or_cancel: documented on Kalshi's order-create surface
// (kalshi-rfq/docs/kalshi-api-reference.md §4.9). The V2 event-scoped endpoint
// we post to is documented as "same semantics, different order shape", but
// this endpoint has a PROVEN history of accepting a field and silently
// ignoring it (`expiration_ts`, probed 2026-08-26). So we do not trust it: a
// take order is read back after placement and the response reports what
// actually happened, including a remainder that rested. If the create is
// rejected 400 *because of* the TIF, we retry once with GTC and flag
// `tif_downgraded` — a 400 is a validation rejection, so nothing was placed
// and the retry cannot double up.
//
// ---------------------------------------------------------------------------
// HARD RAILS (all server-side; the client cannot relax any of them)
// ---------------------------------------------------------------------------
//   1. Auth: portalGate (timing-safe password, 5 misses = 60s lockout).
//   2. NCAAF tickers only — the app cannot reach any other market.
//   3. Mode-derived post_only/TIF; NEVER a market order. Strict allowlist.
//   4. Per-order cost cap = the owner's unit size, sent as `unit_size` on
//      each request (fallback $40 when absent), HARD-CLAMPED server-side to
//      $500 — the client picks the bar inside the rail, never past it.
//   5. Per-request cost cap = 2x the per-order cap, at most 8 orders.
//   6. Live book re-checked per ticker immediately before signing:
//        rest -> reject if the price would CROSS the standing ask
//        take -> reject if the standing ask is WORSE than the confirmed price
//      Either rejection returns the fresh book so the client can say
//      "book moved: ask now 0.52" and the human can reconfirm.
//   7. Idempotency: a replayed key returns the ORIGINAL result, never a
//      second placement. A key already in flight gets 409.
//   8. client_order_id = "cfbapp-<key>-<i>" so these orders are attributable
//      and the maker pipeline's status tools can skip them.
//   9. Every request and response appended to a JSONL audit log AND written to
//      the console (Render's disk is ephemeral; the log stream is not).
//  10. DRY-RUN STAGED: without CFB_ORDERS_LIVE=1 everything above runs and
//      nothing is submitted. Going live is one env var in Render, no deploy.
//
// The rolling 24h cost cap ($400) was REMOVED 2026-08-29 at the owner's
// direction — they hit it live on game day. The in-memory spend ledger stays
// for the spent_24h line in responses and the audit trail, but nothing is
// enforced on it: the per-order/per-slip caps and the exchange-side balance
// are the limits. (The ledger was always process-lifetime only — a Render
// restart resets it — so it was a runaway-loop throttle, not accounting.)
// ============================================================================

// The live/staged switch is PER ACCOUNT (acct.ordersLive, from
// CFB_ORDERS_LIVE / CFB_ORDERS_LIVE_<SUFFIX> — see the account registry).
// NEVER set those from code, a script, or a test. A new trader's account can
// stay staged while an established one trades.
/** client_order_id prefix — the attribution tag. */
const ORDERS_TAG = "cfbapp-";
const ORDERS_MAX_ORDERS = 8;
/** Fallback per-order cost cap when the request names no unit_size. */
const ORDERS_CAP_ORDER_DEFAULT = 40;
/** Absolute per-order ceiling — mirrors the client unit slider's UNIT_MAX
 *  (ownerPrefs.ts). Owner ask 2026-08-30: the per-order cap TRACKS the unit
 *  size set in the app ("if I raise my unit to $50 it allows up to that"),
 *  so `unit_size` rides each order request. This ceiling and the 2x slip
 *  multiple are what the client still cannot relax. */
const ORDERS_CAP_ORDER_MAX = 500;
function ordersCapOrder(unit: unknown): number {
  const u = Number(unit);
  if (!Number.isFinite(u) || u <= 0) return ORDERS_CAP_ORDER_DEFAULT;
  return Math.min(ORDERS_CAP_ORDER_MAX, Math.max(1, Math.round(u)));
}
const ORDERS_IDEM_TTL_MS = 24 * 60 * 60 * 1000;
const ORDERS_IDEM_MAX = 500;
/** NCAAF families only. This is what stops a malformed or hostile body from
 *  reaching, say, a politics market. */
const ORDERS_TICKER_RE = /^KXNCAAF[A-Z0-9]{1,20}(-[A-Z0-9]{1,32}){1,3}$/;
const ORDERS_KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** Disk is ephemeral on Render — the console line is the durable copy. */
const ORDERS_AUDIT_PATH =
  process.env.CFB_ORDERS_AUDIT_PATH || path.join(os.tmpdir(), "cfb_orders_audit.jsonl");

/** Every audit line carries the ACCOUNT it happened on — attribution
 *  (`appPlacedTickers`) and any later reconciliation read it back. */
function ordersAudit(acct: PortalAccount, rec: Record<string, unknown>): void {
  const line = JSON.stringify({ at: new Date().toISOString(), account: acct.id, ...rec });
  console.log("[orders]", line);
  try {
    fs.appendFileSync(ORDERS_AUDIT_PATH, line + "\n");
  } catch (err: any) {
    console.warn("[orders] audit file write failed:", err?.message ?? err);
  }
}

/**
 * THE app_orders MIRROR — the attributable copy of a placement.
 *
 * Called from `ordersSubmitOne` immediately after the `placed` audit line, so
 * the two records are written from the same fact and cannot disagree about
 * what landed. Everything about it is deliberately non-blocking:
 *
 *  * NO USER, NO ROW. `user_id` is `not null` and references profiles(id); a
 *    legacy password-only session has no uid, so there is simply nothing to
 *    attribute and the JSONL audit line is the whole record — the same
 *    behaviour as before accounts existed.
 *  * FIRE AND FORGET, retried once. A Supabase outage, an RLS surprise or a
 *    user with no profile row must never fail, delay or un-place an order that
 *    the exchange has already accepted. Failures are logged and dropped.
 *  * UPSERT ON order_id (unique), so a retry cannot double-count a placement.
 */
type AppOrderState = { status: string; filled: number | null; remaining: number | null } | null;

/**
 * THE POSTER'S UNIT SIZE, for the units the feed shows (owner rule
 * 2026-09-08: a friend sees units, never dollars). It is a PRIVATE profile
 * column — no client role may read it — so the conversion happens here, with
 * the service client, and only the RESULT (a unit count) is ever stored where
 * another user can see it.
 *
 * Cached 10 minutes per uid: a changed unit affects the next order's units,
 * not the last one's, which is the right way round anyway — a bet was sized
 * against the unit that was set when it was placed.
 */
const unitSizeCache = new Map<string, { at: number; unit: number | null }>();
const UNIT_CACHE_TTL_MS = 10 * 60_000;

async function userUnitSize(uid: string): Promise<number | null> {
  if (!supa || !uid) return null;
  const hit = unitSizeCache.get(uid);
  if (hit && Date.now() - hit.at < UNIT_CACHE_TTL_MS) return hit.unit;
  let unit: number | null = null;
  try {
    const { data, error } = await supa
      .from("profiles").select("unit_size").eq("id", uid).maybeSingle();
    if (error) throw new Error(error.message);
    const v = Number((data as any)?.unit_size);
    unit = Number.isFinite(v) && v > 0 ? v : null;
  } catch (err: any) {
    // Do NOT cache a failure: a blip must not blank the units on every order
    // for the next ten minutes.
    console.warn("[accounts] unit_size lookup failed:", err?.message ?? err);
    return null;
  }
  unitSizeCache.set(uid, { at: Date.now(), unit });
  return unit;
}

/** The columns a bare re-post may inherit from its own earlier order on the
 *  same contract. All DISPLAY attribution: the bet in words, the matchup, the
 *  league, which slate week it belongs to, and the sim's opinion. Nothing
 *  here prices, sizes, routes or settles anything. */
const ATTR_INHERIT = [
  "title", "home_team", "away_team", "sport",
  "season", "week", "game_slug", "sim_p", "ev_fee",
] as const;

/**
 * Fill this row's NULL attribution columns from the most recent app_orders row
 * with the same user, ticker and side. Mutates `row` in place; never throws.
 * See the block comment at the call site for why this exists and why the match
 * key is safe.
 */
async function backfillAttribution(row: Record<string, unknown>): Promise<void> {
  if (!supa) return;
  try {
    const { data, error } = await supa
      .from("app_orders")
      .select(ATTR_INHERIT.join(","))
      .eq("user_id", row.user_id as string)
      .eq("ticker", row.ticker as string)
      .eq("side", row.side as string)
      .not("title", "is", null)
      .order("placed_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return;
    for (const k of ATTR_INHERIT) {
      if (row[k] == null && (data as any)[k] != null) row[k] = (data as any)[k];
    }
  } catch (err: any) {
    // The row still goes in, bare. A blank is honest; a delayed or dropped
    // placement record is not.
    console.warn("[accounts] attribution backfill failed:", err?.message ?? err);
  }
}

function appOrdersRecord(
  acct: PortalAccount, w: WireOrder, orderId: string, state: AppOrderState,
  userId: string | null,
): void {
  if (!supa || !userId || !orderId) return;
  const row: Record<string, unknown> = {
    user_id: userId,
    account_id: acct.id,
    season: w.season ?? null,
    week: w.week ?? null,
    game_slug: w.game_slug ?? null,
    // WHAT THE FEED SAYS OUT LOUD (20260909_feed_detail.sql). The bet in the
    // bettor's own confirmed words, the two teams so the row can wear their
    // logos, and our sim's opinion as a probability and a rate per $1. Every
    // one of them is nullable and already sanitised; the feed renders a blank
    // rather than a guess.
    title: w.title ?? null,
    home_team: w.home_team ?? null,
    away_team: w.away_team ?? null,
    sim_p: w.sim_p ?? null,
    ev_fee: w.ev_fee ?? null,
    sport: w.sport ?? null,
    // WHOSE BET THIS COPIES (owner 2026-09-09, the Tail button). Deliberately
    // NOT in ATTR_INHERIT: the parent is a fact about ONE press, so a later
    // independent order on the same contract must never inherit it and read
    // as a tail it was not.
    tailed_from: w.tailed_from ?? null,
    ticker: w.ticker,
    side: w.side,
    mode: w.mode,
    price: w.price_dollars,
    count: w.count,
    filled: state?.filled ?? null,
    cost: w.cost,
    order_id: orderId,
    state: state ?? null,
  };
  void (async () => {
    // A BARE RE-POST INHERITS THE WORDS OF THE BET IT CONTINUES.
    //
    // Every route into this function is supposed to carry the confirm slip's
    // attribution, and since 2026-09-09 the chase and the re-offer do (see
    // `attrFor` in src/components/SuggestedBets.tsx). This is the SERVER's
    // half of that fix and it is deliberately not a duplicate of it: any
    // caller — a future surface, a script, an older client still deployed —
    // that posts a bare {ticker, side, price, count} for a market this user
    // has already bet gets the same title, teams, league, week and sim
    // numbers as their last order on that exact contract, instead of a
    // half-decoded row that shows the reader "KXNCAAFGAME-25SEP06RUTG-RUTG".
    //
    // SAME TICKER + SAME SIDE + SAME USER is the whole match: that pair IS
    // one position ("Rutgers over 23.5 points"), so the words cannot be
    // wrong. It never overwrites anything the caller sent — only null columns
    // are filled — and it never blocks the write: a failed lookup logs and
    // the row goes in exactly as it arrived, because attribution must never
    // be why a placement that the exchange already accepted goes unrecorded.
    if (row.title == null) await backfillAttribution(row);
    // UNITS, not dollars: what a friend is allowed to see. A unit size we
    // cannot read leaves the column NULL — a wrong "1u" would be worse than a
    // blank, and the feed renders a blank as no size at all.
    const unit = await userUnitSize(userId);
    row.units = unit && Number.isFinite(w.cost)
      ? Math.round((w.cost / unit) * 100) / 100
      : null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const { error } = await supa!
        .from("app_orders")
        .upsert(row, { onConflict: "order_id" });
      if (!error) return;
      // A TAIL'S PARENT IS A FOREIGN KEY (20260909_feed_kinds.sql:
      // tailed_from -> app_orders.order_id). An id that is not an app_orders
      // row rejects the WHOLE insert, which would lose the record of a
      // placement the exchange has already accepted — attribution blocking
      // the record, the one thing it must never do. So the retry drops it and
      // the copy lands as an ordinary bet rather than as nothing.
      if (row.tailed_from != null) {
        console.warn("[accounts] app_orders write failed, retrying without"
          + " tailed_from:", error.message);
        row.tailed_from = null;
        continue;
      }
      if (attempt === 1) {
        console.warn("[accounts] app_orders write failed:", error.message);
      }
    }
  })().catch((err: any) => {
    console.warn("[accounts] app_orders write threw:", err?.message ?? err);
  });
}

/** Audit re-read at most this often. The settlements cache is the same 60s,
 *  so in practice the disk is touched once per settlements refresh. Keyed by
 *  account id — attribution is per account. */
const ORDERS_AUDIT_TTL_MS = 60_000;
const appTickerCaches = new Map<string, { at: number; tickers: Set<string> | null }>();

/**
 * Markets THIS APP has successfully placed an order on — the attribution
 * source for the settled record.
 *
 * "SUCCESSFULLY PLACED" is exactly the `placed` audit event, and nothing else:
 * `ordersSubmitOne` writes it only after the exchange answered 200/201 WITH an
 * order_id (and both the place and the convert routes go through that one
 * function, so a converted take is covered too). `request`, `dry_run`,
 * `reject`, `book_reject` and `place_failed` are all other events and none of
 * them means money reached the exchange — a dry run in particular must never
 * make a pipeline bet read as ours.
 *
 * THE CAVEAT, deliberate and stated in the UI as well: this is TICKER-level.
 * A market both this app and the maker pipeline traded tags as ours. That is
 * the right rough cut for "did I click this bet or did the pipeline", not a
 * per-fill audit — a per-fill answer would need a fill-to-order join Kalshi's
 * fills endpoint does not offer.
 *
 * Returns NULL when there is nothing to read (no file, unreadable, or no
 * `placed` line yet). Null means "we cannot attribute", NOT "none of these are
 * ours": ORDERS_AUDIT_PATH defaults into os.tmpdir() and Render's disk is
 * ephemeral, so a fresh process legitimately has an empty log — and tagging
 * every settled bet on the account "auto" in that state would be a confident
 * lie. The caller leaves `app` undefined and the UI shows no tags at all.
 */
function appPlacedTickers(acct: PortalAccount): Set<string> | null {
  const cached = appTickerCaches.get(acct.id);
  if (cached && Date.now() - cached.at < ORDERS_AUDIT_TTL_MS) {
    return cached.tickers;
  }
  let tickers: Set<string> | null = null;
  try {
    const set = new Set<string>();
    for (const line of fs.readFileSync(ORDERS_AUDIT_PATH, "utf8").split("\n")) {
      if (!line) continue;
      let rec: any;
      try { rec = JSON.parse(line); } catch { continue; }   // torn tail line
      if (rec?.event !== "placed") continue;
      // Account filter: lines from before multi-account carry no account
      // field and were all the base account's — counting them as "mp" keeps
      // the owner's existing attribution instead of dropping it.
      if (String(rec.account || "mp") !== acct.id) continue;
      const t = String(rec.ticker || "");
      if (t) set.add(t);
    }
    tickers = set.size ? set : null;
  } catch {
    tickers = null;   // no log on this box / this process life — see above
  }
  appTickerCaches.set(acct.id, { at: Date.now(), tickers });
  return tickers;
}

/** Fee as the exchange charges it: rounded UP to the cent, per order.
 *  Taker = 0.07·C·P·(1−P); maker = a quarter of that. The maker number is
 *  deliberately the PESSIMISTIC one — most NCAAF team families charge no
 *  maker fee at all — because a cap should never be loosened by an optimistic
 *  fee estimate. */
function ordersFee(price: number, count: number, mode: "rest" | "take"): number {
  const taker = 0.07 * price * (1 - price) * count;
  const raw = mode === "take" ? taker : taker / 4;
  return Math.ceil(raw * 100) / 100;
}

type SpendEntry = { at: number; cost: number; account: string };
const ordersSpend: SpendEntry[] = [];
/** Dollars committed in the last 24h of THIS process's life (see caveat
 *  above), for ONE account — the spent_24h line a trader sees is their own. */
function ordersSpent24h(acct: PortalAccount): number {
  const cut = Date.now() - ORDERS_IDEM_TTL_MS;
  while (ordersSpend.length && ordersSpend[0].at < cut) ordersSpend.shift();
  return ordersSpend.reduce((s, e) => e.account === acct.id ? s + e.cost : s, 0);
}

type OrdersResult = { status: number; body: any };
// Idempotency keys are CLIENT-generated, so the maps are keyed by
// "<account>:<key>" — one trader's replayed key must never return (or block
// on) another trader's result. See ordersIdemScope.
const ordersIdem = new Map<string, { at: number; result: OrdersResult }>();
const ordersInflight = new Set<string>();
const ordersIdemScope = (acct: PortalAccount, key: string) => `${acct.id}:${key}`;

function ordersIdemGet(key: string): OrdersResult | null {
  const cut = Date.now() - ORDERS_IDEM_TTL_MS;
  for (const [k, v] of ordersIdem) if (v.at < cut) ordersIdem.delete(k);
  return ordersIdem.get(key)?.result ?? null;
}
function ordersIdemPut(key: string, result: OrdersResult): void {
  ordersIdem.set(key, { at: Date.now(), result });
  while (ordersIdem.size > ORDERS_IDEM_MAX) {
    const oldest = ordersIdem.keys().next().value;
    if (oldest === undefined) break;
    ordersIdem.delete(oldest);
  }
}

/** Signed request WITH a body. Writes are NEVER retried on a network error or
 *  a 5xx: the order may already have landed, and a blind retry is how you get
 *  two (kalshi_client_min.py::_req carries the same rule). */
async function portalSend(
  acct: PortalAccount, method: "POST" | "DELETE", apiPath: string, body?: unknown,
): Promise<{ status: number; json: any }> {
  const key = portalPrivateKey(acct);
  if (!key || !acct.keyId) throw new Error("portal_credentials_missing");
  const ts = String(Date.now());
  // Same scheme as portalGet: the signed path EXCLUDES the query string.
  const signPath = "/trade-api/v2" + apiPath.split("?", 1)[0];
  const sig = crypto.sign("sha256", Buffer.from(ts + method + signPath), {
    key,
    padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
    saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
  });
  const r = await fetchWithTimeout(`${KALSHI_BASE}${apiPath}`, {
    method,
    headers: {
      "KALSHI-ACCESS-KEY": acct.keyId,
      "KALSHI-ACCESS-SIGNATURE": sig.toString("base64"),
      "KALSHI-ACCESS-TIMESTAMP": ts,
      accept: "application/json",
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, 12_000);
  const text = await r.text();
  let json: any = {};
  try { json = text.trim() ? JSON.parse(text) : {}; }
  catch { json = { text: text.slice(0, 400) }; }
  return { status: r.status, json };
}

type OrdersBook = {
  yes_bid: number | null; yes_ask: number | null;
  no_bid: number | null; no_ask: number | null;
  /** Contracts resting at the best level of each side, when the book reports
   *  them. The ASK sizes are what the partial-fill "continue at the next
   *  price?" offer prints — how much is actually there to take. */
  yes_bid_size: number | null; yes_ask_size: number | null;
};

/** Best YES bid / YES ask from the live orderbook.
 *
 *  A Kalshi book holds only BIDS, in two lists. A NO bid at q IS a YES ask at
 *  1 − q, so yes_ask = 1 − best no bid (verified against banked snapshots in
 *  cfb-props-sim's kalshi_client_min.py::book_from_orderbook) — and the SIZE
 *  at that ask is the size of that best NO bid. An EMPTY side
 *  is null, never a fabricated 0.00/1.00: "nobody is bidding" and "somebody
 *  bids zero" are different facts. `orderbook_fp` quotes dollar strings, the
 *  older `orderbook` quotes integer cents; both are normalised here. */
async function ordersBook(ticker: string): Promise<OrdersBook> {
  const j = await kalshiJson(
    `/markets/${encodeURIComponent(ticker)}/orderbook?depth=5`);
  const ob = j?.orderbook_fp || j?.orderbook || {};
  const best = (levels: any): { px: number; size: number | null } | null => {
    let out: { px: number; size: number | null } | null = null;
    for (const lv of Array.isArray(levels) ? levels : []) {
      const px = Number(Array.isArray(lv) ? lv[0] : NaN);
      if (!Number.isFinite(px)) continue;
      const d = px > 1 ? px / 100 : px;      // cents vs dollars
      if (out === null || d > out.px) {
        const sz = Number(Array.isArray(lv) ? lv[1] : NaN);
        out = { px: d, size: Number.isFinite(sz) ? sz : null };
      }
    }
    return out;
  };
  const r4 = (v: number) => Math.round(v * 10000) / 10000;
  const yesBid = best(ob.yes_dollars ?? ob.yes);
  const noBid = best(ob.no_dollars ?? ob.no);
  return {
    yes_bid: yesBid?.px ?? null,
    yes_ask: noBid === null ? null : r4(1 - noBid.px),
    no_bid: noBid?.px ?? null,
    no_ask: yesBid === null ? null : r4(1 - yesBid.px),
    yes_bid_size: yesBid?.size ?? null,
    yes_ask_size: noBid?.size ?? null,
  };
}

type WireOrder = {
  ticker: string;
  side: "yes" | "no";
  mode: "rest" | "take";
  price_dollars: number;
  count: number;
  fee: number;
  cost: number;
  client_order_id: string;
  /** YES-denominated price actually sent (a NO buy at q is a YES ask at 1−q). */
  yes_price: number;
  book_side: "bid" | "ask";
  /** ACCOUNTS ATTRIBUTION ONLY (app_orders). Optional, never sent to Kalshi —
   *  the wire body is built field by field, so these cannot leak into it — and
   *  never a reason to refuse an order: a malformed value is dropped, not
   *  rejected. Metadata must not be able to block money. */
  season?: number | null;
  week?: number | null;
  game_slug?: string | null;
  /** THE SENTENCE THE FEED PRINTS, and the two sim numbers behind it. Same
   *  rules as the three above: optional, sanitised to null, never on the wire
   *  to Kalshi, never a reason to refuse an order. `title` is the bet in the
   *  words the confirm slip showed ("Rutgers over 23.5 points"); `sim_p` is
   *  our P(YES) and `ev_fee` our EV per $1 after the fee — a RATE, so neither
   *  is a quantity of anyone's money. */
  title?: string | null;
  home_team?: string | null;
  away_team?: string | null;
  sim_p?: number | null;
  ev_fee?: number | null;
  /** WHICH LEAGUE (src/lib/leagues.ts): "fbs" | "fcs" | "ncaab" | "ncaaw".
   *  The book is sport-agnostic and the feed says which one a bet is on. An
   *  unknown value becomes null — an unlabelled bet shows no chip rather than
   *  a wrong one. */
  sport?: string | null;
  /** THIS ORDER IS A COPY of another user's order, by its exchange order id
   *  (`app_orders.tailed_from`). Same contract as every field above: optional,
   *  sanitised to null, never on the wire to Kalshi, never a reason to refuse
   *  a placement. It is an OPAQUE ID and nothing here reads it back — the feed
   *  resolves it against rows the viewer may already see, so a tail can never
   *  announce a bet its reader has no right to. */
  tailed_from?: string | null;
};

/** The league ids the feed knows how to name. Kept as a plain list because
 *  this is a LABEL, not authority: an id we do not recognise is dropped, and
 *  the row is still a real bet. */
const SPORT_IDS = new Set(["fbs", "fcs", "ncaab", "ncaaw"]);

/** An attribution string: trimmed, capped at 120 characters, null when empty
 *  or absent. Never throws, never rejects — see the WireOrder note. */
function attrText(v: unknown): string | null {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s) return null;
  return s.length > 120 ? s.slice(0, 120) : s;
}

/** An OPAQUE ID for attribution (a Kalshi order id): trimmed, id-shaped, at
 *  most 80 characters. Null when absent or the wrong shape. Never throws,
 *  never rejects — a tail whose parent id is malformed is still a bet. */
function attrId(v: unknown): string | null {
  if (v == null) return null;
  const s = String(v).trim();
  return /^[A-Za-z0-9_.:@-]{1,80}$/.test(s) ? s : null;
}

/** An attribution number inside `[lo, hi]`, null when absent, not finite, or
 *  out of range. A wrong number in a feed sentence is worse than a blank. */
function attrNum(v: unknown, lo: number, hi: number): number | null {
  if (v == null || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < lo || n > hi) return null;
  return Math.round(n * 1e6) / 1e6;
}

/** Reject a body that tries to dictate execution mechanics instead of intent.
 *  Returns an error string, or null when clean. */
function ordersForbidden(obj: Record<string, unknown>, where: string): string | null {
  const banned = [
    "post_only", "time_in_force", "tif", "type", "order_type", "action",
    "buy_max_cost", "sell_position_floor", "reduce_only", "taker", "cross",
    "market", "self_trade_prevention_type", "expiration_ts", "order_group_id",
    "subaccount",
  ];
  for (const k of banned) {
    if (k in obj) {
      return `${where}: "${k}" is server-derived from mode and may not be sent`;
    }
  }
  return null;
}

app.post("/api/portfolio/cfb/orders", asyncRoute(async (req: Request, res: Response) => {
  const acct = portalGate(req, res);
  if (!acct) return;

  const body = (req.body ?? {}) as Record<string, unknown>;
  const bad = (status: number, payload: any) => {
    ordersAudit(acct, { event: "reject", status, ...payload });
    res.status(status).json(payload);
  };

  const forbidden = ordersForbidden(body, "request");
  if (forbidden) { bad(400, { error: "forbidden_field", detail: forbidden }); return; }
  for (const k of Object.keys(body)) {
    if (k !== "idempotency_key" && k !== "orders" && k !== "unit_size") {
      bad(400, { error: "unexpected_field", detail: `request: "${k}"` });
      return;
    }
  }
  // Unit-size-linked caps (see ordersCapOrder). Computed once per request so
  // every order in the slip and the slip total use the same bar.
  const capOrder = ordersCapOrder(body.unit_size);
  const capRequest = capOrder * 2;

  const key = String(body.idempotency_key ?? "");
  if (!ORDERS_KEY_RE.test(key)) {
    bad(400, { error: "bad_idempotency_key", detail: "8-64 chars of [A-Za-z0-9_-]" });
    return;
  }

  // Idempotency BEFORE anything else that costs money or a network call.
  // Scoped to the account: keys are client-generated.
  const ikey = ordersIdemScope(acct, key);
  const replay = ordersIdemGet(ikey);
  if (replay) {
    ordersAudit(acct, { event: "replay", key, status: replay.status });
    res.status(replay.status).json({ ...replay.body, replayed: true });
    return;
  }
  if (ordersInflight.has(ikey)) {
    res.status(409).json({ error: "in_flight", idempotency_key: key });
    return;
  }
  ordersInflight.add(ikey);
  try {
    const raw = body.orders;
    if (!Array.isArray(raw) || raw.length === 0) {
      bad(400, { error: "no_orders" }); return;
    }
    if (raw.length > ORDERS_MAX_ORDERS) {
      bad(400, { error: "too_many_orders", max: ORDERS_MAX_ORDERS }); return;
    }

    const wire: WireOrder[] = [];
    for (let i = 0; i < raw.length; i++) {
      const o = (raw[i] ?? {}) as Record<string, unknown>;
      const f = ordersForbidden(o, `orders[${i}]`);
      if (f) { bad(400, { error: "forbidden_field", detail: f }); return; }
      // ACCOUNTS: season / week / game_slug are OPTIONAL ATTRIBUTION for the
      // app_orders mirror (docs/ACCOUNTS_DESIGN.md) — added to this allowlist
      // in the same change that started accepting them, because the strict
      // unknown-key rejection is the rail that keeps execution mechanics out
      // of a request and it must never be loosened accidentally. They are
      // read by `appOrdersRecord` and by nothing else.
      // 2026-09-09: title / home_team / away_team / sim_p / ev_fee joined the
      // list under the SAME contract — the automatic feed prints a sentence
      // and the row has to carry it (supabase/migrations/20260909_feed_detail.sql).
      for (const k of Object.keys(o)) {
        if (!["ticker", "side", "mode", "price_dollars", "count_fp",
              "season", "week", "game_slug",
              "title", "home_team", "away_team", "sim_p", "ev_fee",
              "sport", "tailed_from"].includes(k)) {
          bad(400, { error: "unexpected_field", detail: `orders[${i}]: "${k}"` });
          return;
        }
      }
      const ticker = String(o.ticker ?? "");
      if (!ORDERS_TICKER_RE.test(ticker)) {
        bad(400, { error: "bad_ticker", detail: `orders[${i}]: ${ticker.slice(0, 60)}` });
        return;
      }
      const side = o.side === "yes" || o.side === "no" ? o.side : null;
      if (!side) { bad(400, { error: "bad_side", detail: `orders[${i}]` }); return; }
      const mode = o.mode === "rest" || o.mode === "take" ? o.mode : null;
      if (!mode) {
        bad(400, { error: "bad_mode", detail: `orders[${i}]: mode must be "rest" or "take"` });
        return;
      }
      const price = Number(o.price_dollars);
      const cents = Math.round(price * 100);
      if (!Number.isFinite(price) || Math.abs(price * 100 - cents) > 1e-6 ||
          cents < 1 || cents > 99) {
        bad(400, { error: "bad_price", detail: `orders[${i}]: whole cents in 0.01..0.99` });
        return;
      }
      const count = Number(o.count_fp);
      if (!Number.isInteger(count) || count < 1 || count > 10_000) {
        bad(400, { error: "bad_count", detail: `orders[${i}]: 1..10000 whole contracts` });
        return;
      }
      const fee = ordersFee(price, count, mode);
      const cost = Math.round((price * count + fee) * 100) / 100;
      if (cost > capOrder + 1e-9) {
        bad(400, {
          error: "cap_order", detail: `orders[${i}] costs $${cost.toFixed(2)}`,
          cap: capOrder,
        });
        return;
      }
      // SANITISED, NOT VALIDATED: a bad attribution value is dropped to null
      // and the order still goes. These fields decide who a row is filed
      // under in a feed; they must never be why a confirmed bet does not
      // reach the exchange.
      const seasonN = Number(o.season);
      const weekN = Number(o.week);
      const slugRaw = o.game_slug == null ? "" : String(o.game_slug);
      wire.push({
        ticker, side, mode, price_dollars: price, count, fee, cost,
        season: Number.isInteger(seasonN) && seasonN >= 2000 && seasonN <= 2100
          ? seasonN : null,
        week: Number.isInteger(weekN) && weekN >= 0 && weekN <= 30 ? weekN : null,
        game_slug: /^[A-Za-z0-9_.:@+-]{1,120}$/.test(slugRaw) ? slugRaw : null,
        // The feed sentence and its two sim numbers. Bounds are the honest
        // ranges: a probability is in [0,1] and an EV per $1 outside +/-5 is
        // arithmetic that went wrong, so both become null rather than being
        // printed as a claim. Sanitised, like every attribution field.
        title: attrText(o.title),
        home_team: attrText(o.home_team),
        away_team: attrText(o.away_team),
        sim_p: attrNum(o.sim_p, 0, 1),
        ev_fee: attrNum(o.ev_fee, -5, 5),
        sport: SPORT_IDS.has(String(o.sport ?? "")) ? String(o.sport) : null,
        // THE BET THIS ONE COPIES. An exchange order id, so the shape test is
        // the shape of an id and nothing more; anything else is dropped and
        // the order is still placed, as an ordinary bet rather than a tail.
        tailed_from: attrId(o.tailed_from),
        client_order_id: `${ORDERS_TAG}${key}-${i}`,
        // `price` on this endpoint is ALWAYS the YES price: side "bid" buys
        // YES at it, side "ask" sells YES at it — which IS buying NO at 1−p.
        yes_price: side === "yes" ? price : Math.round((1 - price) * 100) / 100,
        book_side: side === "yes" ? "bid" : "ask",
      });
    }

    const total = Math.round(wire.reduce((s, w) => s + w.cost, 0) * 100) / 100;
    if (total > capRequest + 1e-9) {
      bad(400, { error: "cap_request", total, cap: capRequest }); return;
    }
    const spent = ordersSpent24h(acct); // reported in totals; no cap enforced

    // --- live book re-check, immediately before signing anything ---------
    const tickers = [...new Set(wire.map((w) => w.ticker))];
    const books = new Map<string, OrdersBook>();
    try {
      await Promise.all(tickers.map(async (t) => books.set(t, await ordersBook(t))));
    } catch (err: any) {
      bad(502, { error: "book_unavailable", detail: String(err?.message ?? err).slice(0, 200) });
      return;
    }
    const checkedAt = new Date().toISOString();
    const rejected: any[] = [];
    for (const w of wire) {
      const bk = books.get(w.ticker)!;
      // The ask we would be lifting, in the order's own denomination.
      const ask = w.side === "yes" ? bk.yes_ask : bk.no_ask;
      if (w.mode === "rest") {
        // A resting order must NOT cross. post_only would have the exchange
        // kill it, but a rejection we can explain beats one we cannot.
        if (ask !== null && w.price_dollars >= ask - 1e-9) {
          rejected.push({
            ...pickWire(w), reason: "would_cross",
            message: `book moved: ask now ${ask.toFixed(2)} — resting at ` +
                     `${w.price_dollars.toFixed(2)} would cross it`,
            book: bk,
          });
        }
      } else if (ask === null) {
        rejected.push({
          ...pickWire(w), reason: "no_offer",
          message: "nothing offered on that side right now", book: bk,
        });
      } else if (ask > w.price_dollars + 1e-9) {
        // Take: the confirmed price is a hard bound. A worse ask needs a human.
        rejected.push({
          ...pickWire(w), reason: "book_moved",
          message: `book moved: ask now ${ask.toFixed(2)}`, book: bk,
        });
      }
    }
    if (rejected.length) {
      const payload = {
        error: "book_moved", dry_run: !acct.ordersLive, checked_at: checkedAt,
        rejected, placed: [], would_place: [],
      };
      ordersAudit(acct, { event: "book_reject", key, rejected });
      ordersIdemPut(ikey, { status: 409, body: payload });
      res.status(409).json(payload);
      return;
    }

    const wouldPlace = wire.map((w) => ({
      ...pickWire(w),
      book: books.get(w.ticker),
      post_only: w.mode === "rest",
      time_in_force: w.mode === "rest" ? "good_till_canceled" : "immediate_or_cancel",
    }));
    ordersAudit(acct, {
      event: "request", key, live: acct.ordersLive, total,
      orders: wouldPlace, spent_24h: Math.round(spent * 100) / 100,
    });

    // --- DRY RUN: everything above ran; only the submit is skipped --------
    if (!acct.ordersLive) {
      const payload = {
        dry_run: true, idempotency_key: key, checked_at: checkedAt,
        placed: [], would_place: wouldPlace,
        totals: { cost: total, spent_24h: Math.round(spent * 100) / 100 },
        note: "order entry is not live for this account — nothing was submitted to Kalshi.",
      };
      ordersAudit(acct, { event: "dry_run", key, total });
      ordersIdemPut(ikey, { status: 200, body: payload });
      res.status(200).json(payload);
      return;
    }

    if (!portalPrivateKey(acct) || !acct.keyId) {
      bad(503, { error: "kalshi_credentials_missing" }); return;
    }

    // --- LIVE: submit one at a time, so a partial failure is legible ------
    const placed: any[] = [];
    const errors: any[] = [];
    for (const w of wire) {
      const r = await ordersSubmitOne(acct, w, key, supaUserOf(req)?.id ?? null);
      (r.ok ? placed : errors).push(r.echo);
    }
    const after = ordersSpent24h(acct);
    const payload = {
      dry_run: false, idempotency_key: key, checked_at: checkedAt,
      placed, errors, would_place: [],
      totals: {
        cost: Math.round(placed.reduce((s, p) => s + p.cost, 0) * 100) / 100,
        spent_24h: Math.round(after * 100) / 100,
      },
    };
    const status = placed.length ? 200 : 502;
    ordersIdemPut(ikey, { status, body: payload });
    res.status(status).json(payload);
  } finally {
    ordersInflight.delete(ikey);
  }
}));

/** The subset of a wire order that is safe and useful to echo back.
 *  `yes_price`/`book_side` are included so the YES-denomination translation
 *  (a NO buy at q is a YES ask at 1−q) is visible in the dry-run response and
 *  in the audit log — i.e. reviewable without a live order. */
function pickWire(w: WireOrder) {
  return {
    ticker: w.ticker, side: w.side, mode: w.mode,
    price_dollars: w.price_dollars, count: w.count,
    fee: w.fee, cost: w.cost, client_order_id: w.client_order_id,
    yes_price: w.yes_price, book_side: w.book_side,
  };
}

/**
 * THE placement path — one implementation, every caller.
 *
 * Extracted 2026-08-28 when CONVERT (cancel a rest, then take) became a second
 * entry point. A second copy of this would be a second set of wire semantics:
 * the mode->post_only/TIF derivation, the 400-only TIF downgrade, the read-back
 * of what the exchange ACTUALLY did, the 24h spend ledger and the audit lines
 * are all rails, and rails that exist twice drift. Callers do their own
 * validation, capping and live-book re-check BEFORE calling this; this function
 * signs and reports, and never decides whether an order should exist.
 *
 * Never retried on a network error or a 5xx (see portalSend): the order may
 * already have landed.
 */
async function ordersSubmitOne(
  acct: PortalAccount, w: WireOrder, key: string,
  /** The signed-in user this placement belongs to, when there is one. Null on
   *  a legacy password-only session — see appOrdersRecord. */
  userId: string | null = null,
): Promise<{ ok: boolean; echo: any }> {
  const wireBody: Record<string, unknown> = {
    ticker: w.ticker,
    client_order_id: w.client_order_id,
    side: w.book_side,
    price: w.yes_price.toFixed(4),
    count: w.count.toFixed(2),
    // Derived from MODE. Never from the request.
    time_in_force: w.mode === "rest" ? "good_till_canceled" : "immediate_or_cancel",
    self_trade_prevention_type: w.mode === "rest" ? "maker" : "taker_at_cross",
    post_only: w.mode === "rest",
  };
  let resp = await portalSend(acct, "POST", "/portfolio/events/orders", wireBody);
  let tifDowngraded = false;
  // A 400 is a validation rejection: nothing was created, so retrying is
  // not a double-placement risk. Only retried when the TIF is the thing
  // being rejected, and only once.
  if (resp.status === 400 && w.mode === "take" &&
      /time_in_force|immediate/i.test(JSON.stringify(resp.json))) {
    wireBody.time_in_force = "good_till_canceled";
    tifDowngraded = true;
    ordersAudit(acct, { event: "tif_downgrade", key, ticker: w.ticker });
    resp = await portalSend(acct, "POST", "/portfolio/events/orders", wireBody);
  }
  const orderId = String(resp.json?.order_id || resp.json?.order?.order_id || "");
  if ((resp.status === 200 || resp.status === 201) && orderId) {
    ordersSpend.push({ at: Date.now(), cost: w.cost, account: acct.id });
    // Read back: this endpoint has silently ignored a field before, so
    // what the exchange DID is reported, not what we asked for.
    //
    // RETRIED UNTIL TERMINAL (2026-09-08, owner: "did the app stop asking
    // about taking the next book level?"). Live that night on RUTG24: 128
    // asked at 59c, 10 filled, IOC remainder gone — the exchange's own
    // ledger shows status canceled / remaining 0 — yet the slip never
    // offered the continuation. The one read-back either raced the IOC
    // cancel (a transient remaining > 0 hides the partial-fill block below)
    // or failed outright (state null hides it too). So: poll the order a
    // few times, short back-off, until its status is terminal or the
    // remainder is zero; and say how many reads it took.
    let state: any = null;
    let readTries = 0;
    try {
      let ord: any = null;
      for (const wait of [0, 250, 600, 1200]) {
        if (wait) await new Promise((r) => setTimeout(r, wait));
        readTries += 1;
        const back = await portalGet(acct, `/portfolio/orders/${encodeURIComponent(orderId)}`);
        ord = back?.order || back || {};
        const st = String(ord.status || "").toLowerCase();
        const rem = portalNum(ord.remaining_count_fp ?? ord.remaining_count);
        const terminal = st === "executed" || st === "canceled" || st === "cancelled";
        // A take that was NOT downgraded cannot rest, so a non-zero
        // remainder on it is the pre-cancel snapshot — read again.
        if (terminal || (w.mode === "take" && !tifDowngraded && rem === 0) || w.mode === "rest") break;
      }
      state = {
        read_tries: readTries,
        status: String(ord.status || ""),
        filled: portalNum(ord.fill_count_fp ?? ord.fill_count),
        remaining: portalNum(ord.remaining_count_fp ?? ord.remaining_count),
        // What the fills actually COST, from the exchange's own ledger fields
        // — an IOC take fills at the standing asks, which can be BETTER than
        // the confirmed limit, so price × filled would overstate it.
        fill_cost: (portalNum(ord.taker_fill_cost_dollars) ?? 0) +
                   (portalNum(ord.maker_fill_cost_dollars) ?? 0),
        fill_fees: (portalNum(ord.taker_fees_dollars) ?? 0) +
                   (portalNum(ord.maker_fees_dollars) ?? 0),
      };
    } catch { /* the placement stands; we just cannot describe it yet */ }
    // PARTIAL TAKE: the IOC remainder is gone, and the reader's next question
    // is "what would taking the rest cost NOW?" (owner ask 2026-08-31). Fetch
    // the fresh book and hand back the ask ON THE ORDER'S OWN SIDE plus its
    // size, so the slip can offer "continue at the next price" with real
    // numbers instead of sending the reader off to re-find the rung. Only for
    // takes with nothing left resting — a downgraded-TIF remainder RESTS, and
    // that story is the tif_downgraded line's, not this one's.
    let nextAsk: { next_ask: number | null; next_ask_size: number | null } | null = null;
    // An IOC take that was not downgraded has NO resting remainder by
    // construction; a stale remaining > 0 in the read-back is not a reason
    // to withhold the offer (that was the 2026-09-08 miss).
    const remainderRests = tifDowngraded && !!(state?.remaining && state.remaining > 0);
    if (w.mode === "take" && state && state.filled !== null &&
        state.filled < w.count - 1e-9 && !remainderRests) {
      try {
        const bk = await ordersBook(w.ticker);
        nextAsk = w.side === "yes"
          ? { next_ask: bk.yes_ask, next_ask_size: bk.yes_ask_size }
          // A NO taker lifts the NO ask (= 1 − yes_bid); its size is the
          // best YES bid's size.
          : { next_ask: bk.no_ask, next_ask_size: bk.yes_bid_size };
      } catch { /* offer simply not made this time */ }
    }
    ordersAudit(acct, { event: "placed", key, ticker: w.ticker, order_id: orderId, cost: w.cost, state, ...(nextAsk ?? {}) });
    // The attributable copy, beside the durable JSONL line. Never awaited:
    // the exchange already has the order.
    appOrdersRecord(acct, w, orderId, state, userId);
    return {
      ok: true,
      echo: { ...pickWire(w), order_id: orderId, tif_downgraded: tifDowngraded, state, ...(nextAsk ?? {}) },
    };
  }
  ordersAudit(acct, {
    event: "place_failed", key, ticker: w.ticker, status: resp.status,
    resp: JSON.stringify(resp.json).slice(0, 300),
  });
  return {
    ok: false,
    echo: {
      ...pickWire(w), http_status: resp.status,
      message: String(resp.json?.error?.message || resp.json?.message ||
                      resp.json?.text || "order rejected").slice(0, 200),
    },
  };
}

/** One resting order's live state, straight from the exchange. Null when the
 *  read failed — "we could not tell", which is never reported as a status. */
async function ordersReadState(acct: PortalAccount, orderId: string): Promise<
  { status: string; filled: number | null; remaining: number | null } | null
> {
  try {
    const back = await portalGet(acct, `/portfolio/orders/${encodeURIComponent(orderId)}`);
    const ord = back?.order || back || {};
    return {
      status: String(ord.status || ""),
      filled: portalNum(ord.fill_count_fp ?? ord.fill_count),
      remaining: portalNum(ord.remaining_count_fp ?? ord.remaining_count),
    };
  } catch {
    return null;
  }
}

type AppRestingOrder = {
  order_id: string; client_order_id: string; ticker: string;
  side: string; remaining: number | null;
};

/** This app's resting orders — the ONLY ones the cancel/convert routes may
 *  touch. Cursor always drained (kalshi-rfq's 2026-07-22 page-1-only incident:
 *  a partial list made a reconciler re-place 833 orders instead of 167). */
async function ordersRestingApp(acct: PortalAccount): Promise<AppRestingOrder[]> {
  const out: AppRestingOrder[] = [];
  let cursor = "";
  for (let page = 0; page < 10; page++) {
    const body = await portalGet(acct, "/portfolio/orders?status=resting&limit=200" +
      (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""));
    for (const o of body?.orders || []) {
      const coid = String(o.client_order_id || "");
      if (!coid.startsWith(ORDERS_TAG)) continue;      // never ours to cancel
      out.push({
        order_id: String(o.order_id || ""),
        client_order_id: coid,
        ticker: String(o.ticker || ""),
        side: String(o.outcome_side || o.side || ""),
        remaining: portalNum(o.remaining_count_fp ?? o.remaining_count),
      });
    }
    cursor = String(body?.cursor || "");
    if (!cursor) break;
  }
  return out;
}

// The kill switch. Deliberately NOT gated on CFB_ORDERS_LIVE: cancelling can
// only ever REDUCE exposure, and a kill switch that is staged off is not a
// kill switch. It can still only reach orders tagged `cfbapp-` — the maker
// pipeline's own resting book is untouchable from here.
app.post("/api/portfolio/cfb/orders/cancel", asyncRoute(async (req: Request, res: Response) => {
  const acct = portalGate(req, res);
  if (!acct) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const all = body.all === true;
  const orderId = typeof body.order_id === "string" ? body.order_id.trim() : "";
  if (all === Boolean(orderId)) {
    res.status(400).json({ error: "bad_request", detail: 'send {order_id} OR {all:true}' });
    return;
  }
  if (!portalPrivateKey(acct) || !acct.keyId) {
    res.status(503).json({ error: "kalshi_credentials_missing" });
    return;
  }
  let mine: { order_id: string; client_order_id: string; ticker: string }[];
  try {
    mine = await ordersRestingApp(acct);
  } catch (err: any) {
    res.status(502).json({ error: "resting_read_failed", detail: String(err?.message ?? err).slice(0, 200) });
    return;
  }
  const targets = all ? mine : mine.filter((o) => o.order_id === orderId);
  if (!all && targets.length === 0) {
    // TELL THE TRUTH ABOUT WHY. "Not a resting cfbapp- order" covers two very
    // different facts — "not yours to touch" and "yours, but it already filled
    // or was already cancelled" — and a per-order ✕ that reported the second as
    // the first would read as a bug in the app rather than as what happened to
    // the order. So the order is read back: if it carries our tag we report its
    // REAL state, and a fill is never dressed up as a successful cancel.
    const state = await ordersReadState(acct, orderId);
    const ours = state !== null && (await ordersOwnedByApp(acct, orderId));
    if (ours) {
      ordersAudit(acct, { event: "cancel_refused", order_id: orderId, reason: "not_resting", state });
      res.status(409).json({
        error: "not_resting",
        detail: `that order is no longer resting (${state?.status || "unknown"})` +
                (state?.filled ? ` — ${state.filled} filled` : ""),
        state,
      });
      return;
    }
    ordersAudit(acct, { event: "cancel_refused", order_id: orderId, reason: "not_app_order" });
    res.status(404).json({
      error: "not_app_order",
      detail: "that order is not a resting cfbapp- order; this route cannot cancel it",
    });
    return;
  }
  const cancelled: any[] = [];
  const failed: any[] = [];
  for (const t of targets) {
    const r = await portalSend(acct, "DELETE", `/portfolio/events/orders/${encodeURIComponent(t.order_id)}`);
    if (r.status >= 200 && r.status < 300) cancelled.push(t);
    else failed.push({ ...t, http_status: r.status });
  }
  // A single-order cancel reports the order's state AFTER the delete: a rest
  // that filled between the scan and the delete comes back as filled, not as a
  // cancel that never happened.
  if (!all && cancelled.length === 1) {
    (cancelled[0] as any).state = await ordersReadState(acct, cancelled[0].order_id);
  }
  ordersAudit(acct, { event: "cancel", all, scanned: mine.length, cancelled: cancelled.length, failed: failed.length });
  res.json({ scanned: mine.length, cancelled, failed });
}));

/** Does this order carry OUR tag? The authorisation test for a single-order
 *  route when the order is no longer in the resting list. Reads as the
 *  session's own account, so one trader's order id proves nothing here about
 *  another's. */
async function ordersOwnedByApp(acct: PortalAccount, orderId: string): Promise<boolean> {
  try {
    const back = await portalGet(acct, `/portfolio/orders/${encodeURIComponent(orderId)}`);
    const ord = back?.order || back || {};
    return String(ord.client_order_id || "").startsWith(ORDERS_TAG);
  } catch {
    return false;
  }
}

// ============================================================================
// CONVERT — turn one of THIS APP's resting orders into a take, in one step
//
//   POST /api/portfolio/cfb/orders/convert
//   { idempotency_key, order_id, ticker, side, count_fp, limit_price }
//
// WHY IT IS A SERVER ROUTE and not two client calls. A rest becoming a take is
// cancel-then-place, and the window between them is the whole risk: a client
// that cancelled, then had its take refused (or lost the network) would leave
// the owner with NO order and no idea. Server-side the two steps share one
// idempotency key, one audit trail and one answer, and the composite outcome —
// "rest cancelled, take NOT placed" — is a first-class response instead of a
// state nobody reports.
//
// ORDER OF OPERATIONS, and every one of them is deliberate:
//   1. Validate + strict field allowlist (same as placement).
//   2. Idempotency FIRST: a replay returns the original answer. The key covers
//      the WHOLE two-step, so a double-tap can never cancel twice or take twice.
//   3. Verify the order is cfbapp-tagged AND still resting, and that its ticker
//      matches the request. The pipeline's cfbmk book stays unreachable.
//   4. Caps: this take counts against the per-order, per-request and 24h caps
//      exactly like any other placement.
//   5. RE-READ THE LIVE BOOK and refuse if the crossing price is worse than the
//      confirmed limit — BEFORE anything is cancelled. The same honesty
//      contract as a take placement: the fresh book comes back with the refusal.
//   6. Cancel the rest, then CONFIRM the cancel by reading the order back. A
//      cancel we cannot confirm stops the whole thing: we never place on top of
//      an order that might still be working.
//   7. Take the REMAINING count the cancel confirmed (never more — a rest that
//      partly filled between the read and the cancel must not be over-bought),
//      through `ordersSubmitOne`, the same path every other order goes down.
//
// DRY RUN (CFB_ORDERS_LIVE unset) mutates NOTHING — not even the cancel. A
// staged mode that pulled a real order while placing nothing would leave the
// owner strictly worse off, which is the opposite of staging.
// ============================================================================
app.post("/api/portfolio/cfb/orders/convert", asyncRoute(async (req: Request, res: Response) => {
  const acct = portalGate(req, res);
  if (!acct) return;

  const body = (req.body ?? {}) as Record<string, unknown>;
  const bad = (status: number, payload: any) => {
    ordersAudit(acct, { event: "convert_reject", status, ...payload });
    res.status(status).json(payload);
  };

  const forbidden = ordersForbidden(body, "request");
  if (forbidden) { bad(400, { error: "forbidden_field", detail: forbidden }); return; }
  const ALLOWED = ["idempotency_key", "order_id", "ticker", "side", "count_fp", "limit_price", "unit_size"];
  for (const k of Object.keys(body)) {
    if (!ALLOWED.includes(k)) {
      bad(400, { error: "unexpected_field", detail: `request: "${k}"` });
      return;
    }
  }

  const key = String(body.idempotency_key ?? "");
  if (!ORDERS_KEY_RE.test(key)) {
    bad(400, { error: "bad_idempotency_key", detail: "8-64 chars of [A-Za-z0-9_-]" });
    return;
  }
  const ikey = ordersIdemScope(acct, key);
  const replay = ordersIdemGet(ikey);
  if (replay) {
    ordersAudit(acct, { event: "replay", key, status: replay.status, route: "convert" });
    res.status(replay.status).json({ ...replay.body, replayed: true });
    return;
  }
  if (ordersInflight.has(ikey)) {
    res.status(409).json({ error: "in_flight", idempotency_key: key });
    return;
  }
  ordersInflight.add(ikey);
  try {
    const orderId = String(body.order_id ?? "").trim();
    if (!orderId || orderId.length > 64) {
      bad(400, { error: "bad_order_id" }); return;
    }
    const ticker = String(body.ticker ?? "");
    if (!ORDERS_TICKER_RE.test(ticker)) {
      bad(400, { error: "bad_ticker", detail: ticker.slice(0, 60) }); return;
    }
    const side = body.side === "yes" || body.side === "no" ? body.side : null;
    if (!side) { bad(400, { error: "bad_side" }); return; }
    const price = Number(body.limit_price);
    const priceCents = Math.round(price * 100);
    if (!Number.isFinite(price) || Math.abs(price * 100 - priceCents) > 1e-6 ||
        priceCents < 1 || priceCents > 99) {
      bad(400, { error: "bad_price", detail: "whole cents in 0.01..0.99" }); return;
    }
    const want = Number(body.count_fp);
    if (!Number.isInteger(want) || want < 1 || want > 10_000) {
      bad(400, { error: "bad_count", detail: "1..10000 whole contracts" }); return;
    }

    // --- 3. it must be OURS, and still resting ---------------------------
    let mine: AppRestingOrder[];
    try {
      mine = await ordersRestingApp(acct);
    } catch (err: any) {
      bad(502, { error: "resting_read_failed", detail: String(err?.message ?? err).slice(0, 200) });
      return;
    }
    const rest = mine.find((o) => o.order_id === orderId);
    if (!rest) {
      const state = await ordersReadState(acct, orderId);
      const ours = state !== null && (await ordersOwnedByApp(acct, orderId));
      bad(ours ? 409 : 404, ours
        ? {
            error: "not_resting", state,
            detail: `that order is no longer resting (${state?.status || "unknown"})` +
                    (state?.filled ? ` — ${state.filled} filled` : ""),
          }
        : {
            error: "not_app_order",
            detail: "that order is not a resting cfbapp- order; this route cannot touch it",
          });
      return;
    }
    if (rest.ticker !== ticker) {
      bad(409, {
        error: "ticker_mismatch",
        detail: `order ${orderId} is on ${rest.ticker}, not ${ticker}`,
      });
      return;
    }

    // Never take more than is still working. The client sends the remaining it
    // last saw; the exchange's own number wins when it is smaller.
    const count = rest.remaining !== null && Number.isFinite(rest.remaining)
      ? Math.min(want, Math.floor(rest.remaining))
      : want;
    if (count < 1) {
      bad(409, {
        error: "nothing_resting",
        detail: "that order has nothing left working to convert",
      });
      return;
    }

    // --- 4. caps: this take counts, like any other placement --------------
    const fee = ordersFee(price, count, "take");
    const cost = Math.round((price * count + fee) * 100) / 100;
    const capOrder = ordersCapOrder(body.unit_size);
    if (cost > capOrder + 1e-9) {
      bad(400, { error: "cap_order", detail: `costs $${cost.toFixed(2)}`, cap: capOrder });
      return;
    }
    if (cost > capOrder * 2 + 1e-9) {
      bad(400, { error: "cap_request", total: cost, cap: capOrder * 2 }); return;
    }
    const spent = ordersSpent24h(acct); // reported in totals; no cap enforced

    const w: WireOrder = {
      ticker, side, mode: "take", price_dollars: price, count, fee, cost,
      client_order_id: `${ORDERS_TAG}${key}-cv`,
      yes_price: side === "yes" ? price : Math.round((1 - price) * 100) / 100,
      book_side: side === "yes" ? "bid" : "ask",
    };

    // --- 5. live book, BEFORE anything is cancelled -----------------------
    let bk: OrdersBook;
    try {
      bk = await ordersBook(ticker);
    } catch (err: any) {
      bad(502, { error: "book_unavailable", detail: String(err?.message ?? err).slice(0, 200) });
      return;
    }
    const checkedAt = new Date().toISOString();
    const ask = side === "yes" ? bk.yes_ask : bk.no_ask;
    if (ask === null || ask > price + 1e-9) {
      const payload = {
        error: ask === null ? "no_offer" : "book_moved",
        dry_run: !acct.ordersLive, checked_at: checkedAt,
        detail: ask === null
          ? "nothing offered on that side right now — the rest was left alone"
          : `book moved: ask now ${ask.toFixed(2)} — the rest was left alone`,
        book: bk, cancel: null, placed: [],
      };
      ordersAudit(acct, { event: "convert_book_reject", key, order_id: orderId, ask, limit: price });
      ordersIdemPut(ikey, { status: 409, body: payload });
      res.status(409).json(payload);
      return;
    }

    const wouldPlace = {
      ...pickWire(w), book: bk,
      post_only: false, time_in_force: "immediate_or_cancel",
    };
    ordersAudit(acct, {
      event: "convert_request", key, live: acct.ordersLive, order_id: orderId,
      ticker, side, count, price, ask, cost, spent_24h: Math.round(spent * 100) / 100,
    });

    // --- DRY RUN: nothing is cancelled and nothing is placed --------------
    if (!acct.ordersLive) {
      const payload = {
        dry_run: true, idempotency_key: key, checked_at: checkedAt,
        would_cancel: { order_id: orderId, ticker, remaining: rest.remaining },
        would_place: [wouldPlace], placed: [], cancel: null,
        totals: { cost, spent_24h: Math.round(spent * 100) / 100 },
        note: "order entry is not live for this account — the resting order was NOT " +
              "cancelled and nothing was submitted to Kalshi.",
      };
      ordersAudit(acct, { event: "convert_dry_run", key, order_id: orderId });
      ordersIdemPut(ikey, { status: 200, body: payload });
      res.status(200).json(payload);
      return;
    }

    if (!portalPrivateKey(acct) || !acct.keyId) {
      bad(503, { error: "kalshi_credentials_missing" }); return;
    }

    // --- 6. cancel the rest, and CONFIRM it -------------------------------
    const del = await portalSend(
      acct, "DELETE", `/portfolio/events/orders/${encodeURIComponent(orderId)}`);
    const afterCancel = await ordersReadState(acct, orderId);
    const cancelOk = del.status >= 200 && del.status < 300 &&
      (afterCancel === null || afterCancel.status === "" ||
       !/resting|open/i.test(afterCancel.status));
    if (!cancelOk) {
      const payload = {
        dry_run: false, idempotency_key: key, checked_at: checkedAt,
        error: "cancel_failed",
        detail: `the resting order could not be cancelled (HTTP ${del.status})` +
                `${afterCancel ? ` — it reads ${afterCancel.status}` : ""}. ` +
                "Nothing was placed; the rest is still yours to pull.",
        cancel: { ok: false, order_id: orderId, http_status: del.status, state: afterCancel },
        placed: [], errors: [],
      };
      ordersAudit(acct, { event: "convert_cancel_failed", key, order_id: orderId, status: del.status, state: afterCancel });
      ordersIdemPut(ikey, { status: 409, body: payload });
      res.status(409).json(payload);
      return;
    }
    ordersAudit(acct, { event: "convert_cancelled", key, order_id: orderId, state: afterCancel });

    // What was actually left unfilled at the moment of the cancel. Smaller than
    // the client's number when the rest partly filled in between.
    const leftover = afterCancel && afterCancel.remaining !== null &&
      Number.isFinite(afterCancel.remaining)
      ? Math.floor(afterCancel.remaining)
      : count;
    const takeCount = Math.min(count, Math.max(leftover, 0));
    const cancelEcho = { ok: true, order_id: orderId, ticker, state: afterCancel };
    if (takeCount < 1) {
      const payload = {
        dry_run: false, idempotency_key: key, checked_at: checkedAt,
        error: "cancelled_nothing_left",
        detail: "The rest was cancelled, but it had already filled — there was " +
                "nothing left to take. Your fills show as a held position.",
        cancel: cancelEcho, placed: [], errors: [],
      };
      ordersIdemPut(ikey, { status: 409, body: payload });
      res.status(409).json(payload);
      return;
    }
    if (takeCount !== count) {
      // Re-price the smaller order so the echoed fee/cost are the real ones.
      w.count = takeCount;
      w.fee = ordersFee(price, takeCount, "take");
      w.cost = Math.round((price * takeCount + w.fee) * 100) / 100;
      ordersAudit(acct, { event: "convert_shrunk", key, order_id: orderId, from: count, to: takeCount });
    }

    // --- 7. the take, down the ONE placement path -------------------------
    const sub = await ordersSubmitOne(acct, w, key, supaUserOf(req)?.id ?? null);
    const after = ordersSpent24h(acct);
    if (!sub.ok) {
      const payload = {
        dry_run: false, idempotency_key: key, checked_at: checkedAt,
        error: "cancelled_not_placed",
        detail: "The resting order was CANCELLED but the take was NOT placed. " +
                "You have no order on this market right now.",
        cancel: cancelEcho, placed: [], errors: [sub.echo],
      };
      ordersAudit(acct, { event: "convert_take_failed", key, order_id: orderId, echo: sub.echo });
      ordersIdemPut(ikey, { status: 409, body: payload });
      res.status(409).json(payload);
      return;
    }
    const payload = {
      dry_run: false, idempotency_key: key, checked_at: checkedAt,
      cancel: cancelEcho, placed: [sub.echo], errors: [],
      totals: { cost: w.cost, spent_24h: Math.round(after * 100) / 100 },
    };
    ordersAudit(acct, { event: "convert_done", key, order_id: orderId, placed: sub.echo?.order_id });
    ordersIdemPut(ikey, { status: 200, body: payload });
    res.status(200).json(payload);
  } finally {
    ordersInflight.delete(ikey);
  }
}));

// ============================================================================
// WEB PUSH — owner fill + settlement alerts (2026-08-29, owner asks:
// "notifications as resting stuff fills" / "notifications for bets settling").
//
// The client half is src/lib/push.ts + the My Book "Alerts" row; the worker
// that displays these is PUSH-ONLY (src/sw.ts — no fetch handler, by rule).
//
// Configured entirely by env: VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY (generate
// once with `npx web-push generate-vapid-keys`), optional VAPID_SUBJECT.
// Without them every endpoint answers 503 push_not_configured and the poller
// never starts — staged exactly like CFB_ORDERS_LIVE.
//
// The subscription store is a FILE (CFB_PUSH_SUBS_PATH, default os.tmpdir()),
// which on Render means A DEPLOY CAN WIPE IT — the same ephemeral-disk caveat
// as the orders audit JSONL. Two mitigations: subscribed clients silently
// re-POST their subscription on every owner page load, and the persistent-disk
// action already owed for the audit log covers this file too.
//
// The poller reuses portalFills() (NCAAF-only, normalized) once a minute and
// notifies on MAKER fills only (is_taker=false): taker fills are the owner's
// own button press, they were watching. The watermark starts at boot so a
// restart never replays history.
//
// ORDERING: this section must stay ABOVE the `app.use("/api", …)` unknown-
// route catch-all — Express matches in registration order, and these routes
// shipped BELOW it on 2026-08-29 and 404'd in production until moved.
// ============================================================================

const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY || "";
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY || "";
const PUSH_ON = Boolean(VAPID_PUBLIC && VAPID_PRIVATE);
if (PUSH_ON) {
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || "mailto:admin@mvpeav.com",
    VAPID_PUBLIC, VAPID_PRIVATE,
  );
}

/** `account` scopes the alerts: a device hears about the account it was
 *  logged into when it subscribed, and nothing else. Re-subscribing after a
 *  login to the other account MOVES the device (replace-by-endpoint below) —
 *  alerts follow the most recent login on that device. */
type PushSub = { endpoint: string; keys: { p256dh: string; auth: string }; account: string };
const PUSH_SUBS_PATH =
  process.env.CFB_PUSH_SUBS_PATH || path.join(os.tmpdir(), "cfb_push_subs.json");
const PUSH_SUBS_MAX = 20; // a handful of traders' devices, not a mailing list

let pushSubs: PushSub[] = [];
try {
  const raw = JSON.parse(fs.readFileSync(PUSH_SUBS_PATH, "utf8"));
  // Rows stored before multi-account carry no account field and were all the
  // base account's devices.
  if (Array.isArray(raw)) {
    pushSubs = raw.map((s: any) => ({ ...s, account: String(s?.account || "mp") }));
  }
} catch { /* first boot, or a wiped disk — clients re-sync on next visit */ }

function pushSubsSave(): void {
  try {
    fs.writeFileSync(PUSH_SUBS_PATH, JSON.stringify(pushSubs));
  } catch (err: any) {
    console.warn("[push] subs save failed:", err?.message ?? err);
  }
}

/** Send one payload to every device OF ONE ACCOUNT; prune subscriptions the
 *  push service reports gone (404/410 = unsubscribed or expired). Failures
 *  come back WITH the push service's own words — a 403 VAPID mismatch looked
 *  exactly like success until the test endpoint learned to say so (live
 *  lesson 2026-08-29). */
async function pushSendAll(accountId: string, payload: Record<string, unknown>): Promise<{
  sent: number; gone: number; failures: Array<{ code: number; detail: string }>;
}> {
  const body = JSON.stringify(payload);
  const dead = new Set<string>();
  const failures: Array<{ code: number; detail: string }> = [];
  let sent = 0;
  await Promise.all(pushSubs.filter((s) => s.account === accountId).map(async (s) => {
    try {
      await webpush.sendNotification(s, body, { TTL: 3600 });
      sent++;
    } catch (err: any) {
      const code = Number(err?.statusCode) || 0;
      if (code === 404 || code === 410) { dead.add(s.endpoint); return; }
      const detail = String(err?.body || err?.message || err).slice(0, 300);
      failures.push({ code, detail });
      console.warn("[push] send failed:", code, detail);
    }
  }));
  if (dead.size) {
    pushSubs = pushSubs.filter((s) => !dead.has(s.endpoint));
    pushSubsSave();
  }
  return { sent, gone: dead.size, failures };
}

app.get("/api/push/pubkey", (req: Request, res: Response) => {
  if (!portalGate(req, res)) return;
  if (!PUSH_ON) { res.status(503).json({ error: "push_not_configured" }); return; }
  res.json({ publicKey: VAPID_PUBLIC });
});

app.post("/api/push/subscribe", (req: Request, res: Response) => {
  const acct = portalGate(req, res);
  if (!acct) return;
  if (!PUSH_ON) { res.status(503).json({ error: "push_not_configured" }); return; }
  const s = req.body?.subscription;
  const endpoint = String(s?.endpoint || "");
  const p256dh = String(s?.keys?.p256dh || "");
  const auth = String(s?.keys?.auth || "");
  if (!endpoint.startsWith("https://") || !p256dh || !auth) {
    res.status(400).json({ error: "bad_subscription" });
    return;
  }
  // Replace-by-endpoint: a device that re-subscribes after logging into a
  // different account MOVES to it — its alerts follow its current login.
  pushSubs = pushSubs.filter((x) => x.endpoint !== endpoint);
  pushSubs.push({ endpoint, keys: { p256dh, auth }, account: acct.id });
  if (pushSubs.length > PUSH_SUBS_MAX) pushSubs = pushSubs.slice(-PUSH_SUBS_MAX);
  pushSubsSave();
  res.json({ ok: true, devices: pushSubs.filter((x) => x.account === acct.id).length });
});

app.post("/api/push/test", asyncRoute(async (req: Request, res: Response) => {
  const acct = portalGate(req, res);
  if (!acct) return;
  if (!PUSH_ON) { res.status(503).json({ error: "push_not_configured" }); return; }
  const devices = pushSubs.filter((x) => x.account === acct.id).length;
  if (!devices) { res.status(400).json({ error: "no_subscriptions" }); return; }
  const r = await pushSendAll(acct.id, {
    title: "MVPEAV push works",
    body: `This device will hear about resting fills (${acct.label}).`,
    tag: "cfb-push-test",
  });
  // pubkey_prefix lets the client spot a pasted-key mismatch without ever
  // shipping the whole key back around.
  res.json({ ok: r.sent > 0, ...r, devices,
             pubkey_prefix: VAPID_PUBLIC.slice(0, 12) });
}));

/** "KXNCAAFSPREAD-26AUG29UNCTCU-UNC20" -> "UNC20 spread · UNCTCU". */
function pushTickerWords(t: string): string {
  const m = t.match(/^KXNCAAF([A-Z0-9]+)-\d{2}[A-Z]{3}\d{2}([A-Z0-9]+)-(.+)$/);
  if (!m) return t;
  const fam = m[1] === "GAME" ? "ML" : m[1].toLowerCase();
  return `${m[3]} ${fam} · ${m[2]}`;
}

const PUSH_FILL_POLL_MS = 60_000;
/** Per-account watermarks, initialised at boot (= now: never replay history).
 *  An account added by env later simply starts at its first tick. */
const pushWatermarks = new Map<string, { fill: number; settle: number }>();
function pushWatermarkOf(accountId: string): { fill: number; settle: number } {
  let w = pushWatermarks.get(accountId);
  if (!w) { w = { fill: Date.now(), settle: Date.now() }; pushWatermarks.set(accountId, w); }
  return w;
}
let pushFillBusy = false;

/** One 60s tick watches BOTH halves of a bet's life — maker fills (the order
 *  became a position) and settlements (the position became money, owner ask
 *  2026-08-29) — FOR EACH account that has a subscribed device. Alerts go
 *  only to that account's devices. Same watermark discipline throughout:
 *  start at boot, advance only after a successful fetch, so restarts never
 *  replay and blips never skip. */
async function pushFillPoll(): Promise<void> {
  if (pushFillBusy || !pushSubs.length) return;
  pushFillBusy = true;
  try {
    for (const acct of PORTAL_ACCOUNTS) {
      // Listeners = this account's own devices OR a paired friend's devices
      // (friends hear about each other's fills — the Friend Feed's push half).
      const listening = pushSubs.some((s) => s.account === acct.id) ||
        (PORTAL_FRIENDS.get(acct.id) ?? []).some(
          (fid) => pushSubs.some((s) => s.account === fid));
      if (!listening) continue; // nobody listening
      if (!portalPrivateKey(acct) || !acct.keyId) continue; // no Kalshi creds
      await pushPollAccount(acct);
    }
  } finally {
    pushFillBusy = false;
  }
}

async function pushPollAccount(acct: PortalAccount): Promise<void> {
  const mark = pushWatermarkOf(acct.id);
  try {
    const fills = await portalFills(acct);
    const fresh = fills.filter((f) =>
      !f.is_taker && Date.parse(f.created_time) > mark.fill);

    // One notification per ticker, fills within the poll window summed — a
    // ladder filling rung by rung should read as one event per market, not a
    // buzz per contract.
    const byTicker = new Map<string, { count: number; price: number | null; side: string }>();
    for (const f of fresh) {
      const cur = byTicker.get(f.ticker) ?? { count: 0, price: null, side: f.side };
      cur.count += f.count ?? 0;
      cur.price = f.side === "no" ? f.no_price : f.yes_price;
      byTicker.set(f.ticker, cur);
    }
    for (const [ticker, g] of byTicker) {
      const px = g.price === null ? "" : ` @ ${Math.round(g.price * 100)}¢`;
      await pushSendAll(acct.id, {
        title: "Resting order filled",
        body: `${g.count} × ${pushTickerWords(ticker)} — ${g.side.toUpperCase()}${px}`,
        tag: `cfb-fill-${ticker}`,
        url: "/cfb/scoreboard",
      });
      console.log(`[push] fill notified (${acct.id}): ${g.count} × ${ticker}${px}`);
    }

    // FRIEND fills: paired accounts hear about EVERY fresh fill, taker
    // included — a taker fill IS "your friend just took a bet", the exact
    // event the Friend Feed exists for (owner ask 2026-09-01). Same window
    // as above (watermark advances below, after both notification passes).
    const friendIds = (PORTAL_FRIENDS.get(acct.id) ?? [])
      .filter((fid) => pushSubs.some((s) => s.account === fid));
    if (friendIds.length) {
      const allFresh = fills.filter((f) => Date.parse(f.created_time) > mark.fill);
      const byTickerAll = new Map<string, { count: number; price: number | null; side: string }>();
      for (const f of allFresh) {
        const cur = byTickerAll.get(f.ticker) ?? { count: 0, price: null, side: f.side };
        cur.count += f.count ?? 0;
        cur.price = f.side === "no" ? f.no_price : f.yes_price;
        byTickerAll.set(f.ticker, cur);
      }
      for (const [ticker, g] of byTickerAll) {
        const px = g.price === null ? "" : ` @ ${Math.round(g.price * 100)}¢`;
        for (const fid of friendIds) {
          await pushSendAll(fid, {
            title: `${acct.label} placed a bet`,
            body: `${g.count} × ${pushTickerWords(ticker)} — ${g.side.toUpperCase()}${px}`,
            tag: `cfb-friend-fill-${acct.id}-${ticker}`,
            url: "/cfb/scoreboard",
          });
        }
        console.log(`[push] friend fill notified (${acct.id} -> ${friendIds.join("+")}): ${g.count} × ${ticker}${px}`);
      }
    }

    // Advance on everything seen (taker fills included) so nothing renotifies;
    // only after a successful fetch, so an API blip never skips a fill.
    for (const f of fills) {
      const ts = Date.parse(f.created_time);
      if (Number.isFinite(ts) && ts > mark.fill) mark.fill = ts;
    }
  } catch (err: any) {
    console.warn(`[push] fill poll failed (${acct.id}):`, err?.message ?? err);
  }

  // ---- settlements: one notification per poll batch. A game settling drops
  // a whole slate of markets inside a minute; per-market buzzes would be a
  // drumroll, so the batch is summed with the first few itemized. Dollars are
  // PRE-FEE, matching the Kalshi-record block (reconciles with Kalshi's app).
  try {
    const settlements = await portalSettlements(acct);
    const fresh = settlements.filter((s) =>
      Date.parse(s.settled_time) > mark.settle);

    if (fresh.length) {
      const rows = fresh.map((s) => {
        const net = s.revenue - s.cost;
        return {
          net,
          line: `${net > 0 ? "W" : net < 0 ? "L" : "–"} ${pushTickerWords(s.ticker)} ` +
                `${net >= 0 ? "+" : "−"}$${Math.abs(net).toFixed(2)}`,
          title: s.event_title,
        };
      });
      const wins = rows.filter((r) => r.net > 0).length;
      const losses = rows.filter((r) => r.net < 0).length;
      const total = rows.reduce((a, r) => a + r.net, 0);
      const money = `${total >= 0 ? "+" : "−"}$${Math.abs(total).toFixed(2)}`;
      const title = rows.length === 1
        ? `Bet settled: ${wins ? "WON" : losses ? "LOST" : "flat"} ${money}`
        : `${rows.length} bets settled: ${wins}W–${losses}L, net ${money}`;
      const body = rows.length === 1
        ? `${rows[0].line.slice(2)}${rows[0].title ? ` · ${rows[0].title}` : ""}`
        : rows.slice(0, 4).map((r) => r.line).join("\n") +
          (rows.length > 4 ? `\n…and ${rows.length - 4} more` : "");
      await pushSendAll(acct.id, {
        title, body, tag: `cfb-settle-${Date.now()}`, url: "/cfb/scoreboard",
      });
      console.log(`[push] settlements notified (${acct.id}): ${rows.length} (${money})`);
    }

    for (const s of settlements) {
      const ts = Date.parse(s.settled_time);
      if (Number.isFinite(ts) && ts > mark.settle) mark.settle = ts;
    }
  } catch (err: any) {
    console.warn(`[push] settlement poll failed (${acct.id}):`, err?.message ?? err);
  }
}
if (PUSH_ON) setInterval(pushFillPoll, PUSH_FILL_POLL_MS);

// ----------------------------------------------------------------------------
// BLOG DRAFT PREVIEWS (2026-10-16)
//
// The owner's BlogBot uploads a draft's preview bundle to a PRIVATE Supabase
// Storage bucket ("blog-previews"): <token>/preview.json {meta, body, version,
// held, hold, expires} and <token>/img/<file>. The token is a 192-bit secret in
// the link https://www.mvpeav.com/preview/<token>. These routes read the bucket
// with the server's existing service-role client (no new credential). Nothing
// lists previews; a bad, unknown or expired token is a plain 404. Every answer
// is noindex / no-referrer / no-store. The bot deletes a bundle when the draft
// is published, skipped or 14 days old.
const PREVIEW_BUCKET = "blog-previews";
const PREVIEW_TOKEN_RE = /^[A-Za-z0-9_-]{32,64}$/;
// Images only: the bundle never needs anything else, and nothing but an image is
// ever served from this path.
const PREVIEW_FILE_RE = /^[A-Za-z0-9._-]{1,120}\.(png|jpe?g|webp|gif)$/i;

function previewHeaders(res: Response) {
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
}

function previewNotFound(res: Response) {
  previewHeaders(res);
  res.status(404).type("text/plain").send("Not found");
}

type PreviewDoc = { meta: Record<string, unknown>; body: string; version?: number; held?: boolean; hold?: string | null; expires?: string; edit_hash?: string; ws?: Record<string, unknown> };

/** One object from the private bucket, or null. Read with a cache-busting query string: Supabase's CDN kept serving
 *  the OLD preview.json for minutes after the bot overwrote it (found 2026-10-17: the bucket had v7, a plain read
 *  still answered v5), and the bot overwrites preview.json in place on every change. */
async function previewObject(key: string): Promise<Buffer | null> {
  if (!supa) return null;
  try {
    const r = await fetch(`${SUPABASE_URL}/storage/v1/object/authenticated/${PREVIEW_BUCKET}/${key}?cb=${Date.now()}`, {
      headers: { Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, apikey: SUPABASE_SERVICE_ROLE_KEY },
    });
    return r.ok ? Buffer.from(await r.arrayBuffer()) : null;
  } catch {
    return null;
  }
}

async function previewDoc(token: string): Promise<PreviewDoc | null> {
  if (!supa || !PREVIEW_TOKEN_RE.test(token)) return null;
  const data = await previewObject(`${token}/preview.json`);
  if (!data) return null;
  try {
    const doc = JSON.parse(data.toString("utf8")) as PreviewDoc;
    if (!doc || typeof doc.body !== "string" || !doc.meta) return null;
    if (!doc.expires || !(Date.parse(doc.expires) > Date.now())) return null;
    return doc;
  } catch {
    return null;
  }
}

app.get(
  "/api/preview/:token",
  asyncRoute(async (req: Request, res: Response) => {
    const doc = await previewDoc(String(req.params.token || ""));
    if (!doc) {
      previewNotFound(res);
      return;
    }
    previewHeaders(res);
    const editable = req.get("x-preview-edit") ? previewEditAllowed(doc, req) : false;
    res.json({
      meta: doc.meta, body: doc.body, version: doc.version ?? null, held: Boolean(doc.held), hold: doc.hold ?? null,
      editable,
      // The draft workspace (2026-10-19): outline, questions, image proposals, facts, publish state. Only for the owner's
      // edit link; the read-only link gets the article and nothing else.
      ...(editable && doc.ws && typeof doc.ws === "object" ? { ws: doc.ws } : {}),
    });
  })
);

// ---- Editing in the preview (2026-10-17) ----
// The owner taps a paragraph or heading on /preview/<token> and edits it in place. Writes need a SECOND secret: the bot
// puts sha256(edit secret) in preview.json as edit_hash and sends the owner an edit link (/preview/<token>#edit=<secret>;
// a fragment never reaches a server, a log or a referrer), and the page sends the secret back in X-Preview-Edit. The view
// token alone can never write. An accepted edit is only QUEUED here (_edits/<ms>-<hex>.json in the same private bucket):
// the owner's PC (BlogBot) pulls it within seconds, saves it as a new draft version, rebuilds the preview and writes
// _edit_results/<id>.json, which GET .../edits/:id hands back to the page. Nothing here changes a draft by itself.
const PREVIEW_EDIT_MAX = 20000;
const PREVIEW_EDIT_ID_RE = /^\d{13}-[a-f0-9]{8}$/;
// A paragraph edit can't sneak in a heading (it would shift every section), an embed or raw HTML; the bot checks again.
const PREVIEW_BAD_BLOCK_LINE = /^\s{0,3}(#{1,6}\s|::|<!--)/m;
const PREVIEW_HEADING_RE = /^#{2,3}\s+\S[^\n]*$/;
const previewEditHits = new Map<string, number[]>();

function previewEditAllowed(doc: PreviewDoc, req: Request): boolean {
  const secret = String(req.get("x-preview-edit") || "");
  const want = typeof doc.edit_hash === "string" ? doc.edit_hash : "";
  if (!secret || secret.length > 128 || !/^[a-f0-9]{64}$/.test(want)) return false;
  return crypto.timingSafeEqual(crypto.createHash("sha256").update(secret).digest(), Buffer.from(want, "hex"));
}

/** 60 edits per 10 minutes per preview: far beyond tapping, well short of a flood into the bucket. */
function previewEditRateOk(token: string): boolean {
  const now = Date.now();
  const hits = (previewEditHits.get(token) || []).filter((t) => now - t < 10 * 60_000);
  const ok = hits.length < 60;
  if (ok) hits.push(now);
  previewEditHits.set(token, hits);
  return ok;
}

app.post(
  "/api/preview/:token/edits",
  asyncRoute(async (req: Request, res: Response) => {
    const token = String(req.params.token || "");
    const doc = await previewDoc(token);
    if (!doc) {
      previewNotFound(res);
      return;
    }
    previewHeaders(res);
    if (!previewEditAllowed(doc, req)) {
      res.status(403).json({ error: "edit_forbidden", message: "This page can't take edits. Open the ✏️ Edit link from the bot again." });
      return;
    }
    if (!previewEditRateOk(token)) {
      res.status(429).json({ error: "rate_limited", message: "That's a lot of edits at once. Give it a minute." });
      return;
    }
    const b = (req.body || {}) as Record<string, unknown>;
    const kind = b.kind === "heading" ? "heading" : "block";
    const oldText = typeof b.old === "string" ? b.old : "";
    const newText = typeof b.new === "string" ? b.new : "";
    const nth = Number.isInteger(b.nth) && (b.nth as number) >= 0 && (b.nth as number) < 1000 ? (b.nth as number) : 0;
    const base = Number.isInteger(b.base_version) ? (b.base_version as number) : null;
    const bad = (message: string) => res.status(400).json({ error: "bad_edit", message });
    if (!oldText.trim() || oldText.length > PREVIEW_EDIT_MAX || newText.length > PREVIEW_EDIT_MAX) {
      bad("That edit is empty or too long.");
      return;
    }
    if (kind === "heading" && !(PREVIEW_HEADING_RE.test(oldText.trim()) && PREVIEW_HEADING_RE.test(newText.trim()))) {
      bad("A heading has to stay one line.");
      return;
    }
    if (kind === "block" && PREVIEW_BAD_BLOCK_LINE.test(newText)) {
      bad("Headings, embeds and HTML can't go into a paragraph edit. Use the bot for those.");
      return;
    }
    const id = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    const edit = { id, token, kind, old: oldText, new: newText, nth, base_version: base, at: new Date().toISOString() };
    const { error } = await supa!.storage
      .from(PREVIEW_BUCKET)
      .upload(`_edits/${id}.json`, Buffer.from(JSON.stringify(edit)), { contentType: "application/json", upsert: false });
    if (error) {
      res.status(502).json({ error: "queue_failed", message: "Couldn't save that edit. Try again." });
      return;
    }
    res.status(202).json({ id });
  })
);

app.get(
  "/api/preview/:token/edits/:id",
  asyncRoute(async (req: Request, res: Response) => {
    const token = String(req.params.token || ""), id = String(req.params.id || "");
    const doc = PREVIEW_EDIT_ID_RE.test(id) ? await previewDoc(token) : null;
    if (!doc || !previewEditAllowed(doc, req)) {
      previewNotFound(res);
      return;
    }
    previewHeaders(res);
    const data = await previewObject(`_edit_results/${id}.json`);
    if (data) {
      try {
        const r = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
        if (r.token === token) {
          res.json({ id, status: r.status, version: r.version ?? null, error: r.error ?? null, message: r.message ?? null });
          return;
        }
      } catch {
        /* a half-written result reads as still working */
      }
    }
    res.json({ id, status: "working" });
  })
);

// ---- The draft workspace (2026-10-19) ----
// The preview page is the whole workspace for a draft: outline, questions, images, facts, publish. Every button there is
// an ACTION, queued exactly like an edit (same _edits/ queue so the bot applies them in order, same secret, same rate
// limit); the bot answers in _edit_results/<id>.json. Uploads (a photo from the phone) land in _uploads/ and are only
// referenced by a later action (image_add / hero_set). Contract: cfb-props-sim/scripts/blogbot/WORKSPACE.md.
const PREVIEW_ACTIONS = new Set([
  "outline_write", "outline_redo", "outline_type", "outline_take", "draft_skip", "answer",
  "image_use", "image_swap", "image_drop", "image_note", "image_change", "image_move", "image_hero", "image_alt", "image_caption",
  "image_add", "graphic_new", "hero_set", "hero_alt", "hero_change",
  "section_rewrite", "rewrite_all", "tone_down", "stool", "undo_last",
  "facts_fix", "facts_keep", "injury",
  "publish_prepare", "publish_confirm", "publish_cancel", "schedule_cancel", "refresh",
  "table_add",                                   // 2026-10-21: a table built on the page ("+" -> Table)
  "guest_images", "guest_title", "title_set",    // 2026-10-21: the editor's AI helpers on a guest post + the headline pick
  "images_fill",                                 // 2026-10-29: the image bot (every section gets a picture or a graphic)
]);
// On a piece the bot wrote from a guest writer's outline (ws.writer), the writer edits with the same link the editor
// has, but only a signed-in editor may publish, schedule or skip it (owner 2026-10-29: "the editor takes it from there").
const PREVIEW_EDITOR_ONLY = new Set(["publish_prepare", "publish_confirm", "publish_cancel", "schedule_cancel", "draft_skip"]);
const PREVIEW_ACTION_ARGS_MAX = 8 * 1024;
const PREVIEW_UPLOAD_TYPES: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/heic": "heic", "image/heif": "heif",
};

/** The shared gate for workspace writes: a known token, the edit secret, the rate limit. -> true when the caller may go on. */
async function previewWriteGate(req: Request, res: Response, token: string): Promise<boolean> {
  const doc = await previewDoc(token);
  if (!doc) {
    previewNotFound(res);
    return false;
  }
  previewHeaders(res);
  if (!previewEditAllowed(doc, req)) {
    res.status(403).json({ error: "edit_forbidden", message: "This page can't take changes. Open the workspace link from the bot again." });
    return false;
  }
  if (!previewEditRateOk(token)) {
    res.status(429).json({ error: "rate_limited", message: "That's a lot at once. Give it a minute." });
    return false;
  }
  return true;
}

app.post(
  "/api/preview/:token/actions",
  supabaseAuth,                                   // a signed-in editor is recognised (PREVIEW_EDITOR_ONLY); nobody is rejected here
  asyncRoute(async (req: Request, res: Response) => {
    const token = String(req.params.token || "");
    if (!(await previewWriteGate(req, res, token))) return;
    const b = (req.body || {}) as Record<string, unknown>;
    const type = typeof b.type === "string" ? b.type : "";
    const args = b.args && typeof b.args === "object" && !Array.isArray(b.args) ? (b.args as Record<string, unknown>) : {};
    if (!PREVIEW_ACTIONS.has(type)) {
      res.status(400).json({ error: "bad_action", message: "The bot doesn't know that button." });
      return;
    }
    if (PREVIEW_EDITOR_ONLY.has(type)) {
      const doc = await previewDoc(token);
      if (doc?.ws && (doc.ws as Record<string, unknown>).writer && !deskStaffOf(supaUserOf(req))?.editor) {
        res.status(403).json({ error: "editor_only", message: "Publishing is the editor's call. Your edits are saved; he'll take it from here." });
        return;
      }
    }
    if (JSON.stringify(args).length > PREVIEW_ACTION_ARGS_MAX) {
      res.status(400).json({ error: "bad_action", message: "That's too long to send." });
      return;
    }
    const base = Number.isInteger(b.base_version) ? (b.base_version as number) : null;
    const id = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    const action = { id, token, kind: "action", type, args, base_version: base, at: new Date().toISOString() };
    const { error } = await supa!.storage
      .from(PREVIEW_BUCKET)
      .upload(`_edits/${id}.json`, Buffer.from(JSON.stringify(action)), { contentType: "application/json", upsert: false });
    if (error) {
      res.status(502).json({ error: "queue_failed", message: "Couldn't send that. Try again." });
      return;
    }
    res.status(202).json({ id });
  })
);

app.post(
  "/api/preview/:token/uploads",
  express.raw({ type: Object.keys(PREVIEW_UPLOAD_TYPES), limit: "15mb" }),
  asyncRoute(async (req: Request, res: Response) => {
    const token = String(req.params.token || "");
    if (!(await previewWriteGate(req, res, token))) return;
    const ctype = String(req.get("content-type") || "").split(";")[0].trim().toLowerCase();
    const ext = PREVIEW_UPLOAD_TYPES[ctype];
    const data = req.body;
    if (!ext || !Buffer.isBuffer(data) || data.length < 100) {
      res.status(400).json({ error: "bad_upload", message: "That doesn't look like a photo (JPEG, PNG, WebP, GIF or HEIC)." });
      return;
    }
    const name = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}.${ext}`;
    const { error } = await supa!.storage
      .from(PREVIEW_BUCKET)
      .upload(`_uploads/${name}`, data, { contentType: ctype, upsert: false });
    if (error) {
      res.status(502).json({ error: "upload_failed", message: "Couldn't upload that photo. Try again." });
      return;
    }
    res.status(201).json({ upload: name });
  })
);

app.get(
  "/api/preview/:token/img/:file",
  asyncRoute(async (req: Request, res: Response) => {
    const token = String(req.params.token || ""), file = String(req.params.file || "");
    if (!PREVIEW_TOKEN_RE.test(token) || !PREVIEW_FILE_RE.test(file) || file.includes("..")) {
      previewNotFound(res);
      return;
    }
    if (!(await previewDoc(token))) {
      previewNotFound(res);
      return;
    }
    const data = await previewObject(`${token}/img/${file}`);
    if (!data) {
      previewNotFound(res);
      return;
    }
    previewHeaders(res);
    res.type(path.extname(file) || "application/octet-stream");
    res.send(data);
  })
);

// ----------------------------------------------------------------------------
// THE WRITERS' DESK (owner 2026-10-21): /desk
//
// Roles live on the login itself, in Supabase app_metadata.blog = {roles: ["writer", "editor"], byline, x}; only the
// service role can set app_metadata, so a user can't grant themselves anything (cfb-props-sim/scripts/blogbot/staff.py
// sets them). The owner's uid is always both (BLOG_EDITORS overrides).
//
//   writer  submits an article (a Word file or pasted text) and sees where each of theirs stands. The site is only a
//           drop box: GET /api/desk/mine, POST /api/desk/uploads (the .docx), POST /api/desk/submissions.
//   editor  GET /api/desk/queue: every unpublished draft with its workspace link (the edit secret rides in the link's
//           fragment, exactly the link BlogBot sends on Telegram), guest submissions first.
//
// Storage is the same private preview bucket: _submissions/<id>/{submission.json, original.docx} written here,
// status.json written by BlogBot (submissions.py) on the owner's PC, and _index/drafts.json (the queue) also by BlogBot.
// The PC turns a submission into a workspace draft within a minute; nothing here edits or publishes anything.
// ----------------------------------------------------------------------------
const BLOG_EDITOR_UIDS = new Set(
  (process.env.BLOG_EDITORS || "fe22741b-0e66-4ab6-ac40-5b2722a1faf0")   // mvpeav (owner)
    .split(",").map((x) => x.trim()).filter(Boolean));
const DESK_SID_RE = /^\d{13}-[a-f0-9]{8}$/;
const DESK_EDIT_RE = /^[A-Za-z0-9_-]{16,128}$/;
const DESK_DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const DESK_SPORTS = new Set(["nfl", "cfb", "cbb", "nhl", "other"]);
const deskHits = new Map<string, number[]>();

type DeskStaff = { writer: boolean; editor: boolean; byline: string; x: string | null };

function deskStaffOf(u: SupaUser | null): DeskStaff | null {
  if (!u) return null;
  const b = u.blog || {};
  const roles = Array.isArray(b.roles) ? (b.roles as unknown[]).map(String) : [];
  const owner = BLOG_EDITOR_UIDS.has(u.id);
  const editor = owner || roles.includes("editor");
  const writer = editor || roles.includes("writer");
  if (!writer) return null;
  const s = (v: unknown, n: number) => (typeof v === "string" ? v.trim().slice(0, n) : "");
  return { writer, editor, byline: s(b.byline, 60) || (owner ? "MVPeav" : ""), x: s(b.x, 30).replace(/^@/, "") || (owner ? "MVPeav" : null) };
}

/** n per hour per uid and kind. */
function deskRateOk(key: string, n: number): boolean {
  const now = Date.now();
  const hits = (deskHits.get(key) || []).filter((t) => now - t < 3600_000);
  const ok = hits.length < n;
  if (ok) hits.push(now);
  deskHits.set(key, hits);
  return ok;
}

async function deskJson(key: string): Promise<Record<string, any> | null> {
  const data = await previewObject(key);
  if (!data) return null;
  try {
    const j = JSON.parse(data.toString("utf8"));
    return j && typeof j === "object" && !Array.isArray(j) ? j : null;
  } catch {
    return null;
  }
}

/** The newest submission ids (they start with the ms timestamp), newest first. */
async function deskSubmissionIds(limit: number): Promise<string[]> {
  const { data, error } = await supa!.storage.from(PREVIEW_BUCKET).list("_submissions", { limit: 1000 });
  if (error || !data) return [];
  return data.map((x) => x.name).filter((n) => DESK_SID_RE.test(n)).sort().reverse().slice(0, limit);
}

/** The gate for every desk route: a signed-in writer (and an editor when asked). -> the staff record, or null (answered). */
function deskGate(req: Request, res: Response, need: "writer" | "editor"): DeskStaff | null {
  res.set("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  if (!supa) { res.status(503).json({ error: "accounts_off", message: "Accounts aren't set up on this server." }); return null; }
  const u = supaUserOf(req);
  if (!u) { res.status(401).json({ error: "sign_in", message: "Sign in first." }); return null; }
  const st = deskStaffOf(u);
  if (!st || (need === "editor" && !st.editor)) {
    res.status(403).json({ error: "not_staff", message: need === "editor" ? "This is the editor's queue." : "This account isn't set up to write for the site yet." });
    return null;
  }
  return st;
}

app.use("/api/desk", supabaseAuth);

// ETSY SHOP DASHBOARD (owner 2026-12-07): owner-only /api/etsy/*; the feed and state live in the private bucket (server/etsy.ts).
app.use("/api/etsy", supabaseAuth);
registerEtsy(app, {
  accountsOn: Boolean(supa),
  userOf: supaUserOf,
  isOwner: (uid: string) => PORTAL_OWNER_UIDS.has(uid) || SIMBOOK_OWNER_UIDS.has(uid),
  readObject: previewObject,
  putJson: deskPutJson,
  signPaths: async (paths: string[], ttlSec: number) => {
    const out: Record<string, string> = {};
    if (!supa || !paths.length) return out;
    const { data } = await supa.storage.from(PREVIEW_BUCKET).createSignedUrls(paths, ttlSec);
    for (const r of data || []) {
      if (!r.path || !r.signedUrl || r.error) continue;
      out[r.path] = /^https?:/.test(r.signedUrl) ? r.signedUrl : `${SUPABASE_URL}/storage/v1${r.signedUrl}`;
    }
    return out;
  },
});

app.get("/api/desk/me", (req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  const u = supaUserOf(req);
  const st = deskStaffOf(u);
  res.json({ signed_in: Boolean(u), writer: Boolean(st?.writer), editor: Boolean(st?.editor), byline: st?.byline || null, x: st?.x || null });
});

// POST /api/desk/profile {x} (writer, owner 2026-10-29): a writer's own X handle, so the X post of his article tags him and
// the byline links to him. The desk asks for it at login when none is saved. It lives next to the roles in
// app_metadata.blog (service role only), so this is the one field a writer may set there himself.
app.post(
  "/api/desk/profile",
  asyncRoute(async (req: Request, res: Response) => {
    if (!deskGate(req, res, "writer")) return;
    const u = supaUserOf(req)!;
    const b = (req.body || {}) as Record<string, unknown>;
    const raw = typeof b.x === "string" ? b.x.trim().replace(/^@/, "").replace(/^https?:\/\/(www\.)?(x|twitter)\.com\//i, "").replace(/[/?].*$/, "") : "";
    if (raw && !/^[A-Za-z0-9_]{1,15}$/.test(raw)) { res.status(400).json({ error: "bad_handle", message: "An X handle is 1 to 15 letters, numbers or underscores." }); return; }
    const blog = { ...(u.blog || {}), x: raw || null };
    const { error } = await supa!.auth.admin.updateUserById(u.id, { app_metadata: { blog } });
    if (error) { res.status(502).json({ error: "save_failed", message: "Couldn't save that. Try again." }); return; }
    supaTokenCache.clear();                       // the next /api/desk/me and the next submission see the new handle
    console.log(`[desk] ${u.id.slice(0, 8)} set X handle ${raw ? "@" + raw : "(none)"}`);
    res.json({ x: raw || null });
  })
);

app.get(
  "/api/desk/queue",
  asyncRoute(async (req: Request, res: Response) => {
    if (!deskGate(req, res, "editor")) return;
    const idx = await deskJson("_index/drafts.json");
    const drafts = (Array.isArray(idx?.drafts) ? idx!.drafts : [])
      .filter((d: any) => d && PREVIEW_TOKEN_RE.test(String(d.token || "")) && DESK_EDIT_RE.test(String(d.edit || "")))
      .map((d: any) => ({
        did: String(d.did || ""), title: String(d.title || "Draft"), stage: String(d.stage || ""), busy: d.busy ? String(d.busy) : null,
        created: d.created || null, updated: d.updated || null, version: Number.isInteger(d.version) ? d.version : null,
        scheduled_at: d.scheduled_at || null, author: String(d.author || "MVPeav"), guest: Boolean(d.guest), submitted: d.submitted || null,
        link: `/preview/${d.token}#edit=${d.edit}`,
        thumb: d.thumb && PREVIEW_FILE_RE.test(String(d.thumb)) ? `/api/preview/${d.token}/img/${d.thumb}` : null,
      }));
    // Submissions the PC hasn't turned into drafts yet (no status.json), or couldn't read.
    const ids = await deskSubmissionIds(30);
    const rows = await Promise.all(ids.map(async (id) => {
      const status = await deskJson(`_submissions/${id}/status.json`);
      if (status && status.status !== "failed") return null;
      const sub = await deskJson(`_submissions/${id}/submission.json`);
      if (!sub) return null;
      return { id, title: String(sub.title || ""), byline: String(sub.byline || ""), at: sub.at || null, failed: status?.status === "failed" };
    }));
    res.json({ built: idx?.built || null, drafts, waiting: rows.filter(Boolean) });
  })
);

// GET /api/desk/metrics (editor, owner 2026-10-21): "a metrics section on my drafts page so that I can see how different
// things are performing to try to guide the direction of future articles". Per published post, from public.page_events:
// readers (unique devices), readers in the first 48h (the fair comparison across post ages), how many read halfway / to
// the end (the read:50 / read:100 events BlogPost.tsx sends, live from DESK_READ_SINCE), where readers came from, and
// whether they kept browsing the site afterwards. Then the same rolled up by type, author and posting slot.
// The owner's own visits are left out (devices tagged staff:owner by src/lib/track.ts); everyone else counts.
const DESK_READ_SINCE = "2026-10-21T20:00:00Z";
const DESK_TYPES: [string, string][] = [["previews", "Game preview"], ["storylines", "Storyline"], ["scorecard", "Sim Scorecard"],
  ["rankings", "Poll reaction"], ["roundup", "Saturday Roundup"], ["recaps", "Game recap"], ["g6", "G6 Rundown"],
  ["upset-watch", "Upset Watch"], ["nfl", "NFL"]];
function deskTypeOf(tags: string[] = []): string {
  if (tags.includes("g6")) return "G6 Rundown";                         // the G6 piece also carries "previews"
  if (tags.includes("roundup")) return "Saturday Roundup";               // ... and the roundup "recaps"
  for (const [t, label] of DESK_TYPES) if (tags.includes(t)) return label;
  return "Other";
}
function deskSourceBucket(src: string | null, host: string | null): string {
  const h = (host || "").toLowerCase(), t = (src || "").toLowerCase();
  if (/(^|\.)reddit\.com$/.test(h) || /^(r-|rcfb|reddit|cfbvegas|rsb)/.test(t)) return "Reddit";
  if (h === "t.co" || h === "x.com" || h === "twitter.com" || /^(x-|x$|tw)/.test(t)) return "X";
  if (t) return "Other links";
  const s = tSourceOf(null, host);
  if (s.startsWith("search:")) return "Search";
  if (s === "direct / unknown") return "Direct / app";
  return "Other sites";
}
/** page_events starts here (the tracker went live 2026-10-18); posts older than this have no fair numbers. */
const DESK_TRACK_SINCE = "2026-10-18T17:53:00Z";

app.get(
  "/api/desk/metrics",
  asyncRoute(async (req: Request, res: Response) => {
    if (!deskGate(req, res, "editor")) return;
    const days = Math.min(90, Math.max(7, Number(req.query.days) || 30));
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    const rows: TRow[] = [];
    const PAGE = 1000, MAX = 300_000;
    for (let from = 0; from < MAX; from += PAGE) {
      const { data, error } = await supa!.from("page_events")
        .select("ts,kind,path,label,src,ref_host,vid,sid,is_new,device,country,signed_in")
        .gte("ts", since).order("ts", { ascending: true }).range(from, from + PAGE - 1);
      if (error) { res.status(500).json({ error: error.message }); return; }
      rows.push(...((data ?? []) as TRow[]));
      if (!data || data.length < PAGE) break;
    }
    // only the owner's own visits are left out: every device that was ever signed in as MVPeav (track.ts sends
    // "staff:owner" from it), including that device's signed-out visits. Everyone else counts, signed in or not.
    const ownerVids = new Set(rows.filter((r) => r.label === "staff:owner").map((r) => r.vid));
    const ev = rows.filter((r) => !ownerVids.has(r.vid));

    // sessions: where each came from (its first tagged src / external referrer), its first page, its views in order
    const sess = new Map<string, { source: string; landing: string; views: { ts: number; key: string }[] }>();
    for (const r of ev) {
      let s = sess.get(r.sid);
      const key = tPageKey(r.path);
      if (!s) { s = { source: deskSourceBucket(r.src, r.ref_host), landing: key, views: [] }; sess.set(r.sid, s); }
      else if (s.source === "Direct / app" && (r.src || r.ref_host)) s.source = deskSourceBucket(r.src, r.ref_host);
      if (r.kind === "view") s.views.push({ ts: Date.parse(r.ts), key });
    }

    const posts = blogPosts().filter((p) => p.date && Date.parse(p.date) >= Date.now() - days * 86_400_000
      && Date.parse(p.date) >= Date.parse(DESK_TRACK_SINCE));
    const bySlug = new Map(posts.map((p) => [`/blog/${p.slug}`, p]));
    type Acc = { readers: Set<string>; r48: Set<string>; trackedReaders: Set<string>; half: Set<string>; end: Set<string>;
      views: number; newReaders: Set<string>; src: Map<string, Set<string>>; sessions: Set<string>; onward: Set<string>; landed: Set<string> };
    const acc = new Map<string, Acc>();
    const mk = (): Acc => ({ readers: new Set(), r48: new Set(), trackedReaders: new Set(), half: new Set(), end: new Set(), views: 0,
      newReaders: new Set(), src: new Map(), sessions: new Set(), onward: new Set(), landed: new Set() });
    const readSince = Date.parse(DESK_READ_SINCE);
    for (const r of ev) {
      const key = tPageKey(r.path);
      const p = bySlug.get(key);
      if (!p) continue;
      const a = acc.get(key) ?? mk(); acc.set(key, a);
      const ts = Date.parse(r.ts);
      if (r.kind === "click") {
        if (r.label === "read:50") a.half.add(r.vid);
        if (r.label === "read:100") { a.end.add(r.vid); a.half.add(r.vid); }
        continue;
      }
      a.views++; a.readers.add(r.vid); a.sessions.add(r.sid);
      if (ts - Date.parse(p.date) <= 48 * 3600_000) a.r48.add(r.vid);
      if (ts >= readSince) a.trackedReaders.add(r.vid);
      if (r.is_new) a.newReaders.add(r.vid);
      const s = sess.get(r.sid)!;
      const srcName = s.landing === key ? s.source : "Inside the site";
      if (s.landing === key) a.landed.add(r.sid);
      (a.src.get(srcName) ?? a.src.set(srcName, new Set()).get(srcName)!).add(r.vid);
      if (s.views.some((v) => v.ts > ts && v.key !== key)) a.onward.add(r.sid);
    }

    const pct = (n: number, d: number) => (d ? Math.round((100 * n) / d) : null);
    const now = Date.now();
    const out = posts.map((p) => {
      const a = acc.get(`/blog/${p.slug}`) ?? mk();
      const tracked = [...a.trackedReaders];
      const src = [...a.src.entries()].map(([k, v]) => ({ source: k, readers: v.size })).sort((x, y) => y.readers - x.readers);
      const et = new Date(p.date);
      const hour = Number(et.toLocaleString("en-US", { timeZone: "America/New_York", hour: "numeric", hour12: false }));
      return {
        slug: p.slug, title: p.title, date: p.date, author: p.author || "MVPeav", type: deskTypeOf(p.tags),
        slot: hour < 12 ? "Morning (before noon)" : hour < 17 ? "Afternoon (noon-5)" : "Evening (5pm on)",
        weekday: et.toLocaleDateString("en-US", { timeZone: "America/New_York", weekday: "long" }),
        age_hours: Math.round((now - Date.parse(p.date)) / 3600_000),
        views: a.views, readers: a.readers.size, readers_48h: a.r48.size,
        new_pct: pct(a.newReaders.size, a.readers.size),
        read_tracked: tracked.length,
        half_pct: pct(tracked.filter((v) => a.half.has(v)).length, tracked.length),
        end_pct: pct(tracked.filter((v) => a.end.has(v)).length, tracked.length),
        onward_pct: pct(a.onward.size, a.sessions.size),
        sources: src,
      };
    }).sort((x, y) => Date.parse(y.date) - Date.parse(x.date));

    // roll-ups over posts at least 48h old (a fresh post would drag its group's average down)
    const ripe = out.filter((p) => p.age_hours >= 48);
    const group = (keyOf: (p: typeof out[number]) => string) => {
      const m = new Map<string, typeof out>();
      for (const p of ripe) (m.get(keyOf(p)) ?? m.set(keyOf(p), []).get(keyOf(p))!).push(p);
      return [...m.entries()].map(([key, ps]) => {
        const r48 = ps.map((p) => p.readers_48h).sort((a, b) => a - b);
        const ends = ps.filter((p) => p.end_pct != null && p.read_tracked >= 5);
        return { key, posts: ps.length, avg_48h: Math.round(r48.reduce((s, x) => s + x, 0) / ps.length),
          median_48h: r48[Math.floor((r48.length - 1) / 2)],
          end_pct: ends.length ? Math.round(ends.reduce((s, p) => s + (p.end_pct as number), 0) / ends.length) : null,
          best: ps.slice().sort((a, b) => b.readers_48h - a.readers_48h)[0]?.title ?? null };
      }).sort((a, b) => b.avg_48h - a.avg_48h);
    };
    const srcTotals = new Map<string, number>();
    for (const p of out) for (const s of p.sources) srcTotals.set(s.source, (srcTotals.get(s.source) ?? 0) + s.readers);
    const blogViews = ev.filter((r) => r.kind === "view" && r.path.startsWith("/blog"));
    const dayKey = (ts: string) => new Date(ts).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
    const byDay = new Map<string, Set<string>>();
    for (const r of blogViews) (byDay.get(dayKey(r.ts)) ?? byDay.set(dayKey(r.ts), new Set()).get(dayKey(r.ts))!).add(r.vid);
    const last7 = new Set(blogViews.filter((r) => Date.parse(r.ts) >= now - 7 * 86_400_000).map((r) => r.vid));
    const prev7 = new Set(blogViews.filter((r) => { const t = Date.parse(r.ts); return t < now - 7 * 86_400_000 && t >= now - 14 * 86_400_000; }).map((r) => r.vid));

    res.json({
      days, generated: new Date().toISOString(), read_tracking_since: DESK_READ_SINCE, tracking_since: DESK_TRACK_SINCE,
      totals: { blog_readers_7d: last7.size, blog_readers_prev_7d: prev7.size, posts: out.length,
        avg_48h: ripe.length ? Math.round(ripe.reduce((s, p) => s + p.readers_48h, 0) / ripe.length) : null },
      by_day: [...byDay.entries()].sort().map(([day, v]) => ({ day, readers: v.size })),
      by_type: group((p) => p.type), by_slot: group((p) => p.slot), by_author: group((p) => p.author),
      sources: [...srcTotals.entries()].map(([source, readers]) => ({ source, readers })).sort((a, b) => b.readers - a.readers),
      posts: out,
    });
  })
);

app.get(
  "/api/desk/mine",
  asyncRoute(async (req: Request, res: Response) => {
    if (!deskGate(req, res, "writer")) return;
    const uid = supaUserOf(req)!.id;
    const ids = await deskSubmissionIds(200);
    const rows = await Promise.all(ids.map(async (id) => {
      const sub = await deskJson(`_submissions/${id}/submission.json`);
      if (!sub || sub.uid !== uid) return null;
      const st = await deskJson(`_submissions/${id}/status.json`);
      const preview = typeof st?.preview === "string" && /^\/preview\/[A-Za-z0-9_-]{32,64}$/.test(st.preview) ? st.preview : null;
      const url = typeof st?.url === "string" && /^https:\/\/(www\.)?mvpeav\.com\/blog\//.test(st.url) ? st.url : null;
      // a piece the bot wrote from his outline (2026-10-29): he edits it himself, with the workspace link the bot wrote for him
      const edit = typeof st?.edit === "string" && /^\/preview\/[A-Za-z0-9_-]{32,64}#edit=[A-Za-z0-9_-]{16,128}$/.test(st.edit) ? st.edit : null;
      return { id, title: String(st?.title || sub.title || ""), at: sub.at || null, sport: sub.sport || null,
               status: String(st?.status || "submitted"), message: st?.message ? String(st.message) : null,
               scheduled_at: st?.scheduled_at || null, preview, url, edit, mode: sub.mode === "outline" ? "outline" : "written" };
    }));
    res.json({ submissions: rows.filter(Boolean).slice(0, 50) });
  })
);

app.post(
  "/api/desk/uploads",
  express.raw({ type: [DESK_DOCX, "application/octet-stream"], limit: "10mb" }),
  asyncRoute(async (req: Request, res: Response) => {
    if (!deskGate(req, res, "writer")) return;
    const uid = supaUserOf(req)!.id;
    if (!deskRateOk(`up:${uid}`, 30)) { res.status(429).json({ error: "rate_limited", message: "That's a lot of uploads. Give it a while." }); return; }
    const data = req.body;
    // a .docx is a zip: it starts with "PK"
    if (!Buffer.isBuffer(data) || data.length < 200 || data[0] !== 0x50 || data[1] !== 0x4b) {
      res.status(400).json({ error: "bad_file", message: "That doesn't look like a Word file (.docx). In Word: File → Save As → .docx." });
      return;
    }
    const name = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}.docx`;
    const { error } = await supa!.storage.from(PREVIEW_BUCKET)
      .upload(`_desk_uploads/${uid}/${name}`, data, { contentType: DESK_DOCX, upsert: false });
    if (error) { res.status(502).json({ error: "upload_failed", message: "Couldn't upload that file. Try again." }); return; }
    res.status(201).json({ upload: name });
  })
);

app.post(
  "/api/desk/submissions",
  asyncRoute(async (req: Request, res: Response) => {
    const st = deskGate(req, res, "writer");
    if (!st) return;
    const uid = supaUserOf(req)!.id;
    const b = (req.body || {}) as Record<string, unknown>;
    const str = (k: string, n: number) => (typeof b[k] === "string" ? (b[k] as string).replace(/\r\n/g, "\n").trim().slice(0, n) : "");
    const title = str("title", 140), summary = str("summary", 200), note = str("note", 2000);
    const text = typeof b.text === "string" ? b.text.replace(/\r\n/g, "\n").slice(0, 100_000) : "";
    const sport = DESK_SPORTS.has(str("sport", 10).toLowerCase()) ? str("sport", 10).toLowerCase() : "other";
    const upload = str("upload", 40);
    const fileName = str("file_name", 120);
    const docId = str("doc_id", 40);
    // 2026-10-29: "outline" = he sent an outline and wants BlogBot to write the piece (he edits it after); image_bot = let the
    // bot fill in pictures for every section once it's in
    const mode = b.mode === "outline" ? "outline" : "written";
    const imageBot = b.image_bot === true;
    const minWords = mode === "outline" ? 15 : 50;
    const bad = (message: string) => res.status(400).json({ error: "bad_submission", message });
    // the title is optional (owner 2026-10-21): BlogBot writes headline ideas when he leaves it blank
    if (title && title.length < 3) { bad("That title is too short. Leave it blank and the editor will write one."); return; }
    if (upload && !/^\d{13}-[a-f0-9]{8}\.docx$/.test(upload)) { bad("That upload isn't one of yours. Attach the file again."); return; }
    // written on the site (2026-10-28): the document's own title / section / summary / note ride along with its blocks
    let doc: DeskDoc | null = null;
    if (docId) {
      doc = await deskDocOf(uid, docId);
      if (!doc) { bad("That document isn't here any more. Reload the page."); return; }
      if (doc.submitted) { bad("That one's already been sent."); return; }
      if (deskWordCount(doc.blocks) < minWords) { bad(mode === "outline" ? "Give the outline a few headings and points first." : "Write at least a few paragraphs before sending it."); return; }
    } else if (!upload && text.trim().split(/\s+/).length < minWords) { bad(mode === "outline" ? "Paste the outline first (a few headings and points)." : "Attach your Word file or paste the article (at least a few paragraphs)."); return; }
    if (!deskRateOk(`sub:${uid}`, 10)) { res.status(429).json({ error: "rate_limited", message: "That's a lot of submissions in an hour. Give it a while." }); return; }
    if (!st.byline) { res.status(403).json({ error: "not_staff", message: "Your byline isn't set up yet. Ask MVPeav." }); return; }
    const id = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    const bucket = supa!.storage.from(PREVIEW_BUCKET);
    if (upload) {
      const { error } = await bucket.move(`_desk_uploads/${uid}/${upload}`, `_submissions/${id}/original.docx`);
      if (error) { bad("That file upload expired. Attach it again."); return; }
    }
    if (doc) {
      // his photos move under the submission; one that's gone stays in the blocks without a file (the bot leaves a 📌 line)
      const blocks = await Promise.all(doc.blocks.map(async (b) => {
        const f = b.kind === "insert" && b.insert?.kind === "photo" && typeof b.insert.file === "string" ? b.insert.file : null;
        if (!f) return b;
        const { error } = await bucket.move(`_desk_uploads/${uid}/${f}`, `_submissions/${id}/media/${f}`);
        return error ? { kind: "insert", insert: { ...b.insert, file: "" } } : b;
      }));
      const { error } = await bucket.upload(`_submissions/${id}/doc.json`, Buffer.from(JSON.stringify({ blocks })),
        { contentType: "application/json", upsert: false });
      if (error) { res.status(502).json({ error: "queue_failed", message: "Couldn't send it. Try again." }); return; }
    }
    const sub = { id, uid, byline: st.byline, author_x: st.x,
                  title: doc ? (title || doc.title) : title, summary: doc ? (summary || doc.summary) : summary,
                  sport: doc ? (DESK_SPORTS.has(doc.sport) ? doc.sport : sport) : sport, note: doc ? (note || doc.note) : note,
                  text: upload || doc ? "" : text,
                  file: upload ? "original.docx" : null, file_name: upload ? (fileName || "Word file") : doc ? "written on the site" : null,
                  doc: doc ? "doc.json" : null, mode, image_bot: imageBot, at: new Date().toISOString() };
    // submission.json goes LAST: the PC only picks up a submission once it's there, so it never sees half of one
    const { error } = await bucket.upload(`_submissions/${id}/submission.json`, Buffer.from(JSON.stringify(sub)),
      { contentType: "application/json", upsert: false });
    if (error) { res.status(502).json({ error: "queue_failed", message: "Couldn't send it. Try again." }); return; }
    if (doc) await deskPutJson(`_desk_docs/${uid}/${doc.id}.json`, { ...doc, submitted: { sid: id, at: sub.at }, updated: sub.at });
    console.log(`[desk] submission ${id} from ${st.byline}${doc ? " (written on the site)" : ""}: ${sub.title.slice(0, 80)}`);
    res.status(201).json({ id });
  })
);

// ----------------------------------------------------------------------------
// THE DESK EDITOR (owner 2026-10-28): /desk/write/<id>, a word processor on the site
//
// "his Microsoft license expired ... rather than get him a new license, since we are just really focused on his words
// and then we format everything for the website anyway, build a word processor into our website so that he can just
// type there." Any account with the writer role gets it (staff.py grants the role).
//
// A document is JSON in the private preview bucket, _desk_docs/<uid>/<id>.json:
//   {id, rev, title, sport, summary, note, blocks, created, updated, submitted: {sid, at} | null}
//   blocks: {kind: p | h | li | quote, html}        inline HTML with only <b> <i> <a href="http(s)…"> <br>
//           {kind: "insert", insert: {kind: link | photo | request, ask, url, file, credit, own, text}}
// The page autosaves (PUT, with the rev it last saw: a stale save is answered 409 with the newer copy). Photos he puts in
// go to _desk_uploads/<uid>/<name> first (POST /api/desk/photos) and move under the submission when he sends it.
// Sending (POST /api/desk/submissions {doc_id}) copies the blocks to _submissions/<sid>/doc.json + media/, and BlogBot
// (submissions.py) turns that into the same guest draft a Word file becomes: links and photos as image proposals where
// he put them, requests as 📌 lines the editor resolves.
//
// Lookups (owner, same day): "while someone is writing ... they can just hop over and tell a bot what to go find and
// then keep working while the research goes on in the background". POST /api/desk/lookups writes the question to
// _desk_lookups/<uid>/<lid>.json; BlogBot on the PC (lookups.py) answers in <lid>.answer.json; GET lists both.
// ----------------------------------------------------------------------------
const DESK_DOC_RE = /^\d{13}-[a-f0-9]{8}$/;
const DESK_PHOTO_RE = /^\d{13}-[a-f0-9]{8}\.(jpg|png|webp|heic)$/;
const DESK_PHOTO_TYPES: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/heic": "heic", "image/heif": "heic" };
const DESK_BLOCK_KINDS = new Set(["p", "h", "li", "quote"]);
const DESK_INSERT_KINDS = new Set(["link", "photo", "request"]);
const DESK_ASK_KINDS = new Set(["image", "video", "tweet", "stat", "other"]);
const DESK_DOC_MAX_BLOCKS = 3000;
const DESK_DOC_MAX_CHARS = 400_000;
const DESK_DOCS_LISTED = 60;
const DESK_LOOKUPS_LISTED = 40;

type DeskBlock = { kind: string; html?: string; insert?: Record<string, unknown> };
type DeskDoc = { id: string; rev: number; title: string; sport: string; summary: string; note: string; blocks: DeskBlock[];
  created: string; updated: string; submitted: { sid: string; at: string } | null };

const deskEsc = (s: string) => s.replace(/&(?!(?:amp|lt|gt|quot|#39|nbsp|#\d+|[a-z]+);)/gi, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Inline HTML from the editor -> only <b> <i> <a href="http(s)…"> <br>; every other tag goes, its text stays. */
function deskCleanInline(html: string): string {
  let out = "", open: string[] = [];
  const re = /<\/?([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g;
  let last = 0, m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    out += deskEsc(html.slice(last, m.index));
    last = re.lastIndex;
    const closing = m[0].startsWith("</"), tag = m[1].toLowerCase(), attrs = m[2] || "";
    const t = tag === "strong" ? "b" : tag === "em" ? "i" : tag;
    if (t === "br") { if (!closing) out += "<br>"; continue; }
    if (t !== "b" && t !== "i" && t !== "a") continue;
    if (closing) {
      const i = open.lastIndexOf(t);
      if (i >= 0) { out += `</${t}>`; open.splice(i, 1); }
      continue;
    }
    if (t === "a") {
      const h = /href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
      const href = (h?.[1] ?? h?.[2] ?? h?.[3] ?? "").trim();
      if (!/^https?:\/\/[^\s"'<>]{1,500}$/i.test(href)) continue;
      out += `<a href="${href.replace(/&(?!amp;)/g, "&amp;")}">`;
    } else out += `<${t}>`;
    open.push(t);
  }
  out += deskEsc(html.slice(last));
  while (open.length) out += `</${open.pop()}>`;
  return out;
}

const deskPlain = (html: string) => html.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "")
  .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
const deskWordCount = (blocks: DeskBlock[]) =>
  blocks.filter((b) => b.kind !== "insert").map((b) => deskPlain(b.html || "").trim()).filter(Boolean).join(" ").split(/\s+/).filter(Boolean).length;

/** The editor's document, checked and tidied. -> the doc, or an error message. */
function deskNormDoc(raw: unknown, id: string, prev: DeskDoc | null): { doc?: DeskDoc; error?: string } {
  if (!raw || typeof raw !== "object") return { error: "That isn't a document." };
  const b = raw as Record<string, unknown>;
  const str = (k: string, n: number) => (typeof b[k] === "string" ? (b[k] as string).replace(/\r\n/g, "\n").trim().slice(0, n) : "");
  const blocksIn = Array.isArray(b.blocks) ? (b.blocks as unknown[]).slice(0, DESK_DOC_MAX_BLOCKS) : [];
  const blocks: DeskBlock[] = [];
  let chars = 0;
  for (const x of blocksIn) {
    if (!x || typeof x !== "object") continue;
    const blk = x as Record<string, unknown>;
    const kind = String(blk.kind || "p");
    if (kind === "insert") {
      const ins = (blk.insert && typeof blk.insert === "object" ? blk.insert : {}) as Record<string, unknown>;
      const ik = String(ins.kind || "");
      if (!DESK_INSERT_KINDS.has(ik)) continue;
      const s = (k: string, n: number) => (typeof ins[k] === "string" ? (ins[k] as string).replace(/\s+/g, " ").trim().slice(0, n) : "");
      const clean: Record<string, unknown> = { kind: ik, text: s("text", 500) };
      if (ik === "request") clean.ask = DESK_ASK_KINDS.has(s("ask", 10)) ? s("ask", 10) : "other";
      if (ik === "link") { const u = s("url", 500); if (!/^https?:\/\/\S+$/.test(u)) continue; clean.url = u; }
      if (ik === "photo") {
        const f = s("file", 60);
        if (!DESK_PHOTO_RE.test(f)) continue;
        clean.file = f; clean.own = ins.own !== false; clean.credit = s("credit", 200);
      }
      blocks.push({ kind: "insert", insert: clean });
      continue;
    }
    if (!DESK_BLOCK_KINDS.has(kind)) continue;
    const html = deskCleanInline(typeof blk.html === "string" ? blk.html.slice(0, 50_000) : "");
    chars += html.length;
    if (chars > DESK_DOC_MAX_CHARS) return { error: "That document is too long to save." };
    blocks.push({ kind, html });
  }
  const now = new Date().toISOString();
  const sport = DESK_SPORTS.has(str("sport", 10).toLowerCase()) ? str("sport", 10).toLowerCase() : (prev?.sport || "nfl");
  return { doc: { id, rev: (prev?.rev || 0) + 1, title: str("title", 140), sport, summary: str("summary", 200), note: str("note", 2000),
    blocks, created: prev?.created || now, updated: now, submitted: prev?.submitted || null } };
}

async function deskDocOf(uid: string, id: string): Promise<DeskDoc | null> {
  if (!DESK_DOC_RE.test(id)) return null;
  const j = await deskJson(`_desk_docs/${uid}/${id}.json`);
  return j && j.id === id && Array.isArray(j.blocks) ? (j as DeskDoc) : null;
}

async function deskPutJson(key: string, doc: unknown): Promise<boolean> {
  const { error } = await supa!.storage.from(PREVIEW_BUCKET)
    .upload(key, Buffer.from(JSON.stringify(doc)), { contentType: "application/json", upsert: true });
  return !error;
}

const deskDocRow = (d: DeskDoc) => ({ id: d.id, title: d.title, sport: d.sport, words: deskWordCount(d.blocks), updated: d.updated,
  created: d.created, submitted: d.submitted });

app.get(
  "/api/desk/docs",
  asyncRoute(async (req: Request, res: Response) => {
    if (!deskGate(req, res, "writer")) return;
    const uid = supaUserOf(req)!.id;
    const { data } = await supa!.storage.from(PREVIEW_BUCKET).list(`_desk_docs/${uid}`, { limit: 1000 });
    const ids = (data || []).map((x) => x.name.replace(/\.json$/, "")).filter((n) => DESK_DOC_RE.test(n)).sort().reverse().slice(0, DESK_DOCS_LISTED);
    const docs = (await Promise.all(ids.map((id) => deskDocOf(uid, id)))).filter(Boolean) as DeskDoc[];
    res.json({ docs: docs.map(deskDocRow) });
  })
);

app.get(
  "/api/desk/docs/:id",
  asyncRoute(async (req: Request, res: Response) => {
    if (!deskGate(req, res, "writer")) return;
    const d = await deskDocOf(supaUserOf(req)!.id, String(req.params.id));
    if (!d) { res.status(404).json({ error: "no_doc", message: "That document isn't here." }); return; }
    res.json({ doc: d });
  })
);

// PUT /api/desk/docs/:id  (text/plain JSON: the global JSON parser's 128kb limit is too small for a long piece)
//   body {base_rev, title, sport, summary, note, blocks}. A new id creates the document (base_rev 0).
app.put(
  "/api/desk/docs/:id",
  express.text({ type: ["text/plain", "application/json"], limit: "3mb" }),
  asyncRoute(async (req: Request, res: Response) => {
    if (!deskGate(req, res, "writer")) return;
    const uid = supaUserOf(req)!.id;
    const id = String(req.params.id);
    if (!DESK_DOC_RE.test(id)) { res.status(400).json({ error: "bad_id", message: "That document id isn't valid." }); return; }
    let body: unknown = null;
    try { body = JSON.parse(typeof req.body === "string" ? req.body : ""); } catch { /* answered below */ }
    if (!body || typeof body !== "object") { res.status(400).json({ error: "bad_body", message: "Couldn't read that save." }); return; }
    if (!deskRateOk(`doc:${uid}`, 1200)) { res.status(429).json({ error: "rate_limited", message: "Saving too often. It'll retry in a moment." }); return; }
    const prev = await deskDocOf(uid, id);
    const baseRev = Number((body as Record<string, unknown>).base_rev) || 0;
    if (prev && prev.rev !== baseRev) {
      res.status(409).json({ error: "conflict", message: "This document changed somewhere else (another tab or phone). Reloaded the newer copy.", doc: prev });
      return;
    }
    if (prev?.submitted) { res.status(409).json({ error: "submitted", message: "This one's been sent. Make a copy to keep working on it.", doc: prev }); return; }
    const n = deskNormDoc(body, id, prev);
    if (!n.doc) { res.status(400).json({ error: "bad_doc", message: n.error }); return; }
    if (!(await deskPutJson(`_desk_docs/${uid}/${id}.json`, n.doc))) { res.status(502).json({ error: "save_failed", message: "Couldn't save. Trying again shortly." }); return; }
    res.json({ rev: n.doc.rev, updated: n.doc.updated, words: deskWordCount(n.doc.blocks) });
  })
);

app.delete(
  "/api/desk/docs/:id",
  asyncRoute(async (req: Request, res: Response) => {
    if (!deskGate(req, res, "writer")) return;
    const uid = supaUserOf(req)!.id;
    const d = await deskDocOf(uid, String(req.params.id));
    if (!d) { res.status(404).json({ error: "no_doc", message: "That document isn't here." }); return; }
    const photos = d.blocks.filter((b) => b.kind === "insert" && b.insert?.kind === "photo" && typeof b.insert.file === "string")
      .map((b) => `_desk_uploads/${uid}/${b.insert!.file}`);
    await supa!.storage.from(PREVIEW_BUCKET).remove([`_desk_docs/${uid}/${d.id}.json`, ...(d.submitted ? [] : photos)]);
    res.json({ ok: true });
  })
);

// Photos he puts in a document: checked by their first bytes, kept under his uid until the document is sent.
app.post(
  "/api/desk/photos",
  express.raw({ type: Object.keys(DESK_PHOTO_TYPES), limit: "15mb" }),
  asyncRoute(async (req: Request, res: Response) => {
    if (!deskGate(req, res, "writer")) return;
    const uid = supaUserOf(req)!.id;
    if (!deskRateOk(`photo:${uid}`, 60)) { res.status(429).json({ error: "rate_limited", message: "That's a lot of photos. Give it a while." }); return; }
    const data = req.body;
    const type = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    const ext = DESK_PHOTO_TYPES[type];
    const magic = Buffer.isBuffer(data) && data.length > 64 ? data.subarray(0, 12) : Buffer.alloc(0);
    const okMagic = ext === "jpg" ? magic[0] === 0xff && magic[1] === 0xd8 && magic[2] === 0xff
      : ext === "png" ? magic.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
      : ext === "webp" ? magic.subarray(0, 4).toString("ascii") === "RIFF" && magic.subarray(8, 12).toString("ascii") === "WEBP"
      : ext === "heic" ? magic.subarray(4, 8).toString("ascii") === "ftyp" : false;
    if (!ext || !okMagic) { res.status(400).json({ error: "bad_file", message: "That doesn't look like a photo (JPEG, PNG, WebP or HEIC)." }); return; }
    const name = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}.${ext}`;
    const { error } = await supa!.storage.from(PREVIEW_BUCKET).upload(`_desk_uploads/${uid}/${name}`, data, { contentType: type, upsert: false });
    if (error) { res.status(502).json({ error: "upload_failed", message: "Couldn't upload that photo. Try again." }); return; }
    res.status(201).json({ upload: name });
  })
);

app.get(
  "/api/desk/photos/:name",
  asyncRoute(async (req: Request, res: Response) => {
    if (!deskGate(req, res, "writer")) return;
    const uid = supaUserOf(req)!.id;
    const name = String(req.params.name);
    if (!DESK_PHOTO_RE.test(name)) { res.status(404).end(); return; }
    const data = await previewObject(`_desk_uploads/${uid}/${name}`);
    if (!data) { res.status(404).end(); return; }
    res.set("Cache-Control", "private, max-age=3600");
    res.type(name.endsWith(".heic") ? "image/heic" : name.endsWith(".webp") ? "image/webp" : name.endsWith(".png") ? "image/png" : "image/jpeg");
    res.send(data);
  })
);

// Lookups: a question for the research bot while he keeps writing.
const DESK_LID_RE = /^\d{13}-[a-f0-9]{8}$/;

app.post(
  "/api/desk/lookups",
  asyncRoute(async (req: Request, res: Response) => {
    const st = deskGate(req, res, "writer");
    if (!st) return;
    const uid = supaUserOf(req)!.id;
    const b = (req.body || {}) as Record<string, unknown>;
    const q = typeof b.q === "string" ? b.q.replace(/\s+/g, " ").trim().slice(0, 600) : "";
    const docId = typeof b.doc_id === "string" && DESK_DOC_RE.test(b.doc_id) ? b.doc_id : null;
    if (q.length < 4) { res.status(400).json({ error: "bad_lookup", message: "Say what you need looked up." }); return; }
    if (!deskRateOk(`lookup:${uid}`, 20)) { res.status(429).json({ error: "rate_limited", message: "That's a lot of lookups in an hour. Give it a while." }); return; }
    const id = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    const doc = { id, uid, byline: st.byline || "a writer", q, doc_id: docId, at: new Date().toISOString() };
    if (!(await deskPutJson(`_desk_lookups/${uid}/${id}.json`, doc))) { res.status(502).json({ error: "queue_failed", message: "Couldn't send it. Try again." }); return; }
    res.status(201).json({ id, q, at: doc.at, status: "asked" });
  })
);

app.get(
  "/api/desk/lookups",
  asyncRoute(async (req: Request, res: Response) => {
    if (!deskGate(req, res, "writer")) return;
    const uid = supaUserOf(req)!.id;
    const { data } = await supa!.storage.from(PREVIEW_BUCKET).list(`_desk_lookups/${uid}`, { limit: 1000 });
    const names = new Set((data || []).map((x) => x.name));
    const ids = [...names].filter((n) => n.endsWith(".json") && !n.endsWith(".answer.json")).map((n) => n.slice(0, -5))
      .filter((n) => DESK_LID_RE.test(n)).sort().reverse().slice(0, DESK_LOOKUPS_LISTED);
    const rows = await Promise.all(ids.map(async (id) => {
      const q = await deskJson(`_desk_lookups/${uid}/${id}.json`);
      if (!q) return null;
      const a = names.has(`${id}.answer.json`) ? await deskJson(`_desk_lookups/${uid}/${id}.answer.json`) : null;
      return { id, q: String(q.q || ""), at: q.at || null, doc_id: q.doc_id || null,
        status: a ? String(a.status || "working") : "asked", answer: a?.answer ? String(a.answer) : null,
        facts: Array.isArray(a?.facts) ? a!.facts.map(String) : [],
        sources: Array.isArray(a?.sources) ? a!.sources.filter((s: any) => s && typeof s.url === "string").map((s: any) => ({ title: String(s.title || s.url), url: String(s.url) })) : [],
        confidence: a?.confidence ? String(a.confidence) : null, answered_at: a?.at || null };
    }));
    res.json({ lookups: rows.filter(Boolean) });
  })
);

// The /preview/:token page itself is the SPA; it just carries the same headers.
app.get("/preview/:token", (_req: Request, res: Response, next: NextFunction) => {
  previewHeaders(res);
  next();
});

// Unknown /api routes must answer JSON. Without this the SPA catch-all below
// serves index.html for a typo'd or removed endpoint, and the client blows up
// on `JSON.parse("<!doctype html>")` — which looks like a page crash, not a
// 404.
app.use("/api", (req: Request, res: Response) => {
  res.status(404).json({ error: "unknown_api_route", path: req.originalUrl });
});

// ----------------------------------------------------------------------------
// BLOG: per-post <head> for crawlers (2026-10-16)
//
// X's crawler (Twitterbot), Slack, iMessage and Google read the FIRST HTML
// response and run no JavaScript, so the SPA's generic head would be every
// post's link card. For /blog, /blog/tag/:tag and /blog/:slug this answers
// index.html with the post's title, description, canonical, Open Graph,
// Twitter card and JSON-LD swapped in, and the sanitised article HTML inside
// #root (React replaces it on boot, so people see the app and crawlers see the
// post). Post metadata comes from dist/blog/index.json, which
// scripts/build_blog.mjs writes on EVERY deploy (public posts only: never a
// draft or a future-dated post), so a new post never needs a server change.
// Any failure falls through to the plain SPA.
const SITE_ORIGIN = "https://www.mvpeav.com";
type BlogIndexEntry = {
  slug: string; title: string; description: string; date: string; updated?: string | null;
  author?: string; author_x?: string; tags?: string[]; hero?: string | null; hero_alt?: string;
  og_image?: string | null;
};
let blogCache: { mtime: number; posts: BlogIndexEntry[] } | null = null;
let indexHtmlCache: { mtime: number; html: string } | null = null;

function blogPosts(): BlogIndexEntry[] {
  try {
    const p = path.join(staticDir, "blog", "index.json");
    const mtime = fs.statSync(p).mtimeMs;
    if (!blogCache || blogCache.mtime !== mtime) {
      const raw = JSON.parse(fs.readFileSync(p, "utf8"));
      blogCache = { mtime, posts: Array.isArray(raw) ? raw : [] };
    }
    return blogCache.posts;
  } catch {
    return [];
  }
}
function indexHtml(): string | null {
  try {
    const p = path.join(staticDir, "index.html");
    const mtime = fs.statSync(p).mtimeMs;
    if (!indexHtmlCache || indexHtmlCache.mtime !== mtime) {
      indexHtmlCache = { mtime, html: fs.readFileSync(p, "utf8") };
    }
    return indexHtmlCache.html;
  } catch {
    return null;
  }
}
const escHtml = (s: unknown) => String(s ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const absUrl = (u: string) => (/^https?:\/\//.test(u) ? u : `${SITE_ORIGIN}${u.startsWith("/") ? "" : "/"}${u}`);

type HeadMeta = {
  title: string; description: string; url: string; image: string; imageAlt: string;
  type: "website" | "article"; published?: string; modified?: string; tags?: string[];
  jsonLd?: Record<string, unknown>;
};
function injectHead(html: string, m: HeadMeta, body: string): string {
  // Drop the defaults this replaces, then add ours right after <head>.
  let out = html
    .replace(/<title>[\s\S]*?<\/title>/i, "")
    .replace(/<meta\s+(?:name|property)="(?:description|og:[^"]+|twitter:[^"]+|article:[^"]+)"[^>]*>\s*/gi, "")
    .replace(/<link\s+rel="canonical"[^>]*>\s*/gi, "");
  const tags = [
    `<title>${escHtml(m.title)}</title>`,
    `<meta name="description" content="${escHtml(m.description)}" />`,
    `<link rel="canonical" href="${escHtml(m.url)}" />`,
    `<link rel="alternate" type="application/rss+xml" title="MVPEAV blog" href="${SITE_ORIGIN}/blog/rss.xml" />`,
    `<meta property="og:site_name" content="MVPEAV" />`,
    `<meta property="og:type" content="${m.type}" />`,
    `<meta property="og:title" content="${escHtml(m.title)}" />`,
    `<meta property="og:description" content="${escHtml(m.description)}" />`,
    `<meta property="og:url" content="${escHtml(m.url)}" />`,
    `<meta property="og:image" content="${escHtml(m.image)}" />`,
    `<meta property="og:image:width" content="1200" />`,
    `<meta property="og:image:height" content="630" />`,
    `<meta property="og:image:alt" content="${escHtml(m.imageAlt)}" />`,
    ...(m.published ? [`<meta property="article:published_time" content="${escHtml(m.published)}" />`] : []),
    ...(m.modified ? [`<meta property="article:modified_time" content="${escHtml(m.modified)}" />`] : []),
    ...(m.tags ?? []).map((t) => `<meta property="article:tag" content="${escHtml(t)}" />`),
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:site" content="@MVPeav" />`,
    `<meta name="twitter:creator" content="@MVPeav" />`,
    `<meta name="twitter:title" content="${escHtml(m.title)}" />`,
    `<meta name="twitter:description" content="${escHtml(m.description)}" />`,
    `<meta name="twitter:image" content="${escHtml(m.image)}" />`,
    `<meta name="twitter:image:alt" content="${escHtml(m.imageAlt)}" />`,
    ...(m.jsonLd ? [`<script type="application/ld+json">${JSON.stringify(m.jsonLd).replace(/</g, "\\u003c")}</script>`] : []),
  ].join("\n    ");
  out = out.replace(/<head>/i, `<head>\n    ${tags}`);
  return out.replace('<div id="root">', `<div id="root">${body}`);
}

app.get(["/blog", "/blog/", "/blog/tag/:tag", "/blog/:slug"], (req: Request, res: Response, next: NextFunction) => {
  const html = indexHtml();
  if (!html) return next();
  const posts = blogPosts();
  const slug = req.params.slug;
  try {
    if (slug) {
      const post = posts.find((p) => p.slug === slug);
      if (!post) return next(); // unknown, draft or scheduled: the SPA decides
      let fragment = "";
      try { fragment = fs.readFileSync(path.join(staticDir, "blog", `${post.slug}.html`), "utf8"); } catch { /* head only */ }
      const url = `${SITE_ORIGIN}/blog/${post.slug}`;
      const image = absUrl(post.og_image || "/og-default.png");
      res.set("Cache-Control", "public, max-age=300");
      res.type("html").send(injectHead(html, {
        title: `${post.title} | MVPEAV`, description: post.description, url, image,
        imageAlt: post.title, type: "article", published: post.date, modified: post.updated ?? undefined,
        tags: post.tags ?? [],
        jsonLd: {
          "@context": "https://schema.org", "@type": "BlogPosting",
          headline: post.title, description: post.description, datePublished: post.date,
          dateModified: post.updated ?? post.date, image: [image], mainEntityOfPage: url,
          author: { "@type": "Person", name: post.author ?? "MVPeav", url: `https://x.com/${post.author_x ?? "MVPeav"}` },
          publisher: { "@type": "Organization", name: "MVPEAV", url: SITE_ORIGIN },
        },
      }, fragment));
      return;
    }
    const tag = req.params.tag;
    const list = tag ? posts.filter((p) => (p.tags ?? []).includes(tag)) : posts;
    const items = list.slice(0, 30).map((p) =>
      `<li><a href="/blog/${escHtml(p.slug)}">${escHtml(p.title)}</a> <small>${escHtml(String(p.date).slice(0, 10))}</small></li>`).join("");
    const title = tag ? `${tag} posts | MVPEAV` : "Blog | MVPEAV";
    res.set("Cache-Control", "public, max-age=300");
    res.type("html").send(injectHead(html, {
      title, description: "Write-ups from MVPeav's projects: sim-driven game previews, the fantasy AI experiment, and whatever's next.",
      url: `${SITE_ORIGIN}/blog${tag ? `/tag/${encodeURIComponent(tag)}` : ""}`,
      image: `${SITE_ORIGIN}/og-default.png`, imageAlt: "MVPEAV", type: "website",
    }, `<main class="blog-ssr"><h1>${escHtml(title)}</h1><ul>${items}</ul></main>`));
  } catch (err) {
    console.error("[blog] meta route failed, serving the plain SPA:", err);
    next();
  }
});

// redirect:false: a post's image folder (dist/blog/<slug>/) must not turn
// /blog/<slug> into a 301 to /blog/<slug>/; the SPA (or the meta route) owns it.
app.use(express.static(staticDir, { redirect: false }));

// A missing static logo is a real 404, never the SPA's index.html: an <img> (and
// every onError fallback on the site) must see the failure. express.static above
// already served any file that exists.
app.use("/logos", (_req: Request, res: Response) => { res.status(404).type("text/plain").send("not found"); });

app.get("*", (_req: Request, res: Response, next: NextFunction) => {
  res.sendFile(path.join(staticDir, "index.html"), (err) => {
    // Missing/unbuilt dist: report it instead of leaving the request hanging.
    if (err) next(err);
  });
});


// ----------------------------------------------------------------------------
// Error middleware (must be last, must take 4 args)
// ----------------------------------------------------------------------------

app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
  console.error(
    `[express error] ${req.method} ${req.originalUrl}:`,
    err?.stack || err?.message || err
  );
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const explicit = Number(err?.status || err?.statusCode);
  const status = Number.isFinite(explicit) && explicit >= 400 && explicit < 600
    ? explicit
    : err?.name === "AbortError"
    ? 504
    : 500;
  res.status(status).json({ error: "internal_error" });
});

// ----------------------------------------------------------------------------
// Start
// ----------------------------------------------------------------------------

const server = app.listen(PORT, () => {
  console.log(`liveScores listening on :${PORT}`);
});

// Classic phantom-502 source behind a managed proxy: Node's 5s keep-alive
// closes a socket the proxy still considers reusable, the proxy sends a
// request into the dying socket and reports 502. Keep ours longer than the
// upstream idle timeout, and headersTimeout strictly above keepAliveTimeout.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    console.log(`[${sig}] closing server`);
    server.close(() => process.exit(0));
    // Do not wait on lingering SSE streams forever.
    setTimeout(() => process.exit(0), 5_000).unref();
  });
}
