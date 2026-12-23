import {
  questionCount,
  toPoolFilter,
  toScheduleInput,
  toSectionInput,
  toSettingsInput,
  type ExamDraft,
  type ScheduleDraft,
} from './exam-draft';

/**
 * Saves, publishes and schedules an exam through the existing endpoints.
 *
 * It is several requests, so any of them can fail with the earlier ones already
 * done. `SaveProgress` records what exists; calling again continues from there:
 *
 *  - a draft that exists has its settings and sections REPLACED, never a second
 *    exam created beside it;
 *  - a published version is never rebuilt (it is frozen), only scheduled;
 *  - a step whose answer was lost in transit is looked up before being repeated,
 *    because repeating "create a sitting" makes a second sitting.
 */
export interface SaveProgress {
  examId: string | null;
  versionId: string | null;
  publishTried: boolean;
  published: boolean;
  scheduleTried: boolean;
  scheduleId: string | null;
  assigned: boolean;
}

export const NOTHING_SAVED: SaveProgress = {
  examId: null,
  versionId: null,
  publishTried: false,
  published: false,
  scheduleTried: false,
  scheduleId: null,
  assigned: false,
};

/** A failure whose message is already fit to show. */
export class SaveError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** The server's refusals name questions by id; these are the ones people meet. */
function plain(message: string): string {
  if (/worth different marks/iu.test(message)) {
    return 'The random questions carry different marks. Set "Marks per question" on the Basics screen.';
  }
  if (/is used twice|receive it twice/iu.test(message)) {
    return 'A question could appear twice in the same paper. Use different questions or banks for each section.';
  }
  return message;
}

/**
 * What a refusal says. The reasons are in `details`; `error` alone is often
 * only "Validation failed".
 */
export function readFailure(
  payload: unknown,
  status: number,
  word: (message: string) => string = (message) => message,
): string {
  const body = (typeof payload === 'object' && payload !== null ? payload : {}) as {
    error?: unknown;
    details?: unknown;
  };
  const details = Array.isArray(body.details)
    ? [
        ...new Set(
          body.details
            .map((entry) => (entry as { message?: unknown } | null)?.message)
            .filter((message): message is string => typeof message === 'string')
            .map(word),
        ),
      ]
    : [];
  if (details.length > 0) return details.join(' ');
  return typeof body.error === 'string' ? word(body.error) : `The server answered ${status}.`;
}

async function api<T>(method: string, url: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
  } catch {
    throw new SaveError('Connection problem. Check your network and try again.', 0);
  }
  const payload: unknown = await response.json().catch(() => ({}));
  if (!response.ok) throw new SaveError(readFailure(payload, response.status, plain), response.status);
  return payload as T;
}

type Say = (message: string) => void;

/** Creates the draft, or brings the one already created up to date. */
export async function saveDraft(draft: ExamDraft, progress: SaveProgress, say: Say): Promise<void> {
  say('Saving the exam…');
  const settings = toSettingsInput(draft.settings);

  if (progress.versionId === null) {
    const made = await api<{ examId: string; examVersionId: string }>('POST', '/api/v1/exams', {
      title: draft.title,
      description: draft.description,
      settings,
    });
    progress.examId = made.examId;
    progress.versionId = made.examVersionId;
  } else {
    await api('PUT', `/api/v1/exam-versions/${progress.versionId}/settings`, { settings });
    const existing = await api<{ sections: Array<{ id: string }> }>(
      'GET',
      `/api/v1/exam-versions/${progress.versionId}/sections`,
    );
    for (const section of existing.sections) {
      await api('DELETE', `/api/v1/sections/${section.id}`);
    }
  }

  say('Adding the questions…');
  for (const [index, section] of draft.sections.entries()) {
    const { sectionId } = await api<{ sectionId: string }>(
      'POST',
      `/api/v1/exam-versions/${progress.versionId}/sections`,
      toSectionInput(draft, index),
    );
    const rules = `/api/v1/sections/${sectionId}/rules`;

    if (section.mode === 'pick') {
      // The endpoint takes at most 200 at a time and appends in order.
      for (let at = 0; at < section.picks.length; at += 200) {
        await api('POST', rules, {
          questionVersionIds: section.picks.slice(at, at + 200).map((pick) => pick.versionId),
        });
      }
    } else if (section.bankId !== '' && questionCount(section) > 0) {
      await api('POST', rules, {
        kind: 'draw',
        drawCount: questionCount(section),
        poolFilter: toPoolFilter(section),
      });
    }
  }
}

/** Did an earlier publish go through although its answer never arrived? */
async function wasPublished(versionId: string): Promise<boolean> {
  const { exams } = await api<{
    exams: Array<{ exam_versions: Array<{ id: string; published_at: string | null }> }>;
  }>('GET', '/api/v1/exams');
  return exams.some((exam) =>
    exam.exam_versions.some((version) => version.id === versionId && version.published_at !== null),
  );
}

/** Opens the window and assigns the cohort. Needs a published version. */
export async function scheduleExam(
  schedule: ScheduleDraft,
  progress: SaveProgress,
  say: Say,
): Promise<void> {
  const versionId = progress.versionId!;
  say('Scheduling the exam…');

  if (progress.scheduleId === null && progress.scheduleTried) {
    const { schedules } = await api<{ schedules: Array<{ id: string; exam_version_id: string }> }>(
      'GET',
      '/api/v1/schedules',
    );
    progress.scheduleId =
      schedules.find((entry) => entry.exam_version_id === versionId)?.id ?? null;
  }
  if (progress.scheduleId === null) {
    progress.scheduleTried = true;
    const made = await api<{ scheduleId: string }>(
      'POST',
      '/api/v1/schedules',
      toScheduleInput(schedule, versionId),
    );
    progress.scheduleId = made.scheduleId;
  }

  if (!progress.assigned) {
    say('Adding the candidates…');
    try {
      await api('POST', `/api/v1/schedules/${progress.scheduleId}/assignments`, {
        cohortId: schedule.cohortId,
      });
    } catch (cause) {
      // 409: an earlier attempt already assigned them, which is what was asked.
      if (!(cause instanceof SaveError && cause.status === 409)) throw cause;
    }
    progress.assigned = true;
  }
}

export async function publishAndSchedule(
  draft: ExamDraft,
  progress: SaveProgress,
  say: Say,
): Promise<void> {
  if (!progress.published && progress.publishTried && progress.versionId !== null) {
    progress.published = await wasPublished(progress.versionId);
  }
  if (!progress.published) {
    await saveDraft(draft, progress, say);
    say('Publishing the exam…');
    progress.publishTried = true;
    await api('POST', `/api/v1/exam-versions/${progress.versionId}/publish`);
    progress.published = true;
  }
  await scheduleExam(draft.schedule, progress, say);
}
