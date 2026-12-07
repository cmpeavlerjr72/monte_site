// src/components/etsy/pnlData.ts: the P&L view model for /etsy (contract: CONTRACT.md "v5 additions"). Pure functions, no React.
// The feed's `pnl` is the PC's truth; filings made on the page (state.pnl_*) are laid over it right away so the page answers at once,
// and the PC folds them in on its next build (the overlay then matches the feed and "pending" goes away).
import { arr, num, type EtsyState, type Feed } from "./etsyData";

export type Bucket = "revenue" | "cogs" | "operating" | "startup" | "inventory" | "excluded";
export type PEntry = { id: string; date: string; source: string; desc: string; amount: number; bucket: Bucket; category: string; order_id: string | null;
  estimated: boolean; overridden: boolean; manual: boolean; pending: boolean; needsFiling: boolean };
export type Sum = { revenue: number; cogs_total: number; cogs: Record<string, number>; gross_profit: number; gross_margin_pct: number | null;
  operating_total: number; operating: Record<string, number>; operating_profit: number; operating_margin_pct: number | null;
  startup_total: number; startup: Record<string, number>; inventory_cash_spent: number | null; inventory_on_hand_value: number | null;
  net_after_startup: number; startup_recovered_pct: number | null };
export type Month = { month: string; revenue: number; cogs: number; operating: number; operating_profit: number; startup: number; cumulative_net_after_startup: number };

export const BUCKETS: { k: Bucket; label: string }[] = [
  { k: "revenue", label: "Revenue" }, { k: "cogs", label: "Cost of orders" }, { k: "operating", label: "Operating" },
  { k: "startup", label: "Start-up" }, { k: "inventory", label: "Inventory" }, { k: "excluded", label: "Left out" },
];
export const bucketLabel = (b: string) => BUCKETS.find((x) => x.k === b)?.label || b;
export const CATS: Record<string, string> = {
  sales: "Sales", etsy_transaction_fee: "Etsy fee", etsy_processing_fee: "Card fee", etsy_listing_fee: "Listing fees", ads: "Ads", shipping_label: "Shipping",
  filament_used: "Filament", reprint_waste: "Reprints", filament_purchase: "Filament bought", equipment: "Equipment", tools: "Tools", spools: "Spools",
  supplies: "Supplies", packaging: "Packaging", software: "Software", other: "Other", sales_tax: "Sales tax", settlement: "Payout",
};
export const catLabel = (c: string) => CATS[c] || c.replace(/_/g, " ");
/** Categories offered per bucket in the move sheet and the add form. */
export const CATS_FOR: Record<Bucket, string[]> = {
  revenue: ["sales"],
  cogs: ["etsy_transaction_fee", "etsy_processing_fee", "shipping_label", "filament_used", "reprint_waste"],
  operating: ["ads", "etsy_listing_fee", "packaging", "supplies", "software", "other"],
  startup: ["equipment", "tools", "spools", "supplies", "software", "other"],
  inventory: ["filament_purchase"],
  excluded: ["sales_tax", "settlement", "other"],
};
const isBucket = (b: unknown): b is Bucket => BUCKETS.some((x) => x.k === b);

export type PnlView = {
  entries: PEntry[]; sum: Sum; months: Month[]; payback: { orders: number | null; avgPerOrder: number | null }; asOf: string | null; uncategorised: number; pendingN: number; estNote: string | null;
};

/** How one entry moves the summary (cost buckets count positive). */
function put(sum: Sum, e: { amount: number; bucket: Bucket; category: string }, sign: 1 | -1) {
  const a = sign * e.amount;
  const bump = (m: Record<string, number>, v: number) => { m[e.category] = (m[e.category] || 0) + v; };
  if (e.bucket === "revenue") sum.revenue += a;
  else if (e.bucket === "cogs") { sum.cogs_total -= a; bump(sum.cogs, -a); }
  else if (e.bucket === "operating") { sum.operating_total -= a; bump(sum.operating, -a); }
  else if (e.bucket === "startup") { sum.startup_total -= a; bump(sum.startup, -a); }
  else if (e.bucket === "inventory") sum.inventory_cash_spent = (sum.inventory_cash_spent || 0) - a;
}
function putMonth(ms: Map<string, Month>, e: { date: string; amount: number; bucket: Bucket }, sign: 1 | -1) {
  const k = e.date.slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(k)) return;
  const m = ms.get(k) || { month: k, revenue: 0, cogs: 0, operating: 0, operating_profit: 0, startup: 0, cumulative_net_after_startup: 0 };
  const a = sign * e.amount;
  if (e.bucket === "revenue") m.revenue += a; else if (e.bucket === "cogs") m.cogs -= a; else if (e.bucket === "operating") m.operating -= a; else if (e.bucket === "startup") m.startup -= a;
  ms.set(k, m);
}
const derive = (s: Sum) => {
  s.gross_profit = s.revenue - s.cogs_total;
  s.operating_profit = s.gross_profit - s.operating_total;
  s.net_after_startup = s.operating_profit - s.startup_total;
  s.gross_margin_pct = s.revenue > 0 ? (s.gross_profit / s.revenue) * 100 : s.gross_margin_pct;
  s.operating_margin_pct = s.revenue > 0 ? (s.operating_profit / s.revenue) * 100 : s.operating_margin_pct;
  s.startup_recovered_pct = s.startup_total > 0 ? Math.max(0, Math.min(100, (s.operating_profit / s.startup_total) * 100)) : s.startup_recovered_pct;
};
const mapNums = (o: any) => Object.fromEntries(Object.entries(o && typeof o === "object" ? o : {}).map(([k, v]) => [k, num(v) ?? 0])) as Record<string, number>;

export function pnlView(feed: Feed, st: EtsyState): PnlView | null {
  const p = feed && typeof feed.pnl === "object" ? feed.pnl : null;
  if (!p || p.ok === false || !p.summary) return null;
  const sm = p.summary;
  const sum: Sum = {
    revenue: num(sm.revenue) ?? 0, cogs_total: num(sm.cogs_total) ?? 0, cogs: mapNums(sm.cogs), gross_profit: num(sm.gross_profit) ?? 0, gross_margin_pct: num(sm.gross_margin_pct),
    operating_total: num(sm.operating_total) ?? 0, operating: mapNums(sm.operating), operating_profit: num(sm.operating_profit) ?? 0, operating_margin_pct: num(sm.operating_margin_pct),
    startup_total: num(sm.startup_total) ?? 0, startup: mapNums(sm.startup), inventory_cash_spent: num(sm.inventory_cash_spent), inventory_on_hand_value: num(sm.inventory_on_hand_value),
    net_after_startup: num(sm.net_after_startup) ?? 0, startup_recovered_pct: num(sm.startup_recovered_pct),
  };
  const unc = new Set<string>(arr(p.uncategorised).map(String));
  const del = new Set(st.pnl_manual_delete || []);
  const ov = st.pnl_overrides || {};
  const months = new Map<string, Month>(arr(p.monthly).map((m: any) => [String(m.month), { month: String(m.month), revenue: num(m.revenue) ?? 0, cogs: num(m.cogs) ?? 0, operating: num(m.operating) ?? 0,
    operating_profit: num(m.operating_profit) ?? 0, startup: num(m.startup) ?? 0, cumulative_net_after_startup: num(m.cumulative_net_after_startup) ?? 0 }]));
  const feedIds = new Set<string>();
  let pendingN = 0;
  const entries: PEntry[] = [];
  for (const e of arr(p.entries)) {
    const id = String(e?.id || ""), amount = num(e?.amount);
    if (!id || amount == null || !isBucket(e.bucket)) continue;
    feedIds.add(id);
    const base = { amount, bucket: e.bucket as Bucket, category: String(e.category || "other"), date: String(e.date || "") };
    const manual = e.source === "manual";
    if (manual && del.has(id)) { put(sum, base, -1); putMonth(months, base, -1); pendingN++; continue; }
    const o = ov[id];
    let cur = base, pending = false;
    if (o && isBucket(o.bucket) && (o.bucket !== base.bucket || o.category !== base.category)) {
      cur = { ...base, bucket: o.bucket, category: o.category }; pending = true; pendingN++;
      put(sum, base, -1); put(sum, cur, 1); putMonth(months, base, -1); putMonth(months, cur, 1);
    }
    entries.push({ id, date: base.date, source: String(e.source || ""), desc: String(e.desc || ""), amount, bucket: cur.bucket, category: cur.category, order_id: e.order_id == null ? null : String(e.order_id),
      estimated: Boolean(e.estimated), overridden: Boolean(e.overridden) || Boolean(o), manual, pending, needsFiling: unc.has(id) && !o });
  }
  for (const m of st.pnl_manual || []) {
    if (feedIds.has(m.id) || !isBucket(m.bucket)) continue;
    const cur = { amount: m.amount, bucket: m.bucket as Bucket, category: m.category, date: m.date };
    put(sum, cur, 1); putMonth(months, cur, 1); pendingN++;
    entries.push({ id: m.id, date: m.date, source: "manual", desc: m.desc, amount: m.amount, bucket: cur.bucket, category: m.category, order_id: null, estimated: false, overridden: false, manual: true, pending: true, needsFiling: false });
  }
  if (pendingN) derive(sum);
  const list = [...months.values()].sort((a, b) => a.month.localeCompare(b.month));
  let cumOp = 0, cumSt = 0;
  for (const m of list) {
    m.operating_profit = m.revenue - m.cogs - m.operating;
    if (pendingN) { cumOp += m.operating_profit; cumSt += m.startup; m.cumulative_net_after_startup = cumOp - cumSt; }
  }
  entries.sort((a, b) => b.date.localeCompare(a.date));
  const pb = p.payback || {};
  return { entries, sum, months: list, payback: { orders: num(pb.orders_to_break_even), avgPerOrder: num(pb.avg_operating_profit_per_order) }, asOf: p.as_of ? String(p.as_of) : null,
    uncategorised: entries.filter((e) => e.needsFiling).length, pendingN, estNote: sm.estimates_note ? String(sm.estimates_note) : null };
}

