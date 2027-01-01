// Storage as connection dialogs: a folder on this host (folder picker), or a NAS: SMB (server + login → shares → the
// version that mounts → folders) or NFS (server → exports → version → folders). Every value stays editable under
// "Advanced"; then the write test as uid:gid.

import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { api, type Cfg, call, errText } from "../../lib/api.ts";
import { docs } from "../../lib/docs.ts";
import { FolderPicker, type Listing, normPath } from "../../ui/folder-picker.tsx";
import { Checks, Choice, Field, Notice, Spinner, Text } from "../../ui/form.tsx";
import { PageHead, Saved, usePage } from "../../ui/page.tsx";
import { Term } from "../../ui/term.tsx";

export const Route = createFileRoute("/_app/storage")({ component: StoragePage });

type Storage = NonNullable<Cfg["storage"]>;
type Kind = "local" | "smb" | "nfs";
/** what the NAS dialogs edit; both kinds share the server */
interface NasDraft {
  server: string;
  user: string;
  domain: string;
  share: string;
  export: string;
  smbVersion: string;
  nfsVersion: string;
}
type Folders = Pick<Storage, "media" | "downloads">;
type Secrets = { nasPassword: string } | undefined;

const foldersOf = (s: Storage): Folders => ({ media: s.media, downloads: s.downloads });
/** the default downloads folder, below the media folder */
const downloadsIn = (media: string) => (media ? `${media.replace(/\/+$/, "")}/downloads` : "");
const SYNOLOGY_GUIDE = docs("synology.md");
const listHost = (path: string) => call(api.browse.$get({ query: { path } }));
const listNas = (storage: Storage, secrets: Secrets, path: string, findVersion = false) =>
  call(api.storage.nas.list.$post({ json: { storage, secrets, path, findVersion } }));

function draftOf(init: Storage | undefined): NasDraft {
  const n = init?.nas;
  return {
    server: n?.server ?? "",
    user: n?.type === "smb" ? n.user : "",
    domain: n?.type === "smb" ? (n.domain ?? "") : "",
    share: n?.type === "smb" ? n.share : "",
    export: n?.type === "nfs" ? n.export : "",
    smbVersion: n?.type === "smb" ? n.version : "3.0",
    nfsVersion: n?.type === "nfs" ? n.version : "4.1",
  };
}

function StoragePage() {
  const page = usePage("/storage");
  const init = page.cfg.config.storage;
  const [kind, setKind] = useState<Kind>(init?.nas?.type ?? "local");
  // a path on this host means nothing on a share, so each side keeps its own folders; null: not chosen yet
  const [local, setLocal] = useState<Folders | null>(init && !init.nas ? foldersOf(init) : null);
  const [share, setShare] = useState<Folders>(init?.nas ? foldersOf(init) : { media: "/", downloads: "/downloads" });
  const [ids, setIds] = useState<Pick<Storage, "uid" | "gid"> | null>(init ? { uid: init.uid, gid: init.gid } : null);
  // until a folder on this host is chosen: the one that fits this host
  const suggest = useQuery({
    queryKey: ["storage-suggest"],
    queryFn: () => call(api.storage.suggest.$get()),
    enabled: kind === "local" && !local,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
  const suggested = kind === "local" && !local ? suggest.data : undefined;
  const suggestedOwner = suggested?.owner?.uid ? suggested.owner : undefined;
  const s: Storage = {
    ...(kind === "local"
      ? (local ?? { media: suggested?.media ?? "", downloads: downloadsIn(suggested?.media ?? "") })
      : share),
    ...(ids ?? suggestedOwner ?? { uid: 1000, gid: 1000 }),
  };
  // Loge on a Synology itself, as Docker there says; not known (yet): nothing is said about one
  const host = useQuery({
    queryKey: ["storage-host"],
    queryFn: () => call(api.storage.host.$get()),
    enabled: kind === "local",
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
  const synology = kind === "local" && !!host.data?.synology;
  const setFolders = kind === "local" ? setLocal : setShare;
  const [d, setD] = useState<NasDraft>(() => draftOf(init));
  const [pw, setPw] = useState("");
  /** bumped when the server or login changes, so the folder picker does not reuse another login's listings */
  const [login, setLoginEpoch] = useState(0);
  const [picker, setPicker] = useState<"media" | "downloads" | null>(null);
  const [testedKey, setTestedKey] = useState("");
  const [testedWhere, setTestedWhere] = useState("");
  const [err, setErr] = useState("");

  const storageFor = (k: Kind, nd: NasDraft): Storage => {
    const base = { media: s.media, downloads: s.downloads, uid: s.uid, gid: s.gid };
    if (k === "local") return base;
    if (k === "smb")
      return {
        ...base,
        nas: {
          type: "smb",
          server: nd.server.trim(),
          share: nd.share,
          user: nd.user,
          version: nd.smbVersion || "3.0",
          ...(nd.domain ? { domain: nd.domain } : {}),
        },
      };
    return {
      ...base,
      nas: { type: "nfs", server: nd.server.trim(), export: nd.export, version: nd.nfsVersion || "4.1" },
    };
  };
  const storage = () => storageFor(kind, d);
  const secrets: Secrets = kind === "smb" && pw ? { nasPassword: pw } : undefined;
  const savedLogin = init?.nas?.type === "smb" && init.nas.server === d.server.trim() && init.nas.user === d.user;
  const pwSaved = page.cfg.secrets.nas && savedLogin;

  // ---- the NAS dialogs: what the server offers, then the version that mounts
  const shares = useMutation({
    mutationFn: () =>
      call(
        api.storage.smb.shares.$post({
          json: { server: d.server.trim(), user: d.user, ...(d.domain ? { domain: d.domain } : {}), secrets },
        }),
      ),
  });
  const exports = useMutation({
    mutationFn: () => call(api.storage.nfs.exports.$post({ json: { server: d.server.trim() } })),
  });
  const probe = useMutation({
    mutationFn: (st: Storage) => listNas(st, secrets, "/", true),
    onSuccess: (r) => {
      setD((x) => (kind === "smb" ? { ...x, smbVersion: r.version } : { ...x, nfsVersion: r.version }));
      // NFS keeps the server's owners: run as the export's owner (cifs maps every file to uid:gid itself)
      if (kind === "nfs" && r.owner && r.owner.uid !== 0) setIds({ uid: r.owner.uid, gid: r.owner.gid });
    },
  });
  /** a changed server or login: what was listed for the old one no longer counts */
  const setLogin = (patch: Partial<NasDraft>) => {
    setD({ ...d, ...patch });
    setLoginEpoch((n) => n + 1);
    shares.reset();
    exports.reset();
    probe.reset();
  };
  const choose = (patch: Partial<NasDraft>) => {
    const nd = { ...d, ...patch };
    setD(nd);
    probe.mutate(storageFor(kind, nd));
  };

  // ---- the write test, then save
  const key = JSON.stringify([storage(), pw]);
  // the same without who the services run as: an owner the test suggested is about these folders only
  const place = JSON.stringify([{ ...storage(), uid: 0, gid: 0 }, pw]);
  const test = useMutation({
    mutationFn: (_at: { key: string; place: string }) =>
      call(api.storage.test.$post({ json: { storage: storage(), secrets } })),
    onSuccess: (_r, at) => {
      setTestedKey(at.key);
      setTestedWhere(at.place);
    },
  });
  const tested = test.data?.ok && testedKey === key;
  const owner = testedWhere === place ? test.data?.owner : null;
  const ready = kind === "local" ? !!s.media : !!d.server.trim() && !!(kind === "smb" ? d.share : d.export);

  const switchKind = (k: Kind) => {
    setKind(k);
    test.reset();
    probe.reset();
  };
  const save = async () => {
    setErr("");
    try {
      await call(api.config.$put({ json: { storage: storage(), secrets, step: page.next } }));
      await page.onSaved();
    } catch (e) {
      setErr(errText(e));
    }
  };
  const num = (v: string) => Math.max(0, Number.parseInt(v, 10) || 0);
  /** the downloads folder follows the media folder while it is the default one below it */
  const setMedia = (v: string, owner?: Listing["owner"]) => {
    const follows = s.downloads === downloadsIn(s.media);
    setFolders({ media: v, downloads: follows ? downloadsIn(v) : s.downloads });
    // a path typed below the suggested folder keeps that folder's owner
    const from = owner && owner.uid !== 0 && kind !== "smb" ? owner : s;
    setIds({ uid: from.uid, gid: from.gid });
  };
  /** only the downloads folder: the suggested media folder and its owner are taken with it */
  const setDownloads = (v: string) => {
    setFolders({ media: s.media, downloads: v });
    setIds({ uid: s.uid, gid: s.gid });
  };

  const where = kind === "local" ? "" : " on the share";
  const folders = (
    <div className="grid2">
      <Field
        label={`Media folder${where}`}
        hint={`${kind === "local" ? "" : "/ = the share itself. "}Films you already have belong in Movies/ below it, series in TV/. Loge makes these folders if they are not there.`}
      >
        <div className="row">
          <Text id="media" value={s.media} onChange={(v) => setMedia(v)} />
          <button type="button" id="browse" onClick={() => setPicker("media")} disabled={kind !== "local" && !ready}>
            Browse…
          </button>
        </div>
      </Field>
      <Field
        label={`Downloads folder${where}`}
        hint={
          <>
            Below the media folder, so finished downloads are hardlinked
            <Term id="hardlink" />, not copied: no extra space.
          </>
        }
      >
        <div className="row">
          <Text id="downloads" value={s.downloads} onChange={setDownloads} />
          <button type="button" onClick={() => setPicker("downloads")} disabled={kind !== "local" && !ready}>
            Browse…
          </button>
        </div>
      </Field>
    </div>
  );

  const suggesting = kind === "local" && !local && suggest.isPending;
  const nothingFound = kind === "local" && !local && !suggesting && !s.media;

  const nasLabel = kind === "smb" ? `//${d.server}/${d.share}` : `${d.server}:${d.export}`;
  const version = kind === "smb" ? d.smbVersion : d.nfsVersion;
  const picked = (
    <>
      {probe.isPending ? (
        <Notice>
          <Spinner /> Finding the {kind.toUpperCase()} version that mounts {nasLabel}…
        </Notice>
      ) : null}
      {probe.error ? <Notice kind="error">{errText(probe.error)}</Notice> : null}
      {probe.data ? (
        <Notice kind="ok">
          {nasLabel} mounts with {kind.toUpperCase()} {probe.data.version}
          {probe.data.free ? `, ${probe.data.free} free` : ""}
          {probe.data.dirs.length
            ? `; folders: ${probe.data.dirs.slice(0, 8).join(", ")}${probe.data.dirs.length > 8 ? ", …" : ""}`
            : ""}
          .
        </Notice>
      ) : null}
    </>
  );

  return (
    <>
      <PageHead title="Storage">
        Where films, series and downloads live. Service settings stay in Docker volumes on this host.
      </PageHead>
      <Saved show={page.saved} />
      <section className="card">
        <Choice
          name="kind"
          value={kind}
          onChange={switchKind}
          options={[
            {
              value: "local",
              label: "Folder on this host",
              hint: "a disk or a mount the machine Loge runs on already has; Loge on the NAS itself: this one",
            },
            {
              value: "smb",
              label: (
                <>
                  NAS via SMB
                  <Term id="smb" />
                </>
              ),
              hint: "Windows share, Synology, Unraid, …",
            },
            {
              value: "nfs",
              label: (
                <>
                  NAS via NFS
                  <Term id="nfs" />
                </>
              ),
              hint: "Linux/NAS export",
            },
          ]}
        />

        {synology ? (
          <small className="hint">
            Loge runs on a Synology here.{" "}
            <a id="synology-guide" href={SYNOLOGY_GUIDE} target="_blank" rel="noreferrer">
              What to choose here
            </a>
          </small>
        ) : null}
        {kind === "local" ? folders : null}
        {suggesting ? (
          <small className="hint">
            <Spinner /> Looking for a folder that fits this host…
          </small>
        ) : nothingFound ? (
          <Notice>
            <span id="choose-folder">
              {suggested?.root
                ? "Choose a shared folder of this NAS for films and series with Browse… If there is none yet, make one in the NAS's own settings first."
                : "Choose a folder for films and series with Browse…"}
            </span>
          </Notice>
        ) : null}

        {kind === "smb" ? (
          <>
            <h3>Connect to the NAS</h3>
            <div className="grid2">
              <Field label="Server" hint="Host name or IP address of the NAS.">
                <Text id="server" value={d.server} onChange={(v) => setLogin({ server: v })} placeholder="nas.local" />
              </Field>
              <Field label="User" hint="Empty for guest access.">
                <Text id="smbuser" value={d.user} onChange={(v) => setLogin({ user: v })} autoComplete="username" />
              </Field>
              <Field label="Password" hint={pwSaved ? "Saved. Leave empty to keep it." : undefined}>
                <Text
                  id="smbpass"
                  type="password"
                  value={pw}
                  onChange={(v) => {
                    setPw(v);
                    setLogin({});
                  }}
                  autoComplete="new-password"
                />
              </Field>
            </div>
            <div className="row">
              <button
                type="button"
                id="connect"
                disabled={!d.server.trim() || shares.isPending}
                onClick={() => shares.mutate()}
              >
                {shares.isPending ? (
                  <>
                    <Spinner /> Connecting…
                  </>
                ) : (
                  "Show shares"
                )}
              </button>
              {!shares.data && d.share ? (
                <small className="muted">
                  Share <b>{d.share}</b>, SMB {d.smbVersion}
                </small>
              ) : null}
            </div>
            {shares.error ? <Notice kind="error">{errText(shares.error)}</Notice> : null}
            {shares.data ? (
              shares.data.shares.length ? (
                <>
                  <h3>Pick the share</h3>
                  <Choice
                    name="share"
                    value={d.share}
                    onChange={(v) => choose({ share: v })}
                    options={shares.data.shares.map((x) => ({
                      value: x.name,
                      label: x.name,
                      hint: x.comment || undefined,
                    }))}
                  />
                </>
              ) : (
                <Notice kind="warn">This login sees no shares. Type the share's name under Advanced.</Notice>
              )
            ) : null}
            {picked}
            {d.share ? (
              <>
                <h3>Folders</h3>
                {folders}
              </>
            ) : null}
          </>
        ) : null}

        {kind === "nfs" ? (
          <>
            <h3>Connect to the NAS</h3>
            <div className="grid2">
              <Field label="Server" hint="Host name or IP address of the NAS.">
                <Text id="server" value={d.server} onChange={(v) => setLogin({ server: v })} placeholder="nas.local" />
              </Field>
            </div>
            <div className="row">
              <button
                type="button"
                id="connect"
                disabled={!d.server.trim() || exports.isPending}
                onClick={() => exports.mutate()}
              >
                {exports.isPending ? (
                  <>
                    <Spinner /> Asking…
                  </>
                ) : (
                  "Show exports"
                )}
              </button>
              {!exports.data && d.export ? (
                <small className="muted">
                  Export <b>{d.export}</b>, NFS {d.nfsVersion}
                </small>
              ) : null}
            </div>
            {exports.error ? (
              <>
                <Notice kind="warn">{errText(exports.error)}</Notice>
                <div className="grid2">
                  <Field label="Export">
                    <div className="row">
                      <Text
                        id="export"
                        value={d.export}
                        onChange={(v) => setD({ ...d, export: v })}
                        placeholder="/volume1/media"
                      />
                      <button type="button" disabled={!d.export.startsWith("/")} onClick={() => choose({})}>
                        Connect
                      </button>
                    </div>
                  </Field>
                </div>
              </>
            ) : null}
            {exports.data ? (
              exports.data.exports.length ? (
                <>
                  <h3>Pick the export</h3>
                  <Choice
                    name="export"
                    value={d.export}
                    onChange={(v) => choose({ export: v })}
                    options={exports.data.exports.map((x) => ({
                      value: x.path,
                      label: x.path,
                      hint: x.clients.length ? `for ${x.clients.join(", ")}` : undefined,
                    }))}
                  />
                </>
              ) : (
                <Notice kind="warn">The server lists no exports. Type the export path under Advanced.</Notice>
              )
            ) : null}
            {picked}
            {d.export ? (
              <>
                <h3>Folders</h3>
                {folders}
              </>
            ) : null}
          </>
        ) : null}

        {picker ? (
          <FolderPicker
            title={picker === "media" ? `Media folder${where}` : `Downloads folder${where}`}
            start={(picker === "media" ? s.media : s.downloads) || suggested?.root || "/"}
            source={kind === "local" ? "host" : JSON.stringify([storage().nas, login])}
            list={kind === "local" ? listHost : (path) => listNas(storage(), secrets, path)}
            onClose={() => setPicker(null)}
            onPick={(path, l) => {
              if (picker === "media")
                setMedia(normPath(path), kind === "local" || kind === "nfs" ? l?.owner : undefined);
              else setDownloads(normPath(path));
              setPicker(null);
            }}
          />
        ) : null}

        <details className="advanced" open={s.uid !== 1000 || s.gid !== 1000}>
          <summary>
            Advanced: {kind === "local" ? "" : `${nasLabel}, ${kind.toUpperCase()} ${version}, `}runs as {s.uid}:{s.gid}
          </summary>
          {kind !== "local" ? (
            <div className="grid2">
              {kind === "smb" ? (
                <>
                  <Field label="Share">
                    <Text id="share" value={d.share} onChange={(v) => setD({ ...d, share: v })} placeholder="media" />
                  </Field>
                  <Field label="Domain" hint="Only for a NAS in a Windows domain.">
                    <Text id="domain" value={d.domain} onChange={(v) => setLogin({ domain: v })} />
                  </Field>
                </>
              ) : (
                <Field label="Export">
                  <Text
                    id="export-adv"
                    value={d.export}
                    onChange={(v) => setD({ ...d, export: v })}
                    placeholder="/volume1/media"
                  />
                </Field>
              )}
              <Field
                label={`${kind.toUpperCase()} version`}
                hint="Found when you pick the share; change it only if the NAS needs another."
              >
                <select
                  id="version"
                  value={version}
                  onChange={(e) =>
                    setD(kind === "smb" ? { ...d, smbVersion: e.target.value } : { ...d, nfsVersion: e.target.value })
                  }
                >
                  {(kind === "smb" ? ["3.1.1", "3.0", "2.1", "2.0"] : ["4.2", "4.1", "4", "3"]).map((v) => (
                    <option key={v} value={v}>
                      {v}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
          ) : null}
          <div className="grid2">
            <Field label="UID">
              <Text id="uid" type="number" value={s.uid} onChange={(v) => setIds({ uid: num(v), gid: s.gid })} />
            </Field>
            <Field label="GID">
              <Text id="gid" type="number" value={s.gid} onChange={(v) => setIds({ uid: s.uid, gid: num(v) })} />
            </Field>
          </div>
          <small className="hint">
            Files are written as this user
            <Term id={synology ? "uidgidSynology" : "uidgid"} />.{" "}
            {kind === "smb"
              ? "On SMB the NAS checks the login; files show up as this user."
              : "Picking a folder fills in its owner."}
          </small>
        </details>
      </section>

      {test.data ? (
        <Notice kind={test.data.ok ? "ok" : "error"}>
          <Checks lines={test.data.lines} />
        </Notice>
      ) : null}
      {test.data?.warning ? (
        <Notice kind="warn">
          <span id="shared-root">{test.data.warning}</span>
        </Notice>
      ) : null}
      {test.data?.loose ? (
        <Notice kind="warn">
          <span id="loose-films">{test.data.loose}</span>
        </Notice>
      ) : null}
      {owner && (owner.text || (owner.uidgid && owner.uidgid !== `${s.uid}:${s.gid}`)) ? (
        <Notice kind="warn">
          {owner.text ? <p id="foreign-owner">{owner.text}</p> : null}
          {owner.uidgid && owner.uidgid !== `${s.uid}:${s.gid}` ? (
            <button
              type="button"
              id="use-owner"
              onClick={() => {
                const [uid, gid] = (owner.uidgid ?? "").split(":").map(Number);
                if (uid !== undefined && gid !== undefined && !Number.isNaN(uid) && !Number.isNaN(gid))
                  setIds({ uid, gid });
              }}
            >
              Run Loge as {owner.uidgid}
            </button>
          ) : null}
        </Notice>
      ) : null}
      {test.error ? <Notice kind="error">{errText(test.error)}</Notice> : null}
      {err ? <Notice kind="error">{err}</Notice> : null}
      <div className="actions">
        {/* one button: test first; once the test passed (for exactly these values) it continues */}
        <button
          type="button"
          id="save"
          className="primary"
          disabled={test.isPending || !ready}
          onClick={tested ? save : () => test.mutate({ key, place })}
        >
          {test.isPending ? (
            <>
              <Spinner /> Testing…
            </>
          ) : tested ? (
            page.saveLabel
          ) : (
            "Test"
          )}
        </button>
      </div>
      {!ready ? (
        <small className="hint end">
          {kind === "local"
            ? "Choose a media folder first."
            : `Connect to the NAS and pick ${kind === "smb" ? "a share" : "an export"} first.`}
        </small>
      ) : !tested && !test.isPending ? (
        <small className="hint end">Loge first checks that it can write there, then you can continue.</small>
      ) : null}
    </>
  );
}
