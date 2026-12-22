// Image addresses from the server are relative (`/jf/Items/<id>/Images/<Type>?tag=…`); the SPA adds the size.

function withParams(url: string, params: string): string {
  return `${url}${url.includes("?") ? "&" : "?"}${params}`;
}

export function sized(url: string | null | undefined, width: number, quality = 82): string | undefined {
  if (!url) return undefined;
  // Seerr's posters (`/api/requests/image/w342/…`) come in fixed sizes already.
  if (!url.startsWith("/jf/")) return url;
  return withParams(url, `maxWidth=${width}&quality=${quality}`);
}

export function srcSet(url: string | null | undefined, widths: number[], quality = 82): string | undefined {
  if (!url?.startsWith("/jf/")) return undefined;
  return widths.map((w) => `${sized(url, w, quality)} ${w}w`).join(", ");
}
