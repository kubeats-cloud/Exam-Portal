import { NextResponse } from 'next/server';
import { createClient } from '@/lib/db/server';
import { ImportCommitInput } from '@/lib/contracts';
import { parseMultipart, serverError, unauthorized } from '@/lib/services/http';
import { commitImport } from '@/lib/services/imports';
import { getSessionProfile } from '@/lib/auth/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/imports/commit — write the questions.
 *
 * Re-parses and re-validates the same bytes and refuses unless EVERY row is
 * clean; `fingerprint` must match the previewed file. Nothing imports on error.
 */
export async function POST(request: Request) {
  const parsed = await parseMultipart(request, ImportCommitInput);
  if (!parsed.ok) return parsed.response;

  const profile = await getSessionProfile();
  if (!profile) return unauthorized();

  try {
    const supabase = await createClient();
    const outcome = await commitImport(supabase, {
      bankId: parsed.data.bankId,
      file: { name: parsed.file.name, bytes: parsed.file.bytes },
      sheetName: parsed.data.sheetName,
      fingerprint: parsed.data.fingerprint,
    });

    if ('error' in outcome) {
      return NextResponse.json(
        { error: outcome.error, details: outcome.details ?? null },
        { status: outcome.status },
      );
    }

    return NextResponse.json(outcome.result, { status: 201 });
  } catch (cause) {
    console.error('[imports.commit]', cause);
    return serverError('Could not import the uploaded file');
  }
}
