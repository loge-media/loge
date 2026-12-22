// A poster fetched for the browser: only a picture, never run as a page, and kept by the browser for a week.
import type { Context } from "hono";
import { fail } from "../http.ts";
import type { AppEnv } from "../services.ts";

export async function sendImage(c: Context<AppEnv>, res: Response): Promise<Response> {
  // Seerr names the type after the file ending, so its posters come as "image/jpg".
  const kind = /^image\/(jpe?g|png|webp)\b/i.exec(res.headers.get("content-type") ?? "")?.[1]?.toLowerCase();
  if (!res.ok || !kind) {
    await res.body?.cancel();
    return fail(c, "upstream-error", { detail: res.ok ? "type" : String(res.status) });
  }
  c.header("Content-Type", `image/${kind === "jpg" ? "jpeg" : kind}`);
  c.header("Cache-Control", "private, max-age=604800");
  c.header("Content-Security-Policy", "sandbox; default-src 'none'");
  const length = res.headers.get("content-length");
  if (length) c.header("Content-Length", length);
  return res.body ? c.body(res.body, 200) : c.body(null, 200);
}
