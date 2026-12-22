// Loaded into AIOStreams' process before its own code (node --import): AIOStreams has no setting for the address it
// listens on and would take every network interface. In Loge Desktop it listens on this computer only.
import net from "node:net";

const HOST = "127.0.0.1";
type Listen = (this: net.Server, ...args: unknown[]) => net.Server;
const original = net.Server.prototype.listen as unknown as Listen;

net.Server.prototype.listen = function listen(this: net.Server, ...args: unknown[]) {
  const [first] = args;
  const callback = args.findLast((a) => typeof a === "function");
  const rest = callback ? [callback] : [];
  // listen(port, …) and listen({ port, … }); a socket path or an existing handle has no address to change
  if (typeof first === "number" || (typeof first === "string" && /^\d+$/.test(first)))
    return original.call(this, { port: Number(first), host: HOST }, ...rest);
  if (first && typeof first === "object" && (first as { port?: unknown }).port !== undefined)
    return original.call(this, { ...first, host: HOST }, ...rest);
  if (first === undefined || first === null || first === callback)
    return original.call(this, { port: 0, host: HOST }, ...rest);
  return original.apply(this, args);
} as unknown as typeof net.Server.prototype.listen;
