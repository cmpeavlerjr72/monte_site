// src/components/etsy/EtsyCalendar.tsx: the print schedule as a week calendar (v3, 2026-12-07). 7 day columns (Mon-Sun) x 24 h in
// ONE view, weeks stacked down to the latest ship-by date. Print blocks are bars coloured by order; the owner's windows (when he can
// clear the bed or swap spools) are a lit band, the rest of the day is muted. Tap a block for details, tap a day to edit its windows
// (writes state.availability_overrides; the PC merges them on the next refresh).
import { useMemo, useState, type CSSProperties } from "react";
import { Card } from "../ui";
import { arr, section, dayLabel, timeLabel, mins, orderHue, shortWho, warnsOf, spoolsOf, type Feed, type Order, type Block, type EtsyState, type Colour } from "./etsyData";
import { Dot, Missing, Icon, Chip, countdown } from "./EtsyBits";

const DAY = 86400000;
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const startOfDay = (t: number) => new Date(t).setHours(0, 0, 0, 0);
const mondayOf = (t: number) => { const d = new Date(startOfDay(t)); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return +d; };
const WD = ["M", "T", "W", "T", "F", "S", "S"];
type Win = { start: string; end: string };

/** "HH:MM" or an ISO time to minutes since midnight (null if unreadable). */
function minutesOf(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const m = v.match(/(\d{1,2}):(\d{2})/);
  return m ? Math.min(1440, Number(m[1]) * 60 + Number(m[2])) : null;
}
const hhmm = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const clock = (m: number) => { const h = Math.floor(m / 60) % 24, mm = m % 60; return `${h % 12 || 12}${mm ? ":" + String(mm).padStart(2, "0") : ""}${h < 12 ? "a" : "p"}`; };

export function ScheduleSection({ feed, orders, hues, now, st, onOverride }: {
  feed: Feed; orders: Order[]; hues: Map<string, number>; now: number; st: EtsyState; onOverride: (date: string, w: Win[] | null) => void;
}) {
  const sc = section(feed, "schedule");
  const blocks: Block[] = useMemo(() => arr(sc?.blocks).filter((b) => b?.start && b?.end && !isNaN(+new Date(b.start)) && !isNaN(+new Date(b.end))), [sc]);
  const warns = warnsOf(sc?.warnings);
  const hexByName = useMemo(() => new Map(spoolsOf(feed).filter((x) => x.hex).map((x) => [x.name.toLowerCase(), x.hex as string])), [feed]);
  const colourOf = (c: unknown): Colour => {
    const o: Colour = typeof c === "string" ? { name: c } : ((c as Colour) || {});
    return o.hex ? o : { ...o, hex: hexByName.get(String(o.name || "").toLowerCase()) ?? null };
  };
  const [sel, setSel] = useState<{ kind: "block"; i: number } | { kind: "day"; date: string } | null>(null);
  const [showList, setShowList] = useState(false);

  const keyOf = (b: Block) => String(b.order_id ?? b.order_label ?? "");
  const laneKeys = useMemo(() => { const ks: string[] = []; blocks.forEach((b) => { const k = keyOf(b); if (!ks.includes(k)) ks.push(k); }); return ks; }, [blocks]);
  const hueOfKey = (k: string) => orderHue(hues.get(k) ?? Math.max(0, laneKeys.indexOf(k)));
  const labelOf = (k: string) => {
    const o = orders.find((x) => String(x.receipt_id) === k);
    if (o) return shortWho(o);
    const b = blocks.find((x) => keyOf(x) === k);
    return String(b?.order_label ?? k).split(":")[0].slice(0, 16);
  };
  const shipOf = (k: string): string | null => arr(sc?.orders).find((o) => String(o?.order_id) === k)?.ship_by ?? orders.find((o) => String(o.receipt_id) === k)?.ship_by ?? null;
  const shipKeys = useMemo(() => {
    const ks = new Set<string>(laneKeys);
    arr(sc?.orders).forEach((o) => ks.add(String(o?.order_id)));
    orders.filter((o) => o.open).forEach((o) => ks.add(String(o.receipt_id)));
    return [...ks].filter((k) => shipOf(k));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [laneKeys, sc, orders]);
  const flagsByDate = useMemo(() => {
    const m = new Map<string, string[]>();
    shipKeys.forEach((k) => { const d = String(shipOf(k)).slice(0, 10); m.set(d, [...(m.get(d) || []), k]); });
    return m;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shipKeys]);

  // Windows per date: your page edit wins, then the feed's days[], else the attended-hours assumption.
  const att = String(sc?.assumptions?.attended_hours || "07:00-23:00").match(/(\d+):(\d+)\s*-\s*(\d+):(\d+)/);
  const fallback: Win[] = [{ start: att ? `${att[1].padStart(2, "0")}:${att[2]}` : "07:00", end: att ? `${att[3].padStart(2, "0")}:${att[4]}` : "23:00" }];
  const feedDays = useMemo(() => new Map(arr(sc?.days).map((d: any) => [String(d?.date), d])), [sc]);
  const winsOf = (date: string): { wins: Win[]; mine: boolean; note: string } => {
    const mine = st.availability_overrides?.[date];
    if (mine) return { wins: mine, mine: true, note: "" };
    const fd = feedDays.get(date);
    if (fd && Array.isArray(fd.windows)) return { wins: fd.windows.map((w: any) => ({ start: String(w.start), end: String(w.end) })), mine: false, note: String(fd.note || "") };
    return { wins: fallback, mine: false, note: "" };
  };

  const range = useMemo(() => {
    if (!blocks.length) return null;
    const first = Math.min(now, ...blocks.map((b) => +new Date(b.start)));
    const horizon = typeof sc?.horizon_end === "string" ? +new Date(String(sc.horizon_end).slice(0, 10) + "T12:00:00") : NaN;
    const last = Math.max(...blocks.map((b) => +new Date(b.end)), Number.isFinite(horizon) ? horizon : 0);
    const w0 = mondayOf(first);
    const weeks = Math.min(12, Math.max(1, Math.ceil((startOfDay(last) + DAY - w0) / (7 * DAY))));
    return { w0, weeks, horizonDate: Number.isFinite(horizon) ? ymd(new Date(horizon)) : null };
  }, [blocks, sc, now]);

  const today = ymd(new Date(now));
  const lateCount = warns.filter((w) => w.level === "late").length;
  const selBlock = sel?.kind === "block" ? blocks[sel.i] : null;

  return (
    <Card title="Print schedule" kicker={blocks.length ? `${blocks.length} plates` : undefined}>
      {warns.length > 0 && <div className="etsy-chips etsy-chips--warns">{warns.map((w, i) => <Chip key={i} tone={w.level === "late" ? "neg" : w.level === "warn" ? "warn" : "info"} title={w.detail}>{w.short}</Chip>)}</div>}
      {!blocks.length || !range ? <Missing what="Schedule" why={sc?.error} /> : (
        <>
          <div className="etsy-legend">
            {laneKeys.map((k) => {
              const cd = countdown(shipOf(k), now);
              return <span key={k}><i style={{ background: hueOfKey(k) }} />{labelOf(k)}{cd && <Chip tone={cd.tone === "pos" ? "neutral" : cd.tone} icon="flag">{cd.label}</Chip>}</span>;
            })}
          </div>
          {Array.from({ length: range.weeks }, (_, wi) => {
            const w0 = range.w0 + wi * 7 * DAY;
            const dates = Array.from({ length: 7 }, (_, i) => { const d = new Date(w0); d.setDate(d.getDate() + i); return d; });
            const wEnd = +dates[6] + DAY;
            const idx = blocks.map((b, i) => ({ b, i })).filter(({ b }) => +new Date(b.start) < wEnd && +new Date(b.end) > w0);
            const selHere = (selBlock && idx.some(({ i }) => sel?.kind === "block" && sel.i === i)) || (sel?.kind === "day" && dates.some((d) => ymd(d) === sel.date));
            return (
              <div className="etsy-week" key={wi}>
                <div className="etsy-week__label">{dates[0].toLocaleDateString("en-US", { month: "short", day: "numeric" })} to {dates[6].toLocaleDateString("en-US", { month: "short", day: "numeric" })}</div>
                <div className="etsy-cal">
                  <div className="etsy-cal__gutter" aria-hidden="true">
                    <span className="etsy-cal__corner" />
                    <div className="etsy-cal__hours">{[0, 6, 12, 18].map((h) => <em key={h} style={{ top: `${(h / 24) * 100}%` }}>{clock(h * 60)}</em>)}</div>
                  </div>
                  {dates.map((d, di) => {
                    const date = ymd(d), d0 = +d, d1 = d0 + DAY;
                    const { wins, mine, note } = winsOf(date);
                    const flags = flagsByDate.get(date) || [];
                    const past = date < today, after = range.horizonDate != null && date > range.horizonDate;
                    const isSel = sel?.kind === "day" && sel.date === date;
                    return (
                      <div key={date} className={`etsy-cal__day${date === today ? " is-today" : ""}${past ? " is-past" : ""}${after ? " is-after" : ""}`}>
                        <button type="button" className={`etsy-cal__head${isSel ? " is-sel" : ""}`} onClick={() => setSel(isSel ? null : { kind: "day", date })}
                          aria-label={`${dayLabel(date)}: edit your hours`} title={note || "Tap to edit your hours"}>
                          <span>{WD[di]}</span><b>{d.getDate()}</b>
                          <span className="etsy-cal__flags">
                            {flags.slice(0, 2).map((k) => <span key={k} style={{ color: hueOfKey(k) }} title={`${labelOf(k)} ships by ${dayLabel(date)}`}><Icon n="flag" size={11} /></span>)}
                            {mine && <u className="etsy-cal__mine" title="Changed by you" />}
                          </span>
                        </button>
                        <div className="etsy-cal__col">
                          {wins.map((w, i) => {
                            const a = minutesOf(w.start), b0 = minutesOf(w.end);
                            if (a == null || b0 == null) return null;
                            const b = b0 <= a ? 1440 : b0;
                            return <u key={i} className="etsy-win" style={{ top: `${(a / 1440) * 100}%`, height: `${((b - a) / 1440) * 100}%` }} title={`You: ${clock(a)} to ${clock(b)}`} />;
                          })}
                          {[6, 12, 18].map((h) => <u key={h} className="etsy-cal__tick" style={{ top: `${(h / 24) * 100}%` }} />)}
                          {flags.length > 0 && <u className="etsy-cal__ship" style={{ color: hueOfKey(flags[0]) }} />}
                          {idx.map(({ b, i }) => {
                            const s = Math.max(+new Date(b.start), d0), e = Math.min(+new Date(b.end), d1);
                            if (e <= s) return null;
                            const top = ((s - d0) / DAY) * 100, hgt = Math.max(1.4, ((e - s) / DAY) * 100);
                            const hue = hueOfKey(keyOf(b));
                            const on = sel?.kind === "block" && sel.i === i;
                            return (
                              <button type="button" key={i} className={`etsy-cal__blk${b.running ? " is-running" : ""}${(b as any).estimate ? " is-est" : ""}${on ? " is-sel" : ""}`}
                                style={{ top: `${top}%`, height: `${hgt}%`, background: hue } as CSSProperties}
                                onClick={() => setSel(on ? null : { kind: "block", i })} aria-label={`${b.name || b.plate_id}, ${timeLabel(b.start)} to ${timeLabel(b.end)}`}>
                                <span>{b.name || b.plate_id}</span>
                              </button>
                            );
                          })}
                          {date === today && <span className="etsy-now etsy-now--cal" style={{ top: `${((now - d0) / DAY) * 100}%` }} />}
                        </div>
                      </div>
                    );
                  })}
                </div>
                {selHere && sel?.kind === "block" && selBlock && (
                  <div className="etsy-detail" style={{ "--order": hueOfKey(keyOf(selBlock)) } as CSSProperties}>
                    <b>{selBlock.name || selBlock.plate_id}</b> <small>{labelOf(keyOf(selBlock))}</small>
                    <div className="etsy-fine">{dayLabel(selBlock.start)} {timeLabel(selBlock.start)} to {dayLabel(selBlock.end)} {timeLabel(selBlock.end)} · {mins(selBlock.minutes ?? Math.round((+new Date(selBlock.end) - +new Date(selBlock.start)) / 60000))}</div>
                    <div className="etsy-chips">
                      {arr(selBlock.colours).map((c, j) => <Dot key={j} c={colourOf(c)} size={12} />)}
                      {selBlock.starts_attended && <Chip>start attended</Chip>}
                      {arr(selBlock.swap_needed).length > 0 && <Chip tone="warn" icon="swap">load {arr(selBlock.swap_needed).map((sw) => (typeof sw === "string" ? sw : sw.name)).join(", ")}</Chip>}
                    </div>
                  </div>
                )}
                {selHere && sel?.kind === "day" && <HoursEditor key={sel.date} date={sel.date} cur={winsOf(sel.date)} onSave={(w) => { onOverride(sel.date, w); setSel(null); }} onClose={() => setSel(null)} />}
              </div>
            );
          })}
          <div className="etsy-gantt__key">
            <span><u className="etsy-win etsy-win--key" /> your hours</span>
            <span><u className="etsy-night etsy-night--key" /> away or asleep</span>
            <span><Icon n="flag" size={11} /> ship-by</span>
            <span><u className="etsy-nowkey" /> now</span>
            {lateCount === 0 && <span className="etsy-pos">all orders on time</span>}
          </div>
          <button className="etsy-toggle" onClick={() => setShowList(!showList)} aria-expanded={showList}>{showList ? "Hide" : "Show"} day-by-day list</button>
          {showList && <Agenda blocks={blocks} range={range} keyOf={keyOf} hueOfKey={hueOfKey} labelOf={labelOf} colourOf={colourOf} warns={warns} />}
        </>
      )}
    </Card>
  );
}

function HoursEditor({ date, cur, onSave, onClose }: { date: string; cur: { wins: Win[]; mine: boolean }; onSave: (w: Win[] | null) => void; onClose: () => void }) {
  const init = (cur.wins.length ? cur.wins : [{ start: "18:00", end: "22:00" }]).map((w) => ({ start: hhmm(minutesOf(w.start) ?? 0), end: hhmm(minutesOf(w.end) ?? 0) }));
  const [rows, setRows] = useState<Win[]>(init);
  const upd = (i: number, k: keyof Win, v: string) => setRows(rows.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  const ok = rows.every((r) => r.start && r.end);
  return (
    <div className="etsy-detail etsy-hours">
      <b>{dayLabel(date)}: when you can be at the printer</b>
      {rows.map((r, i) => (
        <div className="etsy-hours__row" key={i}>
          <input type="time" value={r.start} onChange={(e) => upd(i, "start", e.target.value)} aria-label="From" />
          <span>to</span>
          <input type="time" value={r.end} onChange={(e) => upd(i, "end", e.target.value)} aria-label="Until" />
          <button type="button" className="etsy-x" aria-label="Remove window" onClick={() => setRows(rows.filter((_, j) => j !== i))}>x</button>
        </div>
      ))}
      <div className="etsy-hours__act">
        {rows.length < 4 && <button type="button" className="ui-btn ui-btn--sm" onClick={() => setRows([...rows, { start: "12:00", end: "13:00" }])}>Add window</button>}
        <button type="button" className="ui-btn ui-btn--sm" disabled={!ok} onClick={() => onSave(rows.filter((r) => r.start && r.end))}>Save</button>
        {cur.mine && <button type="button" className="ui-btn ui-btn--sm" onClick={() => onSave(null)}>Back to usual</button>}
        <button type="button" className="ui-btn ui-btn--sm" onClick={onClose}>Close</button>
      </div>
      <small>Applies at next refresh. No window = away all day.</small>
    </div>
  );
}

function Agenda({ blocks, range, keyOf, hueOfKey, labelOf, colourOf, warns }: {
  blocks: Block[]; range: { w0: number; weeks: number }; keyOf: (b: Block) => string; hueOfKey: (k: string) => string; labelOf: (k: string) => string; colourOf: (c: unknown) => Colour; warns: { detail: string }[];
}) {
  const days = Array.from({ length: range.weeks * 7 }, (_, i) => range.w0 + i * DAY);
  return (
    <div className="etsy-sched">
      {warns.length > 0 && <ul className="etsy-notes">{warns.map((w, i) => <li key={i}>{w.detail}</li>)}</ul>}
      {days.map((d0) => {
        const d1 = d0 + DAY;
        const inDay = blocks.filter((b) => +new Date(b.start) < d1 && +new Date(b.end) > d0);
        if (!inDay.length) return null;
        return (
          <div key={d0} className="etsy-day">
            <div className="etsy-day__head"><b>{dayLabel(ymd(new Date(d0)))}</b></div>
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
