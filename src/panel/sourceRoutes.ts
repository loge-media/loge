import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { parse } from "yaml";
import { z } from "zod";
import { downloadsAdopted } from "../config.ts";
import { checkDebrid } from "../debrid.ts";
import { DEBRID_SERVICES, debridService } from "../debridServices.ts";
import { http } from "../http.ts";
import { indexerFits, sourceLanguages } from "../sources.ts";
import { catalog as aioCatalog } from "../wire/aiostreams.ts";
import { arrClient } from "../wire/arr.ts";
import type { Known } from "../wire/indexers.ts";
import { type Env, type Routes, S, v } from "./routes.ts";

interface IndexerDef {
  name: string;
  definitionName?: string;
  description?: string;
  privacy?: string;
  protocol?: string;
  language?: string;
  supportsSearch?: boolean;
  capabilities?: { categories?: { id: number }[] };
  fields?: {
    name: string;
    label?: string;
    type?: string;
    helpText?: string;
    value?: unknown;
    advanced?: boolean;
    hidden?: string;
    selectOptions?: { value: unknown; name: string }[];
  }[];
}

/** Debrid services rdt-client can download through (its Provider setting). */
const RDT_PROVIDERS = DEBRID_SERVICES.map((s) => s.id);

interface DebridDef {
  name?: string;
  signUpText?: string;
  credentials?: { id: string; description?: string }[];
}

interface AddonDef {
  ID: string;
  NAME: string;
  DESCRIPTION?: string;
  SUPPORTED_RESOURCES: string[];
  SUPPORTED_SERVICES?: string[];
  SUPPORTED_STREAM_TYPES?: string[];
  DISABLED?: { disabled?: boolean; reason?: string } | null;
  OPTIONS?: { id: string; name?: string; type?: string; description?: string; required?: boolean; default?: unknown }[];
}

export function sourceRoutes({ need, ctxFor, store, desired, requireUser, native }: Routes) {
  return (
    new Hono<Env>()
      // ---------------------------------------------------------------- sources: catalogs from the running services
      .get("/catalog/indexers", requireUser, async (c) => {
        const cfg = need();
        if (!cfg.plugins.includes("downloads")) throw new HTTPException(409, { message: "downloads are off" });
        if (downloadsAdopted(cfg) && !cfg.adopt.prowlarr)
          throw new HTTPException(409, {
            message: "your own Sonarr and Radarr get their indexers from you, not from Loge",
          });
        const p = arrClient(await ctxFor(cfg), "prowlarr");
        const [schema, have] = await Promise.all([
          p.get<IndexerDef[]>("/indexer/schema"),
          p.get<{ id?: number; added?: string; definitionName?: string; name: string }[]>("/indexer"),
        ]);
        const added = Object.values(store.get<Record<string, Known>>("prowlarr.added") ?? {});
        const ofLoge = (h: { id?: number; added?: string }) =>
          added.some((k) => !!k.loge && k.loge.id === h.id && k.loge.added === h.added);
        const byLoge = new Set(
          have.filter(ofLoge).flatMap((h) => [h.definitionName?.toLowerCase(), h.name.toLowerCase()]),
        );
        const installed = new Set(have.flatMap((h) => [h.definitionName?.toLowerCase(), h.name.toLowerCase()]));
        const langs = sourceLanguages(cfg);
        return c.json(
          schema.map((s) => ({
            name: s.definitionName ?? s.name,
            title: s.name,
            description: s.description ?? "",
            privacy: s.privacy ?? "public",
            protocol: s.protocol ?? "",
            language: s.language ?? "",
            fit: indexerFits(
              {
                protocol: s.protocol ?? "",
                privacy: s.privacy ?? "public",
                language: s.language ?? "",
                categories: s.capabilities?.categories?.map((x) => x.id) ?? [],
                search: s.supportsSearch !== false,
                text: `${s.name} ${s.description ?? ""}`,
              },
              langs,
              cfg.content,
            ),
            installed: installed.has((s.definitionName ?? s.name).toLowerCase()) || installed.has(s.name.toLowerCase()),
            /** Loge added it, so unticking removes it again */
            byLoge: byLoge.has((s.definitionName ?? s.name).toLowerCase()) || byLoge.has(s.name.toLowerCase()),
            fields: (s.fields ?? [])
              .filter(
                (f) =>
                  !f.advanced &&
                  !f.hidden &&
                  ["textbox", "password", "checkbox", "select", "number"].includes(f.type ?? "") &&
                  !/^(baseUrl|baseSettings|torrentBaseSettings|seedRatio)/i.test(f.name),
              )
              .map((f) => ({
                name: f.name,
                label: f.label ?? f.name,
                type: f.type ?? "textbox",
                help: f.helpText ?? "",
                value: (f.value ?? null) as string | number | boolean | null,
                options: f.selectOptions?.map((o) => ({ value: o.value as number, name: o.name })) ?? null,
              })),
          })),
        );
      })
      .get("/catalog/addons", requireUser, async (c) => {
        const cfg = need();
        if (!cfg.plugins.includes("streaming")) throw new HTTPException(409, { message: "streaming is off" });
        // the desktop's wizard can get here while AIOStreams is still starting
        await native?.ready("aiostreams");
        const s = await aioCatalog(await ctxFor(cfg));
        const presets = s.presets as unknown as AddonDef[];
        return c.json({
          // Services that only need an API key; with downloads only those rdt-client can download through.
          debrid: Object.entries(s.services as Record<string, DebridDef | undefined>)
            .filter(([id, v]) => {
              const creds = (v?.credentials ?? []).map((x) => x.id);
              if (creds.length !== 1 || creds[0] !== "apiKey") return false;
              return !cfg.plugins.includes("downloads") || RDT_PROVIDERS.includes(id);
            })
            .map(([id, v]) => debridService(id, v)),
          addons: presets
            // AIOStreams keeps removed or broken add-ons in its catalog, marked DISABLED; they cannot be saved
            .filter((p) => p.SUPPORTED_RESOURCES.includes("stream") && !p.DISABLED?.disabled)
            .map((p) => ({
              id: p.ID,
              name: p.NAME,
              description: String(p.DESCRIPTION ?? ""),
              services: p.SUPPORTED_SERVICES ?? [],
              types: p.SUPPORTED_STREAM_TYPES ?? [],
              options: (p.OPTIONS ?? [])
                .filter((o) => o.required && (o.default === undefined || o.default === null) && o.type !== "socials")
                .map((o) => ({
                  id: o.id,
                  name: o.name ?? o.id,
                  type: o.type ?? "string",
                  description: o.description ?? "",
                })),
            })),
        });
      })
      .post(
        "/sources/debrid",
        requireUser,
        v(
          "json",
          z.object({
            provider: z.string().min(1).max(40),
            name: z.string().max(60),
            key: z.string().max(500).optional(),
          }),
        ),
        async (c) => {
          const b = c.req.valid("json");
          // no key typed: the saved one, if it belongs to this service
          const saved =
            store.hasSecret("debrid.key") && desired.current()?.sources.debrid?.provider === b.provider
              ? store.secret("debrid.key")
              : undefined;
          return c.json(await checkDebrid(b.provider, b.name || b.provider, b.key?.trim() || saved));
        },
      )
      .post(
        "/sources/import",
        requireUser,
        v("json", z.object({ url: z.url().optional(), text: z.string().max(1_000_000).optional() })),
        async (c) => {
          const b = c.req.valid("json");
          let text = b.text ?? "";
          if (b.url) {
            const u = new URL(b.url);
            if (u.protocol !== "https:" && u.protocol !== "http:")
              throw new HTTPException(400, { message: "http(s) URLs only" });
            const res = await http(u.toString(), { timeoutMs: 10_000, headers: { Accept: "*/*" } });
            if (res.status !== 200) throw new HTTPException(502, { message: `${u.host} answered ${res.status}` });
            text = res.text.slice(0, 1_000_000);
          }
          let raw: unknown;
          try {
            raw = parse(text);
          } catch (e) {
            throw new HTTPException(400, { message: `not YAML/JSON: ${(e as Error).message}` });
          }
          const obj = (raw && typeof raw === "object" && "sources" in raw ? raw.sources : raw) ?? {};
          const parsed = S.sources.safeParse(obj);
          if (!parsed.success)
            throw new HTTPException(400, {
              message: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
            });
          // A shared preset never carries a debrid account; that choice stays the user's.
          return c.json({ indexers: parsed.data.indexers, streamAddons: parsed.data.streamAddons });
        },
      )
  );
}
