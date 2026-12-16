import type { Job } from 'bullmq';
import { ARTIFACT_BUCKET } from '../../lib/contracts';
import { createScanner, type ScanProvider } from '../../lib/services/artifacts/scan';
import { serviceClient } from './precreate';

/**
 * Scanning candidate answer files (§15.2 — "size/type checks + virus scan").
 *
 * Runs in the worker for the Pass 6 reason: reading 25 MB of bytes and walking
 * them is CPU and memory a request thread has no business holding, and an exam
 * is in progress next door. The upload route stages the file, records it as
 * `pending`, and returns.
 *
 * ## What `pending` means for the candidate
 *
 * Their answer is SAVED. The scan decides whether a marker may be handed the
 * bytes, not whether the answer counts — a photograph whose scan has not
 * finished when the bell rings is still their submitted work, and the queue
 * still gets the item. Anything else would make a background job able to lose a
 * candidate's answer.
 *
 * ## What a verdict of `infected` does
 *
 * Quarantines, never deletes. The row stays, the bytes stay, the audit trail
 * records it, and `artifact_storage_key()` refuses to sign a URL for it. A
 * candidate whose answer was quarantined needs an invigilator's judgement, not a
 * file that silently vanished.
 */

export interface ArtifactScanResult {
  artifactId: string;
  status: 'clean' | 'infected' | 'error' | 'skipped' | 'gone';
  provider: string;
}

async function scanOne(
  artifactId: string,
  scanner: ScanProvider,
  log: (message: string, meta?: Record<string, unknown>) => void,
): Promise<ArtifactScanResult> {
  const service = serviceClient();

  const { data: rows } = await service
    .from('answer_artifacts')
    .select('id, storage_key, mime, bytes, file_name, scan_status')
    .eq('id', artifactId)
    .limit(1);

  const artifact = (rows ?? [])[0];
  if (!artifact) {
    // Deleted, or the queue outlived a database reset. Permanent, not a failure.
    log('scan.gone', { artifactId });
    return { artifactId, status: 'gone', provider: scanner.name };
  }

  if (artifact.scan_status !== 'pending') {
    return {
      artifactId,
      status: artifact.scan_status as ArtifactScanResult['status'],
      provider: scanner.name,
    };
  }

  const download = await service.storage.from(ARTIFACT_BUCKET).download(artifact.storage_key);

  if (download.error || !download.data) {
    /**
     * The row exists and the object does not.
     *
     * Recorded as `error` rather than retried forever: the upload path removes
     * the object only when the row insert FAILED, so a row with no object means
     * something has gone wrong that a retry cannot fix, and a marker needs to be
     * told rather than left with a file that never loads.
     */
    await service.rpc('record_artifact_scan', {
      p_artifact_id: artifactId,
      p_status: 'error',
      p_detail: `the stored file could not be read: ${download.error?.message ?? 'missing'}`,
    });
    return { artifactId, status: 'error', provider: scanner.name };
  }

  const bytes = new Uint8Array(await download.data.arrayBuffer());

  const verdict = await scanner.scan({
    bytes,
    mime: artifact.mime,
    fileName: artifact.file_name,
  });

  const { error } = await service.rpc('record_artifact_scan', {
    p_artifact_id: artifactId,
    p_status: verdict.status,
    p_detail: verdict.detail,
  });

  if (error) throw new Error(`recording the scan failed: ${error.message}`);

  if (verdict.status === 'infected') {
    log('scan.quarantined', { artifactId, detail: verdict.detail, provider: scanner.name });
  }

  return { artifactId, status: verdict.status, provider: scanner.name };
}

export async function processArtifactScan(
  job: Job<{ artifactId: string }>,
): Promise<ArtifactScanResult> {
  const { artifactId } = job.data;
  if (!artifactId) throw new Error('scan job has no artifactId');

  const log = (message: string, meta: Record<string, unknown> = {}) => {
    console.log(
      JSON.stringify({ ts: new Date().toISOString(), msg: message, jobId: job.id, ...meta }),
    );
  };

  return scanOne(artifactId, createScanner(), log);
}

/**
 * The sweeper beside the queue, as everywhere in this system.
 *
 * `pending_artifact_scans()` reads the database directly, so a file uploaded
 * while Redis was down is scanned on the next tick rather than staying `pending`
 * for ever — and a marker is never left looking at an unscanned answer because
 * of a queue outage during the exam.
 */
export async function sweepPendingArtifactScans(
  limit = 25,
): Promise<{ checked: number; scanned: number; infected: number; failed: number }> {
  const summary = { checked: 0, scanned: 0, infected: 0, failed: 0 };
  const service = serviceClient();

  const { data, error } = await service.rpc('pending_artifact_scans', { p_limit: limit });
  if (error) {
    console.error('[scan.sweeper]', error.message);
    return summary;
  }

  const scanner = createScanner();
  const log = (message: string, meta: Record<string, unknown> = {}) => {
    console.log(JSON.stringify({ ts: new Date().toISOString(), msg: message, ...meta }));
  };

  for (const row of (data ?? []) as Array<{ artifact_id: string }>) {
    summary.checked += 1;
    try {
      const result = await scanOne(row.artifact_id, scanner, log);
      if (result.status === 'infected') summary.infected += 1;
      if (result.status !== 'gone') summary.scanned += 1;
    } catch (cause) {
      summary.failed += 1;
      console.error('[scan.sweeper]', row.artifact_id, cause);
    }
  }

  return summary;
}
