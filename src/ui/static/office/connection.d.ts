export const IDLE_MS: number;

export class OfficeError extends Error {
  constructor(message: string, flags?: { signedOut?: boolean; unsure?: boolean; answered?: boolean });
  signedOut: boolean;
  unsure: boolean;
  answered: boolean;
}

export interface OfficePerson {
  id: string;
  name: string;
  role: 'admin' | 'manager';
}

export interface OfficeConnection {
  person(): OfficePerson | null;
  idle(): boolean;
  used(): void;
  signIn(email: string, password: string): Promise<OfficePerson>;
  signOut(): Promise<void>;
  call<Answer = any>(name: string, args?: Record<string, unknown>, options?: { waitMs?: number }): Promise<Answer>;
  save(name: string, row: Record<string, unknown>): Promise<void>;
  read<Row = any>(name: string, options: { select?: string; order: string; where?: Record<string, string> }): Promise<Row[]>;
}

export function createConnection(options: {
  url: string;
  publicKey: string;
  fetch?: typeof fetch;
  storage?: Storage;
  now?: () => number;
  timeoutMs?: number;
}): OfficeConnection;
