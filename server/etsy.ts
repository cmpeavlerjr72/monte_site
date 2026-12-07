// ============================================================================
// ETSY SHOP DASHBOARD (owner 2026-12-07): private, owner-only page at /etsy.
// The PC builds feed.json (one_offs/3d-prints/etsy/dashboard/build_feed.py) and
// pushes it to the PRIVATE Supabase Storage bucket at _etsy/feed.json. The page
// writes small things back (plate marks, order notes, to-dos) to _etsy/state.json;
// the PC reads that on its next build. This server only relays: no Etsy calls.
//
//   GET /api/etsy/feed   the feed (ETSY_FEED_LOCAL=<path> serves a local file instead: dev only)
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

const str = (v: unknown, n: number) => (typeof v === "string" ? v.slice(0, n) : "");

/** Reduce an incoming state to the contract's shape, dropping everything else. */
export function cleanEtsyState(b: any): { plate_marks: Record<string, { status: string; at: string }>; order_notes: Record<string, string>;
  todos: { id: string; text: string; done: boolean; at: string }[]; updated: string } {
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
  return { plate_marks: marks, order_notes: notes, todos, updated: new Date().toISOString() };
}

export function registerEtsy(app: Express, d: EtsyDeps) {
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

  app.get("/api/etsy/feed", async (req: Request, res: Response) => {
    if (!gate(req, res)) return;
    try {
      const local = process.env.ETSY_FEED_LOCAL;
      const buf = local ? fs.readFileSync(local) : await d.readObject(FEED_KEY);
      if (!buf) { res.status(404).json({ error: "no_feed", message: "No shop feed has been pushed yet." }); return; }
      res.type("application/json").send(buf);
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
