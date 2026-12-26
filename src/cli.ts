// The command line of `loge`: options, usage and help. Parsing never throws, so a typo prints the usage instead of a
// stack trace, and help/version never touch Docker or /data.
import { parseArgs } from "node:util";

export const USAGE =
  "usage: loge [serve|player|announce|apply [--dry-run]|doctor|compose|adopt|password|job <id>|swap|export [--out FILE|-]|import FILE|- [--force]|help|version] [--data DIR] [--config FILE] [--skip-wire] [--json] [--passphrase-file FILE]";

const COMMANDS: [string, string][] = [
  ["serve", "setup panel and controller (the default)"],
  ["player", "Loge's player app"],
  ["announce", "tells the home network where the player is (its own container)"],
  ["apply", "one run of loge.yaml; exit code 1 if a step failed, 3 if another run holds the lock"],
  ["apply --dry-run", "what apply would do to the containers; changes nothing (--json for a list)"],
  ["doctor", "read-only checks to paste into an issue (--json for a list)"],
  ["compose", "the containers Loge runs, as a Compose file without secrets (changes nothing)"],
  ["adopt", "which containers on this host Loge could adopt (changes nothing)"],
  ["password", "a new password for the panel's admin (printed once, every session ends)"],
  ["job <id>", "run one plugin job now"],
  ["swap", "the update helper (started by the panel)"],
  [
    "export",
    "the settings in /data as one backup file (--out FILE, or - for stdout; --passphrase-file FILE encrypts it)",
  ],
  [
    "import FILE",
    "restore a backup file, or - for stdin (--force over an existing install, --passphrase-file FILE as above)",
  ],
  ["help", "this text"],
  ["version", "print Loge's version"],
];

export const HELP = `${USAGE}\n\n${COMMANDS.map(([c, d]) => `  ${c.padEnd(15)} ${d}`).join("\n")}\n`;

export type CliValues = {
  data: string;
  config?: string;
  json: boolean;
  "skip-wire": boolean;
  "dry-run": boolean;
  out?: string;
  force: boolean;
  "passphrase-file"?: string;
};

export type Cli =
  | { kind: "run"; cmd: string; values: CliValues; positionals: string[] }
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "usage"; error: string };

export function parseCli(argv: string[], env: NodeJS.ProcessEnv = process.env): Cli {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv, env);
  } catch (e) {
    // ERR_PARSE_ARGS_*: unknown option, missing value; Node's message is one line without the stack
    return { kind: "usage", error: (e as Error).message };
  }
  const { values, positionals } = parsed;
  if (values.help) return { kind: "help" };
  if (values.version) return { kind: "version" };
  const cmd = positionals[0] ?? "serve";
  if (cmd === "help") return { kind: "help" };
  if (cmd === "version") return { kind: "version" };
  // on any other command it would be ignored, and that command would do its work for real
  if (values["dry-run"] && cmd !== "apply")
    return { kind: "usage", error: `--dry-run belongs to apply, not to ${cmd}; nothing was done` };
  const { help: _h, version: _v, ...rest } = values;
  return { kind: "run", cmd, values: rest as CliValues, positionals };
}

function parse(argv: string[], env: NodeJS.ProcessEnv) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      data: { type: "string", default: env.LOGE_DATA ?? "/data" },
      config: { type: "string" },
      json: { type: "boolean", default: false },
      "skip-wire": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      out: { type: "string" },
      force: { type: "boolean", default: false },
      "passphrase-file": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", default: false },
    },
  });
}
