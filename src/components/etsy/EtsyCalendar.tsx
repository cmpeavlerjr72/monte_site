// src/components/etsy/EtsyCalendar.tsx: the print schedule as a week calendar (v3, 2026-12-07; v4 drag-to-move). 7 day columns (Mon-Sun) x 24 h in
// ONE view, weeks stacked down to the latest ship-by date. Print blocks are bars coloured by order; the owner's windows (when he can
// clear the bed or swap spools) are a lit band, the rest of the day is muted. Tap a block for details, tap a day to edit its windows
// (writes state.availability_overrides; the PC merges them on the next refresh).
// v4: blocks can be moved. Mouse: press and drag. Touch: long-press, then drag (plain swipes still scroll). Phone alternative: tap a block,
// "Move", pick a quick start or a time. A drop writes state.schedule_pins[plate_id] = {start, at}; the PC re-plans on its next sync and the
// feed echoes the pin in schedule.pins, which ends the "pending" look.
import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as RPointerEvent } from "react";
import { Card } from "../ui";
import { arr, section, dayLabel, timeLabel, mins, orderHue, shortWho, warnsOf, spoolsOf, type Feed, type Order, type Block, type EtsyState, type Colour } from "./etsyData";
import { Dot, Missing, Icon, Chip, countdown } from "./EtsyBits";

const DAY = 86400000;
const MIN = 60000;
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const startOfDay = (t: number) => new Date(t).setHours(0, 0, 0, 0);
const mondayOf = (t: number) => { const d = new Date(startOfDay(t)); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return +d; };
const WD = ["M", "T", "W", "T", "F", "S", "S"];
type Win = { start: string; end: string };
type PBlock = Block & { _pending?: boolean };
type Drag = { id: string; startMs: number | null; durMs: number; reason: string | null; x: number; y: number };

/** "HH:MM" or an ISO time to minutes since midnight (null if unreadable). */
function minutesOf(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const m = v.match(/(\d{1,2}):(\d{2})/);
  return m ? Math.min(1440, Number(m[1]) * 60 + Number(m[2])) : null;
}
const hhmm = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const clock = (m: number) => { const h = Math.floor(m / 60) % 24, mm = m % 60; return `${h % 12 || 12}${mm ? ":" + String(mm).padStart(2, "0") : ""}${h < 12 ? "a" : "p"}`; };
const localIso = (ms: number) => { const d = new Date(ms); return `${ymd(d)}T${hhmm(d.getHours() * 60 + d.getMinutes())}`; };
const clockMs = (ms: number) => { const d = new Date(ms); return clock(d.getHours() * 60 + d.getMinutes()); };
const timeFull = (ms: number) => new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

export function ScheduleSection({ feed, orders, hues, now, st, onOverride, onPin }: {
  feed: Feed; orders: Order[]; hues: Map<string, number>; now: number; st: EtsyState; onOverride: (date: string, w: Win[] | null) => void;
  onPin: (plateId: string, start: string | null) => void;
}) {
  const sc = section(feed, "schedule");
  const feedBlocks: Block[] = useMemo(() => arr(sc?.blocks).filter((b) => b?.start && b?.end && !isNaN(+new Date(b.start)) && !isNaN(+new Date(b.end))), [sc]);
  const snapMin = Number(sc?.draft_rules?.snap_minutes) > 0 ? Math.round(Number(sc.draft_rules.snap_minutes)) : 15;
  const coMin = Number.isFinite(Number(sc?.draft_rules?.changeover_minutes)) && sc?.draft_rules?.changeover_minutes != null ? Math.max(0, Number(sc.draft_rules.changeover_minutes)) : 15;

  // What the PC has applied: schedule.pins echo (object keyed by plate id, or a list), else a block flagged pinned at the pin's time.
  const echo = useMemo(() => {
    const m = new Map<string, string>();
    const p = sc?.pins;
    if (Array.isArray(p)) p.forEach((x: any) => x?.plate_id && m.set(String(x.plate_id), String(x.start ?? "").slice(0, 16)));
    else if (p && typeof p === "object") Object.entries(p).forEach(([k, v]: [string, any]) => m.set(k, String(typeof v === "string" ? v : v?.start ?? "").slice(0, 16)));
    return m;
  }, [sc]);
  const pinsSt = st.schedule_pins || {}, unpinSt = st.schedule_unpin || [];
  // Blocks as the page shows them: your not-yet-applied pins win over the feed's position.
  const blocks: PBlock[] = useMemo(() => feedBlocks.map((b): PBlock => {
    const id = b.plate_id ? String(b.plate_id) : "";
    const pin = id ? pinsSt[id] : undefined;
    if (pin) {
      const echoed = echo.get(id) === pin.start || (b.pinned && String(b.start).slice(0, 16) === pin.start);
      if (!echoed) {
        const s = +new Date(pin.start), dur = +new Date(b.end) - +new Date(b.start);
        return { ...b, start: pin.start, end: localIso(s + dur), pinned: true, pin_conflict: null, _pending: true };
      }
    }
    if (id && unpinSt.includes(id) && (echo.has(id) || b.pinned)) return { ...b, pinned: false, _pending: true };
    return b;
  }), [feedBlocks, echo, pinsSt, unpinSt]);
  const replan = blocks.some((b) => b._pending);
  const warns = warnsOf(sc?.warnings);
  const hexByName = useMemo(() => new Map(spoolsOf(feed).filter((x) => x.hex).map((x) => [x.name.toLowerCase(), x.hex as string])), [feed]);
  const colourOf = (c: unknown): Colour => {
    const o: Colour = typeof c === "string" ? { name: c } : ((c as Colour) || {});
    return o.hex ? o : { ...o, hex: hexByName.get(String(o.name || "").toLowerCase()) ?? null };
  };
  const [sel, setSel] = useState<{ kind: "block"; i: number } | { kind: "day"; date: string } | { kind: "waste"; date: string; i: number } | null>(null);
  const [showList, setShowList] = useState(false);
  const [moving, setMoving] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);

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
  const wastedByDate = useMemo(() => {
    const m = new Map<string, { start: string; end: string; why: string; i: number }[]>();
    arr(sc?.windows_wasted).forEach((w: any, i: number) => { if (w?.date) m.set(String(w.date), [...(m.get(String(w.date)) || []), { start: String(w.start ?? ""), end: String(w.end ?? ""), why: String(w.why ?? ""), i }]); });
    return m;
  }, [sc]);
  const used = Number(sc?.windows_used), total = Number(sc?.windows_total);
  const hasMeter = Number.isFinite(used) && Number.isFinite(total) && total > 0 && sc?.windows_used != null;

  /** Why a start is not allowed for this plate (null = fine): inside one of that day's windows, not in the past, clear of pinned/running blocks. */
  const check = (id: string, startMs: number, durMs: number): string | null => {
    if (startMs < Date.now() - MIN) return "That time has passed";
    const date = ymd(new Date(startMs));
    const m = (startMs - +new Date(date + "T00:00")) / MIN;
    const inWin = winsOf(date).wins.some((w) => {
      const a = minutesOf(w.start), b0 = minutesOf(w.end);
      if (a == null || b0 == null) return false;
      return m >= a - 0.01 && m <= (b0 <= a ? 1440 : b0) + 0.01;
    });
    if (!inWin) return "Not in one of your windows";
    for (const o of blocks) {
      if (String(o.plate_id ?? "") === id || !(o.running || o.pinned)) continue;
      const os = +new Date(o.start), oe = +new Date(o.end), nm = String(o.name || o.plate_id || "a plate").slice(0, 22);
      if (startMs < oe && startMs + durMs > os) return `Overlaps ${nm}`;
      if (startMs < oe + coMin * MIN && startMs + durMs + coMin * MIN > os) return `Needs ${coMin} min from ${nm}`;
    }
    return null;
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

  // ---- drag ----------------------------------------------------------------------------------------------------------
  const live = useRef({ blocks, check, snapMin, coMin, winsOf, onPin });
  live.current = { blocks, check, snapMin, coMin, winsOf, onPin };
  const dr = useRef<{ id: string; pid: number; touch: boolean; x0: number; y0: number; x: number; y: number; active: boolean; grab: number; dur: number; from: number; timer: number; scroll: number; last: Drag | null } | null>(null);
  const suppress = useRef(false);
  const toastT = useRef(0);
  const say = (m: string) => { setToast(m); window.clearTimeout(toastT.current); toastT.current = window.setTimeout(() => setToast(null), 2600); };

  /** Where the pointer would drop: which column, snapped start (with a magnet to window starts and the edges of neighbouring blocks), and why not. */
  const target = (x: number, y: number): Drag => {
    const d = dr.current!, L = live.current;
    let best: HTMLElement | null = null, bd = 1e9;
    document.querySelectorAll<HTMLElement>(".etsy-cal__col[data-date]").forEach((c) => {
      const r = c.getBoundingClientRect();
      const dd = (x < r.left ? r.left - x : x > r.right ? x - r.right : 0) + (y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0);
      if (dd < bd) { bd = dd; best = c; }
    });
    const base = { id: d.id, durMs: d.dur, x, y };
    if (!best || bd > 36) return { ...base, startMs: null, reason: "Drop it on a day" };
    const col = best as HTMLElement, r = col.getBoundingClientRect(), date = col.dataset.date!;
    const d0 = +new Date(date + "T00:00");
    const pt = d0 + Math.max(0, Math.min(1, (y - r.top) / r.height)) * DAY;
    const grid = L.snapMin * MIN;
    let s = d0 + Math.round((pt - d.grab - d0) / grid) * grid;
    const cands: number[] = [];
    L.blocks.forEach((o) => {
      if (String(o.plate_id ?? "") === d.id) return;
      cands.push(Math.ceil((+new Date(o.end) + L.coMin * MIN) / MIN) * MIN, Math.floor((+new Date(o.start) - L.coMin * MIN - d.dur) / MIN) * MIN);
    });
    L.winsOf(date).wins.forEach((w) => { const a = minutesOf(w.start), b0 = minutesOf(w.end); if (a != null) cands.push(d0 + a * MIN); if (b0 != null) cands.push(d0 + b0 * MIN); });
    let md = 10 * MIN + 1;
    cands.forEach((c) => { if (Math.abs(c - (pt - d.grab)) < md && Math.abs(c - s) <= 10 * MIN) { md = Math.abs(c - (pt - d.grab)); s = c; } });
    return { ...base, startMs: s, reason: L.check(d.id, s, d.dur) };
  };
  const stop = () => {
    const d = dr.current;
    if (d) { window.clearTimeout(d.timer); window.clearInterval(d.scroll); }
    dr.current = null;
    window.removeEventListener("pointermove", onMove); window.removeEventListener("pointerup", onUp); window.removeEventListener("pointercancel", onCancel); window.removeEventListener("keydown", onKey);
    document.body.classList.remove("etsy-dragging");
    setDrag(null);
  };
  const activate = () => {
    const d = dr.current; if (!d || d.active) return;
    d.active = true; suppress.current = true;
    document.body.classList.add("etsy-dragging");
    try { navigator.vibrate?.(12); } catch { /* not on every phone */ }
    d.scroll = window.setInterval(() => {   // near the top or bottom edge: scroll the page so another week row can be reached
      const dd = dr.current; if (!dd?.active) return;
      const dy = dd.y < 90 ? -14 : dd.y > window.innerHeight - 90 ? 14 : 0;
      if (dy) { window.scrollBy(0, dy); const t = target(dd.x, dd.y); dd.last = t; setDrag(t); }
    }, 16);
    const t = target(d.x, d.y); d.last = t; setDrag(t);
  };
  const onMove = (e: PointerEvent) => {
    const d = dr.current; if (!d || e.pointerId !== d.pid) return;
    const far = Math.hypot(e.clientX - d.x0, e.clientY - d.y0);
    d.x = e.clientX; d.y = e.clientY;
    if (!d.active) {
      if (d.touch ? far > 10 : far > 4) { if (d.touch) stop(); else activate(); }
      return;
    }
    const t = target(e.clientX, e.clientY); d.last = t; setDrag(t);
  };
  const onUp = (e: PointerEvent) => {
    const d = dr.current; if (!d || e.pointerId !== d.pid) return;
    const t = d.active ? d.last : null, id = d.id, from = d.from;
    stop();
    if (d.active) window.setTimeout(() => { suppress.current = false; }, 0);
    if (!t) return;
    if (t.startMs == null || t.reason) { say(t.reason || "Can't drop there"); return; }
    if (Math.abs(t.startMs - from) < MIN) return;
    live.current.onPin(id, localIso(t.startMs));
  };
  const onCancel = () => { stop(); window.setTimeout(() => { suppress.current = false; }, 0); };
  const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onCancel(); };
  const down = (e: RPointerEvent<HTMLButtonElement>, b: PBlock) => {
    if ((e.pointerType === "mouse" && e.button !== 0) || !b.plate_id || b.running || dr.current) return;
    const col = e.currentTarget.parentElement as HTMLElement, r = col.getBoundingClientRect();
    const d0 = +new Date(col.dataset.date + "T00:00");
    const pt = d0 + ((e.clientY - r.top) / r.height) * DAY, s0 = +new Date(b.start);
    const x0 = e.clientX, y0 = e.clientY;
    const touch = e.pointerType !== "mouse";
    dr.current = { id: String(b.plate_id), pid: e.pointerId, touch, x0, y0, x: x0, y: y0, active: false, grab: pt - s0, dur: +new Date(b.end) - s0, from: s0, timer: 0, scroll: 0, last: null };
    if (touch) dr.current!.timer = window.setTimeout(activate, 380);
    window.addEventListener("pointermove", onMove); window.addEventListener("pointerup", onUp); window.addEventListener("pointercancel", onCancel); window.addEventListener("keydown", onKey);
  };
  useEffect(() => {
    const stopScroll = (e: TouchEvent) => { if (dr.current?.active && e.cancelable) e.preventDefault(); };
    window.addEventListener("touchmove", stopScroll, { passive: false });
    return () => { window.removeEventListener("touchmove", stopScroll); document.body.classList.remove("etsy-dragging"); };
  }, []);

  const today = ymd(new Date(now));
  const lateCount = warns.filter((w) => w.level === "late").length;
  const selBlock = sel?.kind === "block" ? blocks[sel.i] : null;

  /** Quick places to put the selected plate: the first free start in each coming window, and right after the next few plates. */
  const quick = (b: PBlock): { label: string; startMs: number }[] => {
    const id = String(b.plate_id ?? ""), dur = +new Date(b.end) - +new Date(b.start);
    const out: { label: string; startMs: number; kind: "win" | "after" }[] = [];
    const word = (ms: number) => {
      const date = ymd(new Date(ms)), h = new Date(ms).getHours();
      const t1 = new Date(now); t1.setDate(t1.getDate() + 1);
      if (date === today) return h >= 17 ? "Tonight" : "Today";
      if (date === ymd(t1) && h >= 6) return "Tomorrow";
      return new Date(ms).toLocaleDateString("en-US", { weekday: "short" });
    };
    const grid = snapMin * MIN;
    for (let k = 0; k < 10 && out.length < 6; k++) {
      const dd = new Date(startOfDay(now)); dd.setDate(dd.getDate() + k);
      const date = ymd(dd), d0 = +dd;
      for (const w of winsOf(date).wins) {
        const a = minutesOf(w.start), b0 = minutesOf(w.end);
        if (a == null || b0 == null) continue;
        const e = b0 <= a ? 1440 : b0;
        for (let t = d0 + a * MIN; t <= d0 + e * MIN; t += grid) {
          if (check(id, t, dur) == null) { out.push({ label: `${word(t)} ${timeFull(t)}`, startMs: t, kind: "win" }); break; }
        }
      }
    }
    blocks.filter((o) => String(o.plate_id ?? "") !== id && +new Date(o.end) > now).sort((x, y) => +new Date(x.end) - +new Date(y.end)).slice(0, 8).forEach((o) => {
      const t = Math.ceil((+new Date(o.end) + coMin * MIN) / MIN) * MIN;
      if (out.length < 10 && !out.some((q) => q.startMs === t) && check(id, t, dur) == null) out.push({ label: `After ${String(o.name || o.plate_id).split(":")[0].slice(0, 16).trim()}: ${word(t)} ${timeFull(t)}`, startMs: t, kind: "after" });
    });
    return out.sort((x, y) => (x.kind === y.kind ? x.startMs - y.startMs : x.kind === "win" ? -1 : 1)).slice(0, 9);
  };

  return (
    <Card title="Print schedule" kicker={blocks.length ? `${blocks.length} plates` : undefined}>
      {warns.length > 0 && <div className="etsy-chips etsy-chips--warns">{warns.map((w, i) => <Chip key={i} tone={w.level === "late" ? "neg" : w.level === "warn" ? "warn" : "info"} title={w.detail}>{w.short}</Chip>)}</div>}
      {!blocks.length || !range ? <Missing what="Schedule" why={sc?.error} /> : (
        <>
          {(hasMeter || replan) && (
            <div className="etsy-meter">
              {hasMeter && (
                <span className="etsy-meter__bar" title={`${used} of ${total} windows start a plate`}>
                  <span className="etsy-lab">Windows used</span>
                  <i><u style={{ width: `${Math.min(100, (used / total) * 100)}%` }} /></i>
                  <b>{used}/{total}</b>
                </span>
              )}
              {replan && <Chip tone="info" icon="swap">re-plans within 15 min</Chip>}
            </div>
          )}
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
            const selHere = (selBlock && idx.some(({ i }) => sel?.kind === "block" && sel.i === i)) || ((sel?.kind === "day" || sel?.kind === "waste") && dates.some((d) => ymd(d) === sel.date));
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
                        <div className={`etsy-cal__col${drag ? " is-dragging" : ""}`} data-date={date}>
                          {wins.map((w, i) => {
                            const a = minutesOf(w.start), b0 = minutesOf(w.end);
                            if (a == null || b0 == null) return null;
                            const b = b0 <= a ? 1440 : b0;
                            return <u key={i} className="etsy-win" style={{ top: `${(a / 1440) * 100}%`, height: `${((b - a) / 1440) * 100}%` }} title={`You: ${clock(a)} to ${clock(b)}`} />;
                          })}
                          {(wastedByDate.get(date) || []).map((w) => {
                            const a = minutesOf(w.start), b0 = minutesOf(w.end);
                            if (a == null || b0 == null) return null;
                            const b = b0 <= a ? 1440 : b0, on = sel?.kind === "waste" && sel.date === date && sel.i === w.i;
                            return <button type="button" key={`w${w.i}`} className={`etsy-win--wasted${on ? " is-sel" : ""}`} style={{ top: `${(a / 1440) * 100}%`, height: `${((b - a) / 1440) * 100}%` }}
                              aria-label={`Unused window ${clock(a)} to ${clock(b)}: ${w.why}`} onClick={() => setSel(on ? null : { kind: "waste", date, i: w.i })} />;
                          })}
                          {[6, 12, 18].map((h) => <u key={h} className="etsy-cal__tick" style={{ top: `${(h / 24) * 100}%` }} />)}
                          {flags.length > 0 && <u className="etsy-cal__ship" style={{ color: hueOfKey(flags[0]) }} />}
                          {idx.map(({ b, i }) => {
                            const s = Math.max(+new Date(b.start), d0), e = Math.min(+new Date(b.end), d1);
                            if (e <= s) return null;
                            const top = ((s - d0) / DAY) * 100, hgt = Math.max(1.4, ((e - s) / DAY) * 100);
                            const hue = hueOfKey(keyOf(b));
                            const on = sel?.kind === "block" && sel.i === i;
                            const lifted = drag?.id === String(b.plate_id ?? "");
                            const grey = replan && !b._pending && !b.pinned && !b.running;
                            const movable = Boolean(b.plate_id) && !b.running;
                            return (
                              <button type="button" key={i}
                                className={`etsy-cal__blk${b.running ? " is-running" : ""}${(b as any).estimate ? " is-est" : ""}${on ? " is-sel" : ""}${movable ? " is-movable" : ""}${lifted ? " is-lifted" : ""}${b._pending ? " is-pending" : ""}${grey ? " is-replan" : ""}${b.pinned ? " is-pinned" : ""}`}
                                style={{ top: `${top}%`, height: `${hgt}%`, background: hue } as CSSProperties}
                                onPointerDown={(e) => down(e, b)} onContextMenu={(e) => { if (movable) e.preventDefault(); }}
                                onClick={() => { if (suppress.current) return; setMoving(false); setSel(on ? null : { kind: "block", i }); }}
                                aria-label={`${b.name || b.plate_id}, ${timeLabel(b.start)} to ${timeLabel(b.end)}${b.pinned ? ", pinned" : ""}${b._pending ? ", pending re-plan" : ""}`}>
                                <span>{b.name || b.plate_id}</span>
                                {b.pinned && <em className="etsy-cal__pin"><Icon n="pin" size={9} /></em>}
                                {b.pin_conflict && <em className="etsy-cal__conf" title={b.pin_conflict}><Icon n="warn" size={9} /></em>}
                              </button>
                            );
                          })}
                          {drag && drag.startMs != null && (() => {
                            const s = Math.max(drag.startMs, d0), e = Math.min(drag.startMs + drag.durMs, d1);
                            if (e <= s) return null;
                            return <span className={`etsy-cal__ghost${drag.reason ? " is-bad" : ""}`} style={{ top: `${((s - d0) / DAY) * 100}%`, height: `${Math.max(1.4, ((e - s) / DAY) * 100)}%` }}><span>{clockMs(drag.startMs)}</span></span>;
                          })()}
                          {date === today && <span className="etsy-now etsy-now--cal" style={{ top: `${((now - d0) / DAY) * 100}%` }} />}
                        </div>
                      </div>
                    );
                  })}
                </div>
                {selHere && sel?.kind === "block" && selBlock && (
                  <div className="etsy-detail etsy-detail--sheet" style={{ "--order": hueOfKey(keyOf(selBlock)) } as CSSProperties}>
                    <div className="etsy-detail__top">
                      <span><b>{selBlock.name || selBlock.plate_id}</b> <small>{labelOf(keyOf(selBlock))}</small></span>
                      <button type="button" className="etsy-x" aria-label="Close" onClick={() => { setSel(null); setMoving(false); }}>x</button>
                    </div>
                    <div className="etsy-fine">{dayLabel(selBlock.start)} {timeLabel(selBlock.start)} to {dayLabel(selBlock.end)} {timeLabel(selBlock.end)} · {mins(selBlock.minutes ?? Math.round((+new Date(selBlock.end) - +new Date(selBlock.start)) / 60000))}</div>
                    <div className="etsy-chips">
                      {arr(selBlock.colours).map((c, j) => <Dot key={j} c={colourOf(c)} size={12} />)}
                      {selBlock.running && <Chip tone="pos" icon="play">running now</Chip>}
                      {selBlock.pinned && <Chip tone="info" icon="pin">pinned</Chip>}
                      {selBlock._pending && <Chip tone="info" icon="swap">re-plans within 15 min</Chip>}
                      {selBlock.starts_attended && <Chip>start attended</Chip>}
                      {selBlock.idle_before_min != null && selBlock.idle_before_min > 0 && <Chip title="Printer idle before this plate">idle {mins(selBlock.idle_before_min)} before</Chip>}
                      {arr(selBlock.swap_needed).length > 0 && <Chip tone="warn" icon="swap">load {arr(selBlock.swap_needed).map((sw) => (typeof sw === "string" ? sw : sw.name)).join(", ")}</Chip>}
                      {selBlock.pin_conflict && <Chip tone="warn" icon="warn">{selBlock.pin_conflict}</Chip>}
                    </div>
                    {selBlock.why && <p className="etsy-why">{selBlock.why}</p>}
                    {selBlock.plate_id && !selBlock.running && !moving && (
                      <div className="etsy-hours__act">
                        <button type="button" className="ui-btn ui-btn--sm" onClick={() => setMoving(true)}><Icon n="move" size={13} /> Move</button>
                        {selBlock.pinned && <button type="button" className="ui-btn ui-btn--sm" onClick={() => { onPin(String(selBlock.plate_id), null); setSel(null); }}>Unpin</button>}
                      </div>
                    )}
                    {selBlock.plate_id && !selBlock.running && moving && (
                      <MovePanel key={selBlock.plate_id} block={selBlock} choices={quick(selBlock)} snapMin={snapMin}
                        check={(ms) => check(String(selBlock.plate_id), ms, +new Date(selBlock.end) - +new Date(selBlock.start))}
                        onPick={(ms) => { onPin(String(selBlock.plate_id), localIso(ms)); setMoving(false); setSel(null); }} onCancel={() => setMoving(false)} />
                    )}
                  </div>
                )}
                {selHere && sel?.kind === "waste" && (() => {
                  const w = (wastedByDate.get(sel.date) || []).find((x) => x.i === sel.i);
                  return w ? (
                    <div className="etsy-detail etsy-detail--sheet">
                      <div className="etsy-detail__top"><b>{dayLabel(sel.date)}: unused window</b><button type="button" className="etsy-x" aria-label="Close" onClick={() => setSel(null)}>x</button></div>
                      <div className="etsy-fine">{w.start} to {w.end}</div>
                      <p className="etsy-why">{w.why || "No plate starts in this window."}</p>
                    </div>
                  ) : null;
                })()}
                {selHere && sel?.kind === "day" && <HoursEditor key={sel.date} date={sel.date} cur={winsOf(sel.date)} onSave={(w) => { onOverride(sel.date, w); setSel(null); }} onClose={() => setSel(null)} />}
              </div>
            );
          })}
          <div className="etsy-gantt__key">
            <span><u className="etsy-win etsy-win--key" /> your hours</span>
            {wastedByDate.size > 0 && <span><u className="etsy-win--wasted etsy-win--wkey" /> unused window</span>}
            <span><u className="etsy-night etsy-night--key" /> away or asleep</span>
            <span><Icon n="flag" size={11} /> ship-by</span>
            <span><Icon n="pin" size={11} /> pinned</span>
            <span><u className="etsy-nowkey" /> now</span>
            {lateCount === 0 && <span className="etsy-pos">all orders on time</span>}
          </div>
          <p className="etsy-fine etsy-hint">Drag a plate to move it (touch: hold, then drag).</p>
          <button className="etsy-toggle" onClick={() => setShowList(!showList)} aria-expanded={showList}>{showList ? "Hide" : "Show"} day-by-day list</button>
          {showList && <Agenda blocks={blocks} range={range} keyOf={keyOf} hueOfKey={hueOfKey} labelOf={labelOf} colourOf={colourOf} warns={warns} />}
          {drag && (
            <div className={`etsy-dragtip${drag.reason ? " is-bad" : ""}`} style={{ left: Math.max(8, Math.min(window.innerWidth - 8, drag.x)), top: Math.max(8, drag.y - 64) }}>
              {drag.startMs != null && <b>{new Date(drag.startMs).toLocaleDateString("en-US", { weekday: "short" })} {timeFull(drag.startMs)} to {timeFull(drag.startMs + drag.durMs)}</b>}
              <span>{drag.reason || "Drop to move"}</span>
            </div>
          )}
          {toast && <div className="etsy-toast" role="status"><Chip tone="neg" icon="warn">{toast}</Chip></div>}
        </>
      )}
    </Card>
  );
}

/** "Move" in the details sheet: quick starts (first free start per window, right after other plates) and a time picker. */
function MovePanel({ block, choices, snapMin, check, onPick, onCancel }: {
  block: PBlock; choices: { label: string; startMs: number }[]; snapMin: number; check: (ms: number) => string | null; onPick: (ms: number) => void; onCancel: () => void;
}) {
  const [val, setVal] = useState(() => localIso(+new Date(block.start)));
  const ms = +new Date(val);
  const bad = Number.isFinite(ms) ? check(ms) : "Pick a time";
  return (
    <div className="etsy-move">
      <span className="etsy-lab">Move to</span>
      <div className="etsy-chips etsy-move__quick">
        {choices.length === 0 && <small>No free start in the coming windows.</small>}
        {choices.map((c) => <button type="button" key={c.startMs} className="etsy-pick" onClick={() => onPick(c.startMs)}>{c.label}</button>)}
      </div>
      <div className="etsy-hours__row">
        <input type="datetime-local" step={snapMin * 60} value={val} onChange={(e) => setVal(e.target.value)} aria-label="Start time" />
        <button type="button" className="ui-btn ui-btn--sm" disabled={Boolean(bad)} onClick={() => onPick(ms)}>Set</button>
      </div>
      {bad && <div><Chip tone="warn" icon="warn">{bad}</Chip></div>}
      <div className="etsy-hours__act"><button type="button" className="ui-btn ui-btn--sm" onClick={onCancel}>Back</button></div>
    </div>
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
