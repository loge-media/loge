// loge serve (default): setup panel + controller. loge apply: one reconcile run of loge.yaml (B0 behaviour), exit code
// (3: another run holds the lock). Ctrl-C or `docker stop` ends a command with 130 or 143 and releases the run lock.
// loge apply --dry-run: what that run would do to the containers, without doing it (src/preview.ts).
// loge doctor: read-only checks to paste into an issue (src/doctor.ts); --json prints them as a list.
// loge compose: the containers Loge runs, as a Compose file without secrets (src/compose.ts).
// loge job <id>: run one plugin job now; 0 when it ran or had nothing to do (a service it needs is missing), 1 when it
// failed, 3 as above. loge swap: the update helper (started by the panel, see src/update.ts).
// loge export / loge import FILE: the settings in /data as one backup file and back (src/backup.ts); `-`
// is stdout and stdin.
// loge password: a new password for the panel's admin when the old one is forgotten (printed once; all sessions end).
// loge help / --help, loge version / --version: usage and version (src/cli.ts), without Docker or /data.
// loge adopt: read-only report of the containers on this host Loge could adopt instead of creating its own (src/adopt.ts).
import { existsSync } from "node:fs";
import { join } from "node:path";
import { versions } from "./catalog.ts";
import { type CliValues, HELP, parseCli, USAGE } from "./cli.ts";
import { LockedError } from "./lock.ts";
import { exitOnSignals } from "./signals.ts";

// Each command loads what it needs itself: the whole controller takes a second or more, which help, version and a typo
// would wait for too.

// set by main() once the command line parsed; help, version and a usage error return before
let values: CliValues;
let positionals: string[] = [];

async function apply(): Promise<number> {
  const t0 = Date.now();
  const [{ loadConfig }, { run }, { cliRev, recordCliRun, seenAtStart }, { report }, { Store }] = await Promise.all([
    import("./config.ts"),
    import("./engine.ts"),
    import("./panel/runner.ts"),
    import("./report.ts"),
    import("./secrets.ts"),
  ]);
  const dataDir = values.data;
  const configPath = values.config ?? join(dataDir, "loge.yaml");
  if (!existsSync(configPath)) {
    console.error(`no config at ${configPath} (see docs/example/loge.yaml, or start the panel: loge serve)`);
    return 2;
  }
  let seen: ReturnType<typeof seenAtStart> | undefined;
  try {
    seen = seenAtStart(new Store(dataDir));
  } catch {} // an unreadable state.json: the result is saved as before
  const log = (m: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s] ${m}`);
  // before the file is read: what the panel saves from here on is not in this run
  const rev = cliRev(dataDir, configPath, values["skip-wire"]);
  // recorded before the run lock goes: an update that takes the lock next must not find this write half-way
  const record = (res: Awaited<ReturnType<typeof run>>) => {
    try {
      recordCliRun(new Store(dataDir), { ...res, rev }, new Date(), seen);
    } catch (e) {
      console.error(`could not record this run in state.json: ${(e as Error).message}`);
    }
  };
  let r: Awaited<ReturnType<typeof run>>;
  try {
    const config = loadConfig(configPath, (keys) => {
      for (const k of keys) console.error(`warning: loge.yaml: unknown key ${k}; it is ignored`);
    });
    r = await run(dataDir, config, log, values["skip-wire"], { owner: "cli apply", cli: true, record });
  } catch (e) {
    if (!(e instanceof LockedError)) throw e;
    console.error(e.message);
    return 3;
  }
  return report(r.results, r.seconds) ? 1 : 0;
}

/** `loge apply --dry-run`: what an Apply would do to the containers. Takes no lock and changes nothing. */
async function dryRun(): Promise<number> {
  const [{ loadConfig }, { formatPreview, preview }] = await Promise.all([
    import("./config.ts"),
    import("./preview.ts"),
  ]);
  const path = values.config ?? join(values.data, "loge.yaml");
  if (!existsSync(path)) {
    console.error(`no config at ${path} (see docs/example/loge.yaml, or start the panel: loge serve)`);
    return 2;
  }
  const p = await preview(values.data, loadConfig(path));
  console.log(values.json ? JSON.stringify(p, null, 2) : formatPreview(p));
  return 0;
}

/** The containers Loge runs, as a Compose file on stdout. Changes nothing. */
async function compose(): Promise<number> {
  const [{ composeFile }, { loadConfig }] = await Promise.all([import("./compose.ts"), import("./config.ts")]);
  const path = values.config ?? join(values.data, "loge.yaml");
  if (!existsSync(path)) {
    console.error(`no config at ${path}: the setup in the panel is not finished, or this is not Loge's data volume`);
    return 2;
  }
  process.stdout.write(await composeFile(values.data, loadConfig(path)));
  return 0;
}

/** Run one plugin job now (e.g. `loge job favourites`), whatever its schedule. */
async function job(id: string | undefined): Promise<number> {
  const [{ loadConfig }, { runJob }, { jobs }, { Store }] = await Promise.all([
    import("./config.ts"),
    import("./jobs.ts"),
    import("./plugins/index.ts"),
    import("./secrets.ts"),
  ]);
  const dataDir = values.data;
  const config = loadConfig(join(dataDir, "loge.yaml"));
  const j = jobs(config).find((x) => x.id === id);
  if (!j) {
    console.error(
      `no active job "${id ?? ""}" (active: ${
        jobs(config)
          .map((x) => x.id)
          .join(", ") || "none"
      })`,
    );
    return 2;
  }
  const s = await runJob(dataDir, new Store(dataDir), j, (m) => console.log(m));
  if (s.locked) {
    console.error(s.detail);
    return 3;
  }
  console.log(`${j.id}: ${s.status}${s.detail ? ` (${s.detail})` : ""}`);
  return s.status === "failed" ? 1 : 0;
}

/** What Loge would adopt on this host, with loge.yaml's adoption or a suggested one. Changes nothing. */
async function adopt(): Promise<number> {
  const [{ adoptReport, formatReport }, { loadConfig }, { Docker }, { services }, { Store }] = await Promise.all([
    import("./adopt.ts"),
    import("./config.ts"),
    import("./docker.ts"),
    import("./plugins/index.ts"),
    import("./secrets.ts"),
  ]);
  const dataDir = values.data;
  const path = values.config ?? join(dataDir, "loge.yaml");
  const config = existsSync(path) ? loadConfig(path) : undefined;
  const r = await adoptReport(new Docker(), config, new Store(dataDir, { readOnly: true }), services);
  console.log(values.json ? JSON.stringify(r, null, 2) : formatReport(r));
  return 0;
}

async function main(): Promise<number> {
  const cli = parseCli(process.argv.slice(2));
  if (cli.kind === "help") {
    process.stdout.write(HELP);
    return 0;
  }
  if (cli.kind === "version") {
    console.log(versions.loge);
    return 0;
  }
  if (cli.kind === "usage") {
    console.error(`${cli.error}\n${USAGE}`);
    return 2;
  }
  ({ values, positionals } = cli);
  const cmd = cli.cmd;
  // serve, player and announce install their own handlers below. swap, the update helper, keeps Node's default as
  // before: the update plan (src/update.ts) handles an interrupted swap.
  if (!["serve", "player", "announce", "swap"].includes(cmd)) exitOnSignals();
  if (cmd === "apply") return values["dry-run"] ? dryRun() : apply();
  if (cmd === "doctor")
    return (await import("./doctor.ts")).runDoctor(values.data, { configPath: values.config, json: values.json });
  if (cmd === "job") return job(positionals[1]);
  if (cmd === "compose") return compose();
  if (cmd === "adopt") return adopt();
  if (cmd === "swap") {
    const [{ Docker }, { swap }] = await Promise.all([import("./docker.ts"), import("./update.ts")]);
    return swap(new Docker(), values.data);
  }
  if (cmd === "export" || cmd === "import") {
    const backup = await import("./backup.ts"); // loaded on demand: node:sqlite
    const passphraseFile = values["passphrase-file"];
    return cmd === "export"
      ? backup.exportCommand(values.data, { out: values.out, passphraseFile })
      : backup.importCommand(values.data, positionals[1], { force: values.force, passphraseFile });
  }
  if (cmd === "password") {
    const [{ createAuth }, { Store }] = await Promise.all([import("./panel/auth.ts"), import("./secrets.ts")]);
    const dataDir = values.data;
    if (!existsSync(join(dataDir, "panel.db"))) {
      console.error(`no panel accounts in ${dataDir} (is this Loge's data volume?)`);
      return 2;
    }
    const done = await (await createAuth(dataDir, new Store(dataDir))).resetPassword();
    if (!done) {
      console.error("the panel has no admin yet: open it and use the setup token from `docker logs loge`");
      return 2;
    }
    const yaml = join(dataDir, "loge.yaml");
    let told: boolean | undefined;
    if (existsSync(yaml)) {
      const [{ loadConfig }, { tellPlayer }] = await Promise.all([import("./config.ts"), import("./panel/server.ts")]);
      told = await tellPlayer(dataDir, loadConfig(yaml));
    }
    const player =
      told === undefined
        ? ""
        : told
          ? " So is Loge's player, where you used it."
          : " Loge's player did not answer: it follows as soon as it runs and Loge reaches it.";
    console.log(
      `New password for the Loge panel, user ${done.user}:\n\n  ${done.password}\n\nEvery browser is signed out of the panel.${player} Sign in and change it under Services → Logins. The login for apps did not change.`,
    );
    return 0;
  }
  if (cmd === "player") {
    // B2.3: Loge's player in its own container (or under Loge Desktop); its settings come from the controller
    const { runPlayer } = await import("./player/server.ts");
    const p = await runPlayer();
    for (const sig of ["SIGTERM", "SIGINT"] as const)
      process.on(sig, () => {
        void p.close().finally(() => process.exit(0));
      });
    return -1; // keeps running
  }
  if (cmd === "announce") {
    // Loge can be found in the home network (docs/player.md §2.4.2); it says goodbye when its container is stopped
    const [{ runAnnouncer }, { STATE_FILE }] = await Promise.all([
      import("./announce/run.ts"),
      import("./announce/state.ts"),
    ]);
    const a = runAnnouncer(process.env, STATE_FILE);
    for (const sig of ["SIGTERM", "SIGINT"] as const)
      process.on(sig, () => void a.stop().finally(() => process.exit(0)));
    return -1; // keeps running
  }
  if (cmd === "serve") {
    // As PID 1 in its container Node ignores SIGTERM; without this `docker stop` waits for its timeout and kills.
    let release = async () => {};
    for (const sig of ["SIGTERM", "SIGINT"] as const)
      process.on(sig, () => {
        setTimeout(() => process.exit(0), 3_000);
        void release()
          .catch(() => undefined)
          .finally(() => process.exit(0));
      });
    const { serve } = await import("./panel/server.ts");
    release = await serve(values.data);
    return -1; // keeps running
  }
  console.error(`unknown command "${cmd}"\n${USAGE}`);
  return 2;
}

main().then(
  (code) => {
    if (code >= 0) process.exit(code);
  },
  (e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  },
);
