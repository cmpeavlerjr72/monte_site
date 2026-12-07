// src/pages/Etsy.tsx: OWNER-ONLY Etsy shop dashboard at /etsy (2026-12-07).
//
// No nav entry. Same Supabase sign-in as the Sim Book; the server (server/etsy.ts) answers 401 signed out and 403 for
// any account that is not an owner uid, so this page holds no data of its own. The PC pushes feed.json to private
// storage; the page writes plate marks, order notes and to-dos back to state.json (the PC reads them on its next build).
//
// DEV PREVIEW: `VITE_ETSY_PREVIEW=1 vite dev` renders from /__etsy_preview__/feed.json with an in-memory state, no
// sign-in. Guarded by import.meta.env.DEV, so it is compiled out of every production build.

import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useSession, supabaseEnabled } from "../lib/supabase";
import { deskFetch } from "../lib/deskAccess";
import AuthPanel from "../components/AuthPanel";
import { PageHeader } from "../components/ui";
import { TopStrip, FilamentSection, AdsSection, ListingsSection, TodoSection } from "../components/etsy/EtsyParts";
import { PnlSection } from "../components/etsy/EtsyPnl";
import { OrdersSection } from "../components/etsy/EtsyOrders";
import { ScheduleSection } from "../components/etsy/EtsyCalendar";
import { ImgCtx, makeImgLookup } from "../components/etsy/EtsyImg";
import { EMPTY_STATE, ordersOf, orderIndex, section, type EtsyState, type Feed } from "../components/etsy/etsyData";
import "../styles/etsy.css";

const PREVIEW = import.meta.env.DEV && import.meta.env.VITE_ETSY_PREVIEW === "1";

export default function Etsy() {
  const { session, loading } = useSession();
  const [feed, setFeed] = useState<Feed | null>(null);
  const [st, setSt] = useState<EtsyState>(EMPTY_STATE);
  const [err, setErr] = useState<string | null>(null);
  const [denied, setDenied] = useState(false);
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const latest = useRef(st); latest.current = st;
  const feedRef = useRef<Feed | null>(null); feedRef.current = feed;
  const authed = PREVIEW || Boolean(session);

  const load = useCallback(async () => {
    try {
      if (PREVIEW) {
        const r = await fetch("/__etsy_preview__/feed.json", { cache: "no-store" });
        setFeed(await r.json()); setErr(null); return;
      }
      const f = await deskFetch<Feed>("/api/etsy/feed");
      setFeed(f); setErr(null); setNow(Date.now());
    } catch (e: any) {
      const m = String(e?.message || e);
      if (/private|owner/i.test(m)) setDenied(true); else setErr(m);
    }
  }, []);
  useEffect(() => {
    if (!authed) return;
    load();
    if (!PREVIEW) deskFetch<EtsyState>("/api/etsy/state").then((s) => setSt({ ...EMPTY_STATE, ...s })).catch(() => {});
    const t = setInterval(load, 5 * 60_000);
    const tick = setInterval(() => setNow(Date.now()), 60_000);
    return () => { clearInterval(t); clearInterval(tick); };
  }, [authed, load]);

  /** Optimistic: show the change now, save the whole state after the previous save finished (so saves never cross). */
  const commit = useCallback((next: EtsyState) => {
    setSt(next); latest.current = next;
    if (PREVIEW) { // dev preview: no server, but still send the PUT so tests can watch the body
      fetch("/api/etsy/state", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(next) }).catch(() => {});
      return;
    }
    chain.current = chain.current.then(async () => {
      try {
        await deskFetch("/api/etsy/state", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(latest.current) });
        setSaveErr(null);
      } catch (e: any) { setSaveErr(String(e?.message || "Couldn't save. Your change is on this screen only.")); }
    });
  }, []);
  const onMark = useCallback((id: string, status: string | null) => {
    const marks = { ...latest.current.plate_marks };
    if (status) marks[id] = { status, at: new Date().toISOString() }; else delete marks[id];
    commit({ ...latest.current, plate_marks: marks });
  }, [commit]);
  const onPart = useCallback((key: string, qty: number | null) => {
    const marks = { ...latest.current.part_marks };
    if (qty == null) delete marks[key]; else marks[key] = qty;
    commit({ ...latest.current, part_marks: marks });
  }, [commit]);
  const onOverride = useCallback((date: string, wins: { start: string; end: string }[] | null) => {
    const ov = { ...latest.current.availability_overrides };
    if (wins) ov[date] = wins; else delete ov[date];
    commit({ ...latest.current, availability_overrides: ov });
  }, [commit]);
  /** Drag or "Move": pin a plate at a start ("YYYY-MM-DDTHH:MM", local); null releases it. The PC re-plans from state on its next sync. */
  const onPin = useCallback((id: string, start: string | null) => {
    const cur = latest.current;
    const pins = { ...cur.schedule_pins };
    // keep unpin ids only while the feed still shows the plate pinned (the PC drops them once it has applied them)
    const sc = section(feedRef.current, "schedule");
    const live = new Set<string>([...(Array.isArray(sc?.pins) ? sc.pins.map((x: any) => String(x?.plate_id)) : Object.keys(sc?.pins || {})),
      ...((sc?.blocks || []) as any[]).filter((b) => b?.pinned).map((b) => String(b.plate_id))]);
    let un = (cur.schedule_unpin || []).filter((x) => x !== id && live.has(x));
    if (start) pins[id] = { start, at: new Date().toISOString() }; else { delete pins[id]; un = [...un, id]; }
    commit({ ...cur, schedule_pins: pins, schedule_unpin: un.slice(-100) });
  }, [commit]);
  const onNote = useCallback((id: string, text: string) => {
    const notes = { ...latest.current.order_notes };
    if (text.trim()) notes[id] = text; else delete notes[id];
    commit({ ...latest.current, order_notes: notes });
  }, [commit]);

  if (!PREVIEW) {
    if (!supabaseEnabled) return <div className="ui-card">This page needs accounts enabled on this build.</div>;
    if (loading) return <div className="ui-card">Loading…</div>;
    if (!session) return (
      <div className="etsy-page">
        <h1>Shop dashboard</h1>
        <p className="etsy-fine">Private. Sign in with the owner account.</p>
        <AuthPanel prompt="Sign in to the shop dashboard" />
      </div>
    );
    if (denied) return (
      <div className="etsy-page"><h1>Shop dashboard</h1><p className="etsy-fine">This page is private. <Link to="/">Back to the site</Link></p></div>
    );
  }
  if (!feed) return <div className="ui-card">{err ? <span className="etsy-err">{err}</span> : "Loading the shop feed…"}</div>;

  const orders = ordersOf(feed);
  const hues = orderIndex(orders);
  return (
    <ImgCtx.Provider value={makeImgLookup(feed, PREVIEW)}>
    <div className="etsy-page">
      <PageHeader kicker="Private" title="Shop dashboard" sub={section(feed, "shop")?.name || "Etsy shop"}
        actions={<button className="ui-btn" onClick={load}>Refresh</button>} />
      <meta name="robots" content="noindex" />
      {err && <div className="etsy-err">Couldn't refresh: {err}</div>}
      {saveErr && <div className="etsy-err">{saveErr}</div>}
      <TopStrip feed={feed} orders={orders} now={now} />
      <OrdersSection orders={orders} st={st} now={now} hues={hues} onNote={onNote} onMark={onMark} onPart={onPart} error={section(feed, "orders")?.error} />
      <PnlSection feed={feed} st={st} onChange={(p) => commit({ ...latest.current, ...p })} />
      <ScheduleSection feed={feed} orders={orders} hues={hues} now={now} st={st} onOverride={onOverride} onPin={onPin} />
      <FilamentSection feed={feed} />
      <AdsSection feed={feed} orders={orders} />
      <ListingsSection feed={feed} />
      <TodoSection st={st} onChange={(todos) => commit({ ...latest.current, todos })} />
    </div>
    </ImgCtx.Provider>
  );
}
