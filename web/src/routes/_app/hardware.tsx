// Hardware: what the host offers for Jellyfin transcoding. On the first run the best option found is picked; the user can
// change it, and a choice once saved stays.
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { api, call, errText } from "../../lib/api.ts";
import { Choice, Notice, Spinner } from "../../ui/form.tsx";
import { PageHead, Saved, usePage } from "../../ui/page.tsx";
import { Term } from "../../ui/term.tsx";

export const Route = createFileRoute("/_app/hardware")({ component: HardwarePage });

type T = "none" | "vaapi" | "qsv" | "nvenc";
const LABEL: Record<T, string> = {
  none: "No hardware transcoding (CPU)",
  qsv: "Intel Quick Sync (QSV)",
  vaapi: "VA-API (Intel/AMD)",
  nvenc: "NVIDIA NVENC",
};
const TERM = { qsv: "qsv", vaapi: "vaapi", nvenc: "nvenc" } as const;
const HINT: Record<T, string> = {
  none: "Works everywhere. Fine for one device at a time; several TVs converting at once can stutter.",
  qsv: "The Intel chip's video engine: fast and light.",
  vaapi: "Uses the graphics chip too. On Intel, pick it only if Quick Sync gives playback errors.",
  nvenc: "Uses the NVIDIA card.",
};

function HardwarePage() {
  const page = usePage("/hardware");
  const hw = useQuery({ queryKey: ["hardware"], queryFn: () => call(api.hardware.$get()) });
  // a value the user saved; on the first run the config's own is only the schema default ("none")
  const chosen = page.chose("hardware") || !page.wizard ? page.cfg.config.hardware?.transcode : undefined;
  const [t, setT] = useState<T | undefined>(chosen);
  const [err, setErr] = useState("");
  const best: T = hw.data?.options[0] ?? "none";
  const value: T = t ?? chosen ?? best;
  const adopted = !!page.cfg.config.adopt?.jellyfin;
  const save = async () => {
    try {
      await call(api.config.$put({ json: { hardware: { transcode: value }, step: page.next } }));
      await page.onSaved();
    } catch (e) {
      setErr(errText(e));
    }
  };
  return (
    <>
      <PageHead title="Hardware">
        A graphics chip lets Jellyfin convert films for devices that cannot play the original
        <Term id="transcoding" />.
      </PageHead>
      <Saved show={page.saved} />
      <section className="card">
        {hw.isPending ? (
          <p>
            <Spinner /> Looking for GPUs…
          </p>
        ) : null}
        {hw.error ? (
          <>
            <Notice kind="error">{errText(hw.error)}</Notice>
            <p id="hw-failed">
              Loge could not look for a graphics chip. You can go on with "{LABEL[value]}" and come back to this page
              later.
            </p>
            <button type="button" className="link" onClick={() => hw.refetch()}>
              Detect again
            </button>
          </>
        ) : null}
        {hw.data ? (
          <>
            <ul className="checks">
              {hw.data.gpus.map((g) => (
                <li key={g.node} className="ok">
                  {g.vendor.toUpperCase()} {g.node} ({g.driver || "no driver"})
                </li>
              ))}
              {hw.data.nvidia.driver ? (
                <li className={hw.data.nvidia.toolkit ? "ok" : "bad"}>
                  NVIDIA driver {hw.data.nvidia.driver}, container toolkit{" "}
                  {hw.data.nvidia.toolkit ? "present" : "missing"}
                </li>
              ) : null}
            </ul>
            {hw.data.notes.map((n) => (
              <Notice key={n}>
                {n}
                {/NVIDIA/.test(n) && !hw.data.nvidia.toolkit ? <Term id="toolkit" /> : null}
              </Notice>
            ))}
            {adopted ? (
              <Notice>
                You use your own Jellyfin: Loge leaves its transcoding settings as they are. This choice applies only to
                a Jellyfin that Loge creates.
              </Notice>
            ) : null}
            {chosen === undefined && best !== "none" ? (
              <p className="muted" id="hw-auto">
                Loge picked {LABEL[best]} for the {best === "nvenc" ? "NVIDIA card" : "graphics chip"} it found. Change
                it if you know better.
              </p>
            ) : null}
            <Choice
              name="transcode"
              value={value}
              onChange={setT}
              options={(["none", ...hw.data.options] as T[]).map((o) => ({
                value: o,
                label: (
                  <>
                    {LABEL[o]}
                    {o !== "none" ? <Term id={TERM[o]} /> : null}
                    {o === best && o !== "none" ? <span className="muted"> · recommended</span> : null}
                  </>
                ),
                hint:
                  o === "vaapi" && !hw.data.options.includes("qsv") ? "Uses the AMD or Intel graphics chip." : HINT[o],
              }))}
            />
            <button type="button" className="link" onClick={() => hw.refetch()}>
              Detect again
            </button>
          </>
        ) : null}
      </section>
      {err ? <Notice kind="error">{err}</Notice> : null}
      <div className="actions">
        <button type="button" id="save" className="primary" disabled={hw.isPending} onClick={save}>
          {page.saveLabel}
        </button>
      </div>
    </>
  );
}
