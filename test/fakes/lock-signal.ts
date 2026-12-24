// Spawned by test/lock.test.ts: holds the run lock like `loge apply` would, until a signal ends it.
import { acquireRunLock } from "../../src/lock.ts";
import { exitOnSignals } from "../../src/signals.ts";

exitOnSignals();
acquireRunLock(process.argv[2] as string, "cli apply");
console.log("ready");
setInterval(() => {}, 1000);
