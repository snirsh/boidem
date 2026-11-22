import { StoreError } from './storage/r2.js';

// Never a SyntaxError message: it can quote the request body or a stored object.
export function errorLabel(err: unknown): string {
  if (!(err instanceof Error)) return typeof err;
  if (err instanceof StoreError) return `${err.name} ${err.status}`;
  if (err instanceof SyntaxError) return err.constructor.name;
  return `${err.constructor.name}: ${err.message}`;
}
