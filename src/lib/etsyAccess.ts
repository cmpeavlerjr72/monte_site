// src/lib/etsyAccess.ts: is the signed-in account the shop owner? Drives the header "Etsy" button, like simbookAccess.ts does for
// Sim Book. The SERVER decides (GET /api/etsy/me answers {owner} from its owner-uid list); the client never knows the uids.
// One small request per signed-in user per session; a "no" is re-asked after 5 minutes.

import { useEffect, useState } from "react";
import { getAccessToken, useSession } from "./supabase";

const memo = new Map<string, Promise<boolean>>();

function ownerFor(uid: string): Promise<boolean> {
  const hit = memo.get(uid);
  if (hit) return hit;
  const p = (async () => {
    try {
      const jwt = await getAccessToken();
      const r = await fetch("/api/etsy/me", { headers: { authorization: `Bearer ${jwt}` }, cache: "no-store" });
      if (!r.ok) return false;
      return Boolean((await r.json())?.owner);
    } catch {
      return false;
    }
  })();
  p.then((ok) => { if (!ok) setTimeout(() => memo.delete(uid), 5 * 60_000); });
  memo.set(uid, p);
  return p;
}

export function useEtsyOwner(): boolean {
  const { session } = useSession();
  const uid = session?.user?.id ?? "";
  const [owner, setOwner] = useState(false);
  useEffect(() => {
    if (!uid) { setOwner(false); return; }
    let alive = true;
    ownerFor(uid).then((a) => { if (alive) setOwner(a); });
    return () => { alive = false; };
  }, [uid]);
  return owner;
}
