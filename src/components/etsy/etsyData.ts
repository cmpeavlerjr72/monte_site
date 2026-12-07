// src/components/etsy/etsyData.ts: the /etsy page's view of the PC feed (contract: one-offs/3d-prints/etsy/dashboard/CONTRACT.md).
// Everything is optional: a section that is missing, null or failed renders as "not in the feed yet", never as a crash.

export type Colour = { name?: string | null; hex?: string | null; grams?: number | null };
export type Spool = {
  id: string; name: string; material: string; brand: string; hex: string | null; gramsFull: number | null; gramsLeft: number | null;
  pct: number | null; amsSlot: number | null; costPerKg: number | null; source: string | null; low: boolean; note: string | null;
  needed: number | null; shortBy: number | null; boughtAs: string | null;
};
export type Attempt = { image?: string | null; started?: string | null; ended?: string | null; result?: string | null; minutes?: number | null; grams_used?: number | null; note?: string | null };
export type Plate = {
  plate_id: string; name?: string | null; file?: string | null; est_minutes?: number | null; grams?: number | null;
  colours?: Colour[] | null; status?: string | null; attempts?: Attempt[] | null; accepted_at?: string | null;
  parts?: (string | { part_id?: string; qty?: number })[] | null; kind?: string | null; thumb?: string | null; image?: string | null; replaced_by?: string | null; note?: string | null;
};
export type Part = { part_id: string; name: string; group?: string | null; qty_needed: number; qty_approved: number; image?: string | null; plate_ids?: string[] | null };
export type Costs = {
  total_with_tax?: number | null; tax?: number | null; revenue?: number | null;
  etsy_fees?: { total?: number | null; transaction?: number | null; processing?: number | null; listing?: number | null; other?: number | null } | null;
  shipping_cost?: number | null; shipping_estimate?: number | null; filament_grams?: number | null; filament_cost?: number | null;
  profit?: number | null; margin_pct?: number | null; complete?: boolean | null; notes?: string[] | null;
  est?: { filament_grams?: number | null; filament_cost?: number | null; shipping_cost?: number | null; profit?: number | null; margin_pct?: number | null } | null;
  actual?: { filament_grams?: number | null; filament_cost?: number | null; shipping_cost?: number | null } | null;
  reprint_grams?: number | null; reprint_cost?: number | null; flags?: string[] | null;
};
export type Order = {
  receipt_id: number | string; title: string; buyer: string; ship_by: string | null; days_left: number | null; created: string | null;
  costs: Costs | null; plates: Plate[]; progress: { minutes_total?: number | null; minutes_accepted?: number | null; pct?: number | null } | null;
  projected_finish: string | null; slack_hours: number | null; on_time: boolean | null; note: string | null; open: boolean;
  hero: string[]; parts: Part[];
};
export type Block = {
  plate_id?: string; order_id?: string | number; order_label?: string; name?: string; start: string; end: string; minutes?: number;
  colours?: (string | Colour)[]; swap_needed?: (string | { name?: string; hex?: string })[]; starts_attended?: boolean | null; running?: boolean;
  why?: string | null; pinned?: boolean; pin_conflict?: string | null; idle_before_min?: number | null;
};
export type Warn = { level: "info" | "warn" | "late"; short: string; detail: string };
export type EtsyState = {
  plate_marks: Record<string, { status: string; at: string }>;
  order_notes: Record<string, string>;
  todos: { id: string; text: string; done: boolean; at: string }[];
  part_marks: Record<string, number>;
  availability_overrides: Record<string, { start: string; end: string }[]>;
  /** Drag-to-move: plate_id -> {start: local "YYYY-MM-DDTHH:MM", at: ISO}; schedule_unpin: plate ids to release. The PC re-plans from these. */
  schedule_pins: Record<string, { start: string; at: string }>;
  schedule_unpin: string[];
  /** P&L tracking (v5): entry id -> new filing; manual costs added on the page; ids of manual entries to delete. The PC applies them on its next build. */
  pnl_overrides: Record<string, { bucket: string; category: string; at: string }>;
  pnl_manual: { id: string; date: string; desc: string; amount: number; bucket: string; category: string; at: string }[];
  pnl_manual_delete: string[];
};
export const EMPTY_STATE: EtsyState = { plate_marks: {}, order_notes: {}, todos: [], part_marks: {}, availability_overrides: {}, schedule_pins: {}, schedule_unpin: [], pnl_overrides: {}, pnl_manual: [], pnl_manual_delete: [] };

export type Feed = any;
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const section = (f: Feed, k: string) => (f && typeof f[k] === "object" && f[k] ? f[k] : null);

export function spoolsOf(f: Feed): Spool[] {
  const fil = section(f, "filament");
  const ams = arr(section(f, "printer")?.ams_spools);
  // Old feed only: match each AMS slot to ONE ledger spool (same colour, material preferred), never two.
  const taken = new Set<number>();
  const slotOf = new Map<number, number>();
  const items = arr(fil?.items);
  for (const a of ams) {
    const hex = String(a?.colour || "").toLowerCase();
    const cands = items.map((it: any, i: number) => ({ it, i })).filter((x) => !taken.has(x.i) && String(x.it.hex || "").toLowerCase() === hex);
    const best = cands.find((x) => String(x.it.material || "").toUpperCase().includes(String(a?.type || "?").toUpperCase())) || cands[0];
    if (best) { taken.add(best.i); slotOf.set(best.i, Number(a.slot)); }
  }
  if (arr(fil?.spools).length) {
    return arr(fil.spools).map((s: any, i: number): Spool => ({
      id: String(s.id ?? i), name: String(s.name ?? "Unnamed"), material: String(s.material ?? ""), brand: String(s.brand ?? ""),
      hex: s.colour_hex ?? null, gramsFull: num(s.grams_full), gramsLeft: num(s.grams_left), pct: num(s.pct_left),
      amsSlot: num(s.ams_slot), costPerKg: num(s.cost_per_kg), source: s.source ?? null, low: Boolean(s.low), note: null,
      needed: num(s.needed_grams ?? s.needed_g), shortBy: num(s.short_by_grams ?? s.short_by_g),
      boughtAs: typeof s.bought_as === "string" ? s.bought_as : null,
    }));
  }
  // Older feed: filament.items from the ledger CSV, AMS slot matched on colour.
  return arr(fil?.items).map((s: any, i: number): Spool => {
    const pct = num(s.left_pct);
    return {
      id: String(i), name: String(s.colour ?? "Unnamed"), material: String(s.material ?? ""), brand: "", hex: s.hex ?? null,
      gramsFull: num(s.bought_g), gramsLeft: num(s.left_g), pct, amsSlot: slotOf.get(i) ?? null, costPerKg: null, source: "ledger",
      low: s.flag === "low" || (pct != null && pct < 20), note: s.confidence ?? null, needed: num(s.needed_grams ?? s.needed_g), shortBy: num(s.short_by_grams ?? s.short_by_g), boughtAs: null,
    };
  });
}

export function ordersOf(f: Feed): Order[] {
  const o = section(f, "orders");
  const mk = (r: any, open: boolean): Order => {
    const items = arr(r.items);
    const costs: Costs | null = r.costs && typeof r.costs === "object" ? r.costs : null;
    return {
      receipt_id: r.receipt_id, title: items.map((i: any) => i.title).filter(Boolean)[0] || "Order",
      buyer: [r.buyer_first_name, r.city && `${String(r.city).trim()}${r.state ? ", " + r.state : ""}`].filter(Boolean).join(" · "),
      ship_by: r.ship_by ?? null, days_left: num(r.days_left), created: r.created ?? null,
      costs: costs ?? (num(r.grandtotal) != null ? { total_with_tax: r.grandtotal, tax: num(r.tax), complete: false, notes: ["Only the order total is in the feed so far; no cost breakdown."] } : null),
      plates: arr(r.plates), progress: r.progress ?? null, projected_finish: r.projected_finish ?? null,
      slack_hours: num(r.slack_hours), on_time: typeof r.on_time === "boolean" ? r.on_time : null, note: r.buyer_note ?? null, open,
      hero: arr(r.hero_images).filter((k) => typeof k === "string"),
      parts: arr(r.parts).filter((p) => p && p.part_id != null).map((p): Part => ({
        part_id: String(p.part_id), name: String(p.name ?? p.part_id), group: p.group ?? null, qty_needed: num(p.qty_needed) ?? 1,
        qty_approved: num(p.qty_approved) ?? 0, image: typeof p.image === "string" ? p.image : null, plate_ids: arr(p.plate_ids).map(String),
      })),
    };
  };
  return [...arr(o?.open).map((r) => mk(r, true)), ...arr(o?.recent ?? o?.recent_completed).map((r) => mk(r, false))];
}

/** The page's own picture of a plate: the PC's status, overridden by a mark made on the page. */
export function plateStatus(p: Plate, st: EtsyState): string {
  return st.plate_marks[p.plate_id]?.status || p.status || "planned";
}

export function progressOf(o: Order, st: EtsyState): { total: number; done: number; pct: number; platesDone: number; platesTotal: number } | null {
  if (o.plates.length) {
    const total = o.plates.reduce((a, p) => a + (p.est_minutes || 0), 0);
    const ok = o.plates.filter((p) => plateStatus(p, st) === "done");
    const done = ok.reduce((a, p) => a + (p.est_minutes || 0), 0);
    return { total, done, pct: total ? done / total : ok.length / o.plates.length, platesDone: ok.length, platesTotal: o.plates.length };
  }
  const pr = o.progress;
  if (pr && pr.minutes_total) return { total: pr.minutes_total, done: pr.minutes_accepted || 0, pct: (pr.minutes_accepted || 0) / pr.minutes_total, platesDone: 0, platesTotal: 0 };
  return null;
}

export const usd = (n: number | null | undefined, d = 2) =>
  n == null ? "n/a" : (n < 0 ? "-$" : "$") + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
export const mins = (m: number | null | undefined) => {
  if (m == null) return "n/a";
  const h = Math.floor(m / 60), r = Math.round(m % 60);
  return h ? `${h}h ${String(r).padStart(2, "0")}m` : `${r}m`;
};
export const dayLabel = (iso: string | null | undefined) => {
  if (!iso) return "n/a";
  const d = new Date(iso.length === 10 ? iso + "T12:00:00" : iso);
  return isNaN(+d) ? iso : d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
};
export const timeLabel = (iso: string) => {
  const d = new Date(iso);
  return isNaN(+d) ? iso : d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
};
export const ageLabel = (min: number) => (min < 1 ? "just now" : min < 90 ? `${Math.round(min)} min ago` : min < 2880 ? `${Math.round(min / 60)} h ago` : `${Math.round(min / 1440)} days ago`);
export const safeHex = (h: unknown): string | null => (typeof h === "string" && /^#[0-9a-f]{3,8}$/i.test(h) ? h : null);
export { arr, num, section };

/* ---------------------------------------------------------------- visuals -- */
/** One colour per open order, shared by the order cards, the plate rows and the schedule bars. Index = position in the open list. */
export const orderHue = (i: number) => `hsl(${(i * 67 + 205) % 360} 52% 42%)`;
export function orderIndex(orders: Order[]): Map<string, number> {
  const m = new Map<string, number>();
  orders.filter((o) => o.open).forEach((o) => m.set(String(o.receipt_id), m.size));
  return m;
}
export const shortWho = (o: Order) => (o.buyer.split(" · ")[0] || o.title).slice(0, 16);

export type CostView = {
  total: number | null; tax: number | null; fees: number | null; ship: number | null; filGood: number | null; reprintCost: number | null; reprintGrams: number | null;
  profit: number | null; margin: number | null; est: boolean; flags: string[]; notes: string[];
};
const FLAG_RULES: [RegExp, string][] = [
  [/shipping label not bought|shipping.*estimate|estimate.*shipping/i, "shipping est."], [/\$\/kg.*assum|assum.*\$\/kg/i, "$/kg assumed"],
  [/unsliced/i, "plates unsliced"], [/attempt grams are estimates/i, "grams est."], [/not allocated/i, "ads not split"],
];
export function costView(o: Order): CostView | null {
  const c = o.costs;
  if (!c) return null;
  const e = c.est || {};
  const ship = e.shipping_cost ?? c.shipping_cost ?? c.shipping_estimate ?? null;
  const fil = e.filament_cost ?? c.filament_cost ?? null;
  const fg = e.filament_grams ?? c.filament_grams ?? null;
  const attempts = o.plates.flatMap((p) => arr(p.attempts));
  const bad = attempts.filter((a) => a.result && a.result !== "ok");
  const rg = num(c.reprint_grams) ?? (attempts.length ? bad.reduce((a, x) => a + (x.grams_used || 0), 0) : null);
  const rc = num(c.reprint_cost) ?? (rg != null && fil != null && fg ? Math.min(fil, (rg / fg) * fil) : null);
  const profit = e.profit ?? c.profit ?? null;
  const rev = c.revenue ?? (c.total_with_tax != null && c.tax != null ? c.total_with_tax - c.tax : null);
  let margin = profit != null && rev ? (profit / rev) * 100 : null;
  const mp = e.margin_pct ?? c.margin_pct ?? null;
  if (margin == null && mp != null) margin = Math.abs(mp) <= 1 ? mp * 100 : mp;
  const notes = arr(c.notes).map(String);
  const flags = arr(c.flags).length ? arr(c.flags).map(String) : FLAG_RULES.filter(([re]) => notes.some((n) => re.test(n))).map(([, t]) => t);
  return { total: c.total_with_tax ?? null, tax: c.tax ?? null, fees: c.etsy_fees?.total ?? null, ship, filGood: fil != null ? Math.max(0, fil - (rc || 0)) : null,
    reprintCost: rc, reprintGrams: rg, profit, margin, est: c.complete !== true, flags, notes };
}

/** Warnings may be plain strings (old feed) or {level, short, detail}. */
export function warnsOf(raw: unknown): Warn[] {
  return arr(raw).map((w): Warn => {
    if (w && typeof w === "object") {
      const o = w as any;
      return { level: o.level === "late" || o.level === "warn" ? o.level : "info", short: String(o.short ?? o.detail ?? "").slice(0, 48), detail: String(o.detail ?? o.short ?? "") };
    }
    const t = String(w ?? "");
    const lvl: Warn["level"] = /late|miss|won't|will not/i.test(t) ? "late" : /rough|unknown|short|low|estimate/i.test(t) ? "warn" : "info";
    const short = t.replace(/^.*?:\s*/, "").replace(/\(.*?\)/g, "").trim();
    const head = t.split(":")[0].replace(/\s*\(.*$/, "").slice(0, 20);
    return { level: lvl, short: (/rough|estimate/i.test(t) ? `${head}: rough date` : /unknown/i.test(t) ? `${head}: stock unknown` : short).slice(0, 40), detail: t };
  });
}

/** Approved count of a part: the page's own mark wins over the feed's figure. */
export const partKey = (o: Order, p: Part) => `${o.receipt_id}:${p.part_id}`;
export const approvedOf = (o: Order, p: Part, st: EtsyState) => st.part_marks?.[partKey(o, p)] ?? p.qty_approved;

/** A plate's failed or rejected tries, newest first, for the failure log. */
export function failedLog(o: Order): { plate: Plate; a: Attempt }[] {
  return o.plates.flatMap((plate) => arr(plate.attempts).filter((a: Attempt) => a.result && a.result !== "ok").map((a: Attempt) => ({ plate, a })))
    .sort((x, y) => String(y.a.started || "").localeCompare(String(x.a.started || "")));
}
