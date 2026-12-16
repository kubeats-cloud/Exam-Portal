# Services

DB-touching logic lives here: the layer between thin route handlers and the pure
engine. Services own per-request ownership checks (defence in depth alongside
RLS) and are the only place permitted to request a service-role bypass.

Pass 0: `audit.ts` (the append-only trail) and `http.ts` (Zod request parsing).
Later passes add `attempts.ts`, `grading.ts`, `imports.ts`.
