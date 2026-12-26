/**
 * Structured 5-state outcome contract for PARADOX independent validation oracles.
 * Zero imports from production packages.
 */

export const OUTCOME = Object.freeze({
  PASS: "PASS",
  FAIL: "FAIL",
  INCONCLUSIVE: "INCONCLUSIVE",
  NOT_APPLICABLE: "NOT_APPLICABLE",
  ERROR: "ERROR"
});

export const VALID_OUTCOMES = Object.freeze([
  OUTCOME.PASS,
  OUTCOME.FAIL,
  OUTCOME.INCONCLUSIVE,
  OUTCOME.NOT_APPLICABLE,
  OUTCOME.ERROR
]);

/**
 * Precedence (worst first): ERROR > FAIL > INCONCLUSIVE > NOT_APPLICABLE > PASS.
 */
const SEVERITY_RANK = Object.freeze({
  [OUTCOME.PASS]: 0,
  [OUTCOME.NOT_APPLICABLE]: 1,
  [OUTCOME.INCONCLUSIVE]: 2,
  [OUTCOME.FAIL]: 3,
  [OUTCOME.ERROR]: 4
});

export function makeFinding(code, message, evidence = undefined) {
  return Object.freeze({
    code,
    message,
    ...(evidence !== undefined ? { evidence } : {})
  });
}

export function makeResult({
  oracleId,
  checkId,
  mandatory = true,
  outcome,
  summary,
  findings = [],
  metrics = undefined
}) {
  if (!VALID_OUTCOMES.includes(outcome)) {
    throw new Error(`Invalid oracle outcome "${String(outcome)}" for ${oracleId}/${checkId}`);
  }
  const failClosedPass =
    outcome === OUTCOME.PASS || (!mandatory && outcome === OUTCOME.NOT_APPLICABLE);
  return Object.freeze({
    oracleId,
    checkId,
    mandatory,
    outcome,
    passed: failClosedPass,
    summary,
    findings: Object.freeze([...findings]),
    ...(metrics !== undefined ? { metrics: Object.freeze({ ...metrics }) } : {})
  });
}

/**
 * Rolls up individual oracle check results strictly fail-closed:
 * mandatory safety/integrity checks MUST return PASS (INCONCLUSIVE, ERROR, FAIL,
 * and mandatory NOT_APPLICABLE all fail closed).
 */
export function rollupResults(results, options = {}) {
  const allowOptionalNotApplicable = options.allowOptionalNotApplicable !== false;
  let worst = OUTCOME.PASS;
  const counts = {
    PASS: 0,
    FAIL: 0,
    INCONCLUSIVE: 0,
    NOT_APPLICABLE: 0,
    ERROR: 0
  };
  let mandatoryFailures = 0;

  for (const res of results) {
    counts[res.outcome] += 1;
    if (SEVERITY_RANK[res.outcome] > SEVERITY_RANK[worst]) {
      worst = res.outcome;
    }
    if (res.mandatory && res.outcome !== OUTCOME.PASS) {
      mandatoryFailures += 1;
    } else if (!res.mandatory && res.outcome !== OUTCOME.PASS) {
      if (!(allowOptionalNotApplicable && res.outcome === OUTCOME.NOT_APPLICABLE)) {
        mandatoryFailures += 1;
      }
    }
  }

  return Object.freeze({
    outcome: worst,
    allMandatoryPassed: mandatoryFailures === 0,
    totalChecks: results.length,
    mandatoryFailures,
    counts: Object.freeze(counts),
    results: Object.freeze([...results])
  });
}

export function safeExecuteCheck(oracleId, checkId, mandatory, fn) {
  try {
    return fn();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return makeResult({
      oracleId,
      checkId,
      mandatory,
      outcome: OUTCOME.ERROR,
      summary: `Oracle threw unexpected error: ${msg}`,
      findings: [makeFinding("ORACLE_EXCEPTION", msg)]
    });
  }
}
