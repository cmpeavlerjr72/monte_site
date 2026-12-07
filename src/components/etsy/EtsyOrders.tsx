// src/components/etsy/EtsyOrders.tsx: order cards (v3, 2026-12-07). Collapsed: hero render(s), title, ship-by countdown, profit/margin, progress.
// Expanded: cost bar, Parts (approved/needed, tap to adjust), the order's planned plates with pictures, the failed log, notes.
import { useState, type CSSProperties } from "react";
import { Card } from "../ui";
import {
  arr, usd, mins, dayLabel, safeHex, plateStatus, progressOf, orderHue, shortWho, costView, approvedOf, partKey, failedLog,
  type Order, type Plate, type Part, type EtsyState, type CostView, type Colour,
} from "./etsyData";
import { Dot, Missing, Icon, Chip, Ring, countdown } from "./EtsyBits";
import { Pic } from "./EtsyImg";

type Seg = { k: string; label: string; v: number | null; cls: string };
function Waterfall({ cv }: { cv: CostView }) {
  if (cv.total == null) return <Missing what="Cost breakdown" />;
  const segs: Seg[] = [
    { k: "tax", label: "Tax", v: cv.tax, cls: "tax" },
    { k: "fees", label: "Etsy", v: cv.fees, cls: "fees" },
    { k: "ship", label: cv.est ? "Ship est." : "Ship", v: cv.ship, cls: "ship" },
    { k: "fil", label: "Filament", v: cv.filGood, cls: "fil" },
    { k: "waste", label: "Reprints", v: cv.reprintCost, cls: "waste" },
    { k: "profit", label: cv.est ? "Profit est." : "Profit", v: cv.profit, cls: (cv.profit ?? 0) < 0 ? "loss" : "profit" },
  ];
  const shown = segs.filter((p) => p.v != null && p.v > 0);
  const total = cv.total || 1;
  return (
    <div className="etsy-wf">
      <div className="etsy-wf__bar" role="img" aria-label="Where the order total goes">
        {shown.map((p) => {
          const w = (p.v! / total) * 100;
          return <i key={p.k} className={`etsy-wf--${p.cls}`} style={{ width: `${w}%` }} title={`${p.label} ${usd(p.v)}`}>{w >= 11 ? usd(p.v, 0) : ""}</i>;
        })}
      </div>
      <div className="etsy-wf__legend">
        {shown.map((p) => <span key={p.k}><i className={`etsy-wf--${p.cls}`} />{p.label} <b>{usd(p.v, p.v! >= 100 ? 0 : 2)}</b></span>)}
      </div>
    </div>
  );
}

/** Swatch stripe used when a plate or part has no picture yet: its filament colours. */
function Swatch({ colours }: { colours: Colour[] }) {
  const hs = colours.map((c) => safeHex(c.hex)).filter(Boolean) as string[];
  if (!hs.length) return <Icon n="ring" size={20} />;
  const step = 100 / hs.length;
  return <i className="etsy-swatch" style={{ background: `linear-gradient(135deg, ${hs.map((h, i) => `${h} ${i * step}% ${(i + 1) * step}%`).join(", ")})` }} />;
}

/* ---------------------------------------------------------------- parts -- */
function PartTile({ o, p, st, onPart }: { o: Order; p: Part; st: EtsyState; onPart: (key: string, qty: number | null) => void }) {
  const have = approvedOf(o, p, st);
  const key = partKey(o, p);
  const set = (n: number) => { const v = Math.max(0, Math.min(p.qty_needed + 5, n)); onPart(key, v === p.qty_approved ? null : v); };
  const full = have >= p.qty_needed;
  const mine = st.part_marks?.[key] != null;
  return (
    <li className={`etsy-part${full ? " is-full" : ""}`}>
      <Pic k={p.image} alt={p.name} className="etsy-part__pic" fallback={<Icon n="ring" size={22} />} />
      <span className="etsy-part__name" title={p.name}>{p.name}</span>
      <div className={`etsy-qty${full ? " is-full" : ""}${mine ? " is-mine" : ""}`} role="group" aria-label={`${p.name}: ${have} of ${p.qty_needed} approved`}>
        <button type="button" onClick={() => set(have - 1)} disabled={have <= 0} aria-label="One fewer approved">-</button>
        <b>{have}<span>/{p.qty_needed}</span></b>
        <button type="button" onClick={() => set(have + 1)} aria-label="One more approved">+</button>
      </div>
    </li>
  );
}

/* --------------------------------------------------------------- plates -- */
function PlateCard({ p, hue, st, onMark }: { p: Plate; hue: string; st: EtsyState; onMark: (id: string, status: string | null) => void }) {
  const status = plateStatus(p, st);
  const marked = Boolean(st.plate_marks[p.plate_id]);
  const bad = arr(p.attempts).filter((a) => a.result && a.result !== "ok").length;
  const label: Record<string, string> = { done: "accepted", printing: "printing", planned: "to print", failed: "failed", redo: "redo" };
  return (
    <li className={`etsy-pc etsy-pc--${status}`} style={{ "--order": hue } as CSSProperties}>
      <Pic k={p.image || p.thumb} alt={p.name || p.plate_id} className="etsy-pc__pic" fallback={<Swatch colours={arr(p.colours)} />} />
      <div className="etsy-pc__body">
        <span className="etsy-pc__name" title={p.name || ""}>{p.name || p.file || p.plate_id}</span>
        <span className="etsy-pc__meta">
          <span className="etsy-plate__dots">{arr(p.colours).map((c, i) => <Dot key={i} c={c} size={10} />)}</span>
          <small>{mins(p.est_minutes)}</small>
          {bad > 0 && <small className="etsy-neg">{bad} failed</small>}
        </span>
        <span className="etsy-pc__foot">
          <span className={`etsy-pst2 etsy-pst2--${status}`} title={marked ? "set by you" : ""}>
            {status === "done" && <Icon n="check" size={12} />}{status === "printing" && <Icon n="play" size={10} />}{label[status] || status}
          </span>
          <span className="etsy-plate__act">
            {status !== "done" && <button className="etsy-ib etsy-ib--ok" onClick={() => onMark(p.plate_id, "done")} aria-label="Mark done" title="Mark done"><Icon n="check" size={18} /></button>}
            {status !== "redo" && status !== "planned" && <button className="etsy-ib etsy-ib--no" onClick={() => onMark(p.plate_id, "redo")} aria-label="Redo" title="Redo"><Icon n="redo" size={18} /></button>}
            {marked && <button className="etsy-ib" onClick={() => onMark(p.plate_id, null)} aria-label="Undo my mark" title="Undo my mark"><Icon n="undo" size={18} /></button>}
          </span>
        </span>
      </div>
    </li>
  );
}
const ORDER_OF: Record<string, number> = { printing: 0, planned: 1, redo: 2, failed: 2, done: 3 };

function FailedLog({ o }: { o: Order }) {
  const rows = failedLog(o);
  if (!rows.length) return null;
  const wasted = rows.reduce((a, r) => a + (r.a.grams_used || 0), 0);
  return (
    <section className="etsy-sub">
      <h4>Failed log <span className="etsy-count etsy-count--neg">{rows.length}</span>{wasted > 0 && <small> {Math.round(wasted)} g wasted</small>}</h4>
      <ul className="etsy-flog">
        {rows.map(({ plate, a }, i) => (
          <li key={i}>
            <Pic k={a.image} alt={`${plate.name || plate.plate_id} attempt`} className="etsy-flog__pic" fallback={<Icon n="x" size={14} />} />
            <div>
              <b>{plate.name || plate.plate_id}</b>
              <small>{a.started ? dayLabel(a.started) : "n/a"} · {a.result}{a.grams_used != null ? ` · ${Math.round(a.grams_used)} g` : ""}</small>
              {a.note && <small className="etsy-flog__note">{a.note}</small>}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

/* --------------------------------------------------------------- orders -- */
type Handlers = { onNote: (id: string, t: string) => void; onMark: (id: string, status: string | null) => void; onPart: (key: string, qty: number | null) => void };

function OrderCard({ o, st, now, hue, h }: { o: Order; st: EtsyState; now: number; hue: string; h: Handlers }) {
  const [open, setOpen] = useState(false);
  const cv = costView(o);
  const pr = progressOf(o, st);
  const cd = o.open ? countdown(o.ship_by, now) : null;
  const key = String(o.receipt_id);
  const [note, setNote] = useState(st.order_notes[key] || "");
  const profitTone = cv?.profit == null ? "" : cv.profit < 0 ? "etsy-neg" : "etsy-pos";
  const wasteBad = cv != null && ((cv.reprintCost ?? 0) > 0 || (cv.reprintGrams ?? 0) > 0);
  const allFlags = (cv?.flags ?? []).filter((f) => !(wasteBad && /reprint|waste/i.test(f)));
  const plates = [...o.plates].sort((a, b) => (ORDER_OF[plateStatus(a, st)] ?? 1) - (ORDER_OF[plateStatus(b, st)] ?? 1));
  const partsHave = o.parts.reduce((a, p) => a + Math.min(approvedOf(o, p, st), p.qty_needed), 0);
  const partsNeed = o.parts.reduce((a, p) => a + p.qty_needed, 0);
  return (
    <article className={`etsy-order${open ? " is-open" : ""}`} style={{ "--order": hue } as CSSProperties}>
      <div className="etsy-order__top" onClick={() => setOpen(!open)}>
        {o.hero.length > 0 && (
          <div className={`etsy-heroes etsy-heroes--${Math.min(o.hero.length, 2)}`}>
            {o.hero.slice(0, 2).map((k) => <Pic key={k} k={k} alt={`${o.title} render`} className="etsy-heroes__pic" fallback={<Icon n="ring" size={22} />} />)}
          </div>
        )}
        <div className="etsy-order__id">
          <h3>{o.title}</h3>
          <div className="etsy-fine">{o.buyer}{o.buyer ? " · " : ""}#{key.slice(-5)}</div>
          <div className="etsy-order__nums">
            <span><span className="etsy-lab">Profit {cv?.est && <em className="etsy-est" title={cv.notes.join("\n")}>est.</em>}</span><b className={profitTone}>{cv?.profit != null ? usd(cv.profit, 0) : "n/a"}</b></span>
            <span><span className="etsy-lab">Margin</span><b className={profitTone}>{cv?.margin != null ? `${cv.margin.toFixed(0)}%` : "n/a"}</b></span>
          </div>
        </div>
        <div className="etsy-order__side">
          {cd ? (
            <div className={`etsy-cd etsy-cd--${cd.tone}`} title={`Ship by ${dayLabel(o.ship_by)}`}>
              <b>{cd.label}</b><small>ship {dayLabel(o.ship_by).replace(/^\w+, /, "")}</small>
            </div>
          ) : !o.open ? <Chip tone="pos" icon="check">shipped</Chip> : null}
          {pr && o.open && (
            <div className="etsy-order__ring" title={`${mins(pr.done)} of ${mins(pr.total)} printed and accepted`}>
              <Ring pct={pr.pct} size={44} stroke={5}><b>{pr.platesTotal ? `${pr.platesDone}/${pr.platesTotal}` : `${Math.round(pr.pct * 100)}%`}</b></Ring>
            </div>
          )}
          <button className={`etsy-i${open ? " is-open" : ""}`} onClick={(e) => { e.stopPropagation(); setOpen(!open); }} aria-expanded={open} aria-label={open ? "Collapse order" : "Expand order"}>
            <span className={`etsy-pg__chev${open ? " is-open" : ""}`}><Icon n="chev" size={18} /></span>
          </button>
        </div>
      </div>
      {open && (
        <div className="etsy-order__more">
          {cv && <Waterfall cv={cv} />}
          <div className="etsy-chips">
            {wasteBad && <Chip tone="neg" icon="waste" title="Filament spent on failed or rejected prints">waste {cv!.reprintCost != null ? usd(cv!.reprintCost) : ""}{cv!.reprintGrams ? ` · ${Math.round(cv!.reprintGrams!)} g` : ""}</Chip>}
            {o.open && o.on_time != null && <Chip tone={o.on_time ? "pos" : "neg"} icon="flag" title={o.projected_finish ? `Projected finish ${dayLabel(o.projected_finish)}` : undefined}>
              {o.on_time ? "on time" : "late"}{o.slack_hours != null ? ` ${o.slack_hours >= 0 ? "+" : ""}${Math.round(o.slack_hours)}h` : ""}</Chip>}
            {allFlags.slice(0, 3).map((f) => <Chip key={f} tone="warn">{f}</Chip>)}
            {allFlags.length > 3 && <Chip tone="neutral" title={allFlags.slice(3).join(", ")}>+{allFlags.length - 3}</Chip>}
          </div>
          {o.hero.length > 2 && (
            <div className="etsy-gallery">{o.hero.slice(2).map((k) => <Pic key={k} k={k} alt={`${o.title} render`} className="etsy-gallery__pic" />)}</div>
          )}
          {o.parts.length > 0 && (
            <section className="etsy-sub">
              <h4>Parts <span className={`etsy-count${partsHave >= partsNeed ? " etsy-count--pos" : ""}`}>{partsHave}/{partsNeed}</span></h4>
              <ul className="etsy-parts">{o.parts.map((p) => <PartTile key={p.part_id} o={o} p={p} st={st} onPart={h.onPart} />)}</ul>
            </section>
          )}
          {plates.length > 0 && (
            <section className="etsy-sub">
              <h4>Plates <span className="etsy-count">{plates.filter((p) => plateStatus(p, st) === "done").length}/{plates.length}</span></h4>
              <ul className="etsy-pcs">{plates.map((p) => <PlateCard key={p.plate_id} p={p} hue={hue} st={st} onMark={h.onMark} />)}</ul>
            </section>
          )}
          <FailedLog o={o} />
          {cv && cv.notes.length > 0 && <ul className="etsy-notes">{cv.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
          {o.note && <div className="etsy-fine">Buyer note: {o.note}</div>}
          <label className="etsy-note">
            <span className="etsy-lab">Your note</span>
            <textarea value={note} rows={2} maxLength={2000} onChange={(e) => setNote(e.target.value)} onBlur={() => note !== (st.order_notes[key] || "") && h.onNote(key, note)} placeholder="Note on this order" />
          </label>
        </div>
      )}
    </article>
  );
}

export function OrdersSection({ orders, st, now, hues, onNote, onMark, onPart, error }: { orders: Order[]; st: EtsyState; now: number; hues: Map<string, number>; error?: string | null } & Handlers) {
  const open = orders.filter((o) => o.open), done = orders.filter((o) => !o.open);
  const [showDone, setShowDone] = useState(false);
  const hueOf = (o: Order) => orderHue(hues.get(String(o.receipt_id)) ?? 0);
  const h: Handlers = { onNote, onMark, onPart };
  return (
    <Card title="Orders" kicker={`${open.length} open`}>
      {!orders.length ? <Missing what="Orders" why={error} /> : (
        <div className="etsy-orders">
          {open.length === 0 && <div className="etsy-missing">No open orders.</div>}
          {open.map((o) => <OrderCard key={String(o.receipt_id)} o={o} st={st} now={now} hue={hueOf(o)} h={h} />)}
          {done.length > 0 && <button className="etsy-toggle" onClick={() => setShowDone(!showDone)}>{showDone ? "Hide" : "Show"} {done.length} shipped</button>}
          {showDone && done.map((o) => <OrderCard key={String(o.receipt_id)} o={o} st={st} now={now} hue="var(--border)" h={h} />)}
        </div>
      )}
    </Card>
  );
}
export { shortWho };
