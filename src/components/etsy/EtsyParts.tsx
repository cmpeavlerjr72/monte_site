// src/components/etsy/EtsyParts.tsx: the sections of the owner-only /etsy page. Dumb views over etsyData; the page owns fetching and state.
// v2 (2026-12-07): visuals first, words behind a tap. Colours are theme tokens in etsy.css; only feed-driven colours (spool hex, order hue) are inline.
import { useMemo, useState, type ReactNode } from "react";
import { Card } from "../ui";
import {
  arr, num, section, usd, mins, dayLabel, timeLabel, ageLabel, safeHex, spoolsOf, plateStatus, progressOf, orderHue, orderIndex, shortWho, costView, warnsOf,
  type Feed, type Order, type Plate, type Block, type EtsyState, type Spool, type Colour, type CostView,
} from "./etsyData";

import { Missing, Icon, Chip, Ring, countdown } from "./EtsyBits";
import { Pic } from "./EtsyImg";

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
      {(s.boughtAs === "with_spool" || s.boughtAs === "refill") && (
        <span className={`etsy-spool__as etsy-spool__as--${s.boughtAs}`} title={s.boughtAs === "refill" ? "Bought as a refill (no spool)" : "Bought with its own spool"}>{s.boughtAs === "refill" ? "refill" : "spool"}</span>
      )}
    </div>
  );
}
export function FilamentSection({ feed }: { feed: Feed }) {
  const sp = useMemo(() => spoolsOf(feed), [feed]);
  const fil = section(feed, "filament");
  const reuse = fil?.reusable_spools && typeof fil.reusable_spools === "object" ? fil.reusable_spools : null;
  const sorted = [...sp].sort((a, b) => (a.amsSlot ?? 9) - (b.amsSlot ?? 9) || ((b.needed ? 1 : 0) - (a.needed ? 1 : 0)) || (a.pct ?? 101) - (b.pct ?? 101));
  const shorts = sp.filter((s) => (s.shortBy ?? 0) > 0 || (s.needed != null && s.gramsLeft == null)).length;
  return (
    <Card title="Filament" kicker={shorts ? `${shorts} short` : fil?.as_of ? `as of ${dayLabel(fil.as_of)}` : undefined}>
      {reuse && (
        <div className="etsy-chips etsy-reuse" title={arr(reuse.notes).join(" ")}>
          <span className="etsy-lab">Reusable spools</span>
          {num(reuse.owned) != null && <Chip>{reuse.owned} owned</Chip>}
          {num(reuse.in_use) != null && <Chip tone="info">{reuse.in_use} in use</Chip>}
          {num(reuse.free) != null && <Chip tone="pos">{reuse.free} free</Chip>}
          {num(reuse.refills_waiting) != null && reuse.refills_waiting > 0 && <Chip>{reuse.refills_waiting} refills waiting</Chip>}
          {num(reuse.on_order) != null && reuse.on_order > 0 && <Chip tone="info" title="Reusable spools ordered, not here yet">{reuse.on_order} on order</Chip>}
          {num(reuse.free_after_delivery) != null && reuse.on_order > 0 && <Chip tone="pos">{reuse.free_after_delivery} free after delivery</Chip>}
          {num(reuse.need_to_buy) != null && <Chip tone={reuse.need_to_buy > 0 ? "warn" : "neutral"}>{reuse.need_to_buy > 0 ? `buy ${reuse.need_to_buy}` : "none to buy"}</Chip>}
        </div>
      )}
      {!sp.length ? <Missing what="Filament inventory" why={fil?.error} /> : <div className="etsy-spools">{sorted.map((s) => <SpoolTile key={s.id} s={s} />)}</div>}
    </Card>
  );
}

/* ------------------------------------------------------------------ ads -- */
const ADVICE_TONE: Record<string, "pos" | "info" | "warn" | "neg"> = { boost: "pos", keep: "info", watch: "warn", pause: "neg" };
const listingHue = (i: number) => `hsl(${(i * 47 + 20) % 360} 55% 46%)`;
/** One row per advertised listing, biggest spender first: picture, spend bar, clicks, orders, revenue, ROAS, and the advice chip. */
function AdListings({ by, advice }: { by: any[]; advice: any[] }) {
  const rows = [...by].map((r) => ({ ...r, spend: num(r.spend) ?? 0 })).sort((a, b) => b.spend - a.spend);
  const total = rows.reduce((a, r) => a + r.spend, 0);
  const maxSpend = Math.max(0.01, ...rows.map((r) => r.spend));
  const adv = new Map(advice.map((x) => [String(x?.listing_id), x]));
  return (
    <div className="etsy-adl">
      {total > 0 && (
        <div className="etsy-share">
          <span className="etsy-lab">Where the ad money goes</span>
          <div className="etsy-share__bar" role="img" aria-label="Share of ad spend per listing">
            {rows.filter((r) => r.spend > 0).map((r, i) => <i key={r.listing_id} style={{ width: `${(r.spend / total) * 100}%`, background: listingHue(i) }} title={`${String(r.title || "").slice(0, 40)}: ${usd(r.spend)} (${Math.round((r.spend / total) * 100)}%)`} />)}
          </div>
          <div className="etsy-legend">{rows.filter((r) => r.spend > 0).slice(0, 6).map((r, i) => <span key={r.listing_id}><i style={{ background: listingHue(i) }} />{String(r.title || r.listing_id).split(/[|,]/)[0].trim().slice(0, 22)} {Math.round((r.spend / total) * 100)}%</span>)}</div>
        </div>
      )}
      <ul className="etsy-adrows">
        {rows.map((r, i) => {
          const a = adv.get(String(r.listing_id));
          const roas = num(r.roas) ?? (r.spend > 0 && num(r.revenue) != null ? r.revenue / r.spend : null);
          return (
            <li key={r.listing_id} className="etsy-adrow">
              <Pic k={r.image_url} alt={String(r.title || "Listing")} className="etsy-adrow__pic" fallback={<Icon n="ring" size={18} />} />
              <div className="etsy-adrow__main">
                <span className="etsy-adrow__t" title={String(r.title || "")}>{String(r.title || r.listing_id).split(/[|,]/)[0].trim()}</span>
                <div className="etsy-adrow__bar"><i style={{ width: `${Math.max(3, (r.spend / maxSpend) * 100)}%`, background: listingHue(i) }} /><b>{usd(r.spend, 0)}</b></div>
                <div className="etsy-adrow__stats">
                  <span>{r.clicks ?? "-"} clicks</span><span>{r.orders ?? 0} orders</span><span>{usd(num(r.revenue), 0)}</span>
                  {roas != null && <span className={roas >= 1 ? "etsy-pos" : "etsy-neg"}>ROAS {roas.toFixed(1)}</span>}
                </div>
              </div>
              {a && <Chip tone={ADVICE_TONE[String(a.action)] || "neutral"} title={String(a.short || "")}>{String(a.action)}</Chip>}
              {a?.short && <div className="etsy-adrow__why">{String(a.short)}</div>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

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
      {by.length > 0 && <AdListings by={by} advice={arr(ads?.advice)} />}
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
