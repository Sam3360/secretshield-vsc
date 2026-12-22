export type SetupErrorKind =
  | 'cancelled'
  | 'blocked-url'
  | 'network'
  | 'http-status'
  | 'too-large'
  | 'truncated'
  | 'release-unavailable'
  | 'checksum-missing'
  | 'checksum-mismatch'
  | 'extract-failed'
  | 'python-missing'
  | 'python-too-old'
  | 'pip-missing'
  | 'venv-failed'
  | 'pip-failed'
  | 'externally-managed'
  | 'verify-failed'
  | 'unsupported-platform'
  | 'internal';

/** A failure during CLI setup, with a kind that the UI maps to advice. `detail` is diagnostic text for the output channel. */
export class SetupError extends Error {
  constructor(
    public readonly kind: SetupErrorKind,
    message: string,
    public readonly detail?: string
  ) {
    super(message);
    this.name = 'SetupError';
  }
}

export function isCancelled(e: unknown): boolean {
  return e instanceof SetupError && e.kind === 'cancelled';
}
