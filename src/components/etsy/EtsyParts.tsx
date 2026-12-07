// src/components/etsy/EtsyParts.tsx: the sections of the owner-only /etsy page. Dumb views over etsyData; the page owns fetching and state.
// v2 (2026-12-07): visuals first, words behind a tap. Colours are theme tokens in etsy.css; only feed-driven colours (spool hex, order hue) are inline.
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Card } from "../ui";
import {
  arr, num, section, usd, mins, dayLabel, timeLabel, ageLabel, safeHex, spoolsOf, plateStatus, progressOf, orderHue, orderIndex, shortWho, costView, warnsOf,
  type Feed, type Order, type Plate, type Block, type EtsyState, type Spool, type Colour, type CostView,
} from "./etsyData";

/* ------------------------------------------------------------------ bits -- */
const Dot = ({ c, size = 12 }: { c: Colour | { hex?: string | null; name?: string | null }; size?: number }) => (
  <span className="etsy-dot" title={c.name || ""} style={{ width: size, height: size, background: safeHex(c.hex) || "transparent" }} />
);
const Missing = ({ what, why }: { what: string; why?: string | null }) => (
  <div className="etsy-missing">{why ? `${what}: ${why}` : `${what} is not in the feed yet.`}</div>
);
type IconName = "check" | "redo" | "undo" | "info" | "swap" | "flag" | "play" | "ring" | "x" | "waste" | "chev";
const PATHS: Record<IconName, ReactNode> = {
  check: <path d="M4 12.5l5 5L20 6.5" />,
  redo: <><path d="M20 12a8 8 0 1 1-2.6-5.9" /><path d="M20 4v5h-5" /></>,
  undo: <><path d="M4 12a8 8 0 1 0 2.6-5.9" /><path d="M4 4v5h5" /></>,
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v6" /><path d="M12 7.5v.2" /></>,
  swap: <><path d="M4 8h13l-3-3" /><path d="M20 16H7l3 3" /></>,
  flag: <><path d="M6 21V4" /><path d="M6 5h11l-2 4 2 4H6" /></>,
  play: <path d="M8 5l11 7-11 7z" />,
  ring: <circle cx="12" cy="12" r="7" />,
  x: <path d="M6 6l12 12M18 6L6 18" />,
  waste: <><path d="M5 7h14l-1.2 13H6.2z" /><path d="M9 7V4h6v3" /></>,
  chev: <path d="M7 10l5 5 5-5" />,
};
const Icon = ({ n, size = 16 }: { n: IconName; size?: number }) => (
  <svg className="etsy-ico" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">{PATHS[n]}</svg>
);
const Chip = ({ tone = "neutral", icon, children, title }: { tone?: "neutral" | "warn" | "neg" | "pos" | "info"; icon?: IconName; children: ReactNode; title?: string }) => (
  <span className={`etsy-chip etsy-chip--${tone}`} title={title}>{icon && <Icon n={icon} size={12} />}{children}</span>
);
function Ring({ pct, size = 60, stroke = 7, tone = "pos", children }: { pct: number; size?: number; stroke?: number; tone?: string; children?: ReactNode }) {
  const r = (size - stroke) / 2, c = 2 * Math.PI * r, p = Math.max(0, Math.min(1, pct));
  return (
    <div className="etsy-ring" style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
        <circle cx={size / 2} cy={size / 2} r={r} className="etsy-ring__track" strokeWidth={stroke} />
        <circle cx={size / 2} cy={size / 2} r={r} className={`etsy-ring__arc etsy-ring__arc--${tone}`} strokeWidth={stroke} strokeDasharray={`${p * c} ${c}`} strokeLinecap="round" transform={`rotate(-90 ${size / 2} ${size / 2})`} />
      </svg>
      <div className="etsy-ring__in">{children}</div>
    </div>
  );
}
/** Ship-by countdown: hours to the end of the ship-by day, from the page clock (not the feed's day count, which goes stale). */
function countdown(shipBy: string | null, now: number): { label: string; tone: "pos" | "warn" | "neg"; hours: number } | null {
  if (!shipBy) return null;
  const end = new Date(shipBy.slice(0, 10) + "T23:59:00").getTime();
  if (isNaN(end)) return null;
  const h = (end - now) / 3600000;
  if (h < 0) return { label: `${Math.max(1, Math.ceil(-h / 24))}d late`, tone: "neg", hours: h };
  if (h < 24) return { label: `${Math.max(1, Math.round(h))}h`, tone: "neg", hours: h };
  return { label: `${Math.floor(h / 24)}d`, tone: h < 72 ? "warn" : "pos", hours: h };
}

/* ------------------------------------------------------------ top strip -- */
export function TopStrip({ feed, orders, now }: { feed: Feed; orders: Order[]; now: number }) {
  const pr = section(feed, "printer");
  const open = orders.filter((o) => o.open && o.ship_by).sort((a, b) => String(a.ship_by).localeCompare(String(b.ship_by)));
  const next = open[0];
  const cd = next ? countdown(next.ship_by, now) : null;
  const gen = feed?.generated_at ? new Date(feed.generated_at).getTime() : NaN;
  const ageMin = Number.isFinite(gen) ? (now - gen) / 60000 : null;
  const stale = ageMin == null || ageMin > 60;
  const running = pr?.ok !== false && pr && /RUNNING|PAUSE/i.test(String(pr.state || ""));
  return (
    <div className="etsy-strip">
      <div className="etsy-strip__cell etsy-strip__cell--printer">
        <span className="etsy-lab">Printer</span>
        {!pr || pr.ok === false ? <b>offline</b> : running ? (
          <div className="etsy-strip__row">
            <Ring pct={(pr.percent || 0) / 100} size={54} stroke={6} tone="gold"><b>{pr.percent ?? "?"}%</b></Ring>
            <div className="etsy-strip__txt">
              <b>{String(pr.job_name || "").replace(/^etsy_/, "")}</b>
              <small>{pr.remaining_min != null ? `${mins(pr.remaining_min)} left` : ""}{pr.layer ? ` · layer ${pr.layer}/${pr.total_layers}` : ""}</small>
            </div>
          </div>
        ) : <b>{String(pr.state || "idle").toLowerCase()}</b>}
      </div>
      <div className={`etsy-strip__cell${cd && cd.tone !== "pos" ? ` etsy-strip__cell--${cd.tone}` : ""}`}>
        <span className="etsy-lab">Next ship-by</span>
        {next && cd ? (<><b className="etsy-big">{cd.label}</b><small>{dayLabel(next.ship_by)} · {shortWho(next)}</small></>) : <b>none open</b>}
      </div>
      <div className={`etsy-strip__cell${stale ? " etsy-strip__cell--neg" : ""}`}>
        <span className="etsy-lab">Feed</span>
        <b className="etsy-big">{ageMin == null ? "?" : ageLabel(ageMin).replace(" ago", "")}</b>
        <small>{stale ? "PC may be off" : "fresh"}</small>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------- filament -- */
function SpoolTile({ s }: { s: Spool }) {
  const id = `sp${s.id.replace(/\W/g, "")}`;
  const pct = s.pct != null ? Math.max(0, Math.min(100, s.pct)) : null;
  const fillY = pct == null ? 60 : 60 - (pct / 100) * 60;
  const hex = safeHex(s.hex);
  const have = s.gramsLeft, need = s.needed;
  const short = s.shortBy != null ? s.shortBy : need != null && have != null ? Math.max(0, need - have) : 0;
  const unknown = need != null && have == null;
  const scale = Math.max(have ?? 0, need ?? 0, 1);
  const covered = need != null ? Math.min(need, have ?? 0) : 0;
  const bad = short > 0 || unknown;
  return (
    <div className={`etsy-spool${s.low ? " etsy-spool--low" : ""}${s.amsSlot != null ? " etsy-spool--ams" : ""}${bad ? " etsy-spool--short" : ""}`}>
      <div className="etsy-spool__top">
        <svg viewBox="0 0 60 60" width="48" height="48" aria-hidden="true">
          <defs><clipPath id={id}><circle cx="30" cy="30" r="27" /></clipPath></defs>
          <circle cx="30" cy="30" r="27" className="etsy-spool__bg" />
          {hex && <rect x="0" y={fillY} width="60" height={60 - fillY} clipPath={`url(#${id})`} style={{ fill: hex }} />}
          <circle cx="30" cy="30" r="27" className="etsy-spool__ring" />
          <circle cx="30" cy="30" r="8" className="etsy-spool__hole" />
        </svg>
        <div className="etsy-spool__txt">
          <b title={`${s.name} ${s.material}`}>{s.name}</b>
          <span className="etsy-spool__g">{have != null ? `${Math.round(have)} g` : "? g"}</span>
          <small>{pct != null ? `${Math.round(pct)}% · ` : ""}{s.material.replace(/^PLA /, "")}</small>
        </div>
        {need != null && need > 0 && (
        <div className="etsy-need" title={`Open orders need ${need} g; ${have != null ? `${Math.round(have)} g on hand` : "amount unknown"}`}>
          <div className="etsy-need__bar">
            <i className="etsy-need--ok" style={{ width: `${(covered / scale) * 100}%` }} />
            {have != null && have > need && <i className="etsy-need--spare" style={{ width: `${((have - need) / scale) * 100}%` }} />}
            {short > 0 && <i className="etsy-need--short" style={{ width: `${(short / scale) * 100}%` }} />}
            {unknown && <i className="etsy-need--short" style={{ width: "100%" }} />}
          </div>
          <small className={bad ? "etsy-neg" : ""}>{unknown ? `need ${Math.round(need)} g · have ?` : short > 0 ? `short ${Math.ceil(short)} g` : `need ${Math.round(need)} g`}</small>
        </div>
        )}
      </div>
      {s.amsSlot != null && <span className="etsy-spool__slot" title="Loaded in the AMS">{s.amsSlot + 1}</span>}
      {s.low && <span className="etsy-spool__low"><Chip tone="neg">low</Chip></span>}
    </div>
  );
}
export function FilamentSection({ feed }: { feed: Feed }) {
  const sp = useMemo(() => spoolsOf(feed), [feed]);
  const fil = section(feed, "filament");
  const sorted = [...sp].sort((a, b) => (a.amsSlot ?? 9) - (b.amsSlot ?? 9) || ((b.needed ? 1 : 0) - (a.needed ? 1 : 0)) || (a.pct ?? 101) - (b.pct ?? 101));
  const shorts = sp.filter((s) => (s.shortBy ?? 0) > 0 || (s.needed != null && s.gramsLeft == null)).length;
  return (
    <Card title="Filament" kicker={shorts ? `${shorts} short` : fil?.as_of ? `as of ${dayLabel(fil.as_of)}` : undefined}>
      {!sp.length ? <Missing what="Filament inventory" why={fil?.error} /> : <div className="etsy-spools">{sorted.map((s) => <SpoolTile key={s.id} s={s} />)}</div>}
    </Card>
  );
}

/* --------------------------------------------------------------- orders -- */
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

function OrderCard({ o, st, now, hue, onNote }: { o: Order; st: EtsyState; now: number; hue: string; onNote: (id: string, t: string) => void }) {
  const [open, setOpen] = useState(false);
  const cv = costView(o);
  const pr = progressOf(o, st);
  const cd = o.open ? countdown(o.ship_by, now) : null;
  const key = String(o.receipt_id);
  const [note, setNote] = useState(st.order_notes[key] || "");
  const wasteChip = cv != null && ((cv.reprintCost ?? 0) > 0 || (cv.reprintGrams ?? 0) > 0);
  const profitTone = cv?.profit == null ? "" : cv.profit < 0 ? "etsy-neg" : "etsy-pos";
  const allFlags = (cv?.flags ?? []).filter((f) => !(wasteChip && /reprint|waste/i.test(f)));
  const flagsShown = allFlags.slice(0, 3), flagsRest = allFlags.slice(3);
  const wasteBad = cv != null && ((cv.reprintCost ?? 0) > 0 || (cv.reprintGrams ?? 0) > 0);
  return (
    <article className="etsy-order" style={{ "--order": hue } as CSSProperties}>
      <header>
        <div className="etsy-order__id">
          <h3>{o.title}</h3>
          <div className="etsy-fine">{o.buyer}{o.buyer ? " · " : ""}#{key.slice(-5)}</div>
        </div>
        {cd ? (
          <div className={`etsy-cd etsy-cd--${cd.tone}`} title={`Ship by ${dayLabel(o.ship_by)}`}>
            <b>{cd.label}</b><small>ship {dayLabel(o.ship_by).replace(/^\w+, /, "")}</small>
          </div>
        ) : !o.open ? <Chip tone="pos" icon="check">shipped</Chip> : null}
      </header>
      <div className="etsy-hero">
        <div className="etsy-profit">
          <span className="etsy-lab">Profit {cv?.est && <em className="etsy-est" title={cv.notes.join("\n")}>est.</em>}</span>
          <b className={profitTone}>{cv?.profit != null ? usd(cv.profit, 0) : "n/a"}</b>
        </div>
        <div className="etsy-profit">
          <span className="etsy-lab">Margin</span>
          <b className={profitTone}>{cv?.margin != null ? `${cv.margin.toFixed(0)}%` : "n/a"}</b>
        </div>
        {pr && o.open && (
          <div className="etsy-hero__ring" title={`${mins(pr.done)} of ${mins(pr.total)} printed and accepted`}>
            <Ring pct={pr.pct} size={62} stroke={7}>
              <b>{pr.platesTotal ? `${pr.platesDone}/${pr.platesTotal}` : `${Math.round(pr.pct * 100)}%`}</b>
            </Ring>
            <small>{mins(pr.done)} / {mins(pr.total)}</small>
          </div>
        )}
      </div>
      {cv && <Waterfall cv={cv} />}
      <div className="etsy-chips">
        {wasteBad && <Chip tone="neg" icon="waste" title="Filament spent on failed or rejected prints">waste {cv!.reprintCost != null ? usd(cv!.reprintCost) : ""}{cv!.reprintGrams ? ` · ${Math.round(cv!.reprintGrams!)} g` : ""}</Chip>}
        {o.open && o.on_time != null && <Chip tone={o.on_time ? "pos" : "neg"} icon="flag" title={o.projected_finish ? `Projected finish ${dayLabel(o.projected_finish)}` : undefined}>
          {o.on_time ? "on time" : "late"}{o.slack_hours != null ? ` ${o.slack_hours >= 0 ? "+" : ""}${Math.round(o.slack_hours)}h` : ""}</Chip>}
        {flagsShown.map((f) => <Chip key={f} tone="warn">{f}</Chip>)}
        {flagsRest.length > 0 && <Chip tone="neutral" title={flagsRest.join(", ")}>+{flagsRest.length}</Chip>}
        <button className={`etsy-i${open ? " is-open" : ""}`} onClick={() => setOpen(!open)} aria-expanded={open} aria-label="Details and note"><Icon n="info" size={18} /></button>
      </div>
      {open && (
        <div className="etsy-order__more">
          {cv && cv.notes.length > 0 && <ul className="etsy-notes">{cv.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
          {o.note && <div className="etsy-fine">Buyer note: {o.note}</div>}
          <label className="etsy-note">
            <span className="etsy-lab">Your note</span>
            <textarea value={note} rows={2} maxLength={2000} onChange={(e) => setNote(e.target.value)} onBlur={() => note !== (st.order_notes[key] || "") && onNote(key, note)} placeholder="Note on this order" />
          </label>
        </div>
      )}
    </article>
  );
}
export function OrdersSection({ orders, st, now, hues, onNote, error }: { orders: Order[]; st: EtsyState; now: number; hues: Map<string, number>; onNote: (id: string, t: string) => void; error?: string | null }) {
  const open = orders.filter((o) => o.open), done = orders.filter((o) => !o.open);
  const [showDone, setShowDone] = useState(false);
  const hueOf = (o: Order) => orderHue(hues.get(String(o.receipt_id)) ?? 0);
  return (
    <Card title="Orders" kicker={`${open.length} open`}>
      {!orders.length ? <Missing what="Orders" why={error} /> : (
        <div className="etsy-orders">
          {open.length === 0 && <div className="etsy-missing">No open orders.</div>}
          {open.map((o) => <OrderCard key={String(o.receipt_id)} o={o} st={st} now={now} hue={hueOf(o)} onNote={onNote} />)}
          {done.length > 0 && <button className="etsy-toggle" onClick={() => setShowDone(!showDone)}>{showDone ? "Hide" : "Show"} {done.length} shipped</button>}
          {showDone && done.map((o) => <OrderCard key={String(o.receipt_id)} o={o} st={st} now={now} hue="var(--border)" onNote={onNote} />)}
        </div>
      )}
    </Card>
  );
}

/* --------------------------------------------------------------- plates -- */
function PlateRow({ p, o, hue, st, onMark }: { p: Plate; o: Order; hue: string; st: EtsyState; onMark: (id: string, status: string | null) => void }) {
  const status = plateStatus(p, st);
  const marked = Boolean(st.plate_marks[p.plate_id]);
  const bad = arr(p.attempts).filter((a) => a.result && a.result !== "ok");
  return (
    <li className={`etsy-plate etsy-plate--${status}`} style={{ "--order": hue } as CSSProperties}>
      <span className={`etsy-pst etsy-pst--${status}`} title={status + (marked ? " (set by you)" : "")}>
        {status === "done" ? <Icon n="check" size={15} /> : status === "printing" ? <Icon n="play" size={13} /> : status === "failed" || status === "redo" ? <Icon n="x" size={14} /> : null}
      </span>
      <div className="etsy-plate__main">
        <span className="etsy-plate__name" title={p.parts?.join(", ") || p.name || ""}>{p.name || p.file || p.plate_id}</span>
        <span className="etsy-plate__sub">
          <small>{p.plate_id.replace(/^[a-z]+-/i, "")} · {shortWho(o)}</small>
          <span className="etsy-plate__dots">{arr(p.colours).map((c, i) => <Dot key={i} c={c} size={10} />)}</span>
          {bad.length > 0 && <span className="etsy-ticks" title={bad.map((a) => `${a.result}${a.note ? ": " + a.note : ""}`).join("\n")}>{bad.map((_, i) => <u key={i} />)}</span>}
        </span>
      </div>
      <span className="etsy-plate__dur">{mins(p.est_minutes)}</span>
      <div className="etsy-plate__act">
        {status !== "done" && <button className="etsy-ib etsy-ib--ok" onClick={() => onMark(p.plate_id, "done")} aria-label="Mark done" title="Mark done"><Icon n="check" size={18} /></button>}
        {status !== "redo" && status !== "planned" && <button className="etsy-ib etsy-ib--no" onClick={() => onMark(p.plate_id, "redo")} aria-label="Redo" title="Redo"><Icon n="redo" size={18} /></button>}
        {marked && <button className="etsy-ib" onClick={() => onMark(p.plate_id, null)} aria-label="Undo my mark" title="Undo my mark"><Icon n="undo" size={18} /></button>}
      </div>
    </li>
  );
}
export function PlatesSection({ orders, st, hues, onMark }: { orders: Order[]; st: EtsyState; hues: Map<string, number>; onMark: (id: string, status: string | null) => void }) {
  const open = orders.filter((o) => o.open);
  const rows = open.flatMap((o) => o.plates.map((p) => ({ p, o, s: plateStatus(p, st) })));
  const groups: { k: string; title: string; test: (s: string) => boolean; collapsed: boolean }[] = [
    { k: "printing", title: "Printing", test: (s) => s === "printing", collapsed: false },
    { k: "todo", title: "To print", test: (s) => s === "planned", collapsed: false },
    { k: "failed", title: "Failed / redo", test: (s) => s === "failed" || s === "redo", collapsed: false },
    { k: "done", title: "Done", test: (s) => s === "done", collapsed: true },
  ];
  const [openG, setOpenG] = useState<Record<string, boolean>>({});
  const [moreTodo, setMoreTodo] = useState(false);
  if (!rows.length) return null;
  const done = rows.filter((r) => r.s === "done").length;
  return (
    <Card title="Plates" kicker={`${done}/${rows.length} done`}>
      <div className="etsy-legend">
        {open.map((o) => <span key={String(o.receipt_id)}><i style={{ background: orderHue(hues.get(String(o.receipt_id)) ?? 0) }} />{shortWho(o)}</span>)}
      </div>
      <div className="etsy-pgroups">
        {groups.map((g) => {
          const list = rows.filter((r) => g.test(r.s));
          if (!list.length) return null;
          const expanded = openG[g.k] ?? !g.collapsed;
          const cut = g.k === "todo" && !moreTodo && list.length > 5;
          const vis = cut ? list.slice(0, 5) : list;
          return (
            <section key={g.k} className={`etsy-pg etsy-pg--${g.k}`}>
              <button className="etsy-pg__head" onClick={() => setOpenG({ ...openG, [g.k]: !expanded })} aria-expanded={expanded}>
                <span className={`etsy-pg__chev${expanded ? " is-open" : ""}`}><Icon n="chev" size={16} /></span>
                <b>{g.title}</b><span className="etsy-count">{list.length}</span>
              </button>
              {expanded && <ul className="etsy-plates">{vis.map(({ p, o }) => <PlateRow key={p.plate_id} p={p} o={o} hue={orderHue(hues.get(String(o.receipt_id)) ?? 0)} st={st} onMark={onMark} />)}</ul>}
              {expanded && g.k === "todo" && list.length > 5 && <button className="etsy-toggle" onClick={() => setMoreTodo(!moreTodo)}>{cut ? `Show ${list.length - 5} more` : "Show fewer"}</button>}
            </section>
          );
        })}
      </div>
    </Card>
  );
}

/* ------------------------------------------------------------- schedule -- */
const DAY = 86400000, HOUR = 3600000;
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(el.clientWidth);
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}
export function ScheduleSection({ feed, orders, hues, now }: { feed: Feed; orders: Order[]; hues: Map<string, number>; now: number }) {
  const sc = section(feed, "schedule");
  const blocks: Block[] = arr(sc?.blocks).filter((b) => b?.start && b?.end && !isNaN(+new Date(b.start)));
  const warns = warnsOf(sc?.warnings);
  const hexByName = useMemo(() => new Map(spoolsOf(feed).filter((x) => x.hex).map((x) => [x.name.toLowerCase(), x.hex as string])), [feed]);
  const colourOf = (c: unknown): Colour => {
    const o: Colour = typeof c === "string" ? { name: c } : ((c as Colour) || {});
    return o.hex ? o : { ...o, hex: hexByName.get(String(o.name || "").toLowerCase()) ?? null };
  };
  const [wrapRef, wrapW] = useWidth<HTMLDivElement>();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [showList, setShowList] = useState(false);

  const keyOf = (b: Block) => String(b.order_id ?? b.order_label ?? "");
  const laneKeys = useMemo(() => {
    const ks: string[] = [];
    blocks.forEach((b) => { const k = keyOf(b); if (!ks.includes(k)) ks.push(k); });
    return ks;
  }, [blocks]);
  const hueOfKey = (k: string) => orderHue(hues.get(k) ?? Math.max(0, laneKeys.indexOf(k)));
  const labelOf = (k: string) => {
    const o = orders.find((x) => String(x.receipt_id) === k);
    if (o) return shortWho(o);
    const b = blocks.find((x) => keyOf(x) === k);
    return String(b?.order_label ?? k).split(":")[0].slice(0, 16);
  };
  const shipOf = (k: string): string | null => arr(sc?.orders).find((o) => String(o?.order_id) === k)?.ship_by ?? orders.find((o) => String(o.receipt_id) === k)?.ship_by ?? null;

  const range = useMemo(() => {
    if (!blocks.length) return null;
    const t0 = new Date(Math.min(...blocks.map((b) => +new Date(b.start)))).setHours(0, 0, 0, 0);
    const maxEnd = Math.max(...blocks.map((b) => +new Date(b.end)));
    const t1 = new Date(maxEnd).setHours(0, 0, 0, 0) + DAY;
    return { t0, t1, hours: (t1 - t0) / HOUR };
  }, [blocks]);
  const att = String(sc?.assumptions?.attended_hours || "07:00-23:00").match(/(\d+):\d+\s*-\s*(\d+):\d+/);
  const attFrom = att ? Number(att[1]) : 7, attTo = att ? Number(att[2]) : 23;

  const pxh = range ? Math.max(22, Math.min(40, wrapW > 0 ? wrapW / range.hours : 22)) : 22;
  const nowX = range ? ((now - range.t0) / HOUR) * pxh : -1;
  useEffect(() => {
    if (scrollRef.current && range && nowX > 0 && nowX < range.hours * pxh) scrollRef.current.scrollLeft = Math.max(0, nowX - 56);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [range?.t0, wrapW > 0]);

  const days = range ? Array.from({ length: Math.round(range.hours / 24) }, (_, i) => new Date(range.t0 + i * DAY)) : [];
  const px = (t: number) => ((t - range!.t0) / HOUR) * pxh;
  const lateCount = warns.filter((w) => w.level === "late").length;

  return (
    <Card title="Print schedule" kicker={blocks.length ? `${blocks.length} plates` : undefined}>
      {warns.length > 0 && <div className="etsy-chips etsy-chips--warns">{warns.map((w, i) => <Chip key={i} tone={w.level === "late" ? "neg" : w.level === "warn" ? "warn" : "info"} title={w.detail}>{w.short}</Chip>)}</div>}
      {!blocks.length || !range ? <Missing what="Schedule" why={sc?.error} /> : (
        <>
          <div className="etsy-legend">
            {laneKeys.map((k) => {
              const sb = shipOf(k), cd = countdown(sb, now);
              return <span key={k}><i style={{ background: hueOfKey(k) }} />{labelOf(k)}{cd && <Chip tone={cd.tone === "pos" ? "neutral" : cd.tone} icon="flag">{cd.label}</Chip>}</span>;
            })}
          </div>
          <div className="etsy-gantt" ref={wrapRef}>
            <div className="etsy-gantt__scroll" ref={scrollRef}>
              <div className="etsy-gantt__inner" style={{ width: range.hours * pxh }}>
                <div className="etsy-gantt__days">
                  {days.map((d, i) => <div key={i} className="etsy-gantt__day" style={{ left: i * 24 * pxh, width: 24 * pxh }}><span>{d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })}</span></div>)}
                </div>
                <div className="etsy-gantt__body">
                  {days.map((d, i) => (
                    <div key={i} className="etsy-gantt__bg" style={{ left: i * 24 * pxh, width: 24 * pxh }}>
                      <u className="etsy-night" style={{ left: 0, width: attFrom * pxh }} />
                      <u className="etsy-night" style={{ left: attTo * pxh, width: (24 - attTo) * pxh }} />
                      {[6, 12, 18].map((h) => <u key={h} className="etsy-tick" style={{ left: h * pxh }}><em>{h === 12 ? "12" : h}</em></u>)}
                    </div>
                  ))}
                  {laneKeys.map((k) => {
                    const mine = blocks.filter((b) => keyOf(b) === k);
                    const sb = shipOf(k);
                    const sbT = sb ? new Date(sb.slice(0, 10) + "T23:59:00").getTime() : NaN;
                    const hue = hueOfKey(k);
                    return (
                      <div key={k} className="etsy-lane">
                        {mine.map((b, i) => {
                          const s = +new Date(b.start), e = +new Date(b.end);
                          const w = Math.max(6, ((e - s) / HOUR) * pxh);
                          const swaps = arr(b.swap_needed);
                          const name = String(b.name || b.plate_id || "");
                          return (
                            <div key={i}>
                              {swaps.length > 0 && (
                                <span className="etsy-swap" style={{ left: px(s) }} title={`Load before: ${swaps.map((x) => (typeof x === "string" ? x : x.name)).join(", ")}`}>
                                  <Icon n="swap" size={11} />
                                  {swaps.slice(0, 4).map((x, j) => <Dot key={j} c={colourOf(x)} size={8} />)}
                                </span>
                              )}
                              <div className={`etsy-bar2${b.running ? " is-running" : ""}${(b as any).estimate ? " is-est" : ""}`} style={{ left: px(s), width: w, background: hue }}
                                title={`${name} · ${timeLabel(b.start)} to ${timeLabel(b.end)}${b.starts_attended ? " · start attended" : ""}`}>
                                {w >= 46 && <span className="etsy-bar2__n">{name}</span>}
                                {w >= 62 && <span className="etsy-bar2__d">{arr(b.colours).slice(0, 5).map((c, j) => <Dot key={j} c={colourOf(c)} size={8} />)}</span>}
                              </div>
                            </div>
                          );
                        })}
                        {Number.isFinite(sbT) && sbT >= range.t0 && sbT <= range.t1 && (
                          <span className="etsy-shipby" style={{ left: px(sbT), color: hue }} title={`Ship by ${dayLabel(sb)}`}><Icon n="flag" size={14} /></span>
                        )}
                      </div>
                    );
                  })}
                  {nowX > 0 && nowX < range.hours * pxh && <span className="etsy-now" style={{ left: nowX }} />}
                </div>
              </div>
            </div>
          </div>
          <div className="etsy-gantt__key">
            <span><u className="etsy-night etsy-night--key" /> night, nobody home</span>
            <span><Icon n="swap" size={11} /> spool swap</span>
            <span><Icon n="flag" size={11} /> ship-by</span>
            {lateCount === 0 && <span className="etsy-pos">all orders on time</span>}
          </div>
          <button className="etsy-toggle" onClick={() => setShowList(!showList)} aria-expanded={showList}>{showList ? "Hide" : "Show"} day-by-day list</button>
          {showList && <Agenda blocks={blocks} days={days} keyOf={keyOf} hueOfKey={hueOfKey} labelOf={labelOf} colourOf={colourOf} warns={warns} />}
        </>
      )}
    </Card>
  );
}
function Agenda({ blocks, days, keyOf, hueOfKey, labelOf, colourOf, warns }: {
  blocks: Block[]; days: Date[]; keyOf: (b: Block) => string; hueOfKey: (k: string) => string; labelOf: (k: string) => string; colourOf: (c: unknown) => Colour; warns: { detail: string }[];
}) {
  return (
    <div className="etsy-sched">
      {warns.length > 0 && <ul className="etsy-notes">{warns.map((w, i) => <li key={i}>{w.detail}</li>)}</ul>}
      {days.map((d) => {
        const d0 = +d, d1 = d0 + DAY;
        const inDay = blocks.filter((b) => +new Date(b.start) < d1 && +new Date(b.end) > d0);
        if (!inDay.length) return null;
        return (
          <div key={d0} className="etsy-day">
            <div className="etsy-day__head"><b>{dayLabel(ymd(d))}</b></div>
            <ul className="etsy-agenda">
              {inDay.map((b, i) => (
                <li key={i}>
                  <span className="etsy-sw" style={{ background: hueOfKey(keyOf(b)) }} />
                  <span className="etsy-agenda__t">{timeLabel(b.start)} to {timeLabel(b.end)}</span>
                  <span className="etsy-agenda__n">{b.name || b.plate_id} <small>{labelOf(keyOf(b))}</small></span>
                  <span className="etsy-plate__dots">{arr(b.colours).map((c, j) => <Dot key={j} c={colourOf(c)} size={10} />)}</span>
                  {b.starts_attended && <Chip tone="neutral">attended</Chip>}
                  {arr(b.swap_needed).length > 0 && <Chip tone="warn" icon="swap">{arr(b.swap_needed).map((sw) => (typeof sw === "string" ? sw : sw.name)).join(", ")}</Chip>}
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </div>
  );
}

/* ------------------------------------------------------------------ ads -- */
export function AdsSection({ feed, orders }: { feed: Feed; orders: Order[] }) {
  const ads = section(feed, "ads");
  const daily: { date: string; spend: number }[] = arr(ads?.daily).filter((d) => num(d?.spend) != null).slice(-30);
  const max = Math.max(0.01, ...daily.map((d) => d.spend));
  const by = arr(ads?.by_listing);
  const ctx = ads?.context || {};
  const spend = num(ads?.total_spend);
  // Sales since the first ad charge: the feed's own figure, else the sum of the orders it carries (no attribution either way).
  const since = String(ads?.first_charge_date || "");
  const derived = orders.filter((o) => o.costs?.revenue != null && (!since || (o.created && o.created >= since)));
  const revenue = num(ctx.revenue_since_first_charge) ?? (derived.length ? derived.reduce((a, o) => a + (o.costs!.revenue || 0), 0) : null);
  const nOrders = num(ctx.orders_since_first_charge) ?? (derived.length || null);
  const perOrder = num(ctx.spend_per_order) ?? (spend != null && nOrders ? spend / nOrders : null);
  const pctOf = num(ctx.spend_over_revenue_pct) ?? (spend != null && revenue ? (spend / revenue) * 100 : null);
  const scale = Math.max(revenue ?? 0, spend ?? 0, 1);
  return (
    <Card title="Etsy Ads" kicker={spend != null ? `${usd(spend, 0)} spent` : undefined}>
      {!ads || !daily.length ? <Missing what="Ads spend" why={ads?.error} /> : (
        <>
          {spend != null && revenue != null && (
            <div className="etsy-sv">
              <div className="etsy-sv__row"><span>Sales</span><div className="etsy-sv__bar"><i className="etsy-sv--sales" style={{ width: `${(revenue / scale) * 100}%` }}>{usd(revenue, 0)}</i></div></div>
              <div className="etsy-sv__row"><span>Ads</span><div className="etsy-sv__bar"><i className="etsy-sv--spend" style={{ width: `${Math.max(9, (spend / scale) * 100)}%` }}>{usd(spend, 0)}</i></div></div>
            </div>
          )}
          <div className="etsy-chips">
            {perOrder != null && <Chip>{usd(perOrder, 0)} ad spend per order</Chip>}
            {pctOf != null && <Chip>{pctOf.toFixed(0)}% of sales</Chip>}
            {num(ads.last_7_spend) != null && <Chip>7 days {usd(ads.last_7_spend, 0)}</Chip>}
            {num(ads.roas) != null && <Chip tone="info">ROAS {ads.roas.toFixed(1)}</Chip>}
          </div>
          <svg className="etsy-bars" viewBox={`0 0 ${daily.length * 14} 70`} preserveAspectRatio="none" role="img" aria-label="Daily ad spend">
            {daily.map((d, i) => <rect key={d.date} x={i * 14 + 2} width="10" y={60 - (d.spend / max) * 56} height={(d.spend / max) * 56} rx="1"><title>{`${d.date}: ${usd(d.spend)}`}</title></rect>)}
            <line x1="0" x2={daily.length * 14} y1="60" y2="60" />
          </svg>
          <div className="etsy-fine etsy-axis"><span>{dayLabel(daily[0].date)}</span><span>peak {usd(max, 0)}/day</span><span>{dayLabel(daily[daily.length - 1].date)}</span></div>
        </>
      )}
      {by.length > 0 && (
        <div className="etsy-tablewrap"><table className="etsy-table"><thead><tr><th>Listing</th><th>Views</th><th>Clicks</th><th>Orders</th><th>Revenue</th><th>Spend</th></tr></thead>
          <tbody>{by.map((r: any) => <tr key={r.listing_id}><td>{String(r.title || r.listing_id).slice(0, 40)}</td><td>{r.views ?? "-"}</td><td>{r.clicks ?? "-"}</td><td>{r.orders ?? "-"}</td><td>{usd(r.revenue)}</td><td>{usd(r.spend)}</td></tr>)}</tbody></table></div>
      )}
    </Card>
  );
}

/* ------------------------------------------------------------- listings -- */
function Spark({ v, w = 64 }: { v: number[]; w?: number }) {
  if (v.length < 2) return <span className="etsy-spark etsy-spark--none" style={{ width: w }} />;
  const mx = Math.max(...v, 1), mn = Math.min(...v);
  const pts = v.map((x, i) => `${(i / (v.length - 1)) * w},${18 - ((x - mn) / (mx - mn || 1)) * 16}`).join(" ");
  return <svg className="etsy-spark" viewBox={`0 0 ${w} 20`} width={w} height="20" aria-hidden="true"><polyline points={pts} fill="none" /></svg>;
}
export function ListingsSection({ feed }: { feed: Feed }) {
  const ls = section(feed, "listings");
  const hist = ls?.history?.per_listing || {};
  const rows = arr(ls?.items).map((l: any) => {
    const h: { views?: number }[] = arr(hist[String(l.listing_id)]);
    const series = h.map((x) => x.views ?? 0);
    return { id: l.listing_id, title: String(l.title || ""), url: l.url as string | undefined, views: num(l.views) ?? 0, favs: num(l.favourites) ?? 0, price: num(l.price), series,
      trend: series.length >= 2 ? series[series.length - 1] - series[0] : null };
  });
  const [sort, setSort] = useState<{ k: "views" | "favs" | "price" | "trend"; dir: 1 | -1 }>({ k: "views", dir: -1 });
  const [all, setAll] = useState(false);
  const sortedAll = [...rows].sort((a, b) => ((a[sort.k] ?? -1e9) - (b[sort.k] ?? -1e9)) * sort.dir);
  const movers = [...rows].filter((r) => (r.trend ?? 0) > 0).sort((a, b) => (b.trend ?? 0) - (a.trend ?? 0)).slice(0, 5);
  const top = movers.length ? movers : [...rows].sort((a, b) => b.views - a.views).slice(0, 5);
  const maxViews = Math.max(1, ...top.map((r) => r.views));
  const th = (k: typeof sort.k, label: string) => <th><button className="etsy-sort" onClick={() => setSort({ k, dir: sort.k === k ? (-sort.dir as 1 | -1) : -1 })}>{label}{sort.k === k ? (sort.dir < 0 ? " v" : " ^") : ""}</button></th>;
  const name = (r: { title: string; url?: string }, n: number) => { const t = r.title.split(/[|,]/)[0].trim().slice(0, n); return r.url ? <a href={r.url} target="_blank" rel="noreferrer">{t}</a> : <>{t}</>; };
  return (
    <Card title="Listings" kicker={ls?.active_count != null ? `${ls.active_count} active · ${ls.total_views ?? 0} views` : undefined}>
      {!rows.length ? <Missing what="Listings" why={ls?.error} /> : (
        <>
          <div className="etsy-fine">{movers.length ? "Top movers" : "Most viewed"}</div>
          <ul className="etsy-movers">
            {top.map((r) => (
              <li key={r.id}>
                <span className="etsy-movers__t">{name(r, 34)}</span>
                {r.series.length >= 2 ? <Spark v={r.series} /> : <span className="etsy-vb"><i style={{ width: `${(r.views / maxViews) * 100}%` }} /></span>}
                <b>{r.views}</b>
                {r.trend != null && r.trend > 0 && <small className="etsy-pos">+{r.trend}</small>}
              </li>
            ))}
          </ul>
          <button className="etsy-toggle" onClick={() => setAll(!all)} aria-expanded={all}>{all ? "Hide" : "Show all"} {rows.length} listings</button>
          {all && (
            <div className="etsy-tablewrap"><table className="etsy-table">
              <thead><tr><th>Listing</th>{th("views", "Views")}{th("favs", "Favs")}{th("price", "Price")}{th("trend", "Trend")}</tr></thead>
              <tbody>{sortedAll.map((r) => (
                <tr key={r.id}><td>{name(r, 48)}</td><td>{r.views}</td><td>{r.favs}</td><td>{usd(r.price, 0)}</td>
                  <td><Spark v={r.series} w={40} />{r.trend != null && <small className={r.trend > 0 ? "etsy-pos" : ""}> {r.trend > 0 ? "+" : ""}{r.trend}</small>}</td></tr>
              ))}</tbody></table></div>
          )}
        </>
      )}
    </Card>
  );
}

/* ---------------------------------------------------------------- todos -- */
export function TodoSection({ st, onChange }: { st: EtsyState; onChange: (t: EtsyState["todos"]) => void }) {
  const [text, setText] = useState("");
  const add = () => { const t = text.trim(); if (!t) return; onChange([...st.todos, { id: String(Date.now()), text: t, done: false, at: new Date().toISOString() }]); setText(""); };
  return (
    <Card title="To-do" kicker={`${st.todos.filter((t) => !t.done).length} open`}>
      <ul className="etsy-todos">
        {st.todos.map((t) => (
          <li key={t.id} className={t.done ? "is-done" : ""}>
            <label><input type="checkbox" checked={t.done} onChange={() => onChange(st.todos.map((x) => (x.id === t.id ? { ...x, done: !x.done } : x)))} /> <span>{t.text}</span></label>
            <button className="etsy-x" aria-label="Remove" onClick={() => onChange(st.todos.filter((x) => x.id !== t.id))}>x</button>
          </li>
        ))}
      </ul>
      <form className="etsy-add" onSubmit={(e) => { e.preventDefault(); add(); }}>
        <input value={text} onChange={(e) => setText(e.target.value)} maxLength={300} placeholder="Add a to-do" />
        <button className="ui-btn ui-btn--sm" type="submit">Add</button>
      </form>
    </Card>
  );
}
export { orderIndex };
export type { ReactNode };
