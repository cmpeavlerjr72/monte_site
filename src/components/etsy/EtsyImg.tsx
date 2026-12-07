// src/components/etsy/EtsyImg.tsx: pictures on the /etsy page. The feed holds image KEYS; the server adds short-lived signed
// URLs (feed.image_urls) for the private bucket. Dev preview maps a key to /__etsy_preview__/img/<key>.jpg. Lazy, tap to enlarge.
import { createContext, useContext, useEffect, useState, type CSSProperties } from "react";

export type ImgLookup = (key: string | null | undefined) => string | null;
export const ImgCtx = createContext<ImgLookup>(() => null);

export function makeImgLookup(feed: any, preview: boolean): ImgLookup {
  const urls: Record<string, string> = feed && typeof feed.image_urls === "object" && feed.image_urls ? feed.image_urls : {};
  return (key) => {
    if (!key || typeof key !== "string") return null;
    if (/^https:\/\/i\.etsystatic\.com\//.test(key)) return key;   // an Etsy-hosted thumbnail may arrive as a plain URL
    if (preview) return `/__etsy_preview__/img/${encodeURIComponent(key)}.jpg`;
    if (urls[key]) return urls[key];
    return null;
  };
}

/** One picture: lazy, fixed box (no layout jump), tap to enlarge. Without a picture it shows `fallback` (or an empty tile). */
export function Pic({ k, alt, className = "", style, fallback, zoom = true }: {
  k?: string | null; alt: string; className?: string; style?: CSSProperties; fallback?: React.ReactNode; zoom?: boolean;
}) {
  const lookup = useContext(ImgCtx);
  const src = lookup(k);
  const [big, setBig] = useState(false);
  const [bad, setBad] = useState(false);
  useEffect(() => { setBad(false); }, [src]);
  useEffect(() => {
    if (!big) return;
    const f = (e: KeyboardEvent) => { if (e.key === "Escape") setBig(false); };
    window.addEventListener("keydown", f);
    return () => window.removeEventListener("keydown", f);
  }, [big]);
  if (!src || bad) return <div className={`etsy-pic etsy-pic--empty ${className}`} style={style} aria-hidden="true">{fallback}</div>;
  return (
    <>
      <button type="button" className={`etsy-pic ${className}`} style={style} onClick={zoom ? (e) => { e.stopPropagation(); setBig(true); } : undefined} aria-label={zoom ? `Enlarge: ${alt}` : alt} disabled={!zoom}>
        <img src={src} alt={alt} loading="lazy" decoding="async" onError={() => setBad(true)} />
      </button>
      {big && (
        <div className="etsy-lightbox" role="dialog" aria-label={alt} onClick={() => setBig(false)}>
          <img src={src} alt={alt} />
          <span className="etsy-lightbox__cap">{alt}</span>
        </div>
      )}
    </>
  );
}
