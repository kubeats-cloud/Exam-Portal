'use client';

import { useMemo, useState } from 'react';
import type { CodeRunView, CodeTestResultView, ResponseValue } from '@/lib/contracts';

/**
 * The coding answer control (Pass 12, BUILD-SPEC §14).
 *
 * A language selector, an editor, a "run the visible tests" button and the
 * per-test results. Presentation only, like every control in the runner: it
 * renders what it is handed, reports the answer upward for the outbox to save,
 * and asks the SERVER to run anything.
 *
 * ## Why a textarea and not a code editor library
 *
 * CodeMirror and Monaco are both excellent and both wrong here. §10 asks for a
 * runner with minimal dependencies that keeps working when the network does not,
 * and a syntax-highlighting editor is 300 kB to 2 MB of JavaScript that has to
 * load before a candidate can type their first character — on exam morning, on
 * six hundred machines, through one lab switch. A textarea works offline, works
 * with a screen reader, works on the oldest machine in the room, and never fails
 * to initialise.
 *
 * What it DOES get is the part that actually matters for writing code in a box:
 * a monospace font, a Tab key that indents instead of leaving the field, and no
 * spell-check or autocorrect mangling identifiers. Syntax highlighting is a
 * Pass 14 question, behind the same "does it load" test.
 *
 * ## The editor is NOT copy-blocked
 *
 * Pass 5 blocks copying the question stem. The editor deliberately allows copy
 * and paste: a candidate moves code around inside their own answer constantly,
 * and blocking that would make writing a program materially harder while
 * stopping nobody — the stem is the thing worth protecting, and a candidate who
 * wants to paste a solution in has a phone.
 */

export interface CodeAnswerProps {
  attemptItemId: string;
  languages: string[];
  starterCode: Record<string, string> | undefined;
  limits: { timeSec: number; memoryKb: number; outputKb: number };
  visibleTests: Array<{ id: string; name?: string; stdin: string; expectedStdout: string }>;
  value: ResponseValue;
  disabled: boolean;
  onAnswer: (value: ResponseValue) => void;
  /**
   * Asks the SERVER to run the code. Absent on a preview, where there is no
   * attempt to run against — the control then says so rather than offering a
   * button that cannot work.
   */
  onRun?: ((language: string, source: string) => Promise<CodeRunView | string>) | undefined;
}

const LANGUAGE_LABELS: Record<string, string> = {
  python3: 'Python 3',
  javascript: 'JavaScript (Node)',
  typescript: 'TypeScript',
  java: 'Java',
  c: 'C',
  cpp: 'C++',
  csharp: 'C#',
  go: 'Go',
  rust: 'Rust',
  ruby: 'Ruby',
  php: 'PHP',
  kotlin: 'Kotlin',
};

const STATUS_LABEL: Record<CodeTestResultView['status'], string> = {
  passed: 'Passed',
  wrong_output: 'Wrong output',
  timeout: 'Timed out',
  runtime_error: 'Crashed',
  compile_error: 'Did not compile',
  output_limit: 'Printed too much',
  internal_error: 'Could not be run',
};

function readValue(value: ResponseValue): { language: string | null; source: string } {
  if (value && typeof value === 'object' && 'source' in value) {
    const stored = value as { language?: unknown; source?: unknown };
    return {
      language: typeof stored.language === 'string' ? stored.language : null,
      source: typeof stored.source === 'string' ? stored.source : '',
    };
  }
  return { language: null, source: '' };
}

export function CodeAnswer({
  attemptItemId,
  languages,
  starterCode,
  limits,
  visibleTests,
  value,
  disabled,
  onAnswer,
  onRun,
}: CodeAnswerProps) {
  const stored = useMemo(() => readValue(value), [value]);

  const language = stored.language ?? languages[0] ?? 'python3';

  /**
   * An UNTOUCHED editor shows the author's starter code.
   *
   * The first draft only offered it when the candidate CHANGED language, so the
   * starter code an examiner wrote was invisible to everyone who used the default
   * — which is almost everyone. A candidate would have had to switch to another
   * language and back to discover the scaffolding they were meant to begin from.
   *
   * It is DISPLAYED, not saved. Writing an answer nobody typed would make an
   * untouched question read as attempted, and Pass 7's "a cleared answer is a
   * saved act" is about an act the candidate performed — rendering a default is
   * not one. The moment they type, the stored value takes over, including an
   * empty one: a candidate who deliberately clears the box keeps it cleared,
   * which is why this keys on whether a response EXISTS rather than on whether
   * the text is empty.
   */
  const hasAnswer = stored.language !== null;
  const source = hasAnswer ? stored.source : (starterCode?.[language] ?? '');

  const [running, setRunning] = useState(false);
  const [run, setRun] = useState<CodeRunView | null>(null);
  const [runError, setRunError] = useState<string | null>(null);

  /**
   * Changing the language offers that language's starter code, but only into an
   * EMPTY editor.
   *
   * Overwriting work a candidate has already typed because they clicked the
   * wrong item in a dropdown is the kind of loss §10 exists to prevent. If they
   * have written anything, the code travels with them and they can delete it
   * themselves.
   */
  const changeLanguage = (next: string) => {
    const starter = starterCode?.[next] ?? '';
    /**
     * Only real work is carried across. An untouched editor is showing the OLD
     * language's starter code, and carrying that into the new one would hand a
     * candidate who picked Python a JavaScript comment to delete.
     */
    const carried = hasAnswer && source.trim().length > 0 ? source : starter;
    setRun(null);
    setRunError(null);
    onAnswer({ language: next, source: carried } as ResponseValue);
  };

  const changeSource = (next: string) => {
    onAnswer({ language, source: next } as ResponseValue);
  };

  /** Tab indents, rather than leaving the field. Shift+Tab leaves it. */
  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Tab' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
    event.preventDefault();

    const target = event.currentTarget;
    const start = target.selectionStart;
    const end = target.selectionEnd;
    const next = `${source.slice(0, start)}  ${source.slice(end)}`;

    changeSource(next);
    // Put the caret after the inserted spaces on the next frame, once React has
    // re-rendered the controlled value.
    requestAnimationFrame(() => {
      target.selectionStart = start + 2;
      target.selectionEnd = start + 2;
    });
  };

  const passed = run?.results.filter((result) => result.passed).length ?? 0;

  return (
    <div className="code-answer" data-testid="code-answer">
      <div className="code-toolbar">
        <label className="field" htmlFor={`language-${attemptItemId}`}>
          <span>Language</span>
          <select
            id={`language-${attemptItemId}`}
            value={language}
            disabled={disabled || languages.length <= 1}
            data-testid="code-language"
            onChange={(event) => changeLanguage(event.target.value)}
          >
            {languages.map((key) => (
              <option key={key} value={key}>
                {LANGUAGE_LABELS[key] ?? key}
              </option>
            ))}
          </select>
        </label>

        {/*
          The limits are SHOWN, because they are enforced. A two-second CPU limit
          a candidate cannot see is a trap: their solution is correct, it fails,
          and nothing on the screen explains why.
        */}
        <p className="muted code-limits" data-testid="code-limits">
          {limits.timeSec}s CPU · {Math.round(limits.memoryKb / 1024)} MB · reads from standard
          input, prints to standard output
        </p>
      </div>

      <textarea
        className="code-editor"
        value={source}
        disabled={disabled}
        rows={18}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        /* `off` rather than `false`: Safari only honours the string. */
        data-gramm="false"
        aria-label="Your program"
        data-testid="code-editor"
        placeholder="Write your program here."
        onKeyDown={handleKeyDown}
        onChange={(event) => changeSource(event.target.value)}
      />

      <div className="code-actions">
        {onRun ? (
          <button
            className="btn outline"
            type="button"
            disabled={disabled || running || source.trim().length === 0}
            data-testid="run-tests"
            onClick={async () => {
              setRunning(true);
              setRunError(null);
              const outcome = await onRun(language, source);
              setRunning(false);
              if (typeof outcome === 'string') {
                setRun(null);
                setRunError(outcome);
              } else {
                setRun(outcome);
              }
            }}
          >
            {running ? 'Running…' : `Run the ${visibleTests.length} example test${visibleTests.length === 1 ? '' : 's'}`}
          </button>
        ) : (
          <p className="muted" data-testid="code-run-preview">
            The candidate runs the example tests here.
          </p>
        )}

        {run ? (
          <span className="muted" data-testid="code-runs-used">
            {run.runsUsed} of {run.runsAllowed} runs used
          </span>
        ) : null}
      </div>

      {runError ? (
        <p className="alert" role="alert" data-testid="code-run-error">
          {runError}
        </p>
      ) : null}

      {/*
        The examples are listed whether or not they have been run, because they
        are part of the question: a candidate reads the worked example before
        writing anything.
      */}
      <div className="table-wrap">
      <table className="table code-tests" data-testid="code-tests">
        <caption>
          Example tests
          {run ? (
            <strong data-testid="code-tests-summary">
              {' '}
              — {passed} of {run.results.length} passed
            </strong>
          ) : null}
          <span className="muted">
            {' '}
            · your mark also depends on further tests you cannot see
          </span>
        </caption>
        <thead>
          <tr>
            <th scope="col">Test</th>
            <th scope="col">Input</th>
            <th scope="col">Expected</th>
            <th scope="col">Result</th>
          </tr>
        </thead>
        <tbody>
          {visibleTests.map((test) => {
            const result = run?.results.find((entry) => entry.testId === test.id) ?? null;
            return (
              <tr key={test.id} data-testid={`code-test-${test.id}`} data-passed={result ? String(result.passed) : 'unrun'}>
                <th scope="row">{test.name ?? test.id}</th>
                <td>
                  <pre>{test.stdin || '(no input)'}</pre>
                </td>
                <td>
                  <pre>{test.expectedStdout || '(no output)'}</pre>
                </td>
                <td>
                  {result === null ? (
                    <span className="muted">not run</span>
                  ) : (
                    <>
                      <strong data-testid={`code-test-status-${test.id}`}>
                        {result.passed ? '✓ ' : '✕ '}
                        {STATUS_LABEL[result.status]}
                      </strong>
                      {result.timeMs !== null ? (
                        <span className="muted"> · {result.timeMs} ms</span>
                      ) : null}
                      {result.stdout ? (
                        <pre data-testid={`code-test-stdout-${test.id}`}>{result.stdout}</pre>
                      ) : null}
                      {result.stderr ? <pre className="code-stderr">{result.stderr}</pre> : null}
                      {result.compileOutput ? (
                        <pre className="code-stderr">{result.compileOutput}</pre>
                      ) : null}
                    </>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      </div>
    </div>
  );
}
