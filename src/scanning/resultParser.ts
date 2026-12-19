import { fileURLToPath } from 'url';
import { ParsedScan, RawFinding, RuleInfo, SarifLevel, ScannerError } from '../utils/types';

const RULE_PREFIX = 'secretshield.';
const CUSTOM_PREFIX = 'secretshield.custom.';

function invalid(msg: string): never {
  throw new ScannerError('invalid-output', `SecretShield produced output the extension could not understand: ${msg}`);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asLevel(v: unknown): SarifLevel | undefined {
  return v === 'error' || v === 'warning' || v === 'note' || v === 'none' ? v : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function posInt(v: unknown, what: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) {
    invalid(`${what} is not a positive integer`);
  }
  return v as number;
}

/** Derive the detector "kind" (the name used by `secretshield:ignore[kind]`) from a rule. */
export function kindOf(ruleId: string, rule: RuleInfo | undefined): string {
  if (ruleId.startsWith(CUSTOM_PREFIX)) {
    return rule?.name ?? ruleId.slice(CUSTOM_PREFIX.length);
  }
  return ruleId.startsWith(RULE_PREFIX) ? ruleId.slice(RULE_PREFIX.length) : ruleId;
}

/** Convert a SARIF artifact URI to a path. Relative URIs are percent-decoded; file: URIs become absolute paths. */
export function uriToPath(uri: string): string {
  try {
    if (/^file:/i.test(uri)) {
      return fileURLToPath(uri);
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(uri) && !/^[a-z]:[\\/]/i.test(uri)) {
      invalid('an artifact URI uses an unexpected scheme');
    }
    return decodeURIComponent(uri);
  } catch (e) {
    if (e instanceof ScannerError) {
      throw e;
    }
    return invalid('an artifact URI could not be decoded');
  }
}

/**
 * Strictly parse a SARIF 2.1.0 log as produced by `secretshield scan --format sarif`.
 * Any structural problem raises ScannerError('invalid-output'): for a security tool, silently
 * dropping a malformed result would be worse than reporting an error.
 */
export function parseSarif(text: string): ParsedScan {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return invalid('stdout is not valid JSON');
  }
  if (!isObj(doc) || typeof doc.version !== 'string' || !doc.version.startsWith('2.1')) {
    return invalid('not a SARIF 2.1.0 document');
  }
  if (!Array.isArray(doc.runs) || doc.runs.length < 1 || !isObj(doc.runs[0])) {
    return invalid('no SARIF run found');
  }
  const run = doc.runs[0] as Record<string, unknown>;
  const driver = isObj(run.tool) && isObj(run.tool.driver) ? run.tool.driver : undefined;
  if (!driver) {
    return invalid('missing tool.driver');
  }

  const rules = new Map<string, RuleInfo>();
  if (driver.rules !== undefined) {
    if (!Array.isArray(driver.rules)) {
      return invalid('tool.driver.rules is not a list');
    }
    for (const r of driver.rules) {
      if (!isObj(r) || typeof r.id !== 'string') {
        return invalid('a rule has no id');
      }
      const props = isObj(r.properties) ? r.properties : {};
      const tags = Array.isArray(props.tags) ? props.tags : [];
      const cfg = isObj(r.defaultConfiguration) ? r.defaultConfiguration : {};
      const help = isObj(r.help) ? str(r.help.text) : undefined;
      const info: RuleInfo = {
        id: r.id,
        kind: '',
        name: str(r.name) ?? r.id,
        shortDescription: isObj(r.shortDescription) ? str(r.shortDescription.text) : undefined,
        fullDescription: isObj(r.fullDescription) ? str(r.fullDescription.text) : undefined,
        help,
        helpUri: str(r.helpUri),
        level: asLevel(cfg.level) ?? 'warning',
        securitySeverity: str(props['security-severity']),
        precision: str(props.precision),
        custom: r.id.startsWith(CUSTOM_PREFIX) || tags.includes('custom')
      };
      info.kind = kindOf(info.id, info);
      rules.set(info.id, info);
    }
  }

  if (!Array.isArray(run.results)) {
    return invalid('results is not a list');
  }
  const findings: RawFinding[] = [];
  for (const res of run.results) {
    if (!isObj(res) || typeof res.ruleId !== 'string') {
      return invalid('a result has no ruleId');
    }
    const locs = res.locations;
    if (!Array.isArray(locs) || !isObj(locs[0]) || !isObj(locs[0].physicalLocation)) {
      return invalid('a result has no location');
    }
    const phys = locs[0].physicalLocation as Record<string, unknown>;
    const uri = isObj(phys.artifactLocation) ? str(phys.artifactLocation.uri) : undefined;
    if (!uri || !isObj(phys.region)) {
      return invalid('a result has no file or region');
    }
    const region = phys.region;
    const startLine = posInt(region.startLine, 'startLine');
    const startColumn = posInt(region.startColumn, 'startColumn');
    const endLine = posInt(region.endLine, 'endLine');
    const endColumn = posInt(region.endColumn, 'endColumn');
    if (endLine < startLine || (endLine === startLine && endColumn < startColumn)) {
      return invalid('a region ends before it starts');
    }
    const rule = rules.get(res.ruleId);
    findings.push({
      file: uriToPath(uri),
      ruleId: res.ruleId,
      kind: kindOf(res.ruleId, rule),
      level: asLevel(res.level) ?? rule?.level ?? 'warning',
      message: isObj(res.message) && typeof res.message.text === 'string' ? res.message.text : 'Potential secret detected.',
      startLine,
      startColumn,
      endLine,
      endColumn
    });
  }

  const inv = Array.isArray(run.invocations) && isObj(run.invocations[0]) ? run.invocations[0] : undefined;
  const props = inv && isObj(inv.properties) ? inv.properties : {};
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  return {
    findings,
    rules,
    filesScanned: num(props.filesScanned),
    ignoredByBaseline: num(props.ignoredByBaseline),
    toolVersion: str(driver.version)
  };
}
