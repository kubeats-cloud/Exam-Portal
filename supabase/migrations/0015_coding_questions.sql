-- =============================================================================
-- 0015_coding_questions.sql — Pass 12 (Coding questions via Judge0)
--
-- docs/BUILD-SPEC.md §14: "Pass 12 — Coding questions: Judge0 as an isolated
-- service (local container for dev)."
--
-- Two tables and five functions. The shape of the feature:
--
--   * a coding `question_versions` row holds the problem, the allowed languages,
--     the starter code, the resource limits and the VISIBLE tests in
--     `payload_jsonb`; the HIDDEN tests and any reference solution go in
--     `answer_key_jsonb`, which `authenticated` has no SELECT grant on (Pass 1).
--     Nothing in this migration changes that — the hidden tests are protected by
--     the machinery that already protects every answer key.
--   * **`code_submissions`** — one row per execution batch, of two KINDS: a
--     candidate's "run the visible tests" during the exam, and the worker's
--     grading run against every test.
--   * **`code_test_results`** — one row per test per submission.
--
-- ## What a candidate may read
--
-- Their own RUN submissions and the non-hidden results of those runs. Not the
-- grading submission, not a hidden test's outcome, not stdout from a hidden
-- test. A grading run's `tests_passed` is a score, and Pass 4 holds a score until
-- it is released; a hidden test's output is the hidden test, one worked example
-- at a time.
--
-- ## Judge0 is not in here
--
-- No URL, no token, no language id. The execution service is reached only by the
-- server, over HTTP, and its address is deployment configuration — the database
-- stores what was run and what came back, which is what an appeal needs, and
-- knows nothing about who ran it.
--
-- Rollback: supabase/migrations/rollback/0015_coding_questions.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. The new question type
--
--    `question_versions.type` is a CHECK constraint rather than an enum, widened
--    by each pass that adds a type (0010 added matching and ordering, 0011 the
--    three manual ones). Forgetting this is a silent failure of the most annoying
--    kind: every engine test passes, the registry knows the type, and the INSERT
--    is refused at authoring time with a constraint name and no explanation.
-- -----------------------------------------------------------------------------
alter table public.question_versions
  drop constraint if exists question_versions_type_check;

alter table public.question_versions
  add constraint question_versions_type_check
  check (type in ('mcq_single', 'mcq_multi', 'true_false', 'numeric', 'matching', 'ordering',
                  'essay', 'file_upload', 'photo_upload', 'coding'));

-- -----------------------------------------------------------------------------
-- 2. code_submissions — one execution batch
-- -----------------------------------------------------------------------------
create table public.code_submissions (
  id              uuid primary key default gen_random_uuid(),
  attempt_id      uuid not null references public.attempts (id) on delete cascade,
  attempt_item_id uuid not null references public.attempt_items (id) on delete cascade,
  /**
   * `run` is the candidate pressing "run the visible tests"; `grade` is the
   * worker executing against every test at submit.
   *
   * One table rather than two because they are the same event with different
   * authority: same code, same limits, same service, same audit question ("what
   * did this candidate run, and what happened"). What differs is who may ask for
   * one and who may read the answer, which is RLS's job and not a schema's.
   */
  kind            text not null check (kind in ('run', 'grade')),
  /** Our stable language key, e.g. `python3`. Never a Judge0 language id. */
  language_key    text not null check (language_key ~ '^[a-z0-9]{1,24}$'),
  /**
   * The code that was run, and its digest.
   *
   * The SOURCE is kept because an appeal about a coding mark is an argument
   * about what the candidate actually submitted, and `responses.value_jsonb`
   * holds only the latest version. The DIGEST is kept so a grading run can be
   * tied to the exact bytes without comparing a hundred kilobytes of text.
   */
  source          text not null default '',
  source_sha256   text not null check (source_sha256 ~ '^[0-9a-f]{64}$'),
  /** The caps that were attached to this submission, as sent to the service. */
  limits_jsonb    jsonb not null default '{}'::jsonb,
  status          text not null default 'running'
                    check (status in ('running', 'done', 'failed')),
  tests_total     integer not null default 0 check (tests_total >= 0),
  tests_passed    integer not null default 0 check (tests_passed >= 0),
  /** Set when the execution service itself failed, never when a test failed. */
  error           text,
  created_at      timestamptz not null default now(),
  completed_at    timestamptz,
  constraint code_submissions_passed_shape check (tests_passed <= tests_total),
  constraint code_submissions_done_shape check (
    (status = 'running' and completed_at is null)
    or (status <> 'running' and completed_at is not null)
  )
);

comment on table public.code_submissions is
  'One execution batch against an isolated Judge0. kind=run is the candidate trying the visible tests; kind=grade is the worker grading against all of them.';

create index code_submissions_attempt_idx on public.code_submissions (attempt_id, created_at desc);
create index code_submissions_item_idx    on public.code_submissions (attempt_item_id, created_at desc);

/**
 * The rate limiter's index.
 *
 * Partial on `kind = 'run'`, because that is the only kind anybody counts: a
 * grading run is the system's and is not rate-limited.
 */
create index code_submissions_run_window_idx
  on public.code_submissions (attempt_id, created_at desc)
  where kind = 'run';

-- -----------------------------------------------------------------------------
-- 3. code_test_results — one test's outcome
-- -----------------------------------------------------------------------------
create table public.code_test_results (
  id              bigint generated always as identity primary key,
  submission_id   uuid not null references public.code_submissions (id) on delete cascade,
  /** The test's authored id, which is how a result joins back to its test. */
  test_id         text not null check (test_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  /**
   * Was this a HIDDEN test?
   *
   * Denormalised onto the result deliberately: it is what RLS filters on, and a
   * policy that had to look the answer key up to decide would need to read a
   * column it is not granted.
   */
  hidden          boolean not null,
  passed          boolean not null,
  status          text not null check (status in (
                    'passed', 'wrong_output', 'timeout', 'runtime_error',
                    'compile_error', 'output_limit', 'internal_error'
                  )),
  time_ms         integer check (time_ms is null or time_ms >= 0),
  memory_kb       integer check (memory_kb is null or memory_kb >= 0),
  /**
   * Truncated output, for a VISIBLE test only.
   *
   * The service writes nothing here for a hidden test — see
   * `complete_code_submission()`, which blanks them before the insert. A hidden
   * test's stdout IS the hidden test: print the input back and you have it.
   */
  stdout_excerpt  text,
  stderr_excerpt  text,
  compile_output  text,
  created_at      timestamptz not null default now(),
  unique (submission_id, test_id),
  /** `passed` and `status` must agree, as they must in the engine. */
  constraint code_test_results_verdict_shape check (passed = (status = 'passed'))
);

create index code_test_results_submission_idx
  on public.code_test_results (submission_id, test_id);

-- -----------------------------------------------------------------------------
-- 4. Grants and RLS
-- -----------------------------------------------------------------------------
revoke all on public.code_submissions  from anon, authenticated;
revoke all on public.code_test_results from anon, authenticated;

-- A candidate READS; every write goes through a SECURITY DEFINER function.
grant select on public.code_submissions  to authenticated;
grant select on public.code_test_results to authenticated;

-- `service_role` stated explicitly rather than left to Supabase's
-- `alter default privileges … grant all on tables`, which does not apply when
-- these files are applied by hand in the hosted SQL Editor. The grading run opens
-- a submission and Judge0's per-test verdicts are written back. See 0021.
grant select, insert, update, delete on public.code_submissions  to service_role;
grant select, insert, update, delete on public.code_test_results to service_role;

alter table public.code_submissions  enable row level security;
alter table public.code_test_results enable row level security;

/**
 * Their own RUNS, and only their own runs.
 *
 * A grading submission is excluded because `tests_passed` on it is a score, and
 * Pass 4 made a score something a candidate sees when it is RELEASED and not
 * before. The released mark reaches them through `results` and the answer review,
 * as every other mark does.
 */
create policy code_submissions_select_own on public.code_submissions
  for select to authenticated
  using (kind = 'run' and app.owns_attempt(attempt_id));

create policy code_submissions_select_staff on public.code_submissions
  for select to authenticated
  using (app.can_watch_attempt(attempt_id));

create policy code_test_results_select_own on public.code_test_results
  for select to authenticated
  using (
    hidden = false
    and exists (
      select 1 from public.code_submissions s
      where s.id = submission_id
        and s.kind = 'run'
        and app.owns_attempt(s.attempt_id)
    )
  );

create policy code_test_results_select_staff on public.code_test_results
  for select to authenticated
  using (
    exists (
      select 1 from public.code_submissions s
      where s.id = submission_id and app.can_watch_attempt(s.attempt_id)
    )
  );

-- -----------------------------------------------------------------------------
-- 5. app predicates
-- -----------------------------------------------------------------------------

/** How many runs this attempt has started inside the window. */
create or replace function app.code_runs_in_window(
  p_attempt_id uuid,
  p_window_sec integer
)
returns integer
language sql
stable
security definer
set search_path = ''
as $fn$
  select count(*)::integer
  from public.code_submissions s
  where s.attempt_id = p_attempt_id
    and s.kind = 'run'
    and s.created_at > now() - make_interval(secs => greatest(p_window_sec, 1));
$fn$;

/** When this attempt's most recent run started. Null when it has never run one. */
create or replace function app.last_code_run_at(p_attempt_id uuid)
returns timestamptz
language sql
stable
security definer
set search_path = ''
as $fn$
  select max(s.created_at)
  from public.code_submissions s
  where s.attempt_id = p_attempt_id and s.kind = 'run';
$fn$;

revoke all on function app.code_runs_in_window(uuid, integer) from public, anon;
revoke all on function app.last_code_run_at(uuid)             from public, anon;
grant execute on function app.code_runs_in_window(uuid, integer) to authenticated, service_role;
grant execute on function app.last_code_run_at(uuid)             to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 6. open_code_submission — the one creator, two authorities
--
--    `kind = 'run'` is a candidate's own act and is RATE LIMITED; `kind =
--    'grade'` is the system's and is not. One function rather than two because
--    the row, the audit and the refusal order are identical — what differs is who
--    may ask, which is an `if` rather than a second implementation.
--
--    The RATE LIMIT is applied HERE, in the transaction that creates the row,
--    because a check in Node cannot stop two simultaneous presses of the button
--    both passing it. Same shape as Pass 5's counted integrity events: the ENGINE
--    owns the numbers (`codeRunPolicy()`), Postgres applies them atomically.
-- -----------------------------------------------------------------------------
create or replace function public.open_code_submission(
  p_attempt_item_id   uuid,
  p_kind              text,
  p_language_key      text,
  p_source            text,
  p_source_sha256     text,
  p_limits            jsonb default '{}'::jsonb,
  p_max_runs          integer default 30,
  p_window_sec        integer default 600,
  p_min_interval_sec  integer default 3,
  p_session_id        text default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_actor    uuid := (select auth.uid());
  v_item     public.attempt_items%rowtype;
  v_attempt  public.attempts%rowtype;
  v_system   boolean := app.is_system_caller();
  v_now      timestamptz := now();
  v_used     integer;
  v_last     timestamptz;
  v_wait     integer;
  v_id       uuid;
begin
  if p_kind not in ('run', 'grade') then
    raise exception 'unknown submission kind %', p_kind using errcode = '22023';
  end if;

  select * into v_item from public.attempt_items ai where ai.id = p_attempt_item_id;
  if v_item.id is null then
    raise exception 'question not found in this attempt' using errcode = 'P0002';
  end if;

  select * into v_attempt from public.attempts a where a.id = v_item.attempt_id;

  -- A grading run is the system's, and nobody else may ask for one.
  if p_kind = 'grade' then
    if not v_system then
      raise exception 'only the system may open a grading submission' using errcode = '42501';
    end if;
  else
    if not (v_system or (v_actor is not null and v_attempt.user_id = v_actor)) then
      raise exception 'this attempt belongs to another candidate' using errcode = '42501';
    end if;

    /**
     * The refusal order is Pass 5's and Pass 10's, for the same reason: all of
     * these can be true at once and only one of them is useful to read.
     */
    if v_attempt.status <> 'IN_PROGRESS' then
      raise exception
        'this attempt was already submitted; code can no longer be run (status %)',
        v_attempt.status using errcode = '42501';
    end if;

    if v_attempt.active_session_id is not null
       and not v_system
       and (p_session_id is null or p_session_id <> v_attempt.active_session_id) then
      raise exception
        'this exam has been opened in another window or on another device; this session is no longer active'
        using errcode = '42501';
    end if;

    if v_attempt.paused_at is not null then
      raise exception
        'an invigilator has paused this exam; code cannot be run until it is resumed'
        using errcode = '42501';
    end if;

    -- Pass 10: a locked or time-expired section refuses this as it refuses a save.
    if v_item.section_id is not null
       and not app.attempt_section_writable(v_item.attempt_id, v_item.section_id) then
      raise exception
        'the time for this section has ended; code in it can no longer be run'
        using errcode = '42501';
    end if;

    /* --- the rate limit ------------------------------------------------- */
    v_used := app.code_runs_in_window(v_item.attempt_id, p_window_sec);
    v_last := app.last_code_run_at(v_item.attempt_id);

    if v_last is not null and p_min_interval_sec > 0
       and v_last > v_now - make_interval(secs => p_min_interval_sec) then
      v_wait := greatest(
        1,
        ceil(extract(epoch from (v_last + make_interval(secs => p_min_interval_sec) - v_now)))::integer
      );
      return jsonb_build_object(
        'allowed', false, 'reason', 'too_soon',
        'retryAfterSec', v_wait, 'used', v_used, 'limit', p_max_runs, 'serverNow', v_now
      );
    end if;

    if v_used >= p_max_runs then
      /**
       * The window is a SLIDING one, so the wait is until the oldest run in it
       * falls out rather than a flat "try again later" — a candidate who has used
       * their allowance deserves to be told when they get one back.
       */
      select ceil(extract(epoch from (
               min(s.created_at) + make_interval(secs => p_window_sec) - v_now
             )))::integer
        into v_wait
      from (
        select s2.created_at
        from public.code_submissions s2
        where s2.attempt_id = v_item.attempt_id
          and s2.kind = 'run'
          and s2.created_at > v_now - make_interval(secs => p_window_sec)
        order by s2.created_at
        limit 1
      ) s;

      return jsonb_build_object(
        'allowed', false, 'reason', 'rate_limited',
        'retryAfterSec', greatest(coalesce(v_wait, p_window_sec), 1),
        'used', v_used, 'limit', p_max_runs, 'serverNow', v_now
      );
    end if;
  end if;

  insert into public.code_submissions (
    attempt_id, attempt_item_id, kind, language_key, source, source_sha256, limits_jsonb
  )
  values (
    v_item.attempt_id, p_attempt_item_id, p_kind, p_language_key,
    coalesce(p_source, ''), p_source_sha256, coalesce(p_limits, '{}'::jsonb)
  )
  returning id into v_id;

  /**
   * Audited on the way IN, not on the way out.
   *
   * A submission that never completes — the service was down, the worker died —
   * is exactly the one worth having a record of, and a row written only on
   * success would be missing precisely then.
   */
  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (
    case when p_kind = 'grade' then null else v_actor end,
    v_attempt.org_id,
    case when p_kind = 'grade' then 'code.grade' else 'code.run' end,
    'attempt_item', p_attempt_item_id,
    jsonb_build_object(
      'submissionId', v_id,
      'attemptId', v_item.attempt_id,
      'language', p_language_key,
      'sourceSha256', p_source_sha256,
      'limits', coalesce(p_limits, '{}'::jsonb),
      'runsInWindow', v_used
    )
  );

  return jsonb_build_object(
    'allowed', true,
    'submissionId', v_id,
    'used', coalesce(v_used, 0) + case when p_kind = 'run' then 1 else 0 end,
    'limit', p_max_runs,
    'serverNow', v_now
  );
end;
$fn$;

-- -----------------------------------------------------------------------------
-- 7. complete_code_submission — what the service reported
--
--     `service_role` ONLY. A candidate able to write their own test results
--     could pass every hidden test without running anything, which is the whole
--     mark. This is the same rule as Pass 5's `suspend_attempt()`: a verdict the
--     server computes is never writable with the credentials of the person it is
--     about.
-- -----------------------------------------------------------------------------
create or replace function public.complete_code_submission(
  p_submission_id uuid,
  p_status        text,
  /**
   * `[{ testId, hidden, passed, status, timeMs?, memoryKb?, stdout?, stderr?,
   *     compileOutput? }]`
   */
  p_results       jsonb default '[]'::jsonb,
  p_error         text default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_submission public.code_submissions%rowtype;
  v_result     jsonb;
  v_hidden     boolean;
  v_total      integer := 0;
  v_passed     integer := 0;
begin
  if not app.is_system_caller() then
    raise exception 'only the system may record a code execution result'
      using errcode = '42501';
  end if;

  if p_status not in ('done', 'failed') then
    raise exception 'a completed submission is done or failed, not %', p_status
      using errcode = '22023';
  end if;

  select * into v_submission
  from public.code_submissions s where s.id = p_submission_id;

  if v_submission.id is null then
    raise exception 'submission not found' using errcode = 'P0002';
  end if;

  for v_result in select * from jsonb_array_elements(coalesce(p_results, '[]'::jsonb))
  loop
    v_hidden := coalesce((v_result ->> 'hidden')::boolean, false);
    v_total := v_total + 1;
    if coalesce((v_result ->> 'passed')::boolean, false) then v_passed := v_passed + 1; end if;

    insert into public.code_test_results (
      submission_id, test_id, hidden, passed, status, time_ms, memory_kb,
      stdout_excerpt, stderr_excerpt, compile_output
    )
    values (
      p_submission_id,
      v_result ->> 'testId',
      v_hidden,
      coalesce((v_result ->> 'passed')::boolean, false),
      coalesce(v_result ->> 'status', 'internal_error'),
      nullif(v_result ->> 'timeMs', '')::integer,
      nullif(v_result ->> 'memoryKb', '')::integer,
      /**
       * A HIDDEN test's output is blanked HERE, in the database, as well as by
       * the service that calls this.
       *
       * Two layers for one rule, because the rule is the pass's central promise:
       * a hidden test's stdout is the hidden test. The service already withholds
       * it; this makes a service that forgot unable to store it.
       */
      case when v_hidden then null else nullif(v_result ->> 'stdout', '') end,
      case when v_hidden then null else nullif(v_result ->> 'stderr', '') end,
      case when v_hidden then null else nullif(v_result ->> 'compileOutput', '') end
    )
    on conflict (submission_id, test_id) do nothing;
  end loop;

  update public.code_submissions
     set status       = p_status,
         tests_total  = v_total,
         tests_passed = v_passed,
         error        = p_error,
         completed_at = now()
   where id = p_submission_id;

  return jsonb_build_object(
    'submissionId', p_submission_id,
    'status', p_status,
    'testsTotal', v_total,
    'testsPassed', v_passed,
    'serverNow', now()
  );
end;
$fn$;

-- -----------------------------------------------------------------------------
-- 8. get_code_run_results — what the runner reads back
--
--     Candidate-callable, and it returns the VISIBLE tests' outcomes only. The
--     RLS policies above say the same thing; this function exists because the
--     runner wants one round trip rather than two queries and a join, and
--     because the shape it returns is the one the engine's types describe.
-- -----------------------------------------------------------------------------
create or replace function public.get_code_run_results(p_submission_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_submission public.code_submissions%rowtype;
  v_results    jsonb;
begin
  select * into v_submission
  from public.code_submissions s where s.id = p_submission_id;

  if v_submission.id is null then
    raise exception 'submission not found' using errcode = 'P0002';
  end if;

  if not (
    app.is_system_caller()
    or app.can_watch_attempt(v_submission.attempt_id)
    or (v_submission.kind = 'run' and app.owns_attempt(v_submission.attempt_id))
  ) then
    raise exception 'this submission belongs to another candidate' using errcode = '42501';
  end if;

  select jsonb_agg(
           jsonb_build_object(
             'testId', r.test_id,
             'passed', r.passed,
             'status', r.status,
             'timeMs', r.time_ms,
             'memoryKb', r.memory_kb,
             'stdout', r.stdout_excerpt,
             'stderr', r.stderr_excerpt,
             'compileOutput', r.compile_output
           )
           order by r.id
         )
    into v_results
  from public.code_test_results r
  where r.submission_id = p_submission_id
    /**
     * A hidden test is never reported through this function, even to staff who
     * could read the row directly. The invigilator's question is "did this
     * candidate's code run"; the hidden tests' contents are the mark scheme's.
     */
    and r.hidden = false;

  return jsonb_build_object(
    'submissionId', p_submission_id,
    'kind', v_submission.kind,
    'status', v_submission.status,
    'language', v_submission.language_key,
    'error', v_submission.error,
    'results', coalesce(v_results, '[]'::jsonb),
    'serverNow', now()
  );
end;
$fn$;

-- -----------------------------------------------------------------------------
-- 9. save_response — a candidate never reports their own test results
--
--     The 0013 body VERBATIM, with one refusal added beside Pass 8's. The
--     eight-parameter signature is unchanged, so `create or replace` genuinely
--     replaces: adding a parameter would create a second OVERLOAD that Supabase's
--     default privileges would promptly make anon-callable (the Pass 8 trap).
-- -----------------------------------------------------------------------------
create or replace function public.save_response(
  p_attempt_item_id  uuid,
  p_value            jsonb,
  p_seq              integer,
  p_idempotency_key  text,
  p_client_ts        timestamptz default null,
  p_flagged          boolean default null,
  p_visited          boolean default true,
  p_session_id       text default null
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = ''
as $fn$
declare
  v_attempt_id uuid;
  v_section_id uuid;
  v_position   integer;
  v_attempt    public.attempts%rowtype;
  v_existing   public.responses%rowtype;
  v_accepted   boolean := false;
  v_mode       jsonb;
  v_title      text;
  v_reason     text;
begin
  select ai.attempt_id, ai.section_id, ai.position
    into v_attempt_id, v_section_id, v_position
  from public.attempt_items ai
  where ai.id = p_attempt_item_id;

  if v_attempt_id is null then
    raise exception 'question not found in this attempt' using errcode = 'P0002';
  end if;

  select * into v_attempt from public.attempts a where a.id = v_attempt_id;

  if v_attempt.status in ('SUBMITTED', 'AUTO_SUBMITTED', 'VOIDED') then
    raise exception
      'this attempt was already submitted; no further changes can be saved (status %)',
      v_attempt.status using errcode = '42501';
  end if;

  if v_attempt.status = 'NEEDS_MANUAL' then
    raise exception
      'this attempt has been submitted and is being marked; no further changes can be saved'
      using errcode = '42501';
  end if;

  if v_attempt.active_session_id is not null
     and (p_session_id is null or p_session_id <> v_attempt.active_session_id) then
    raise exception
      'this exam has been opened in another window or on another device; this session is no longer active'
      using errcode = '42501';
  end if;

  if v_attempt.paused_at is not null then
    raise exception
      'an invigilator has paused this exam; answers cannot be saved until it is resumed'
      using errcode = '42501';
  end if;

  -- Pass 10 -----------------------------------------------------------------
  if v_section_id is not null then
    if not app.attempt_section_writable(v_attempt_id, v_section_id) then
      select s.title, s.lock_reason into v_title, v_reason
      from public.attempt_sections s
      where s.attempt_id = v_attempt_id and s.section_id = v_section_id;

      if coalesce(v_reason, 'expired') = 'expired' then
        raise exception
          'the time for "%" has ended; answers in it can no longer be saved',
          coalesce(nullif(v_title, ''), 'this section')
          using errcode = '42501';
      else
        raise exception
          '"%" has been completed and can no longer be changed',
          coalesce(nullif(v_title, ''), 'this section')
          using errcode = '42501';
      end if;
    end if;
  end if;

  v_mode := app.attempt_mode(v_attempt_id);

  if coalesce(v_mode ->> 'navigation', 'free') = 'linear' then
    if app.response_is_answered(
         (select r.value_jsonb from public.responses r where r.attempt_item_id = p_attempt_item_id)
       )
       and exists (
         select 1
         from public.responses r2
         join public.attempt_items ai2 on ai2.id = r2.attempt_item_id
         where r2.attempt_id = v_attempt_id
           and ai2.position > v_position
           and app.response_is_answered(r2.value_jsonb)
       ) then
      raise exception
        'this paper is answered in order; an answer cannot be changed once a later question has been answered'
        using errcode = '42501';
    end if;
  end if;
  -- end Pass 10 --------------------------------------------------------------

  -- Pass 8: a file answer is recorded by uploading, never by naming files.
  if p_value ? 'artifactIds' then
    raise exception
      'a file answer is recorded by uploading the file, not by sending a list of files'
      using errcode = '42501';
  end if;

  /**
   * Pass 12: a candidate never reports their own test results.
   *
   * The same rule as `artifactIds` above and for a sharper reason: the test
   * results ARE the mark on a coding item, so a client able to send
   * `testResults: [all passed]` would be able to award itself full marks. The
   * results are written by `complete_code_submission()`, which only the system
   * may call, and the grading worker attaches them from `code_test_results`.
   */
  if p_value ? 'testResults' then
    raise exception
      'test results are recorded by running the code, not by sending a list of results'
      using errcode = '42501';
  end if;

  -- A replay of an already-accepted write: report success without touching
  -- anything, so an outbox flushing twice is harmless.
  if exists (
    select 1 from public.response_events e where e.idempotency_key = p_idempotency_key
  ) then
    select * into v_existing from public.responses r where r.attempt_item_id = p_attempt_item_id;
    return jsonb_build_object(
      'accepted', false,
      'duplicate', true,
      'seq', coalesce(v_existing.seq, 0),
      'serverNow', now()
    );
  end if;

  select * into v_existing from public.responses r where r.attempt_item_id = p_attempt_item_id;

  if v_existing.attempt_item_id is null then
    insert into public.responses (attempt_item_id, attempt_id, value_jsonb, seq, flagged, visited)
    values (
      p_attempt_item_id, v_attempt_id, p_value, p_seq,
      coalesce(p_flagged, false), coalesce(p_visited, true)
    );
    v_accepted := true;
  elsif p_seq > v_existing.seq then
    update public.responses
       set value_jsonb = p_value,
           seq         = p_seq,
           flagged     = coalesce(p_flagged, flagged),
           visited     = coalesce(p_visited, visited)
     where attempt_item_id = p_attempt_item_id;
    v_accepted := true;
  end if;

  if not v_accepted then
    return jsonb_build_object(
      'accepted', false,
      'stale', true,
      'seq', v_existing.seq,
      'serverNow', now()
    );
  end if;

  insert into public.response_events (
    attempt_item_id, attempt_id, seq, value_jsonb, idempotency_key, client_ts
  )
  values (p_attempt_item_id, v_attempt_id, p_seq, p_value, p_idempotency_key, p_client_ts);

  return jsonb_build_object('accepted', true, 'seq', p_seq, 'serverNow', now());
end;
$fn$;

-- -----------------------------------------------------------------------------
-- 10. Grants — BOTH revokes on every new function
--
--     `revoke … from anon, authenticated` removes Supabase's named
--     default-privilege grants; `revoke … from public` removes SQL's own implicit
--     grant to the PUBLIC pseudo-role. Either alone leaves `anon` a path in — the
--     trap that has bitten in Passes 3, 5, 8 and 11.
-- -----------------------------------------------------------------------------
revoke all on function public.open_code_submission(uuid, text, text, text, text, jsonb, integer, integer, integer, text)
  from public, anon;
revoke all on function public.complete_code_submission(uuid, text, jsonb, text)
  from public, anon, authenticated;
revoke all on function public.get_code_run_results(uuid) from public, anon;
revoke all on function public.save_response(uuid, jsonb, integer, text, timestamptz, boolean, boolean, text)
  from public, anon;

grant execute on function public.open_code_submission(uuid, text, text, text, text, jsonb, integer, integer, integer, text)
  to authenticated, service_role;
grant execute on function public.complete_code_submission(uuid, text, jsonb, text)
  to service_role;
grant execute on function public.get_code_run_results(uuid) to authenticated, service_role;
grant execute on function public.save_response(uuid, jsonb, integer, text, timestamptz, boolean, boolean, text)
  to authenticated, service_role;
