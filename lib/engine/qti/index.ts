/**
 * lib/engine/qti — QTI 2.1 ↔ portal questions (Pass 13, BUILD-SPEC §14).
 *
 * Pure, like the rest of the engine: this folder turns XML TEXT into portal
 * shapes and portal shapes back into XML text. It never opens a zip, never
 * reads a file and — crucially for a module that parses untrusted uploads —
 * cannot, because the purity guard forbids it a Node builtin or a `fetch`.
 * The I/O lives in `lib/services/imports/qti-package.ts` and the worker.
 */

export * from './types';
export * from './xml';
export * from './import';
export * from './export';
