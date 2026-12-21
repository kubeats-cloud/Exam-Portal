import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/types';
import { hasLocalSupabase, serviceClient, signInAs, signOutLocal } from './helpers';
import type { ExportActor } from '@/lib/services/exports/schedule';
import { buildDeliveryFixture, type DeliveryFixture } from './helpers-delivery';
import { ensureAttempt, startAttempt, submitAttempt } from '@/lib/services/attempts';
import { gradeAttemptById } from '@/lib/services/grading';
import { releaseScheduleResults } from '@/lib/services/results';
import { reportIntegrityEvent } from '@/lib/services/integrity';
import {
  attendanceExport,
  buildScheduleExport,
  incidentsExport,
  marksheetExport,
} from '@/lib/services/exports/schedule';
import { csvText } from '@/lib/services/exports/csv';

/**
 * Per-sitting exports against local Supabase (parity backlog §E #10).
 *
 * The claim that decides this feature is the marksheet's: it must be REFUSED
 * before release and contain released rows only after it. Asserted in both
 * directions over one sitting, because a guard that has only ever been seen to
 * refuse is a guard nobody has watched work — and one that has only ever been
 * seen to succeed is worse.
 *
 * Two candidates are assigned and only one of them sits, so the attendance sheet
 * has something to be wrong about: a register built from `attempts` alone cannot
 * show an absence, which is the one thing a register is for.
 */
const describeDb = hasLocalSupabase ? describe : describe.skip;

/** Parses the CSV this suite's own writer produced, so assertions are about ROWS. */
function parse(rows: unknown[][]): string[][] {
  return csvText(rows)
    .split('\r\n')
    .map((line) => line.slice(1, -1).split('","'));
}

describeDb('Per-sitting exports', () => {
  let fixture: DeliveryFixture;
  let student: SupabaseClient<Database>;
  let examiner: SupabaseClient<Database>;
  let admin: SupabaseClient<Database>;
  let second: SupabaseClient<Database>;
  let service: SupabaseClient<Database>;
  let attemptId = '';
  let secondAttemptId = '';
  let absentId = '';

  /*
    The role sets the export service checks, built here rather than read from a
    live session: `hasAnyRole()` is pure, and the point of these three is to say
    in one place which caller is which. They mirror the grants the seed makes.
  */
  const actor = (...roles: ExportActor['roles'][number]['role_key'][]): ExportActor => ({
    roles: roles.map((role_key) => ({ role_key, scope_type: 'org' as const, scope_id: null })),
  });
  const examinerActor = actor('examiner');
  const adminActor = actor('org_admin');
  const studentActor = actor('student');

  beforeAll(async () => {
    fixture = await buildDeliveryFixture({
      label: 'exports',
      questionCount: 4,
      closesInMs: 4 * 3_600_000,
      /* A second assigned candidate who never opens the paper. The attendance
         report's whole job is to show them. */
      extraCandidates: ['student2'],
    });

    [student, second, examiner, admin] = await Promise.all([
      signInAs('student'),
      signInAs('student2'),
      signInAs('examiner'),
      signInAs('admin'),
    ]);
    service = serviceClient();

    absentId = fixture.extraCandidateIds['student2'] ?? '';

    const built = await ensureAttempt(student, {
      scheduleId: fixture.scheduleId,
      userId: fixture.studentId,
    });
    if ('error' in built) throw new Error(`ensure: ${built.error}`);
    attemptId = built.attemptId;

    const started = await startAttempt(student, attemptId);
    if ('error' in started) throw new Error(`start: ${started.error}`);

    /*
      Two integrity signals while the paper is LIVE, through the real path — the
      browser reports, `record_integrity_event()` decides whether each counts.
      Fired back to back on purpose: the second lands inside Pass 5's coalescing
      window, so one is counted and one is not, which is exactly the pair the
      incidents report has to show. A direct INSERT would not exercise any of
      that, and `authenticated` has no INSERT on that table in any case.
    */
    for (const type of ['window_blur', 'window_blur']) {
      const reported = await reportIntegrityEvent(student, {
        attemptId,
        input: { type, detail: {} },
      });
      if ('error' in reported) throw new Error(`integrity: ${reported.error}`);
    }

    /* No answers. The marksheet is about WHETHER a result is released, not about
       what it says, and an unanswered paper still grades to a real row. */
    const submitted = await submitAttempt(student, attemptId);
    if ('error' in submitted) throw new Error(`submit: ${submitted.error}`);

    const graded = await gradeAttemptById(service, attemptId);
    if ('error' in graded) throw new Error(`grade: ${graded.error}`);
  }, 180_000);

  afterAll(async () => {
    await fixture?.cleanup();
    await Promise.all([
      signOutLocal(student),
      signOutLocal(second),
      signOutLocal(examiner),
      signOutLocal(admin),
    ]);
  });

  /* ======================================================================= */
  describe('attendance', () => {
    it('lists every ASSIGNED candidate, including one who never sat', async () => {
      const outcome = await attendanceExport(examiner, examinerActor, fixture.scheduleId);
      expect('export' in outcome, JSON.stringify(outcome)).toBe(true);
      if (!('export' in outcome)) return;

      const rows = parse(outcome.export.rows);
      expect(rows[0]).toEqual([
        'Candidate id',
        'Candidate name',
        'Attempt status',
        'Started (UTC)',
        'Submitted (UTC)',
        'Submit reason',
        'Reopened',
      ]);

      const byId = new Map(rows.slice(1).map((row) => [row[0], row]));

      expect(byId.has(fixture.studentId), 'the candidate who sat').toBe(true);
      expect(byId.get(fixture.studentId)?.[2]).toBe('SUBMITTED');

      expect(absentId).not.toBe('');
      expect(byId.has(absentId), 'the candidate who did not').toBe(true);
      expect(
        byId.get(absentId)?.[2],
        'never opened the paper — not claimed as absent, which only an invigilator can say',
      ).toBe('ASSIGNED_NO_ATTEMPT');

      expect(outcome.export.rowCount).toBe(rows.length - 1);
      expect(outcome.export.filename).toMatch(/^attendance-.*\.csv$/u);
    });

    it('leaves the name blank for an examiner and fills it for an org admin', async () => {
      /*
        `profiles_select_org_admin` is the only policy returning somebody else's
        profile. Asserted BOTH ways in one test, because "the column is empty" on
        its own is also what a broken join looks like.
      */
      const asExaminer = await attendanceExport(examiner, examinerActor, fixture.scheduleId);
      const asAdmin = await attendanceExport(admin, adminActor, fixture.scheduleId);
      if (!('export' in asExaminer) || !('export' in asAdmin)) throw new Error('export failed');

      const examinerRow = parse(asExaminer.export.rows)
        .slice(1)
        .find((row) => row[0] === fixture.studentId);
      const adminRow = parse(asAdmin.export.rows)
        .slice(1)
        .find((row) => row[0] === fixture.studentId);

      expect(examinerRow?.[1], 'an examiner cannot read the directory').toBe('');
      expect(adminRow?.[1], 'an org admin can').not.toBe('');
      /* And it is a NAME, never the id dressed up as one. */
      expect(adminRow?.[1]).not.toBe(fixture.studentId);
    });
  });

  /* ======================================================================= */
  describe('marksheet · the release guard', () => {
    it('refuses while nothing is released, and says why', async () => {
      const { data: held } = await service
        .from('results')
        .select('attempt_id, released_at')
        .eq('schedule_id', fixture.scheduleId);

      expect(held, 'the attempt is graded').toHaveLength(1);
      expect(held?.[0]?.released_at, 'and held').toBeNull();

      /* Staff CAN read the held row on screen — that is the point of a release
         decision. The export is what must not hand it over. */
      const outcome = await marksheetExport(examiner, examinerActor, fixture.scheduleId);

      expect('error' in outcome, 'a held sitting must not export a marksheet').toBe(true);
      if (!('error' in outcome)) return;
      expect(outcome.status).toBe(409);
      expect(outcome.error).toMatch(/have not been released/i);
    });

    it('refusing leaves no audit row — nothing was disclosed', async () => {
      const before = await exportAudits(fixture.scheduleId);
      const outcome = await buildScheduleExport(examiner, examinerActor, fixture.scheduleId, 'marksheet');
      expect('error' in outcome).toBe(true);

      const after = await exportAudits(fixture.scheduleId);
      expect(after.length, 'a refusal is not an export').toBe(before.length);
    });

    it('succeeds after release and carries the released rows', async () => {
      const released = await releaseScheduleResults(examiner, fixture.scheduleId, {
        note: 'released by the export suite',
        sendEmail: false,
      });
      if ('error' in released) throw new Error(`release: ${released.error}`);
      expect(released.outcome.released).toBe(1);

      const outcome = await marksheetExport(examiner, examinerActor, fixture.scheduleId);
      expect('export' in outcome, JSON.stringify(outcome)).toBe(true);
      if (!('export' in outcome)) return;

      const rows = parse(outcome.export.rows);
      expect(rows[0]?.[0]).toBe('Candidate id');
      expect(rows[0]).toContain('Released (UTC)');
      expect(outcome.export.rowCount).toBe(1);

      const row = rows[1]!;
      expect(row[0]).toBe(fixture.studentId);
      /* Every exported row carries a release timestamp. That is the guard
         restated per row: the SQL filter and the in-memory filter must agree. */
      expect(row[rows[0]!.indexOf('Released (UTC)')]).not.toBe('');

      const { data: stored } = await service
        .from('results')
        .select('total, max_total')
        .eq('attempt_id', attemptId)
        .single();
      expect(row[rows[0]!.indexOf('Marks')]).toBe(String(Number(stored!.total)));
      expect(row[rows[0]!.indexOf('Out of')]).toBe(String(Number(stored!.max_total)));
    });

    it('audits the download, naming the report and the row count', async () => {
      const outcome = await buildScheduleExport(examiner, examinerActor, fixture.scheduleId, 'marksheet');
      expect('export' in outcome).toBe(true);

      const audits = await exportAudits(fixture.scheduleId);
      const marksheet = audits.filter(
        (row) => (row.after_jsonb as { report?: string })?.report === 'marksheet',
      );

      expect(marksheet.length, 'a marksheet leaving the building is one audit row').toBe(1);
      expect((marksheet[0]?.after_jsonb as { rows?: number })?.rows).toBe(1);
    });

    /**
     * A HELD row must not reappear once some rows are released.
     *
     * The first draft of this service filtered in memory only; a `released_at`
     * added to a second attempt after the SQL `.not(...)` filter would have made
     * the two disagree. There are now two filters and this is what makes the
     * second one load-bearing.
     */
    it('excludes a result that is graded but still held', async () => {
      /*
        Driven through the candidate's OWN path — ensure, start, submit — rather
        than by writing a status. A candidate has no UPDATE grant on `attempts`
        (Pass 3), transitions go through `start_attempt()` / `finalize_attempt()`
        with their ownership checks, and `service_role` is refused the shortcut
        too: the first draft of this test set `status = 'SUBMITTED'` directly and
        the row stayed `PRECREATED`, which is that guard working.
      */
      const built = await ensureAttempt(second, {
        scheduleId: fixture.scheduleId,
        userId: absentId,
      });
      if ('error' in built) throw new Error(`ensure second: ${built.error}`);
      secondAttemptId = built.attemptId;

      const started = await startAttempt(second, secondAttemptId);
      if ('error' in started) throw new Error(`start second: ${started.error}`);

      const submitted = await submitAttempt(second, secondAttemptId);
      if ('error' in submitted) throw new Error(`submit second: ${submitted.error}`);

      const graded = await gradeAttemptById(service, secondAttemptId);
      if ('error' in graded) throw new Error(`grade second: ${graded.error}`);

      const { data: check } = await service
        .from('results')
        .select('attempt_id, released_at')
        .eq('schedule_id', fixture.scheduleId);
      expect(check, 'two results now').toHaveLength(2);
      expect(
        check?.filter((row) => row.released_at === null),
        'the second is held',
      ).toHaveLength(1);

      const outcome = await marksheetExport(examiner, examinerActor, fixture.scheduleId);
      expect('export' in outcome, JSON.stringify(outcome)).toBe(true);
      if (!('export' in outcome)) return;

      expect(outcome.export.rowCount, 'only the released one').toBe(1);
      const ids = parse(outcome.export.rows)
        .slice(1)
        .map((row) => row[0]);
      expect(ids).toEqual([fixture.studentId]);
      expect(ids, 'the held candidate must not appear').not.toContain(absentId);
    });
  });

  /* ======================================================================= */
  describe('incidents', () => {
    it('exports the events the server recorded, counted and uncounted', async () => {
      const outcome = await incidentsExport(examiner, examinerActor, fixture.scheduleId);
      expect('export' in outcome, JSON.stringify(outcome)).toBe(true);
      if (!('export' in outcome)) return;

      const rows = parse(outcome.export.rows);
      expect(rows[0]).toContain('Counted');
      expect(rows[0]).toContain('Warning number');
      expect(outcome.export.rowCount).toBe(2);

      const counted = rows[0]!.indexOf('Counted');
      const types = rows.slice(1).map((row) => row[rows[0]!.indexOf('Type')]);
      expect(types).toEqual(['window_blur', 'window_blur']);

      /*
        Both are present, and exactly one is counted. Exporting only the
        countable ones would hide the coalescing — one alt-tab fires two events —
        and make the warning numbers look wrong.
      */
      expect(rows.slice(1).map((row) => row[counted]).sort()).toEqual(['no', 'yes']);

      const warning = rows[0]!.indexOf('Warning number');
      expect(
        rows.slice(1).map((row) => row[warning]).sort(),
        'the server assigns the number, and only to the counted one',
      ).toEqual(['', '1']);
    });

    it('exports an empty report rather than refusing when nothing was flagged', async () => {
      /* Unlike the marksheet: "nothing was flagged in this sitting" is the
         answer a chief invigilator files, not a missing fact. */
      const other = await buildDeliveryFixture({ label: 'exports-quiet', questionCount: 2 });
      try {
        const outcome = await incidentsExport(examiner, examinerActor, other.scheduleId);
        expect('export' in outcome, JSON.stringify(outcome)).toBe(true);
        if (!('export' in outcome)) return;
        expect(outcome.export.rowCount).toBe(0);
        expect(outcome.export.rows).toHaveLength(1); // the header, and nothing else
      } finally {
        await other.cleanup();
      }
    }, 120_000);
  });

  /* ======================================================================= */
  describe('scoping', () => {
    it('refuses a sitting the caller cannot see', async () => {
      const outcome = await attendanceExport(
        examiner,
        examinerActor,
        '00000000-0000-4000-8000-000000000000',
      );
      expect('error' in outcome && outcome.status).toBe(404);
    });

    it('returns nothing to a candidate — RLS, not a role check', async () => {
      /*
        A student holds no `attempts_select_staff`, no `results_select_staff`
        and no `integrity_events_select_staff`, and cannot read the schedule
        either. The service never asks what role they hold; the schedule read
        comes back empty and the report is a 404.
      */
      const outcome = await attendanceExport(student, studentActor, fixture.scheduleId);
      expect('error' in outcome && outcome.status).toBe(404);

      const marks = await marksheetExport(student, studentActor, fixture.scheduleId);
      expect('error' in marks && marks.status).toBe(404);
    });
  });

  async function exportAudits(scheduleId: string) {
    const { data } = await service
      .from('audit_log')
      .select('action, entity, entity_id, after_jsonb')
      .eq('action', 'schedule.export')
      .eq('entity_id', scheduleId);
    return data ?? [];
  }
});
