// Loaded into AIOStreams' process on Windows, after ./loopback.ts. The installer cannot carry the links pnpm makes between
// AIOStreams' own packages, so they are resolved here; and yencode, a compiled addon for usenet, which Loge does not set
// up, is replaced by a module that says so when it is used. Ctrl+Break, how Loge asks a service to end on Windows, becomes
// the SIGTERM AIOStreams listens for.
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

/** runtime/aiostreams, from its main script packages/server/dist/server.js */
const aio = join(dirname(process.argv[1] ?? ""), "..", "..", "..");
const PACKAGES: Record<string, string> = {
  "@aiostreams/core": join(aio, "packages", "core", "dist", "index.js"),
  "@aiostreams/crypto": join(aio, "packages", "crypto", "index.js"),
};
/** It is imported when AIOStreams starts, so only a use fails. */
const NO_YENC = `data:text/javascript,${encodeURIComponent(
  "const no = () => { throw new Error('yEnc (usenet) is not part of Loge Desktop'); }; export default new Proxy({}, { get: () => no });",
)}`;

registerHooks({
  resolve(specifier, context, next) {
    const own = PACKAGES[specifier];
    if (own)
      return {
        url: pathToFileURL(own).href,
        format: specifier === "@aiostreams/crypto" ? "commonjs" : "module",
        shortCircuit: true,
      };
    if (specifier === "yencode") return { url: NO_YENC, format: "module", shortCircuit: true };
    return next(specifier, context);
  },
});

process.on("SIGBREAK", () => process.emit("SIGTERM"));
