// Fetches a shared sources preset from a link the admin pasted.
import { HTTPException } from "hono/http-exception";
import { http, isHtml, TooLargeError } from "../http.ts";

const MAX_BYTES = 1_000_000;
const MAX_REDIRECTS = 5;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** The text behind `url`. Share links usually redirect, so up to 5 redirects are followed, all within `timeoutMs`. */
export async function fetchPreset(url: string, timeoutMs = 10_000): Promise<string> {
  const end = Date.now() + timeoutMs;
  let at = new URL(url);
  for (let hop = 0; ; hop++) {
    if (at.protocol !== "https:" && at.protocol !== "http:")
      throw new HTTPException(400, {
        message: hop ? `the link leads to a ${at.protocol} address; http(s) URLs only` : "http(s) URLs only",
      });
    const res = await http(at.href, {
      timeoutMs: Math.max(1, end - Date.now()),
      maxBytes: MAX_BYTES,
      headers: { Accept: "*/*" },
    }).catch((e: Error) => {
      if (e instanceof TooLargeError) throw new HTTPException(502, { message: `${at.host}: ${e.message}` });
      if (e.name === "TimeoutError")
        throw new HTTPException(504, { message: `${at.host} did not answer within ${timeoutMs / 1000} seconds` });
      const cause = e.cause instanceof Error ? e.cause.message : "";
      throw new HTTPException(502, { message: `${at.host}: ${cause || e.message}` });
    });
    const location = res.headers.get("location");
    if (REDIRECTS.has(res.status) && location) {
      if (hop === MAX_REDIRECTS)
        throw new HTTPException(502, { message: `${at.host}: more than ${MAX_REDIRECTS} redirects` });
      if (!URL.canParse(location, at.href))
        throw new HTTPException(502, { message: `${at.host} redirects to an invalid address` });
      at = new URL(location, at);
      continue;
    }
    if (res.status !== 200) throw new HTTPException(502, { message: `${at.host} answered ${res.status}` });
    // a sign-in page, or the page around a file instead of the file
    if (isHtml(res.text, res.headers.get("content-type")))
      throw new HTTPException(502, { message: `${at.host} answered with a web page, not a file` });
    return res.text;
  }
}
