import { z } from "zod";

// Configure before constructing schemas, in both the UI and backup Worker.
// Even a caught JIT feature probe emits a violation under strict script-src CSP.
z.config({ jitless: true });

export { z };
