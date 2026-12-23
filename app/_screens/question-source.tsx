'use client';

import { useRef, useState } from 'react';
import Link from 'next/link';
import { QUESTION_TYPE_LABELS } from '@/lib/contracts';
import { FormField, FormGrid, SearchBox } from '@/app/_components/kit';
import { plural } from '@/app/_components/result-format';
import { poolKey, toPoolFilter, type PoolInfo, type SectionDraft } from './exam-draft';

/**
 * Where a section's questions come from: tick them, or pick N at random.
 *
 * Used by the creation flow and by the exam page's "Fixed questions", so nobody
 * has to paste an internal id. Everything loads when somebody ACTS (chooses a
 * bank, leaves a filter box), never on mount.
 */

/** The endpoint's own ceiling for one page of questions. */
const PAGE = 200;

export interface BankQuestion {
  versionId: string;
  stem: string;
  type: string;
  marks: number;
  negative: number;
  tags: string[];
}

export interface BankOption {
  id: string;
  name: string;
}

/** `capped`: a full page came back, so there may be more matches. */
type SearchOutcome = 'done' | 'capped' | 'failed';

export interface QuestionData {
  banks: Record<string, BankQuestion[] | undefined>;
  pools: Record<string, PoolInfo | undefined>;
  error: string | null;
  loadBank: (bankId: string) => Promise<void>;
  loadPool: (section: Pick<SectionDraft, 'bankId' | 'filter'>) => Promise<void>;
  /** Searches the whole bank and adds the matches to `banks`. */
  searchBank: (bankId: string, text: string) => Promise<SearchOutcome>;
}

const NO_FILTER = { tags: '', type: '', difficultyMin: '', difficultyMax: '' };

/** One cache per screen, held above the steps so going Back does not refetch. */
export function useQuestionData(): QuestionData {
  const [banks, setBanks] = useState<QuestionData['banks']>({});
  const [pools, setPools] = useState<QuestionData['pools']>({});
  const [error, setError] = useState<string | null>(null);
  const loaded = useRef(new Set<string>());

  async function loadPool(section: Pick<SectionDraft, 'bankId' | 'filter'>) {
    if (section.bankId === '') return;
    const key = poolKey(section);
    try {
      const response = await fetch('/api/v1/pools/count', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(toPoolFilter(section)),
      });
      if (!response.ok) throw new Error();
      const body = (await response.json()) as {
        size: number;
        sample: Array<{ defaultMarks: number }>;
      };
      setPools((current) => ({
        ...current,
        [key]: { size: body.size, sampleMarks: body.sample.map((entry) => entry.defaultMarks) },
      }));
      setError(null);
    } catch {
      setError('Could not count the questions. Check the filters and try again.');
    }
  }

  async function loadBank(bankId: string) {
    if (bankId === '' || loaded.current.has(bankId)) return;
    loaded.current.add(bankId);
    void loadPool({ bankId, filter: NO_FILTER });
    try {
      const rows = await fetchQuestions(bankId);
      setBanks((current) => ({ ...current, [bankId]: rows }));
      setError(null);
    } catch {
      loaded.current.delete(bankId);
      setError('Could not load the questions. Choose the bank again to retry.');
    }
  }

  async function searchBank(bankId: string, text: string): Promise<SearchOutcome> {
    try {
      const found = await fetchQuestions(bankId, text);
      // Added, not swapped in: a question ticked here stays listed afterwards.
      setBanks((current) => {
        const rows = current[bankId] ?? [];
        const known = new Set(rows.map((row) => row.versionId));
        return {
          ...current,
          [bankId]: [...rows, ...found.filter((row) => !known.has(row.versionId))],
        };
      });
      setError(null);
      return found.length >= PAGE ? 'capped' : 'done';
    } catch {
      setError('Could not search the bank. Change the search to try again.');
      return 'failed';
    }
  }

  return { banks, pools, error, loadBank, loadPool, searchBank };
}

async function fetchQuestions(bankId: string, text?: string): Promise<BankQuestion[]> {
  const query = new URLSearchParams({ status: 'published', limit: String(PAGE) });
  if (text) query.set('q', text);
  const response = await fetch(`/api/v1/banks/${bankId}/questions?${query}`);
  if (!response.ok) throw new Error();
  const body = (await response.json()) as {
    questions: Array<{
      current_version_id: string | null;
      tags: string[];
      question_versions: Array<{
        id: string;
        type: string;
        stem_rich: string;
        default_marks: number;
        negative_marks: number;
      }>;
    }>;
  };
  return body.questions.flatMap((question) => {
    const current = question.question_versions.find(
      (version) => version.id === question.current_version_id,
    );
    return current
      ? [
          {
            versionId: current.id,
            stem: current.stem_rich,
            type: typeLabel(current.type),
            marks: Number(current.default_marks),
            negative: Number(current.negative_marks),
            tags: question.tags,
          },
        ]
      : [];
  });
}

function typeLabel(type: string): string {
  return (QUESTION_TYPE_LABELS as Record<string, string>)[type]?.split(' — ')[0] ?? type;
}

export function BankSelect({
  id,
  section,
  banks,
  data,
  onChange,
}: {
  id: string;
  section: SectionDraft;
  banks: BankOption[];
  data: QuestionData;
  onChange: (patch: Partial<SectionDraft>) => void;
}) {
  return (
    <FormField label="Question bank" htmlFor={`${id}-bank`}>
      <select
        id={`${id}-bank`}
        data-testid={`${id}-bank`}
        value={section.bankId}
        onChange={(event) => {
          const bankId = event.target.value;
          onChange({ bankId });
          void data.loadBank(bankId);
          void data.loadPool({ bankId, filter: section.filter });
        }}
      >
        <option value="">Choose a bank…</option>
        {banks.map((bank) => (
          <option key={bank.id} value={bank.id}>
            {bank.name}
          </option>
        ))}
      </select>
    </FormField>
  );
}

export function QuestionSource({
  id,
  section,
  banks,
  data,
  onChange,
}: {
  /** Prefix for ids and test ids: two sections can be on screen at once. */
  id: string;
  section: SectionDraft;
  banks: BankOption[];
  data: QuestionData;
  onChange: (patch: Partial<SectionDraft>) => void;
}) {
  const pool = data.pools[poolKey(section)];

  return (
    <>
      <FormGrid>
        <BankSelect id={id} section={section} banks={banks} data={data} onChange={onChange} />
        <fieldset className="field choice-set">
          <legend>How to choose questions</legend>
          <label>
            <input
              type="radio"
              name={`${id}-mode`}
              data-testid={`${id}-mode-pick`}
              checked={section.mode === 'pick'}
              onChange={() => onChange({ mode: 'pick' })}
            />
            Tick the questions myself
          </label>
          <label>
            <input
              type="radio"
              name={`${id}-mode`}
              data-testid={`${id}-mode-random`}
              checked={section.mode === 'random'}
              onChange={() => onChange({ mode: 'random' })}
            />
            Pick at random for each candidate
          </label>
        </fieldset>
      </FormGrid>

      {data.error ? (
        <p className="alert" role="alert">
          {data.error}
        </p>
      ) : null}

      {section.mode === 'random' ? (
        section.bankId === '' ? null : (
          <FormGrid>
            <FormField
              label="How many questions"
              htmlFor={`${id}-count`}
              hint={
                pool
                  ? `${pool.size} available${filtered(section) ? ' with your filters' : ''}.`
                  : data.error
                    ? 'The questions could not be counted.'
                    : 'Counting the questions available…'
              }
            >
              <input
                id={`${id}-count`}
                data-testid={`${id}-count`}
                type="number"
                min={1}
                max={500}
                value={section.drawCount}
                onChange={(event) => onChange({ drawCount: event.target.value })}
              />
            </FormField>
          </FormGrid>
        )
      ) : (
        <QuestionPicker
          key={section.bankId}
          id={id}
          section={section}
          data={data}
          onChange={onChange}
        />
      )}
    </>
  );
}

function filtered(section: SectionDraft): boolean {
  return Object.values(section.filter).some((value) => value.trim() !== '');
}

/**
 * The tick list for the chosen bank. Ticks survive switching banks.
 *
 * Give it `key={section.bankId}`, so a search does not carry over to a bank it
 * was never run against.
 */
export function QuestionPicker({
  id,
  section,
  data,
  onChange,
}: {
  id: string;
  section: SectionDraft;
  data: QuestionData;
  onChange: (patch: Partial<SectionDraft>) => void;
}) {
  const [search, setSearch] = useState('');
  const [remote, setRemote] = useState<'idle' | 'searching' | SearchOutcome>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latest = useRef('');
  const { bankId, picks } = section;
  const rows = data.banks[bankId];
  const size = data.pools[poolKey({ bankId, filter: NO_FILTER })]?.size ?? 0;
  /** A full first page means the bank may hold more than was loaded. */
  const partial = rows !== undefined && (rows.length >= PAGE || size > rows.length);
  const picked = new Set(picks.map((pick) => pick.versionId));
  const elsewhere = picks.filter((pick) => pick.bankId !== bankId).length;

  const needle = search.trim().toLowerCase();
  const shown = (rows ?? []).filter(
    (row) =>
      needle === '' || `${row.stem} ${row.type} ${row.tags.join(' ')}`.toLowerCase().includes(needle),
  );
  const unticked = shown.filter((row) => !picked.has(row.versionId));

  function changeSearch(value: string) {
    setSearch(value);
    if (!partial) return;
    const text = value.trim();
    latest.current = text;
    clearTimeout(timer.current);
    if (text === '') return setRemote('idle');
    setRemote('searching');
    timer.current = setTimeout(async () => {
      const outcome = await data.searchBank(bankId, text);
      // A slower, older search must not report on behalf of a newer one.
      if (latest.current === text) setRemote(outcome);
    }, 300);
  }

  const summary = (
    <p className="row between wrap">
      <span role="status" data-testid={`${id}-picked`}>
        <b>{picks.length}</b> ticked
        {elsewhere > 0 && bankId !== '' ? ` (${elsewhere} from other banks)` : ''}
      </span>
      {picks.length > 0 ? (
        <button className="btn ghost btn-small" type="button" onClick={() => onChange({ picks: [] })}>
          Clear all
        </button>
      ) : null}
    </p>
  );

  if (bankId === '') return picks.length > 0 ? summary : null;
  if (rows === undefined) return data.error ? null : <p className="muted">Loading questions…</p>;
  if (rows.length === 0) {
    return (
      <p className="muted">
        This bank has no published questions.{' '}
        <Link href={`/examiner/banks/${bankId}/new`}>Write one</Link> or choose another bank.
      </p>
    );
  }

  return (
    <>
      <div className="row between wrap spaced">
        <SearchBox
          placeholder={partial ? 'Search the whole bank' : 'Search these questions'}
          maxLength={200}
          value={search}
          onChange={(event) => changeSearch(event.target.value)}
        />
        <button
          className="btn outline btn-small"
          type="button"
          disabled={unticked.length === 0 || remote === 'searching'}
          onClick={() =>
            onChange({
              picks: [
                ...picks,
                ...unticked.map((row) => ({ versionId: row.versionId, bankId, marks: row.marks })),
              ],
            })
          }
        >
          Tick all shown
        </button>
      </div>

      <ul className="pick-list" data-testid={`${id}-list`}>
        {shown.map((row) => (
          <li key={row.versionId}>
            <label>
              <input
                type="checkbox"
                checked={picked.has(row.versionId)}
                onChange={(event) =>
                  onChange({
                    picks: event.target.checked
                      ? [...picks, { versionId: row.versionId, bankId, marks: row.marks }]
                      : picks.filter((pick) => pick.versionId !== row.versionId),
                  })
                }
              />
              <span>{row.stem}</span>
              <small>
                {row.type} · {row.marks} {row.marks === 1 ? 'mark' : 'marks'}
              </small>
            </label>
          </li>
        ))}
        {shown.length === 0 ? (
          <li className="muted">
            {remote === 'searching' ? 'Searching…' : 'No question matches your search.'}
          </li>
        ) : null}
      </ul>

      {partial && remote !== 'failed' ? (
        <p className="small" role="status" data-testid={`${id}-partial`}>
          {remote === 'searching'
            ? 'Searching the whole bank…'
            : remote === 'capped'
              ? 'Many questions match. Type more words to narrow the search.'
              : needle === ''
                ? `${plural(rows.length, 'question')} listed. Search by question text to find any other in this bank.`
                : 'The whole bank was searched by question text.'}
        </p>
      ) : null}
      {summary}
    </>
  );
}

/** Narrow a random pool. Lives under Advanced. */
export function PoolFilters({
  id,
  section,
  data,
  onChange,
  showError,
}: {
  id: string;
  section: SectionDraft;
  data: QuestionData;
  onChange: (patch: Partial<SectionDraft>) => void;
  /** False beside a `QuestionSource`, which already shows the same error. */
  showError: boolean;
}) {
  const { filter } = section;
  const set = (patch: Partial<SectionDraft['filter']>) =>
    onChange({ filter: { ...filter, ...patch } });
  const recount = () => void data.loadPool(section);
  const pool = data.pools[poolKey(section)];

  return (
    <>
      <FormGrid>
        <FormField label="Only these tags" htmlFor={`${id}-tags`} hint="Separate with commas. Any match counts.">
          <input
            id={`${id}-tags`}
            type="text"
            value={filter.tags}
            placeholder="mechanics, optics"
            onChange={(event) => set({ tags: event.target.value })}
            onBlur={recount}
          />
        </FormField>
        <FormField label="Only this question type" htmlFor={`${id}-type`}>
          <select
            id={`${id}-type`}
            value={filter.type}
            onChange={(event) => {
              const next = { ...filter, type: event.target.value };
              onChange({ filter: next });
              void data.loadPool({ bankId: section.bankId, filter: next });
            }}
          >
            <option value="">Any type</option>
            {Object.keys(QUESTION_TYPE_LABELS).map((type) => (
              <option key={type} value={type}>
                {typeLabel(type)}
              </option>
            ))}
          </select>
        </FormField>
        <FormField label="Easiest difficulty (1 to 5)" htmlFor={`${id}-dmin`}>
          <input
            id={`${id}-dmin`}
            type="number"
            min={1}
            max={5}
            value={filter.difficultyMin}
            onChange={(event) => set({ difficultyMin: event.target.value })}
            onBlur={recount}
          />
        </FormField>
        <FormField label="Hardest difficulty (1 to 5)" htmlFor={`${id}-dmax`}>
          <input
            id={`${id}-dmax`}
            type="number"
            min={1}
            max={5}
            value={filter.difficultyMax}
            onChange={(event) => set({ difficultyMax: event.target.value })}
            onBlur={recount}
          />
        </FormField>
      </FormGrid>
      {showError && data.error ? (
        <p className="alert" role="alert">
          {data.error}
        </p>
      ) : null}
      {pool ? (
        <p className="small">
          {plural(pool.size, 'question')} {pool.size === 1 ? 'matches' : 'match'}.
        </p>
      ) : null}
    </>
  );
}
