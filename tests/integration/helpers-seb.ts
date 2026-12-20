import { serviceClient } from './helpers';

/**
 * Fixture helpers for the Pass 11 suites.
 *
 * Keys are written with the SERVICE-ROLE client rather than through
 * `set_exam_seb_config()` in most cases, for one reason: several of these tests
 * are about what happens when somebody who is NOT an author tries, so the fixture
 * must be able to put a key in place without being one. Where the audited staff
 * path is itself under test, the suite calls the RPC as the examiner and asserts
 * the audit row — see §3.
 *
 * The POLICY (`settings_jsonb.seb.require_seb`) is not set here at all: it is
 * frozen with the exam version, so `buildDeliveryFixture({ seb: … })` sets it
 * before publishing, exactly as an author would. The first draft of this file
 * tried to update a published version with the service-role client and was
 * refused by Pass 2's freeze trigger — which is the trigger working.
 */

/** Gives an exam version a Config Key and/or Browser Exam Keys. */
export async function setSebKeys(
  params: {
    examVersionId: string;
    configKey?: string | null;
    browserExamKeys?: string[];
    startUrl?: string;
    configXml?: string | null;
  },
): Promise<void> {
  const service = serviceClient();

  const { error } = await service.from('exam_seb_configs').upsert(
    {
      exam_version_id: params.examVersionId,
      config_key: params.configKey ?? null,
      browser_exam_keys: params.browserExamKeys ?? [],
      start_url: params.startUrl ?? 'http://127.0.0.1:3000/student',
      config_xml: params.configXml ?? null,
    },
    { onConflict: 'exam_version_id' },
  );

  if (error) throw new Error(`could not set SEB keys: ${error.message}`);
}
