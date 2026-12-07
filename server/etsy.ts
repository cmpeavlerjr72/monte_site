// ============================================================================
// ETSY SHOP DASHBOARD (owner 2026-12-07): private, owner-only page at /etsy.
// The PC builds feed.json (one_offs/3d-prints/etsy/dashboard/build_feed.py) and
// pushes it to the PRIVATE Supabase Storage bucket at _etsy/feed.json. The page
// writes small things back (plate marks, order notes, to-dos) to _etsy/state.json;
// the PC reads that on its next build. This server only relays: no Etsy calls.
//
//   GET /api/etsy/feed   the feed (ETSY_FEED_LOCAL=<path> serves a local file instead: dev only)
//   GET /api/etsy/me     {owner: bool} for any signed-in account (drives the header "Etsy" button); 401 signed out
//   Images: feed.images[key].path is a path in the private bucket. The feed answer gets image_urls {key: signed url}
//   (one batched createSignedUrls call, cached ~5 min, URLs good for 15 min). The bucket itself stays private.
//   GET /api/etsy/state  state.json (empty shell when none yet)
//   PUT /api/etsy/state  replace state.json (size-capped, rate-limited, shape-checked)
// 401 signed out, 403 anyone who is not an owner uid, 503 accounts off.
// ============================================================================
import type { Express, Request, Response } from "express";
import fs from "fs";

export type EtsyDeps = {
  accountsOn: boolean;
  userOf: (req: Request) => { id: string } | null;
  isOwner: (uid: string) => boolean;
  readObject: (key: string) => Promise<Buffer | null>;
  putJson: (key: string, doc: unknown) => Promise<boolean>;
  /** Short-lived signed URLs for private bucket paths ({path: url}); paths that cannot be signed are left out. */
  signPaths?: (paths: string[], ttlSec: number) => Promise<Record<string, string>>;
};

const FEED_KEY = "_etsy/feed.json";
const STATE_KEY = "_etsy/state.json";
const STATE_MAX_BYTES = 96 * 1024;
const hits = new Map<string, number[]>();

function rateOk(key: string, n: number): boolean {
  const now = Date.now();
  const h = (hits.get(key) || []).filter((t) => now - t < 3600_000);
  const ok = h.length < n;
  if (ok) h.push(now);
  hits.set(key, h);
  return ok;
}

export const PNL_BUCKETS = ["revenue", "cogs", "operating", "startup", "inventory", "excluded"];
export const PNL_CATEGORIES = ["sales", "etsy_transaction_fee", "etsy_processing_fee", "etsy_listing_fee", "ads", "shipping_label", "filament_used", "reprint_waste",
  "filament_purchase", "equipment", "tools", "spools", "supplies", "packaging", "software", "other", "sales_tax", "settlement"];
const str = (v: unknown, n: number) => (typeof v === "string" ? v.slice(0, n) : "");

/** Reduce an incoming state to the contract's shape, dropping everything else. */
export function cleanEtsyState(b: any): { plate_marks: Record<string, { status: string; at: string }>; order_notes: Record<string, string>;
  todos: { id: string; text: string; done: boolean; at: string }[]; part_marks: Record<string, number>;
  availability_overrides: Record<string, { start: string; end: string }[]>; schedule_pins: Record<string, { start: string; at: string }>;
  schedule_unpin: string[]; pnl_overrides: Record<string, { bucket: string; category: string; at: string }>;
  pnl_manual: { id: string; date: string; desc: string; amount: number; bucket: string; category: string; at: string }[];
  pnl_manual_delete: string[]; updated: string } {
  const marks: Record<string, { status: string; at: string }> = {};
  for (const [k, v] of Object.entries(b?.plate_marks && typeof b.plate_marks === "object" ? b.plate_marks : {}).slice(0, 500)) {
    const st = str((v as any)?.status, 12);
    if (["done", "redo", "planned", "failed", "printing"].includes(st)) marks[str(k, 80)] = { status: st, at: str((v as any)?.at, 40) };
  }
  const notes: Record<string, string> = {};
  for (const [k, v] of Object.entries(b?.order_notes && typeof b.order_notes === "object" ? b.order_notes : {}).slice(0, 200)) {
    const t = str(v, 2000);
    if (t) notes[str(k, 40)] = t;
  }
  const todos = (Array.isArray(b?.todos) ? b.todos : []).slice(0, 200).map((t: any) => ({
    id: str(t?.id, 40) || String(Date.now()), text: str(t?.text, 300), done: Boolean(t?.done), at: str(t?.at, 40),
  })).filter((t: { text: string }) => t.text);
  const partMarks: Record<string, number> = {};
  for (const [k, v] of Object.entries(b?.part_marks && typeof b.part_marks === "object" ? b.part_marks : {}).slice(0, 1000)) {
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0 && n <= 999) partMarks[str(k, 80)] = Math.round(n);
  }
  const hhmm = (v: unknown) => (typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : "");
  const overrides: Record<string, { start: string; end: string }[]> = {};
  for (const [k, v] of Object.entries(b?.availability_overrides && typeof b.availability_overrides === "object" ? b.availability_overrides : {}).slice(0, 120)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(k) || !Array.isArray(v)) continue;
    overrides[k] = (v as any[]).slice(0, 6).map((w) => ({ start: hhmm(w?.start), end: hhmm(w?.end) })).filter((w) => w.start && w.end);
  }
  // Drag-to-move pins: {plate_id: {start: "YYYY-MM-DDTHH:MM" (local), at: ISO}}; unpin: [plate_id]. Bad dates are dropped, 100 max each.
  const localStart = (v: unknown) => {
    if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/.test(v)) return "";
    const t = Date.parse(v + ":00Z");
    const y = Number(v.slice(0, 4));
    return Number.isFinite(t) && new Date(t).toISOString().slice(0, 16) === v && y >= 2020 && y <= 2100 ? v : "";
  };
  const pins: Record<string, { start: string; at: string }> = {};
  for (const [k, v] of Object.entries(b?.schedule_pins && typeof b.schedule_pins === "object" && !Array.isArray(b.schedule_pins) ? b.schedule_pins : {}).slice(0, 100)) {
    const id = str(k, 80), start = localStart((v as any)?.start);
    if (!id || !start) continue;
    const at = str((v as any)?.at, 40);
    pins[id] = { start, at: Number.isFinite(Date.parse(at)) ? at : new Date().toISOString() };
  }
  const unpin = [...new Set((Array.isArray(b?.schedule_unpin) ? b.schedule_unpin : []).slice(0, 100).map((x: unknown) => str(x, 80)).filter(Boolean))] as string[];
  // P&L tracking (v5): reclassify an entry, add a manual cost, delete a manual one. Bucket/category must be in the contract's enums.
  const iso = (v: unknown) => {
    if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return "";
    const y = Number(v.slice(0, 4));
    return new Date(v + "T00:00:00Z").toISOString().slice(0, 10) === v && y >= 2020 && y <= 2100 ? v : "";
  };
  const okAt = (v: unknown) => { const a = str(v, 40); return Number.isFinite(Date.parse(a)) ? a : new Date().toISOString(); };
  const bucketOk = (v: unknown) => typeof v === "string" && PNL_BUCKETS.includes(v);
  const catOk = (v: unknown) => typeof v === "string" && PNL_CATEGORIES.includes(v);
  const pnlOv: Record<string, { bucket: string; category: string; at: string }> = {};
  for (const [k, v] of Object.entries(b?.pnl_overrides && typeof b.pnl_overrides === "object" && !Array.isArray(b.pnl_overrides) ? b.pnl_overrides : {}).slice(0, 500)) {
    const id = str(k, 80);
    if (!id || !bucketOk((v as any)?.bucket) || !catOk((v as any)?.category)) continue;
    pnlOv[id] = { bucket: (v as any).bucket, category: (v as any).category, at: okAt((v as any)?.at) };
  }
  const pnlMan: { id: string; date: string; desc: string; amount: number; bucket: string; category: string; at: string }[] = [];
  const seen = new Set<string>();
  for (const m of (Array.isArray(b?.pnl_manual) ? b.pnl_manual : []).slice(0, 300)) {
    const id = str(m?.id, 60), date = iso(m?.date), desc = str(m?.desc, 120).trim(), amount = m?.amount;
    if (!id || seen.has(id) || !date || !desc || typeof amount !== "number" || !Number.isFinite(amount) || Math.abs(amount) > 1_000_000) continue;
    if (!bucketOk(m?.bucket) || !catOk(m?.category)) continue;
    seen.add(id);
    pnlMan.push({ id, date, desc, amount: Math.round(amount * 100) / 100, bucket: m.bucket, category: m.category, at: okAt(m?.at) });
  }
  const pnlDel = [...new Set((Array.isArray(b?.pnl_manual_delete) ? b.pnl_manual_delete : []).slice(0, 300).map((x: unknown) => str(x, 60)).filter(Boolean))] as string[];
  return { plate_marks: marks, order_notes: notes, todos, part_marks: partMarks, availability_overrides: overrides, schedule_pins: pins, schedule_unpin: unpin,
    pnl_overrides: pnlOv, pnl_manual: pnlMan, pnl_manual_delete: pnlDel, updated: new Date().toISOString() };
}

const SIGN_TTL = 15 * 60;
const signCache = new Map<string, { url: string; exp: number }>();

export function registerEtsy(app: Express, d: EtsyDeps) {
  /** {key: signed url} for the feed's images, or null when there is nothing to sign. Cached per path for 5 minutes. */
  async function imageUrls(buf: Buffer): Promise<Record<string, string> | null> {
    if (!d.signPaths) return null;
    let imgs: Record<string, { path?: unknown }> | undefined;
    try { imgs = JSON.parse(buf.toString("utf8"))?.images; } catch { return null; }
    if (!imgs || typeof imgs !== "object") return null;
    const byPath = new Map<string, string[]>();
    for (const [k, v] of Object.entries(imgs).slice(0, 400)) {
      const p = typeof v?.path === "string" ? v.path : "";
      if (!/^_etsy\/img\/[\w.\-/]+$/.test(p) || p.includes("..")) continue;   // only the dashboard's own image folder
      byPath.set(p, [...(byPath.get(p) || []), k]);
    }
    const now = Date.now();
    const out: Record<string, string> = {};
    const need: string[] = [];
    for (const [p, keys] of byPath) {
      const hit = signCache.get(p);
      if (hit && hit.exp > now) keys.forEach((k) => { out[k] = hit.url; }); else need.push(p);
    }
    if (need.length) {
      const signed = await d.signPaths(need, SIGN_TTL).catch(() => ({} as Record<string, string>));
      for (const p of need) {
        const url = signed[p];
        if (!url) continue;
        signCache.set(p, { url, exp: now + 5 * 60_000 });
        byPath.get(p)!.forEach((k) => { out[k] = url; });
      }
    }
    return out;
  }

  /** 401 / 403 / 503 answered here; true when the caller may go on. */
  const gate = (req: Request, res: Response): string | null => {
    res.set("Cache-Control", "no-store");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    if (!d.accountsOn) { res.status(503).json({ error: "accounts_off", message: "Accounts aren't set up on this server." }); return null; }
    const u = d.userOf(req);
    if (!u) { res.status(401).json({ error: "sign_in", message: "Sign in first." }); return null; }
    if (!d.isOwner(u.id)) { res.status(403).json({ error: "owner_only", message: "This page is private." }); return null; }
    return u.id;
  };

  app.get("/api/etsy/me", (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    if (!d.accountsOn) { res.status(503).json({ error: "accounts_off" }); return; }
    const u = d.userOf(req);
    if (!u) { res.status(401).json({ error: "sign_in", message: "Sign in first." }); return; }
    res.json({ owner: d.isOwner(u.id) });
  });

  app.get("/api/etsy/feed", async (req: Request, res: Response) => {
    if (!gate(req, res)) return;
    try {
      const local = process.env.ETSY_FEED_LOCAL;
      const buf = local ? fs.readFileSync(local) : await d.readObject(FEED_KEY);
      if (!buf) { res.status(404).json({ error: "no_feed", message: "No shop feed has been pushed yet." }); return; }
      const urls = await imageUrls(buf);
      if (!urls) { res.type("application/json").send(buf); return; }
      let feed: any;
      try { feed = JSON.parse(buf.toString("utf8")); } catch { res.type("application/json").send(buf); return; }
      res.json({ ...feed, image_urls: urls });
    } catch {
      res.status(502).json({ error: "feed_unreadable", message: "Couldn't read the shop feed." });
    }
  });

  app.get("/api/etsy/state", async (req: Request, res: Response) => {
    const uid = gate(req, res);
    if (!uid) return;
    const buf = await d.readObject(STATE_KEY);
    let j: any = null;
    try { j = buf ? JSON.parse(buf.toString("utf8")) : null; } catch { /* empty shell */ }
    res.json(j && typeof j === "object" ? j : { plate_marks: {}, order_notes: {}, todos: [], updated: null });
  });

  app.put("/api/etsy/state", async (req: Request, res: Response) => {
    const uid = gate(req, res);
    if (!uid) return;
    const raw = JSON.stringify(req.body ?? null);
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) { res.status(400).json({ error: "bad_body", message: "Couldn't read that save." }); return; }
    if (raw.length > STATE_MAX_BYTES) { res.status(413).json({ error: "too_big", message: "That is too much to save." }); return; }
    if (!rateOk(`etsy:${uid}`, 600)) { res.status(429).json({ error: "rate_limited", message: "Saving too often. Try again shortly." }); return; }
    const clean = cleanEtsyState(req.body);
    if (!(await d.putJson(STATE_KEY, clean))) { res.status(502).json({ error: "save_failed", message: "Couldn't save." }); return; }
    res.json(clean);
  });
}
