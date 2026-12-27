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
  return res.body ? c.body(whileThere(res.body, c.req.raw.signal), 200) : c.body(null, 200);
}

/**
 * The same body, ending quietly once the browser has gone, such as to another page before its posters were through. The
 * fetch ends with the browser's signal and fails with its reason, which the web server would log as an error. Any other
 * failure stays one.
 */
function whileThere(body: ReadableStream<Uint8Array>, gone: AbortSignal): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(ctl) {
        try {
          const next = await reader.read();
          if (next.done) ctl.close();
          else ctl.enqueue(next.value);
        } catch (err) {
          if (gone.aborted) ctl.close();
          else ctl.error(err);
        }
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
}
