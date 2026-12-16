import { NextResponse } from 'next/server';
import { createClient } from '@/lib/db/server';
import { ImportDryRunInput } from '@/lib/contracts';
import { parseMultipart, serverError, unauthorized } from '@/lib/services/http';
import { dryRunImport } from '@/lib/services/imports';
import { getSessionProfile } from '@/lib/auth/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/imports/dry-run — parse and validate an XLSX upload.
 *
 * Writes nothing to the question bank. Returns a per-row preview with errors, so
 * the reviewer sees exactly what would be imported before anything is.
 */
export async function POST(request: Request) {
  const parsed = await parseMultipart(request, ImportDryRunInput);
  if (!parsed.ok) return parsed.response;

  const profile = await getSessionProfile();
  if (!profile) return unauthorized();

  try {
    const supabase = await createClient();
    const outcome = await dryRunImport(supabase, {
      bankId: parsed.data.bankId,
      file: { name: parsed.file.name, bytes: parsed.file.bytes },
      sheetName: parsed.data.sheetName,
    });

    if ('error' in outcome) {
      return NextResponse.json({ error: outcome.error }, { status: outcome.status });
    }

    return NextResponse.json(outcome.result);
  } catch (cause) {
    console.error('[imports.dry-run]', cause);
    return serverError('Could not read the uploaded file');
  }
}
