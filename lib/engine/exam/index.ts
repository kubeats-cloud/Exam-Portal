/**
 * lib/engine/exam — exam-version validation and paper composition.
 *
 * Pure, like everything under lib/engine: the service resolves pools and section
 * rows from the database and hands them over; every decision is made here.
 */
export * from './types';
export * from './validate';
export * from './compose';
