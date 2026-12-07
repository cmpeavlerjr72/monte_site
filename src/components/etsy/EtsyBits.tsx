// src/components/etsy/EtsyBits.tsx: small shared pieces of the /etsy page (dots, icons, chips, rings, ship-by countdown).
import type { ReactNode } from "react";
import { safeHex, type Colour } from "./etsyData";

/* ------------------------------------------------------------------ bits -- */
export const Dot = ({ c, size = 12 }: { c: Colour | { hex?: string | null; name?: string | null }; size?: number }) => (
  <span className="etsy-dot" title={c.name || ""} style={{ width: size, height: size, background: safeHex(c.hex) || "transparent" }} />
);
export const Missing = ({ what, why }: { what: string; why?: string | null }) => (
  <div className="etsy-missing">{why ? `${what}: ${why}` : `${what} is not in the feed yet.`}</div>
);
export type IconName = "check" | "redo" | "undo" | "info" | "swap" | "flag" | "play" | "ring" | "x" | "waste" | "chev" | "pin" | "move" | "warn";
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
  pin: <><path d="M9 3h6l-1 6 3 3H7l3-3z" /><path d="M12 12v9" /></>,
  move: <><path d="M12 3v18M3 12h18" /><path d="M9 6l3-3 3 3M9 18l3 3 3-3M6 9l-3 3 3 3M18 9l3 3-3 3" /></>,
  warn: <><path d="M12 3l10 18H2z" /><path d="M12 10v5" /><path d="M12 18v.2" /></>,
};
export const Icon = ({ n, size = 16 }: { n: IconName; size?: number }) => (
  <svg className="etsy-ico" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">{PATHS[n]}</svg>
);
export const Chip = ({ tone = "neutral", icon, children, title }: { tone?: "neutral" | "warn" | "neg" | "pos" | "info"; icon?: IconName; children: ReactNode; title?: string }) => (
  <span className={`etsy-chip etsy-chip--${tone}`} title={title}>{icon && <Icon n={icon} size={12} />}{children}</span>
);
export function Ring({ pct, size = 60, stroke = 7, tone = "pos", children }: { pct: number; size?: number; stroke?: number; tone?: string; children?: ReactNode }) {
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
export function countdown(shipBy: string | null, now: number): { label: string; tone: "pos" | "warn" | "neg"; hours: number } | null {
  if (!shipBy) return null;
  const end = new Date(shipBy.slice(0, 10) + "T23:59:00").getTime();
  if (isNaN(end)) return null;
  const h = (end - now) / 3600000;
  if (h < 0) return { label: `${Math.max(1, Math.ceil(-h / 24))}d late`, tone: "neg", hours: h };
  if (h < 24) return { label: `${Math.max(1, Math.round(h))}h`, tone: "neg", hours: h };
  return { label: `${Math.floor(h / 24)}d`, tone: h < 72 ? "warn" : "pos", hours: h };
}
