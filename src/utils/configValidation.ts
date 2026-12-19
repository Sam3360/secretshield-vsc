export interface ValidatedExcludes {
  patterns: string[];
  issues: string[];
}

const MAX_PATTERNS = 100;
const MAX_LENGTH = 256;

/** Validate secretshield.excludePatterns. Invalid entries are dropped and reported, never passed to the CLI. */
export function validateExcludePatterns(raw: unknown): ValidatedExcludes {
  const issues: string[] = [];
  if (raw === undefined || raw === null) {
    return { patterns: [], issues };
  }
  if (!Array.isArray(raw)) {
    return { patterns: [], issues: ['secretshield.excludePatterns must be an array of strings; it was ignored.'] };
  }
  const patterns: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      issues.push('secretshield.excludePatterns: a non-string entry was ignored.');
      continue;
    }
    const p = item.trim();
    if (!p) {
      continue;
    }
    if (p.length > MAX_LENGTH || /[\u0000-\u001f]/.test(p)) {
      issues.push(`secretshield.excludePatterns: "${p.slice(0, 40)}…" is too long or contains control characters; it was ignored.`);
      continue;
    }
    if (!patterns.includes(p)) {
      patterns.push(p);
    }
  }
  if (patterns.length > MAX_PATTERNS) {
    issues.push(`secretshield.excludePatterns: only the first ${MAX_PATTERNS} patterns are used.`);
    patterns.length = MAX_PATTERNS;
  }
  return { patterns, issues };
}

export function validateTimeoutSeconds(raw: unknown): { seconds: number; issue?: string } {
  const DEFAULT = 600;
  if (raw === undefined || raw === null) {
    return { seconds: DEFAULT };
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return { seconds: DEFAULT, issue: 'secretshield.scanTimeoutSeconds must be a number; the default (600) is used.' };
  }
  if (raw < 10 || raw > 3600) {
    return { seconds: Math.min(3600, Math.max(10, Math.round(raw))), issue: 'secretshield.scanTimeoutSeconds must be between 10 and 3600; it was adjusted.' };
  }
  return { seconds: Math.round(raw) };
}
