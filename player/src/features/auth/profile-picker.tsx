import { useMutation } from "@tanstack/react-query";
import { CircleAlert, LoaderCircle, Lock } from "lucide-react";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import type { Me, Profiles } from "../../../../src/player/contracts.ts";
import { useT } from "../../i18n/index.ts";
import { ApiError, api } from "../../lib/api.ts";
import { initialOf, loginErrorText } from "./session.ts";

/** The household's profiles as tiles. One without a PIN opens at once; the others ask first. */
export function ProfilePicker({ list, onSuccess }: { list: Profiles["profiles"]; onSuccess: (me: Me) => void }) {
  const tr = useT();
  const { t } = tr;
  const id = useId();
  const pinRef = useRef<HTMLInputElement>(null);
  const tileRef = useRef<HTMLButtonElement>(null);
  const [asking, setAsking] = useState<string | null>(null);
  /** whose PIN was not typed after all: the focus goes back to that tile */
  const [back, setBack] = useState<string | null>(null);
  const [pin, setPin] = useState("");
  const login = useMutation({
    mutationFn: api.login,
    onSuccess,
    onError: (err, tried) => {
      if (!(err instanceof ApiError) || err.code !== "invalid-credentials") return;
      // also a profile that got a PIN in Jellyfin itself: the tile did not know
      setAsking(tried.username);
      setPin("");
      pinRef.current?.focus();
    },
  });

  useEffect(() => {
    (asking ? pinRef : tileRef).current?.focus();
  }, [asking]);

  const wrong = login.error instanceof ApiError && login.error.code === "invalid-credentials";
  // the first try of an open profile was made without a PIN: nothing the person typed was wrong
  const error = !login.error
    ? null
    : wrong
      ? login.variables?.password
        ? t("profiles.wrong")
        : null
      : loginErrorText(login.error, tr);
  const alert = error && (
    <p id={`${id}-error`} role="alert" className="lg-alert mt-4">
      <CircleAlert aria-hidden="true" strokeWidth={1.8} />
      <span>{error}</span>
    </p>
  );

  if (asking) {
    const submit = (e: FormEvent) => {
      e.preventDefault();
      if (!login.isPending) login.mutate({ username: asking, password: pin });
    };
    return (
      <form noValidate onSubmit={submit}>
        <div className="mb-5 flex items-center gap-3">
          <span aria-hidden="true" className="lg-avatar grid size-12 place-items-center rounded-2xl text-xl font-bold">
            {initialOf(asking)}
          </span>
          <p className="min-w-0 truncate text-lg font-semibold">{asking}</p>
        </div>
        <label htmlFor={`${id}-pin`} className="text-md font-strong text-ink-2">
          {t("profiles.pin")}
        </label>
        <input
          ref={pinRef}
          id={`${id}-pin`}
          type="password"
          maxLength={1024}
          className="lg-field mt-2"
          autoComplete="current-password"
          enterKeyHint="go"
          aria-invalid={!!error || undefined}
          aria-describedby={error ? `${id}-error` : undefined}
          value={pin}
          onChange={(e) => setPin(e.target.value)}
        />
        {alert}
        <button type="submit" className="lg-btn lg-btn-primary mt-4 w-full" disabled={login.isPending || !pin}>
          {login.isPending ? t("profiles.opening") : t("profiles.open")}
        </button>
        <button
          type="button"
          className="lg-btn mt-2 w-full"
          onClick={() => {
            setBack(asking);
            setAsking(null);
            setPin("");
            login.reset();
          }}
        >
          {t("profiles.back")}
        </button>
      </form>
    );
  }

  return (
    <>
      <ul data-start className="grid grid-cols-3 gap-3">
        {list.map((p) => {
          const opening = login.isPending && login.variables?.username === p.name;
          return (
            <li key={p.name}>
              <button
                ref={p.name === back ? tileRef : null}
                type="button"
                className="lg-profile"
                disabled={login.isPending}
                aria-label={p.ask ? t("profiles.locked", { name: p.name }) : p.name}
                onClick={() => {
                  login.reset();
                  if (p.ask) setAsking(p.name);
                  else login.mutate({ username: p.name, password: "" });
                }}
              >
                <span aria-hidden="true" className="lg-avatar lg-profile-face">
                  {opening ? (
                    <LoaderCircle className="size-7 animate-spin motion-reduce:animate-none" />
                  ) : (
                    initialOf(p.name)
                  )}
                </span>
                <span className="flex max-w-full items-center gap-1 text-md font-semibold">
                  <span className="truncate">{p.name}</span>
                  {p.ask && <Lock aria-hidden="true" className="size-3 shrink-0 text-ink-3" />}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {alert}
    </>
  );
}
