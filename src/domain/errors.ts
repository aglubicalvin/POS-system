/**
 * Base class for every error the domain throws on purpose: bad input, a rule
 * refused, a state conflict. The till server answers these with their 4xx
 * status and message; anything else is an unexpected fault and becomes a
 * generic 500.
 */
export class DomainError extends Error {
  /** HTTP status the till server answers with. */
  readonly status: number = 400;
}

/** The 4xx status for a domain error, or undefined for anything else. */
export function domainErrorStatus(error: unknown): number | undefined {
  return error instanceof DomainError ? error.status : undefined;
}
