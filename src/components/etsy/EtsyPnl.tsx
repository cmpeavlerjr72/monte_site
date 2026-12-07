// src/components/etsy/EtsyPnl.tsx: the "Profit and loss" section of /etsy (owner 2026-12-07): operating profit apart from start-up costs,
// a waterfall, a monthly chart, category breakdowns, and a tracking list where entries can be refiled or added. Plain SVG/CSS, theme tokens only.
import { useMemo, useState } from "react";
import { Card } from "../ui";
import { usd, dayLabel, type EtsyState, type Feed } from "./etsyData";
import { Chip, Icon, Missing, Ring } from "./EtsyBits";
import { pnlView, BUCKETS, CATS_FOR, bucketLabel, catLabel, type Bucket, type PEntry, type PnlView, type Sum } from "./pnlData";

const SEG = ["a", "b", "c", "d", "e", "f"];
const segs = (m: Record<string, number>) => Object.entries(m).filter(([, v]) => v > 0.004).sort((x, y) => y[1] - x[1]);

/* ------------------------------------------------------------- headline -- */
function Tiles({ v }: { v: PnlView }) {
  const s = v.sum;
  const paid = s.startup_total > 0 ? Math.max(0, Math.min(100, s.startup_recovered_pct ?? (s.operating_profit / s.startup_total) * 100)) : null;
  return (
    <div className="etsy-pt">
      <div className={`etsy-pt__cell ${s.operating_profit < 0 ? "is-neg" : ""}`}>
        <span className="etsy-lab">Operating profit <i>est.</i></span>
        <b className={s.operating_profit < 0 ? "etsy-neg" : ""}>{usd(s.operating_profit, 0)}</b>
        <small>{s.operating_margin_pct != null ? `${s.operating_margin_pct.toFixed(0)}% margin` : "no sales yet"}</small>
      </div>
      <div className="etsy-pt__cell etsy-pt__cell--startup">
        <span className="etsy-lab">Start-up spent</span>
        <b>{usd(s.startup_total, 0)}</b>
        <small>one time</small>
      </div>
      <div className="etsy-pt__cell etsy-pt__cell--ring">
        {paid != null ? <Ring pct={paid / 100} size={58} stroke={7} tone="pos"><b>{paid.toFixed(0)}%</b></Ring> : <b>n/a</b>}
        <div><span className="etsy-lab">Paid back</span><small>{paid != null ? `${usd(Math.max(0, s.operating_profit), 0)} of ${usd(s.startup_total, 0)}` : "no start-up costs"}</small></div>
      </div>
      <div className={`etsy-pt__cell ${s.net_after_startup < 0 ? "is-neg" : "is-pos"}`}>
        <span className="etsy-lab">Net after start-up <i>est.</i></span>
        <b className={s.net_after_startup < 0 ? "etsy-neg" : "etsy-pos"}>{usd(s.net_after_startup, 0)}</b>
        <small>{s.net_after_startup < 0 ? "still to earn back" : "in the black"}</small>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------ waterfall -- */
function Waterfall({ s }: { s: Sum }) {
  const hi = Math.max(s.revenue, 1), lo = Math.min(0, s.gross_profit, s.operating_profit);
  const pos = (x: number) => ((x - lo) / (hi - lo)) * 100;
  const rows: { key: string; label: string; val: number; from: number; to: number; kind: "total" | "cost" | "result"; parts?: [string, number][] }[] = [
    { key: "rev", label: "Revenue", val: s.revenue, from: 0, to: s.revenue, kind: "total" },
    { key: "cogs", label: "Cost of orders", val: -s.cogs_total, from: s.gross_profit, to: s.revenue, kind: "cost", parts: segs(s.cogs) },
    { key: "gp", label: "Gross profit", val: s.gross_profit, from: 0, to: s.gross_profit, kind: "result" },
    { key: "op", label: "Operating costs", val: -s.operating_total, from: s.operating_profit, to: s.gross_profit, kind: "cost", parts: segs(s.operating) },
    { key: "opp", label: "Operating profit", val: s.operating_profit, from: 0, to: s.operating_profit, kind: "result" },
  ];
  return (
    <div className="etsy-wfl">
      {rows.map((r) => {
        const a = pos(Math.min(r.from, r.to)), b = pos(Math.max(r.from, r.to));
        const tot = (r.parts || []).reduce((x, [, v]) => x + v, 0);
        return (
          <div key={r.key} className={`etsy-wfl__row etsy-wfl__row--${r.kind}`}>
            <div className="etsy-wfl__head"><span>{r.kind === "cost" ? "minus " : ""}{r.label}</span><b className={r.val < 0 && r.kind !== "cost" ? "etsy-neg" : ""}>{usd(r.val, 0)}</b></div>
            <div className="etsy-wfl__track">
              {lo < 0 && <u className="etsy-wfl__zero" style={{ left: `${pos(0)}%` }} />}
              <div className={`etsy-wfl__bar ${r.kind === "result" && r.val < 0 ? "is-neg" : ""}`} style={{ left: `${a}%`, width: `${Math.max(0.8, b - a)}%` }}>
                {r.parts && tot > 0 && r.parts.map(([k, v], i) => <i key={k} className={`etsy-seg etsy-seg--${SEG[i % SEG.length]}`} style={{ flexGrow: v }} title={`${catLabel(k)} ${usd(v, 2)}`} />)}
              </div>
            </div>
            {r.parts && r.parts.length > 0 && (
              <div className="etsy-wfl__legend">{r.parts.map(([k, v], i) => <span key={k}><i className={`etsy-seg--${SEG[i % SEG.length]}`} />{catLabel(k)} {usd(v, 0)}</span>)}</div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/* ------------------------------------------------------------- start-up -- */
function Startup({ v }: { v: PnlView }) {
  const s = v.sum;
  const rec = Math.max(0, s.operating_profit);
  const fill = s.startup_total > 0 ? Math.min(100, (rec / s.startup_total) * 100) : 0;
  const bought = s.inventory_cash_spent, onHand = s.inventory_on_hand_value;
  const invMax = Math.max(bought ?? 0, onHand ?? 0, 1);
  return (
    <div className="etsy-su">
      <div className="etsy-su__top">
        <span className="etsy-lab">Start-up (one time)</span>
        <b>{usd(s.startup_total, 0)}</b>
        {v.payback.orders != null && <Chip tone="info" icon="flag">{v.payback.orders <= 0 ? "paid back" : `${Math.ceil(v.payback.orders)} more orders to break even`}</Chip>}
      </div>
      {s.startup_total > 0 ? (
        <>
          <div className="etsy-su__bar" role="img" aria-label={`Paid back ${fill.toFixed(0)} percent`}>
            <i style={{ width: `${fill}%` }} />
            <span>{fill >= 100 ? "paid back" : `${usd(rec, 0)} earned back`}</span>
            <em>{usd(s.startup_total, 0)}</em>
          </div>
          <div className="etsy-fine">The bar fills with operating profit. {v.payback.avgPerOrder != null && `About ${usd(v.payback.avgPerOrder, 0)} profit per order.`}</div>
        </>
      ) : <div className="etsy-fine">No start-up costs filed.</div>}
      {bought != null && (
        <div className="etsy-inv">
          <div className="etsy-inv__head"><span className="etsy-lab">Filament stock</span><Chip tone="neutral" title="Filament bought is not an expense until a print uses it">not an expense yet</Chip></div>
          <div className="etsy-inv__row"><span>Bought</span><div className="etsy-inv__bar"><i className="is-bought" style={{ width: `${(bought / invMax) * 100}%` }} /></div><b>{usd(bought, 0)}</b></div>
          {onHand != null && <div className="etsy-inv__row"><span>On hand</span><div className="etsy-inv__bar"><i className="is-hand" style={{ width: `${(onHand / invMax) * 100}%` }} /></div><b>{usd(onHand, 0)}</b></div>}
        </div>
      )}
    </div>
  );
}

/* -------------------------------------------------------------- monthly -- */
function Monthly({ v }: { v: PnlView }) {
  const ms = v.months.slice(-12);
  const [sel, setSel] = useState<string | null>(null);
  if (!ms.length) return null;
  const up = Math.max(1, ...ms.map((m) => m.revenue), ...ms.map((m) => Math.max(0, m.cumulative_net_after_startup)));
  const down = Math.max(1, ...ms.map((m) => m.cogs + m.operating + m.startup), ...ms.map((m) => Math.max(0, -m.cumulative_net_after_startup)));
  const W = 44, H = 150, top = (up / (up + down)) * H, k = H / (up + down);
  const y = (val: number) => top - val * k;
  const pts = ms.map((m, i) => `${i * W + W / 2},${y(m.cumulative_net_after_startup).toFixed(1)}`).join(" ");
  const cur = ms.find((m) => m.month === sel) || null;
  const mon = (s: string) => new Date(s + "-15T12:00:00").toLocaleDateString("en-US", { month: "short" });
  return (
    <div className="etsy-pm">
      <div className="etsy-legend">
        <span><i className="etsy-pm__rev" />Revenue</span><span><i className="etsy-pm__cogs" />Cost of orders</span><span><i className="etsy-pm__op" />Operating</span>
        <span><i className="etsy-pm__su" />Start-up</span><span><i className="etsy-pm__line" />Net after start-up</span>
      </div>
      <svg className="etsy-pm__svg" viewBox={`0 0 ${ms.length * W} ${H}`} preserveAspectRatio="none" role="img" aria-label="Monthly profit and loss">
        <line className="etsy-pm__zero" x1="0" x2={ms.length * W} y1={top} y2={top} />
        {ms.map((m, i) => {
          const x = i * W + 8, w = W - 16;
          let d = top;
          const seg = (val: number, cls: string) => { const h = Math.max(0, val) * k; const r = <rect key={cls} className={cls} x={x} width={w} y={d} height={h} />; d += h; return r; };
          return (
            <g key={m.month} className={sel === m.month ? "is-sel" : ""}>
              <rect className="etsy-pm__rev" x={x} width={w} y={y(m.revenue)} height={Math.max(0, m.revenue) * k} />
              {seg(m.cogs, "etsy-pm__cogs")}{seg(m.operating, "etsy-pm__op")}{seg(m.startup, "etsy-pm__su")}
              <rect className="etsy-pm__hit" x={i * W} width={W} y="0" height={H} onClick={() => setSel(sel === m.month ? null : m.month)}><title>{m.month}</title></rect>
            </g>
          );
        })}
        {ms.length > 1 && <polyline className="etsy-pm__line" points={pts} vectorEffect="non-scaling-stroke" fill="none" />}
        {ms.length === 1 && <circle className="etsy-pm__dot" cx={W / 2} cy={y(ms[0].cumulative_net_after_startup)} r="3" />}
      </svg>
      <div className="etsy-pm__months" style={{ gridTemplateColumns: `repeat(${ms.length}, 1fr)` }}>
        {ms.map((m) => <button type="button" key={m.month} className={sel === m.month ? "is-sel" : ""} onClick={() => setSel(sel === m.month ? null : m.month)}>{mon(m.month)}</button>)}
      </div>
      {cur && (
        <div className="etsy-chips etsy-pm__tip">
          <Chip>{cur.month}</Chip><Chip tone="pos">sales {usd(cur.revenue, 0)}</Chip><Chip>orders {usd(cur.cogs, 0)}</Chip><Chip>operating {usd(cur.operating, 0)}</Chip>
          {cur.startup > 0 && <Chip tone="info">start-up {usd(cur.startup, 0)}</Chip>}<Chip tone={cur.cumulative_net_after_startup < 0 ? "neg" : "pos"}>net so far {usd(cur.cumulative_net_after_startup, 0)}</Chip>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------ breakdown -- */
function CatList({ title, m, tone }: { title: string; m: Record<string, number>; tone: string }) {
  const rows = segs(m), tot = rows.reduce((a, [, x]) => a + x, 0), mx = Math.max(1, ...rows.map(([, x]) => x));
  return (
    <div className="etsy-cl">
      <div className="etsy-cl__head"><span className="etsy-lab">{title}</span><b>{usd(tot, 0)}</b></div>
      {rows.length === 0 ? <div className="etsy-fine">Nothing filed.</div> : rows.map(([k, x]) => (
        <div key={k} className="etsy-cl__row"><span>{catLabel(k)}</span><div className="etsy-cl__bar"><i className={`etsy-cl--${tone}`} style={{ width: `${Math.max(2, (x / mx) * 100)}%` }} /></div><b>{usd(x, 0)}</b></div>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------- tracking -- */
const BUCKET_TONE: Record<string, "neutral" | "pos" | "info" | "warn"> = { revenue: "pos", cogs: "neutral", operating: "warn", startup: "info", inventory: "neutral", excluded: "neutral" };
const newId = () => `m-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

function BucketPick({ bucket, category, onChange, only }: { bucket: Bucket; category: string; onChange: (b: Bucket, c: string) => void; only?: Bucket[] }) {
  const list = BUCKETS.filter((b) => !only || only.includes(b.k));
  return (
    <>
      <div className="etsy-chips etsy-bp">{list.map((b) => <button type="button" key={b.k} className={`etsy-pick ${bucket === b.k ? "is-on" : ""}`} aria-pressed={bucket === b.k}
        onClick={() => onChange(b.k, CATS_FOR[b.k].includes(category) ? category : CATS_FOR[b.k][0])}>{b.label}</button>)}</div>
      <label className="etsy-fld"><span className="etsy-lab">Category</span>
        <select value={category} onChange={(e) => onChange(bucket, e.target.value)}>{(CATS_FOR[bucket].includes(category) ? CATS_FOR[bucket] : [category, ...CATS_FOR[bucket]]).map((c) => <option key={c} value={c}>{catLabel(c)}</option>)}</select></label>
    </>
  );
}

function EntrySheet({ e, onSave, onReset, onDelete, onClose }: { e: PEntry; onSave: (b: Bucket, c: string) => void; onReset: () => void; onDelete: () => void; onClose: () => void }) {
  const [b, setB] = useState<Bucket>(e.bucket);
  const [c, setC] = useState(e.category);
  const same = b === e.bucket && c === e.category;
  return (
    <div className="etsy-detail etsy-detail--sheet etsy-pnl-sheet" role="dialog" aria-label="Move entry">
      <div className="etsy-detail__top"><b>{e.desc}</b><button type="button" className="ui-btn ui-btn--sm" onClick={onClose} aria-label="Close"><Icon n="x" size={13} /></button></div>
      <div className="etsy-fine">{dayLabel(e.date)} · {usd(e.amount, 2)}{e.estimated ? " · est." : ""}</div>
      <span className="etsy-lab">File under</span>
      <BucketPick bucket={b} category={c} onChange={(nb, nc) => { setB(nb); setC(nc); }} />
      <div className="etsy-hours__act">
        <button type="button" className="ui-btn ui-btn--sm" disabled={same} onClick={() => onSave(b, c)}>Move</button>
        {e.overridden && !e.manual && <button type="button" className="ui-btn ui-btn--sm" onClick={onReset}>Back to automatic</button>}
        {e.manual && <button type="button" className="ui-btn ui-btn--sm" onClick={onDelete}><Icon n="waste" size={13} /> Delete</button>}
        <button type="button" className="ui-btn ui-btn--sm" onClick={onClose}>Close</button>
      </div>
    </div>
  );
}

function AddForm({ onAdd, onClose }: { onAdd: (m: EtsyState["pnl_manual"][number]) => void; onClose: () => void }) {
  const [date, setDate] = useState(today());
  const [desc, setDesc] = useState("");
  const [amt, setAmt] = useState("");
  const [b, setB] = useState<Bucket>("operating");
  const [c, setC] = useState("supplies");
  const n = Number(amt);
  const ok = desc.trim().length > 0 && /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(n) && n > 0 && n <= 1_000_000;
  return (
    <div className="etsy-detail etsy-detail--sheet etsy-pnl-sheet" role="dialog" aria-label="Add a cost">
      <div className="etsy-detail__top"><b>Add a cost</b><button type="button" className="ui-btn ui-btn--sm" onClick={onClose} aria-label="Close"><Icon n="x" size={13} /></button></div>
      <div className="etsy-hours__row">
        <input type="date" value={date} onChange={(e) => setDate(e.target.value)} aria-label="Date" />
        <input type="number" inputMode="decimal" min="0" step="0.01" placeholder="$ amount" value={amt} onChange={(e) => setAmt(e.target.value)} aria-label="Amount" />
      </div>
      <input className="etsy-pnl-desc" type="text" maxLength={120} placeholder="What was it" value={desc} onChange={(e) => setDesc(e.target.value)} aria-label="Description" />
      <BucketPick bucket={b} category={c} only={["cogs", "operating", "startup", "inventory", "revenue"]} onChange={(nb, nc) => { setB(nb); setC(nc); }} />
      <div className="etsy-hours__act">
        <button type="button" className="ui-btn ui-btn--sm" disabled={!ok} onClick={() => onAdd({ id: newId(), date, desc: desc.trim(), amount: Math.round((b === "revenue" ? n : -n) * 100) / 100, bucket: b, category: c, at: new Date().toISOString() })}>Add</button>
        <button type="button" className="ui-btn ui-btn--sm" onClick={onClose}>Cancel</button>
      </div>
    </div>
  );
}

const SHOW = 15;
function Tracking({ v, st, onChange }: { v: PnlView; st: EtsyState; onChange: (p: Pick<EtsyState, "pnl_overrides" | "pnl_manual" | "pnl_manual_delete">) => void }) {
  const [open, setOpen] = useState(false);
  const [f, setF] = useState<"all" | "filing" | Bucket>("all");
  const [sel, setSel] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [more, setMore] = useState(false);
  const counts = useMemo(() => { const m: Record<string, number> = {}; v.entries.forEach((e) => { m[e.bucket] = (m[e.bucket] || 0) + 1; }); return m; }, [v.entries]);
  const rows = useMemo(() => {
    const l = v.entries.filter((e) => f === "all" ? e.bucket !== "excluded" :  f === "filing" ? e.needsFiling : e.bucket === f);
    return [...l].sort((a, b) => Number(b.needsFiling) - Number(a.needsFiling) || b.date.localeCompare(a.date));
  }, [v.entries, f]);
  const cur = v.entries.find((e) => e.id === sel) || null;
  const base = { pnl_overrides: st.pnl_overrides || {}, pnl_manual: st.pnl_manual || [], pnl_manual_delete: st.pnl_manual_delete || [] };
  const shown = more ? rows : rows.slice(0, SHOW);
  return (
    <div className="etsy-trk">
      <div className="etsy-trk__bar">
        <button type="button" className="etsy-trk__toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Icon n="chev" size={16} />Entries <b>{v.entries.length - (counts.excluded || 0)}</b>
          {v.uncategorised > 0 && <Chip tone="warn" icon="warn">{v.uncategorised} to file</Chip>}
          {v.pendingN > 0 && <Chip tone="info">{v.pendingN} pending</Chip>}
        </button>
        <button type="button" className="ui-btn ui-btn--sm" onClick={() => { setAdding(true); setSel(null); setOpen(true); }}>Add a cost</button>
      </div>
      {open && (
        <>
          <div className="etsy-chips etsy-trk__filters">
            <button type="button" className={`etsy-pick ${f === "all" ? "is-on" : ""}`} onClick={() => setF("all")}>All</button>
            {v.uncategorised > 0 && <button type="button" className={`etsy-pick ${f === "filing" ? "is-on" : ""}`} onClick={() => setF("filing")}>Needs filing {v.uncategorised}</button>}
            {BUCKETS.filter((b) => counts[b.k]).map((b) => <button type="button" key={b.k} className={`etsy-pick ${f === b.k ? "is-on" : ""}`} onClick={() => setF(b.k)}>{b.label} {counts[b.k]}</button>)}
          </div>
          <ul className="etsy-trk__list">
            {rows.length === 0 && <li className="etsy-fine">Nothing here.</li>}
            {shown.map((e) => (
              <li key={e.id}>
                <button type="button" className={`etsy-trk__row ${e.needsFiling ? "is-file" : ""} ${sel === e.id ? "is-sel" : ""}`} onClick={() => { setSel(sel === e.id ? null : e.id); setAdding(false); }}>
                  <span className="etsy-trk__date">{dayLabel(e.date).replace(/^\w+, /, "")}</span>
                  <span className="etsy-trk__desc">{e.desc}{e.estimated && <i> est.</i>}</span>
                  <b className={e.amount < 0 ? "" : "etsy-pos"}>{usd(e.amount, 2)}</b>
                  <Chip tone={e.needsFiling ? "warn" : BUCKET_TONE[e.bucket]}>{e.needsFiling ? "file me" : catLabel(e.category)}{e.pending ? " ·" : ""}</Chip>
                </button>
              </li>
            ))}
          </ul>
          {rows.length > SHOW && !more && <button type="button" className="ui-btn ui-btn--sm" onClick={() => setMore(true)}>Show all {rows.length}</button>}
        </>
      )}
      {cur && !adding && (
        <EntrySheet key={cur.id} e={cur} onClose={() => setSel(null)}
          onSave={(b, c) => { onChange({ ...base, pnl_overrides: { ...base.pnl_overrides, [cur.id]: { bucket: b, category: c, at: new Date().toISOString() } } }); setSel(null); }}
          onReset={() => { const o = { ...base.pnl_overrides }; delete o[cur.id]; onChange({ ...base, pnl_overrides: o }); setSel(null); }}
          onDelete={() => {
            const inFeed = !cur.pending; // a manual entry the PC already carries must be deleted there too
            onChange({ ...base, pnl_manual: base.pnl_manual.filter((m) => m.id !== cur.id), pnl_manual_delete: inFeed ? [...new Set([...base.pnl_manual_delete, cur.id])].slice(-300) : base.pnl_manual_delete });
            setSel(null);
          }} />
      )}
      {adding && <AddForm onClose={() => setAdding(false)} onAdd={(m) => { onChange({ ...base, pnl_manual: [...base.pnl_manual, m].slice(-300) }); setAdding(false); }} />}
      {v.pendingN > 0 && <div className="etsy-fine etsy-trk__note"><Icon n="info" size={12} /> Changes apply at the next refresh (within 15 min). Totals above already include them.</div>}
    </div>
  );
}

/* ---------------------------------------------------------------- main -- */
export function PnlSection({ feed, st, onChange }: { feed: Feed; st: EtsyState; onChange: (p: Pick<EtsyState, "pnl_overrides" | "pnl_manual" | "pnl_manual_delete">) => void }) {
  const v = useMemo(() => pnlView(feed, st), [feed, st]);
  const err = feed?.pnl?.ok === false ? String(feed.pnl.error || "") : null;
  return (
    <Card title="Profit and loss" kicker={v?.asOf ? `as of ${dayLabel(v.asOf)}` : undefined}>
      {!v ? <Missing what="Profit and loss" why={err} /> : (
        <div className="etsy-pnl">
          <Tiles v={v} />
          <div className="etsy-pnl__split">
            <div className="etsy-pnl__blk"><span className="etsy-lab etsy-pnl__cap">Running the shop</span><Waterfall s={v.sum} /></div>
            <div className="etsy-pnl__blk etsy-pnl__blk--su"><span className="etsy-lab etsy-pnl__cap">Getting started</span><Startup v={v} /></div>
          </div>
          <div className="etsy-pnl__blk"><span className="etsy-lab etsy-pnl__cap">By month</span><Monthly v={v} /></div>
          <div className="etsy-pnl__cats">
            <CatList title="Operating by category" m={v.sum.operating} tone="op" />
            <CatList title="Start-up by category" m={v.sum.startup} tone="su" />
          </div>
          <Tracking v={v} st={st} onChange={onChange} />
          {v.estNote && <details className="etsy-fine etsy-pnl__note"><summary>How the estimates work</summary>{v.estNote}</details>}
        </div>
      )}
    </Card>
  );
}
