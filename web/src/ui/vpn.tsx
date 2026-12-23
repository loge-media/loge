// Sources, without a debrid account: do torrents go through the user's VPN or over the server's own connection? With a VPN
// the page leads through provider, subscription and login, like the debrid steps next to it (src/vpnProviders.ts knows
// what each provider wants). What is typed is checked here the way the server checks it.
import { useState } from "react";
import {
  COUNTRIES,
  COUNTRY_IDS,
  type Country,
  VPN_PROVIDERS,
  type VpnLoginIn,
  vpnLoginProblem,
  vpnProvider,
} from "../../../src/vpnProviders.ts";
import { Choice, Field, Notice, Text } from "./form.tsx";
import { Icon } from "./icon.tsx";
import { Term } from "./term.tsx";

export interface VpnState {
  use: "vpn" | "direct" | undefined;
  provider: string;
  country: Country;
  login: VpnLoginIn;
}

const typed = (l: VpnLoginIn) => Object.values(l).some((x) => !!x?.trim());

/** Why this cannot be saved yet, or undefined. `saved`: the provider whose login the server has. */
export function vpnMissing(v: VpnState, saved: string | null | undefined): string | undefined {
  if (!v.use) return "Choose how Loge downloads.";
  if (v.use === "direct") return undefined;
  if (!v.provider) return "Pick your VPN provider.";
  if (saved === v.provider && !typed(v.login)) return undefined;
  const problem = vpnLoginProblem(v.provider, v.login);
  return problem && `${problem}.`;
}

/** The parts of a config save: the login only when one was typed. */
export const vpnPatch = (v: VpnState) => ({
  sources: v.use === "vpn" ? { vpn: { provider: v.provider as "other", country: v.country } } : {},
  secrets: v.use === "vpn" && typed(v.login) ? { vpnLogin: v.login } : {},
});

function FileField(p: { id: string; label: string; accept: string; set: boolean; onText: (t: string) => void }) {
  const [name, setName] = useState("");
  return (
    <Field label={p.label}>
      <input
        id={p.id}
        type="file"
        accept={p.accept}
        onChange={(e) => {
          const f = e.target.files?.[0];
          setName("");
          // these files have a few lines; a wrong pick may be a film
          if (!f || f.size > 20_000) return p.onText(f ? "?" : "");
          void f.text().then((t) => {
            p.onText(t);
            setName(f.name);
          });
        }}
      />
      {p.set && name ? (
        <small className="hint good">
          <Icon name="check" /> {name}
        </small>
      ) : null}
    </Field>
  );
}

export function VpnQuestion(p: { value: VpnState; saved: string | null | undefined; onChange: (v: VpnState) => void }) {
  const { value: v } = p;
  const prov = vpnProvider(v.provider);
  const set = (x: Partial<VpnState>) => p.onChange({ ...v, ...x });
  const login = (x: VpnLoginIn) => set({ login: { ...v.login, ...x } });
  const isSaved = !!prov && p.saved === prov.id;
  const problem = prov && typed(v.login) ? vpnLoginProblem(prov.id, v.login) : undefined;
  // a half-typed login is no mistake yet; a file that is there is a whole one
  const badFile = prov?.login !== "password" && problem && (v.login.file || (v.login.certificate && v.login.key));
  return (
    <div id="vpn">
      <h3 id="vpnq">Hide your address with a VPN?</h3>
      <Choice
        name="vpn"
        labelledBy="vpnq"
        value={v.use}
        onChange={(use) => set({ use })}
        options={[
          {
            value: "vpn",
            label: "Download through a VPN",
            hint: (
              <>
                Others see the VPN's address
                <Term id="vpn" /> instead of yours. You need a subscription with a VPN provider.
              </>
            ),
          },
          {
            value: "direct",
            label: "Download without a VPN",
            hint: "Others can see your IP address.",
          },
        ]}
      />
      {v.use === "direct" ? (
        <Notice kind="warn">
          <p id="torrentupload">
            Torrents also upload from your connection, and others can see your IP address. A debrid account or a VPN
            avoids this. Check what is allowed where you live.
          </p>
        </Notice>
      ) : null}
      {v.use === "vpn" ? (
        <>
          {/* biome-ignore lint/a11y/noRedundantRoles: Safari drops the list from a list without markers */}
          <ol className="howto" id="vpnsteps" role="list">
            <li>
              <div className="grid2">
                <Field label="Your VPN provider">
                  <select
                    id="vpnprovider"
                    value={v.provider}
                    // a login belongs to one provider: never send it to another
                    onChange={(e) => set({ provider: e.target.value, login: {} })}
                  >
                    <option value="">Pick a provider…</option>
                    {VPN_PROVIDERS.map((x) => (
                      <option key={x.id} value={x.id}>
                        {x.name}
                      </option>
                    ))}
                  </select>
                </Field>
                {prov && prov.id !== "other" ? (
                  <Field label="Country of the VPN server" hint="Close to you is usually fastest.">
                    <select
                      id="vpncountry"
                      value={v.country}
                      onChange={(e) => set({ country: e.target.value as Country })}
                    >
                      {[...COUNTRY_IDS]
                        .sort((a, b) => COUNTRIES[a].localeCompare(COUNTRIES[b]))
                        .map((id) => (
                          <option key={id} value={id}>
                            {COUNTRIES[id]}
                          </option>
                        ))}
                    </select>
                  </Field>
                ) : null}
              </div>
            </li>
            {prov ? (
              <>
                {prov.signUpUrl && !isSaved ? (
                  <li>
                    <b>Subscribe, if you have not yet</b>
                    <p className="muted" id="vpntrial">
                      {prov.trial ? `${prov.trial} ` : ""}You choose and pay for the plan at {prov.name}. Prices and
                      trials change: check them there.
                    </p>
                    <a className="button" id="vpnsignup" href={prov.signUpUrl} target="_blank" rel="noreferrer">
                      Open {prov.name}
                    </a>
                  </li>
                ) : null}
                <li>
                  <b>{prov.login === "file" ? "Download your WireGuard file" : "Copy the login for manual setup"}</b>
                  <p className="muted">
                    {prov.loginUrl ? "Look in your account for " : "Download "}
                    {prov.where}
                  </p>
                  {prov.loginUrl ? (
                    <a className="button" id="vpnloginpage" href={prov.loginUrl} target="_blank" rel="noreferrer">
                      {prov.login === "file" ? "Open the page with the file" : "Open the page with the login"}
                    </a>
                  ) : null}
                </li>
                <li key={prov.id}>
                  {prov.login === "file" ? (
                    <FileField
                      id="vpnfile"
                      label="WireGuard file (.conf)"
                      accept=".conf,text/plain"
                      set={!!v.login.file && !problem}
                      onText={(file) => login({ file })}
                    />
                  ) : (
                    <div className="grid2">
                      <Field label="User name">
                        <Text id="vpnuser" value={v.login.user} onChange={(user) => login({ user })} />
                      </Field>
                      <Field label="Password">
                        <Text
                          id="vpnpass"
                          type="password"
                          autoComplete="new-password"
                          value={v.login.password}
                          onChange={(password) => login({ password })}
                        />
                      </Field>
                    </div>
                  )}
                  {prov.login === "certificate" ? (
                    <div className="grid2">
                      <FileField
                        id="vpncert"
                        label="client.crt"
                        accept=".crt,.pem"
                        set={!!v.login.certificate}
                        onText={(certificate) => login({ certificate })}
                      />
                      <FileField
                        id="vpnkey"
                        label="client.key"
                        accept=".key,.pem"
                        set={!!v.login.key}
                        onText={(key) => login({ key })}
                      />
                    </div>
                  ) : null}
                  {badFile ? (
                    <small className="hint bad" id="vpnproblem" role="alert">
                      <Icon name="cross" /> {problem}.
                    </small>
                  ) : (
                    <small className="hint">
                      {isSaved
                        ? "Saved. Leave this empty to keep it."
                        : "Kept only on this server; the panel never shows it again."}
                    </small>
                  )}
                </li>
              </>
            ) : null}
          </ol>
          <p className="muted" id="vpnnote">
            Only torrents use the VPN. When it is down, or your subscription ends, downloads wait; they never switch to
            your own connection. We have not tried these providers with a real account yet: the final test shows whether
            yours works. A VPN does not change what is allowed where you live.
          </p>
        </>
      ) : null}
    </div>
  );
}
