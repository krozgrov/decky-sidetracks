import { CSSProperties, useEffect, useState } from "react";
import { checkDestination, imageCleared, safeImageUrl } from "../lib/urlPolicy";

/**
 * Artwork comes from podcast feeds, which anyone can write, and Steam's browser fetches it from
 * the Deck. So it is shown only once its host is known to lead to the public internet: Apple's
 * CDN and recently checked hosts at once, others after the backend's lookup. Until then (or if
 * the host leads into the home network) the grey placeholder stays.
 */
export function Artwork({ src, size = 48, style }: { src?: string; size?: number; style?: CSSProperties }) {
  const safe = safeImageUrl(src);
  const [href, setHref] = useState(() => (imageCleared(safe) ? safe : ""));
  useEffect(() => {
    if (imageCleared(safe)) {
      setHref(safe);
      return;
    }
    setHref("");
    if (!safe) return;
    let current = true;
    checkDestination(safe)
      .then(() => current && setHref(safe))
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [safe]);
  return (
    <div
      style={{
        width: size,
        height: size,
        minWidth: size,
        borderRadius: 6,
        backgroundColor: "#2a2d34",
        backgroundImage: href ? `url("${href}")` : undefined,
        backgroundSize: "cover",
        backgroundPosition: "center",
        ...style,
      }}
    />
  );
}

export function TwoLine({ title, subtitle }: { title: string; subtitle?: string }) {
  const clip: CSSProperties = { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };
  return (
    <div style={{ display: "flex", flexDirection: "column", minWidth: 0, flex: 1, textAlign: "left" }}>
      <div style={{ ...clip, fontSize: 14 }}>{title}</div>
      {subtitle ? <div style={{ ...clip, fontSize: 12, opacity: 0.65 }}>{subtitle}</div> : null}
    </div>
  );
}
