# Load tests (k6)

Added in **Pass 3**. The target is the synchronized start: 500–600 concurrent
candidates per batch, load-tested to **2× peak** (docs/BUILD-SPEC.md §1, §13).

Start is designed to be O(1) — papers are composed by the worker at T−30min and
read from `attempts.paper_jsonb` (and Redis), so the start endpoint does no
composition work.
