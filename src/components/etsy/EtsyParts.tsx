// src/components/etsy/EtsyParts.tsx: the sections of the owner-only /etsy page. Dumb views over etsyData; the page owns fetching and state.
import { useMemo, useState, type ReactNode } from "react";
import { Card, Pill } from "../ui";
import {
  arr, num, section, usd, mins, dayLabel, timeLabel, ageLabel, safeHex, spoolsOf, plateStatus, progressOf,
  type Feed, type Order, type Plate, type Block, type EtsyState, type Spool, type Colour,
} from "./etsyData";

const Dot = ({ c, size = 12 }: { c: Colour | { hex?: string | null; name?: string | null }; size?: number }) => (
  <span className="etsy-dot" title={c.name || ""} style={{ width: size, height: size, background: safeHex(c.hex) || "transparent" }} />
);
const Missing = ({ what, why }: { what: string; why?: string | null }) => (
  <div className="etsy-missing">{why ? `${what}: ${why}` : `${what} is not in the feed yet.`}</div>
);

/* ------------------------------------------------------------ top strip -- */
export function TopStrip({ feed, orders, now }: { feed: Feed; orders: Order[]; now: number }) {
  const pr = section(feed, "printer");
  const open = orders.filter((o) => o.open && o.ship_by).sort((a, b) => String(a.ship_by).localeCompare(String(b.ship_by)));
  const next = open[0];
  const gen = feed?.generated_at ? new Date(feed.generated_at).getTime() : NaN;
  const ageMin = Number.isFinite(gen) ? (now - gen) / 60000 : null;
  const stale = ageMin == null || ageMin > 60;
  const running = pr?.ok !== false && pr && /RUNNING|PAUSE/i.test(String(pr.state || ""));
  return (
    <div className="etsy-strip">
      <div className="etsy-strip__cell">
        <span className="etsy-lab">Printer</span>
        {!pr || pr.ok === false ? <b>offline / unread</b> : running ? (
          <>
            <b>{pr.percent ?? "?"}% <small>{String(pr.job_name || "").replace(/^etsy_/, "")}</small></b>
            <div className="etsy-bar etsy-bar--thin"><i style={{ width: `${Math.min(100, pr.percent || 0)}%` }} /></div>
            <small>{pr.remaining_min != null ? `${mins(pr.remaining_min)} left` : ""}{pr.layer ? ` · layer ${pr.layer}/${pr.total_layers}` : ""}</small>
          </>
        ) : <b>{String(pr.state || "idle").toLowerCase()}</b>}
      </div>
      <div className="etsy-strip__cell">
        <span className="etsy-lab">Next ship-by</span>
        {next ? (
          <>
            <b className={next.days_left != null && next.days_left <= 2 ? "etsy-neg" : ""}>
              {next.days_left != null ? (next.days_left < 0 ? `${-next.days_left}d late` : next.days_left === 0 ? "today" : `${next.days_left} days`) : dayLabel(next.ship_by)}
            </b>
            <small>{dayLabel(next.ship_by)} · {next.title.slice(0, 28)}</small>
          </>
        ) : <b>none open</b>}
      </div>
      <div className={`etsy-strip__cell${stale ? " etsy-strip__cell--warn" : ""}`}>
        <span className="etsy-lab">Feed</span>
        <b>{ageMin == null ? "unknown age" : ageLabel(ageMin)}</b>
        <small>{stale ? "older than an hour: the PC may be off" : "fresh"}</small>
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
  return (
    <div className={`etsy-spool${s.low ? " etsy-spool--low" : ""}${s.amsSlot != null ? " etsy-spool--ams" : ""}`}>
      <svg viewBox="0 0 60 60" width="52" height="52" aria-hidden="true">
        <defs><clipPath id={id}><circle cx="30" cy="30" r="27" /></clipPath></defs>
        <circle cx="30" cy="30" r="27" className="etsy-spool__bg" />
        {hex && <rect x="0" y={fillY} width="60" height={60 - fillY} clipPath={`url(#${id})`} style={{ fill: hex }} />}
        <circle cx="30" cy="30" r="27" className="etsy-spool__ring" />
        <circle cx="30" cy="30" r="8" className="etsy-spool__hole" />
      </svg>
      <div className="etsy-spool__txt">
        <b title={s.name}>{s.name}</b>
        <span>{s.gramsLeft != null ? `${Math.round(s.gramsLeft)} g` : "? g"}{pct != null ? ` · ${Math.round(pct)}%` : ""}</span>
        <small>{s.material}</small>
      </div>
      <div className="etsy-spool__tags">
        {s.amsSlot != null && <Pill tone="navy" title="Loaded in the AMS">AMS {s.amsSlot + 1}</Pill>}
        {s.low && <Pill tone="neg">low</Pill>}
      </div>
    </div>
  );
}
export function FilamentSection({ feed }: { feed: Feed }) {
  const sp = useMemo(() => spoolsOf(feed), [feed]);
  const fil = section(feed, "filament");
  const sorted = [...sp].sort((a, b) => (a.amsSlot ?? 9) - (b.amsSlot ?? 9) || (a.pct ?? 101) - (b.pct ?? 101));
  return (
    <Card title="Filament" kicker={fil?.as_of ? `as of ${dayLabel(fil.as_of)}` : undefined}>
      {!sp.length ? <Missing what="Filament inventory" why={fil?.error} /> : (
        <>
          <div className="etsy-spools">{sorted.map((s) => <SpoolTile key={s.id} s={s} />)}</div>
          {sp.some((s) => s.note) && <div className="etsy-fine">Ledger counts are estimates: spools that were never weighed are assumed unopened.</div>}
        </>
      )}
    </Card>
  );
}

/* --------------------------------------------------------------- orders -- */
function Waterfall({ o }: { o: Order }) {
  const c = o.costs;
  if (!c || c.total_with_tax == null) return <Missing what="Cost breakdown" />;
  const fees = c.etsy_fees?.total ?? null;
  const ship = c.shipping_cost ?? c.shipping_estimate ?? null;
  const parts: { k: string; v: number | null; cls: string }[] = [
    { k: "Tax", v: c.tax ?? null, cls: "tax" }, { k: "Etsy fees", v: fees, cls: "fees" }, { k: "Shipping", v: ship, cls: "ship" },
    { k: "Filament", v: c.filament_cost ?? null, cls: "fil" }, { k: "Profit", v: c.profit ?? null, cls: (c.profit ?? 0) < 0 ? "loss" : "profit" },
  ];
  const total = c.total_with_tax || 1;
  return (
    <div className="etsy-wf">
      <div className="etsy-wf__bar" role="img" aria-label="Where the order total goes">
        {parts.filter((p) => p.v != null && p.v > 0).map((p) => <i key={p.k} className={`etsy-wf--${p.cls}`} style={{ width: `${(p.v! / total) * 100}%` }} title={`${p.k} ${usd(p.v)}`} />)}
      </div>
      <div className="etsy-wf__legend">
        {parts.map((p) => <span key={p.k}><i className={`etsy-wf--${p.cls}`} />{p.k} <b>{usd(p.v)}</b></span>)}
      </div>
    </div>
  );
}

function PlateRow({ p, st, onMark }: { p: Plate; st: EtsyState; onMark: (id: string, status: string | null) => void }) {
  const status = plateStatus(p, st);
  const marked = Boolean(st.plate_marks[p.plate_id]);
  const att = arr(p.attempts);
  const failed = att.filter((a) => a.result && a.result !== "ok").length;
  return (
    <li className={`etsy-plate etsy-plate--${status}`}>
      <div className="etsy-plate__main">
        <span className="etsy-plate__name">{p.name || p.file || p.plate_id}</span>
        <span className="etsy-plate__dots">{arr(p.colours).map((c, i) => <Dot key={i} c={c} />)}</span>
      </div>
      <div className="etsy-plate__meta">
        <span>{mins(p.est_minutes)}</span><span>{p.grams != null ? `${Math.round(p.grams)} g` : ""}</span>
        <Pill tone={status === "done" ? "pos" : status === "failed" || status === "redo" ? "neg" : status === "printing" ? "gold" : "neutral"}>{status}{marked ? " (you)" : ""}</Pill>
        {att.length > 0 && <span title={att.map((a) => `${a.result}${a.note ? ": " + a.note : ""}`).join("\n")}>{att.length} attempt{att.length > 1 ? "s" : ""}{failed ? `, ${failed} failed` : ""}</span>}
      </div>
      <div className="etsy-plate__act">
        {status !== "done" && <button className="ui-btn ui-btn--sm" onClick={() => onMark(p.plate_id, "done")}>Mark done</button>}
        {status !== "redo" && <button className="ui-btn ui-btn--sm ui-btn--ghost" onClick={() => onMark(p.plate_id, "redo")}>Redo</button>}
        {marked && <button className="ui-btn ui-btn--sm ui-btn--ghost" onClick={() => onMark(p.plate_id, null)}>Undo mark</button>}
      </div>
    </li>
  );
}

function OrderCard({ o, st, onMark, onNote }: { o: Order; st: EtsyState; onMark: (id: string, status: string | null) => void; onNote: (id: string, t: string) => void }) {
  const [open, setOpen] = useState(false);
  const c = o.costs;
  const pr = progressOf(o, st);
  const key = String(o.receipt_id);
  const [note, setNote] = useState(st.order_notes[key] || "");
  const margin = c?.margin_pct != null ? (Math.abs(c.margin_pct) <= 1 ? c.margin_pct * 100 : c.margin_pct) : null;
  const est = c ? c.complete === false : true;
  return (
    <article className="etsy-order">
      <header>
        <div>
          <h3>{o.title}</h3>
          <div className="etsy-fine">{o.buyer}{o.buyer ? " · " : ""}#{key.slice(-5)}</div>
        </div>
        <div className="etsy-order__total"><b>{usd(c?.total_with_tax)}</b><small>with tax</small></div>
      </header>
      <Waterfall o={o} />
      <div className="etsy-profit">
        <div><span className="etsy-lab">Profit</span><b className={c?.profit == null ? "" : c.profit < 0 ? "etsy-neg" : "etsy-pos"}>{usd(c?.profit)}</b></div>
        <div><span className="etsy-lab">Margin</span><b className={margin == null ? "" : margin < 0 ? "etsy-neg" : "etsy-pos"}>{margin != null ? `${margin.toFixed(0)}%` : "n/a"}</b></div>
        {est && <Pill tone="gold" title={arr(c?.notes).join("\n")}>estimate</Pill>}
      </div>
      {est && arr(c?.notes).length > 0 && <ul className="etsy-notes">{arr(c?.notes).map((n, i) => <li key={i}>{String(n)}</li>)}</ul>}
      {pr && (
        <div className="etsy-prog">
          <div className="etsy-bar"><i style={{ width: `${Math.round(pr.pct * 100)}%` }} /></div>
          <small>{mins(pr.done)} of {mins(pr.total)} printed and accepted{pr.platesTotal ? ` · ${pr.platesDone}/${pr.platesTotal} plates` : ""}</small>
        </div>
      )}
      <div className="etsy-ship">
        <span>Ship by <b>{dayLabel(o.ship_by)}</b>{o.days_left != null ? ` (${o.days_left < 0 ? `${-o.days_left}d late` : `${o.days_left}d left`})` : ""}</span>
        {o.projected_finish && <span>Done <b>{dayLabel(o.projected_finish)}</b></span>}
        {o.on_time != null && <Pill tone={o.on_time ? "pos" : "neg"}>{o.on_time ? "on time" : "late"}{o.slack_hours != null ? ` ${o.slack_hours >= 0 ? "+" : ""}${Math.round(o.slack_hours)}h` : ""}</Pill>}
      </div>
      <button className="etsy-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>{open ? "Hide" : "Show"} plates ({o.plates.length}) and note</button>
      {open && (
        <div className="etsy-order__more">
          {o.plates.length ? <ul className="etsy-plates">{o.plates.map((p) => <PlateRow key={p.plate_id} p={p} st={st} onMark={onMark} />)}</ul> : <Missing what="Plate list" />}
          <label className="etsy-note">
            <span className="etsy-lab">Note</span>
            <textarea value={note} rows={2} maxLength={2000} onChange={(e) => setNote(e.target.value)} onBlur={() => note !== (st.order_notes[key] || "") && onNote(key, note)} placeholder="Your note on this order" />
          </label>
          {o.note && <div className="etsy-fine">Buyer note: {o.note}</div>}
        </div>
      )}
    </article>
  );
}
export function OrdersSection({ orders, st, onMark, onNote, error }: { orders: Order[]; st: EtsyState; onMark: (id: string, status: string | null) => void; onNote: (id: string, t: string) => void; error?: string | null }) {
  const open = orders.filter((o) => o.open), done = orders.filter((o) => !o.open);
  const [showDone, setShowDone] = useState(false);
  return (
    <Card title="Orders" kicker={`${open.length} open`}>
      {!orders.length ? <Missing what="Orders" why={error} /> : (
        <div className="etsy-orders">
          {open.length === 0 && <div className="etsy-missing">No open orders.</div>}
          {open.map((o) => <OrderCard key={String(o.receipt_id)} o={o} st={st} onMark={onMark} onNote={onNote} />)}
          {done.length > 0 && <button className="etsy-toggle" onClick={() => setShowDone(!showDone)}>{showDone ? "Hide" : "Show"} {done.length} recent shipped</button>}
          {showDone && done.map((o) => <OrderCard key={String(o.receipt_id)} o={o} st={st} onMark={onMark} onNote={onNote} />)}
        </div>
      )}
    </Card>
  );
}

/* ------------------------------------------------------------- schedule -- */
const orderHue = (i: number) => `hsl(${(i * 67 + 205) % 360} 52% 42%)`;
const DAY = 86400000;
export function ScheduleSection({ feed }: { feed: Feed }) {
  const sc = section(feed, "schedule");
  const blocks: Block[] = arr(sc?.blocks).filter((b) => b?.start && b?.end && !isNaN(+new Date(b.start)));
  const warnings = arr(sc?.warnings);
  // The schedule names colours as plain strings; the spool list knows their hex.
  const hexByName = useMemo(() => new Map(spoolsOf(feed).filter((x) => x.hex).map((x) => [x.name.toLowerCase(), x.hex as string])), [feed]);
  const colourOf = (c: unknown): Colour => {
    const o: Colour = typeof c === "string" ? { name: c } : ((c as Colour) || {});
    return o.hex ? o : { ...o, hex: hexByName.get(String(o.name || "").toLowerCase()) ?? null };
  };
  const short = (t: unknown) => String(t ?? "").replace(/\s*\(.*$/, "").slice(0, 34);
  const orderIdx = useMemo(() => {
    const m = new Map<string, number>();
    blocks.forEach((b) => { const k = String(b.order_id ?? b.order_label ?? ""); if (!m.has(k)) m.set(k, m.size); });
    return m;
  }, [blocks]);
  const shipBys = arr(sc?.orders).filter((o) => o?.ship_by);
  const days = useMemo(() => {
    const set = new Set<string>();
    blocks.forEach((b) => {
      for (let t = new Date(b.start).setHours(0, 0, 0, 0); t <= new Date(b.end).getTime(); t += DAY) set.add(new Date(t).toDateString());
    });
    return [...set].map((d) => new Date(d)).sort((a, b) => +a - +b);
  }, [blocks]);
  return (
    <Card title="Print schedule" kicker={blocks.length ? `${blocks.length} blocks` : undefined}>
      {warnings.length > 0 && <ul className="etsy-warn">{warnings.map((w, i) => <li key={i}>{typeof w === "string" ? w : JSON.stringify(w)}</li>)}</ul>}
      {!blocks.length ? <Missing what="Schedule" why={sc?.error} /> : (
        <div className="etsy-sched">
          {days.map((d) => {
            const d0 = +d, d1 = d0 + DAY;
            const inDay = blocks.filter((b) => +new Date(b.start) < d1 && +new Date(b.end) > d0);
            const ships = shipBys.filter((o) => new Date(String(o.ship_by).slice(0, 10) + "T12:00:00").toDateString() === d.toDateString());
            return (
              <div key={d0} className="etsy-day">
                <div className="etsy-day__head"><b>{dayLabel(d.toISOString().slice(0, 10) === "" ? "" : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`)}</b>
                  {ships.map((o, i) => <Pill key={i} tone="neg">ship by: {short(o.label || o.order_id)}</Pill>)}</div>
                <div className="etsy-track" aria-hidden="true">
                  {[6, 12, 18].map((h) => <u key={h} style={{ left: `${(h / 24) * 100}%` }}><em>{h}</em></u>)}
                  {inDay.map((b, i) => {
                    const s = Math.max(+new Date(b.start), d0), e = Math.min(+new Date(b.end), d1);
                    const k = String(b.order_id ?? b.order_label ?? "");
                    return <i key={i} style={{ left: `${((s - d0) / DAY) * 100}%`, width: `${Math.max(0.6, ((e - s) / DAY) * 100)}%`, background: orderHue(orderIdx.get(k) ?? 0) }} title={`${b.name || b.plate_id} ${timeLabel(b.start)}-${timeLabel(b.end)}`} />;
                  })}
                </div>
                <ul className="etsy-agenda">
                  {inDay.map((b, i) => {
                    const k = String(b.order_id ?? b.order_label ?? "");
                    return (
                      <li key={i}>
                        <span className="etsy-sw" style={{ background: orderHue(orderIdx.get(k) ?? 0) }} />
                        <span className="etsy-agenda__t">{timeLabel(b.start)} to {timeLabel(b.end)}</span>
                        <span className="etsy-agenda__n">{b.name || b.plate_id} <small>{short(b.order_label)}</small></span>
                        <span className="etsy-plate__dots">{arr(b.colours).map((c, j) => <Dot key={j} c={colourOf(c)} size={10} />)}</span>
                        {b.starts_attended && <Pill tone="outline" title="Needs you at the printer to start">attended</Pill>}
                        {arr(b.swap_needed).length > 0 && <Pill tone="gold" title="Swap these spools in before the print">swap: {arr(b.swap_needed).map((sw) => (typeof sw === "string" ? sw : sw.name)).join(", ")}</Pill>}
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}
          <div className="etsy-fine">Track runs midnight to midnight; colour = order.</div>
        </div>
      )}
    </Card>
  );
}

/* ------------------------------------------------------------------ ads -- */
export function AdsSection({ feed }: { feed: Feed }) {
  const ads = section(feed, "ads");
  const daily: { date: string; spend: number }[] = arr(ads?.daily).filter((d) => num(d?.spend) != null).slice(-30);
  const max = Math.max(0.01, ...daily.map((d) => d.spend));
  const by = arr(ads?.by_listing);
  return (
    <Card title="Etsy Ads" kicker={ads?.total_spend != null ? `${usd(ads.total_spend)} total` : undefined}>
      {!ads || !daily.length ? <Missing what="Ads spend" why={ads?.error} /> : (
        <>
          <div className="etsy-kpis">
            <div><span className="etsy-lab">Last 7 days</span><b>{usd(ads.last_7_spend)}</b></div>
            <div><span className="etsy-lab">Total</span><b>{usd(ads.total_spend)}</b></div>
            <div><span className="etsy-lab">Orders from ads</span><b>{ads.orders_from_ads ?? "n/a"}</b></div>
            <div><span className="etsy-lab">ROAS</span><b>{ads.roas != null ? ads.roas.toFixed(2) : "n/a"}</b></div>
          </div>
          <svg className="etsy-bars" viewBox={`0 0 ${daily.length * 14} 70`} preserveAspectRatio="none" role="img" aria-label="Daily ad spend">
            {daily.map((d, i) => <rect key={d.date} x={i * 14 + 2} width="10" y={60 - (d.spend / max) * 56} height={(d.spend / max) * 56} rx="1"><title>{`${d.date}: ${usd(d.spend)}`}</title></rect>)}
            <line x1="0" x2={daily.length * 14} y1="60" y2="60" />
          </svg>
          <div className="etsy-fine etsy-axis"><span>{dayLabel(daily[0].date)}</span><span>peak {usd(max)}/day</span><span>{dayLabel(daily[daily.length - 1].date)}</span></div>
        </>
      )}
      {ads && (by.length ? (
        <div className="etsy-tablewrap"><table className="etsy-table"><thead><tr><th>Listing</th><th>Views</th><th>Clicks</th><th>Orders</th><th>Revenue</th><th>Spend</th></tr></thead>
          <tbody>{by.map((r: any) => <tr key={r.listing_id}><td>{String(r.title || r.listing_id).slice(0, 40)}</td><td>{r.views ?? "-"}</td><td>{r.clicks ?? "-"}</td><td>{r.orders ?? "-"}</td><td>{usd(r.revenue)}</td><td>{usd(r.spend)}</td></tr>)}</tbody></table></div>
      ) : <div className="etsy-fine">No per-listing ad source yet.</div>)}
    </Card>
  );
}

/* ------------------------------------------------------------- listings -- */
function Spark({ v }: { v: number[] }) {
  if (v.length < 2) return <span className="etsy-fine">-</span>;
  const mx = Math.max(...v, 1), mn = Math.min(...v);
  const pts = v.map((x, i) => `${(i / (v.length - 1)) * 48},${14 - ((x - mn) / (mx - mn || 1)) * 12}`).join(" ");
  return <svg className="etsy-spark" viewBox="0 0 48 16" width="48" height="16" aria-hidden="true"><polyline points={pts} fill="none" /></svg>;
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
  const sorted = all ? sortedAll : sortedAll.slice(0, 12);
  const th = (k: typeof sort.k, label: string) => <th><button className="etsy-sort" onClick={() => setSort({ k, dir: sort.k === k ? (-sort.dir as 1 | -1) : -1 })}>{label}{sort.k === k ? (sort.dir < 0 ? " v" : " ^") : ""}</button></th>;
  return (
    <Card title="Listings" kicker={ls?.active_count != null ? `${ls.active_count} active · ${ls.total_views ?? 0} views` : undefined}>
      {!rows.length ? <Missing what="Listings" why={ls?.error} /> : (
        <div className="etsy-tablewrap"><table className="etsy-table">
          <thead><tr><th>Listing</th>{th("views", "Views")}{th("favs", "Favs")}{th("price", "Price")}{th("trend", "Trend")}</tr></thead>
          <tbody>{sorted.map((r) => (
            <tr key={r.id}><td>{r.url ? <a href={r.url} target="_blank" rel="noreferrer">{r.title.slice(0, 48)}</a> : r.title.slice(0, 48)}</td>
              <td>{r.views}</td><td>{r.favs}</td><td>{usd(r.price, 0)}</td>
              <td><Spark v={r.series} />{r.trend != null && <small className={r.trend > 0 ? "etsy-pos" : ""}> {r.trend > 0 ? "+" : ""}{r.trend}</small>}</td></tr>
          ))}</tbody></table>{rows.length > 12 && <button className="etsy-toggle" onClick={() => setAll(!all)}>{all ? "Show top 12" : `Show all ${rows.length}`}</button>}</div>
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
export type { ReactNode };
