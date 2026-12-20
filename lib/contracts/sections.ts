import { z } from 'zod';
import { ExamSessionId } from './integrity';

/**
 * Section navigation and per-section timing contracts (Pass 10, BUILD-SPEC §14).
 *
 * Two candidate-facing acts, both of which CHANGE SERVER STATE and are therefore
 * endpoints rather than client state:
 *
 *   enter   open a section. Under per-section timing this is what starts its
 *           clock; under sectional navigation it is what locks the one before.
 *   finish  close the section deliberately, and move on.
 *
 * Both carry the exam session id for the Pass 5 reason: a superseded tab must
 * not be able to finish a section in the window that replaced it. Both are Zod
 * validated here and re-checked in SQL, because the section state is the server's
 * and the browser is a terminal.
 */

export const EnterSectionInput = z
  .object({
    sessionId: ExamSessionId.nullish(),
  })
  .strict();
export type EnterSectionInput = z.infer<typeof EnterSectionInput>;

export const FinishSectionInput = z
  .object({
    sessionId: ExamSessionId.nullish(),
    /**
     * The candidate has been told what finishing costs and said yes.
     *
     * Required to be TRUE, rather than defaulted, because under sectional
     * navigation this request is irreversible: the section locks and its
     * questions cannot be answered again. An endpoint that performs an
     * irreversible act on an empty body is one stray retry away from doing it by
     * accident.
     */
    confirm: z.literal(true),
  })
  .strict();
export type FinishSectionInput = z.infer<typeof FinishSectionInput>;

export const SectionLockReason = z.enum(['expired', 'submitted', 'advanced']);
export type SectionLockReason = z.infer<typeof SectionLockReason>;

export const SectionStatus = z.enum(['not_started', 'active', 'expired', 'locked']);
export type SectionStatus = z.infer<typeof SectionStatus>;
