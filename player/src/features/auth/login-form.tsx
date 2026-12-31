import { useMutation } from "@tanstack/react-query";
import { CircleAlert, Eye, EyeOff, LoaderCircle } from "lucide-react";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import type { Me } from "../../../../src/player/contracts.ts";
import { useT } from "../../i18n/index.ts";
import { ApiError, api } from "../../lib/api.ts";
import { isTouch } from "../../lib/touch.ts";
import { loginErrorText } from "./session.ts";

export function LoginForm({ onSuccess }: { onSuccess: (me: Me) => void }) {
  const tr = useT();
  const { t } = tr;
  const id = useId();
  const userRef = useRef<HTMLInputElement>(null);
  const passRef = useRef<HTMLInputElement>(null);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [missingUser, setMissingUser] = useState(false);

  // Desktop users can type right away, and so can a remote; on touch screens the keyboard would cover the page, so nothing is focused.
  useEffect(() => {
    if (!isTouch()) userRef.current?.focus();
  }, []);

  const login = useMutation({
    mutationFn: api.login,
    onSuccess,
    onError: (err) => {
      if (err instanceof ApiError && err.code === "invalid-credentials") {
        setPassword("");
        passRef.current?.focus();
      }
    },
  });

  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (login.isPending) return;
    const name = username.trim();
    if (!name) {
      setMissingUser(true);
      userRef.current?.focus();
      return;
    }
    setMissingUser(false);
    login.mutate({ username: name, password });
  };

  const error = missingUser ? t("login.missingUser") : login.error ? loginErrorText(login.error, tr) : null;
  const badCredentials = login.error instanceof ApiError && login.error.code === "invalid-credentials";
  const errorId = `${id}-error`;

  return (
    <form noValidate onSubmit={onSubmit} className="grid gap-4">
      <div className="grid gap-2">
        <label htmlFor={`${id}-user`} className="text-md font-strong text-ink-2">
          {t("login.username")}
        </label>
        <input
          ref={userRef}
          id={`${id}-user`}
          name="username"
          maxLength={128}
          className="lg-field"
          autoComplete="username"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="next"
          required
          aria-invalid={missingUser || badCredentials || undefined}
          aria-describedby={missingUser || badCredentials ? errorId : undefined}
          value={username}
          onChange={(e) => {
            setUsername(e.target.value);
            if (missingUser) setMissingUser(false);
          }}
        />
      </div>

      <div className="grid gap-2">
        <label htmlFor={`${id}-pass`} className="text-md font-strong text-ink-2">
          {t("login.password")}
        </label>
        <div className="relative">
          <input
            ref={passRef}
            id={`${id}-pass`}
            name="password"
            maxLength={1024}
            type={showPassword ? "text" : "password"}
            className="lg-field pr-13"
            autoComplete="current-password"
            enterKeyHint="go"
            // Not `required`: Jellyfin accounts may have an empty password.
            aria-invalid={badCredentials || undefined}
            aria-describedby={badCredentials ? errorId : undefined}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <button
            type="button"
            className="lg-icon-btn absolute top-1/2 right-1.5 size-10 -translate-y-1/2 text-ink-3 hover:bg-surface-5 hover:text-ink"
            aria-label={showPassword ? t("login.hidePassword") : t("login.showPassword")}
            aria-pressed={showPassword}
            onClick={() => setShowPassword((v) => !v)}
          >
            {showPassword ? (
              <EyeOff aria-hidden="true" strokeWidth={1.8} />
            ) : (
              <Eye aria-hidden="true" strokeWidth={1.8} />
            )}
          </button>
        </div>
      </div>

      {error && (
        <p id={errorId} role="alert" className="lg-alert">
          <CircleAlert aria-hidden="true" strokeWidth={1.8} />
          <span>{error}</span>
        </p>
      )}

      <button type="submit" className="lg-btn lg-btn-primary mt-1 w-full" disabled={login.isPending}>
        {login.isPending ? (
          <>
            <LoaderCircle aria-hidden="true" className="animate-spin motion-reduce:animate-none" strokeWidth={2} />
            {t("login.submitting")}
          </>
        ) : (
          t("login.submit")
        )}
      </button>
    </form>
  );
}
