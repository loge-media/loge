import { z } from "zod";

// zod 4 probes `new Function("")` to compile object parsers. Under the player's `script-src 'self'` that probe fails
// quietly but still fires a `securitypolicyviolation`. zod decides when a schema is built, so this must run before
// the contracts are evaluated: main.tsx and api.ts import it first.
z.config({ jitless: true });
