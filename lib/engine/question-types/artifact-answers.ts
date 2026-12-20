import { fail, isOk, issue, ok, type EngineIssue, type Result } from '../result';
import { NEEDS_MANUAL } from '../types';
import type {
  ArtifactValue,
  CandidatePresentation,
  CandidateView,
  FileUploadPayload,
  NoAnswerKey,
  PhotoUploadPayload,
  QuestionDefinition,
  QuestionTypeHandler,
  QuestionVersionLike,
  Score,
} from '../types';
import { mediaTargetIds, validateQuestionMedia, withMedia } from './shared';
import { MAX_ANSWER_ARTIFACTS, validateArtifactResponse, validateManualDefinition } from './manual';
import { manualQtiExport } from './qti-fragments';

/**
 * file_upload and photo_upload — answers that are FILES (Pass 8, §15.2).
 *
 * Both are the same question type wearing different clothes: the candidate
 * produces one or more artifacts, the artifacts live in a private bucket bound
 * to the attempt item, and a human marks them. They are two handlers rather than
 * one because the runner must offer completely different controls — a file
 * picker versus a camera, a gallery and a QR code — and because an examiner
 * choosing "photo of your working" has said something an `accept` list cannot.
 *
 * ```
 * file_upload   payload { accept?: ['.pdf'], maxFiles?, maxBytes?, media? }
 * photo_upload  payload { maxImages?, minImages?, media? }
 * both          answerKey {}
 * both          response  { artifactIds: string[] } | null
 * ```
 *
 * ## The response list is the SERVER's, not the browser's
 *
 * A candidate never sends `artifactIds`. The upload endpoint writes an
 * `answer_artifacts` row and rewrites the response from that table inside the
 * same transaction, so the list is always exactly what the server holds. There
 * is no request in which a candidate names an artifact id, which removes the
 * whole class of "claim someone else's upload as my answer" from the surface —
 * and `validateResponse` here is then a check on OUR writes, not on theirs.
 *
 * ## `accept` is a convenience, not a control
 *
 * The runner passes it to the file picker and the server checks the real bytes.
 * §15.2 asks for "size/type checks + virus scan", and all three happen in
 * `lib/services/artifacts` against the actual content: an extension list in a
 * payload is a hint to a dialog box, and treating it as a security boundary
 * would be the inert-control mistake Pass 6 named.
 */

/* ---------------------------------------------------------------------------
 * file_upload
 * ------------------------------------------------------------------------- */

export type FileUploadDefinition = QuestionDefinition<FileUploadPayload, NoAnswerKey>;
export type FileUploadVersion = QuestionVersionLike<FileUploadPayload, NoAnswerKey>;

/** 25 MB. A scanned answer booklet fits; a video does not, and should not. */
export const MAX_ANSWER_FILE_BYTES = 25 * 1024 * 1024;

const EXTENSION = /^\.[a-z0-9]{1,12}$/;

export function validateFileUploadPayload(
  payload: unknown,
  path = 'payload',
): Result<FileUploadPayload> {
  if (payload === null || payload === undefined) return ok({});
  if (typeof payload !== 'object' || Array.isArray(payload)) {
    return fail(issue(path, 'invalid_type', 'payload must be an object'));
  }

  const issues: EngineIssue[] = [];
  const { accept, maxFiles, maxBytes } = payload as FileUploadPayload;

  let cleanedAccept: string[] | undefined;
  if (accept !== undefined) {
    if (!Array.isArray(accept)) {
      issues.push(issue(`${path}.accept`, 'invalid_type', 'accept must be an array'));
    } else {
      const seen = new Set<string>();
      cleanedAccept = [];
      accept.forEach((raw, index) => {
        const at = `${path}.accept.${index}`;
        if (typeof raw !== 'string') {
          issues.push(issue(at, 'invalid_type', 'an extension is required'));
          return;
        }
        const ext = raw.trim().toLowerCase();
        if (!EXTENSION.test(ext)) {
          issues.push(issue(at, 'invalid_type', `"${raw}" is not an extension like ".pdf"`));
          return;
        }
        if (seen.has(ext)) {
          issues.push(issue(at, 'duplicate', `"${ext}" is listed twice`));
          return;
        }
        seen.add(ext);
        cleanedAccept?.push(ext);
      });
      if (cleanedAccept.length === 0) cleanedAccept = undefined;
    }
  }

  if (
    maxFiles !== undefined &&
    (!Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > MAX_ANSWER_ARTIFACTS)
  ) {
    issues.push(
      issue(`${path}.maxFiles`, 'out_of_range', `maxFiles must be 1…${MAX_ANSWER_ARTIFACTS}`),
    );
  }

  if (
    maxBytes !== undefined &&
    (typeof maxBytes !== 'number' ||
      !Number.isInteger(maxBytes) ||
      maxBytes < 1024 ||
      maxBytes > MAX_ANSWER_FILE_BYTES)
  ) {
    issues.push(
      issue(
        `${path}.maxBytes`,
        'out_of_range',
        `maxBytes must be between 1024 and ${MAX_ANSWER_FILE_BYTES}`,
      ),
    );
  }

  const media = validateQuestionMedia(payload, mediaTargetIds(), `${path}.media`);
  if (!isOk(media)) issues.push(...media.errors);

  if (issues.length > 0) return fail(...issues);

  return ok(
    withMedia(
      {
        ...(cleanedAccept === undefined ? {} : { accept: cleanedAccept }),
        ...(maxFiles === undefined ? {} : { maxFiles }),
        ...(maxBytes === undefined ? {} : { maxBytes }),
      },
      isOk(media) ? media.value : undefined,
    ) as FileUploadPayload,
  );
}

export function validateFileUploadDefinition(
  definition: FileUploadDefinition,
): Result<FileUploadDefinition> {
  const issues: EngineIssue[] = [];

  const payload = validateFileUploadPayload(definition.payload);
  if (!isOk(payload)) issues.push(...payload.errors);

  const manual = validateManualDefinition(definition);
  if (!isOk(manual)) issues.push(...manual.errors);

  if (issues.length > 0) return fail(...issues);
  return ok(definition);
}

export function toFileUploadCandidatePayload(
  version: FileUploadVersion,
  _presentation?: CandidatePresentation,
): Result<CandidateView<FileUploadPayload>> {
  const payload = validateFileUploadPayload(version.payload);
  if (!isOk(payload)) return fail(...payload.errors);

  return ok({
    questionVersionId: version.id,
    type: version.type,
    stemRich: version.stemRich,
    payload: payload.value,
    maxMarks: version.defaultMarks,
    negativeMarks: version.negativeMarks,
  });
}

export function validateFileUploadResponse(value: unknown): Result<ArtifactValue> {
  return validateArtifactResponse(value);
}

export function gradeFileUpload(): Score {
  return NEEDS_MANUAL;
}

export const fileUploadHandler: QuestionTypeHandler<
  FileUploadPayload,
  ArtifactValue,
  NoAnswerKey,
  FileUploadPayload
> = {
  key: 'file_upload',
  manual: true,
  validateDefinition: (definition) => validateFileUploadDefinition(definition),
  toCandidatePayload: (version, presentation) =>
    toFileUploadCandidatePayload(version, presentation),
  validateResponse: validateFileUploadResponse,
  grade: gradeFileUpload,
  toQtiExport: (version) => manualQtiExport(version as never, 'file'),
};

/* ---------------------------------------------------------------------------
 * photo_upload (§15.2)
 * ------------------------------------------------------------------------- */

export type PhotoUploadDefinition = QuestionDefinition<PhotoUploadPayload, NoAnswerKey>;
export type PhotoUploadVersion = QuestionVersionLike<PhotoUploadPayload, NoAnswerKey>;

export const MAX_ANSWER_PHOTOS = 8;

export function validatePhotoUploadPayload(
  payload: unknown,
  path = 'payload',
): Result<PhotoUploadPayload> {
  if (payload === null || payload === undefined) return ok({});
  if (typeof payload !== 'object' || Array.isArray(payload)) {
    return fail(issue(path, 'invalid_type', 'payload must be an object'));
  }

  const issues: EngineIssue[] = [];
  const { maxImages, minImages } = payload as PhotoUploadPayload;

  if (
    maxImages !== undefined &&
    (!Number.isInteger(maxImages) || maxImages < 1 || maxImages > MAX_ANSWER_PHOTOS)
  ) {
    issues.push(
      issue(`${path}.maxImages`, 'out_of_range', `maxImages must be 1…${MAX_ANSWER_PHOTOS}`),
    );
  }
  if (
    minImages !== undefined &&
    (!Number.isInteger(minImages) || minImages < 1 || minImages > MAX_ANSWER_PHOTOS)
  ) {
    issues.push(
      issue(`${path}.minImages`, 'out_of_range', `minImages must be 1…${MAX_ANSWER_PHOTOS}`),
    );
  }
  if (
    typeof maxImages === 'number' &&
    typeof minImages === 'number' &&
    minImages > maxImages
  ) {
    issues.push(issue(`${path}.minImages`, 'inconsistent', 'minImages cannot exceed maxImages'));
  }

  const media = validateQuestionMedia(payload, mediaTargetIds(), `${path}.media`);
  if (!isOk(media)) issues.push(...media.errors);

  if (issues.length > 0) return fail(...issues);

  return ok(
    withMedia(
      {
        ...(maxImages === undefined ? {} : { maxImages }),
        ...(minImages === undefined ? {} : { minImages }),
      },
      isOk(media) ? media.value : undefined,
    ) as PhotoUploadPayload,
  );
}

export function validatePhotoUploadDefinition(
  definition: PhotoUploadDefinition,
): Result<PhotoUploadDefinition> {
  const issues: EngineIssue[] = [];

  const payload = validatePhotoUploadPayload(definition.payload);
  if (!isOk(payload)) issues.push(...payload.errors);

  const manual = validateManualDefinition(definition);
  if (!isOk(manual)) issues.push(...manual.errors);

  if (issues.length > 0) return fail(...issues);
  return ok(definition);
}

export function toPhotoUploadCandidatePayload(
  version: PhotoUploadVersion,
  _presentation?: CandidatePresentation,
): Result<CandidateView<PhotoUploadPayload>> {
  const payload = validatePhotoUploadPayload(version.payload);
  if (!isOk(payload)) return fail(...payload.errors);

  return ok({
    questionVersionId: version.id,
    type: version.type,
    stemRich: version.stemRich,
    payload: payload.value,
    maxMarks: version.defaultMarks,
    negativeMarks: version.negativeMarks,
  });
}

export function validatePhotoUploadResponse(value: unknown): Result<ArtifactValue> {
  return validateArtifactResponse(value, MAX_ANSWER_PHOTOS);
}

export function gradePhotoUpload(): Score {
  return NEEDS_MANUAL;
}

export const photoUploadHandler: QuestionTypeHandler<
  PhotoUploadPayload,
  ArtifactValue,
  NoAnswerKey,
  PhotoUploadPayload
> = {
  key: 'photo_upload',
  manual: true,
  validateDefinition: (definition) => validatePhotoUploadDefinition(definition),
  toCandidatePayload: (version, presentation) =>
    toPhotoUploadCandidatePayload(version, presentation),
  validateResponse: validatePhotoUploadResponse,
  grade: gradePhotoUpload,
  toQtiExport: (version) => manualQtiExport(version as never, 'photo'),
};
