#!/usr/bin/env node
/**
 * Evaluation gate: fails if recommendation quality drops below the recorded baseline.
 *
 * Runs the harness with the settings the live app uses and compares the result with
 * eval/baseline.json. CI runs it on every pull request and before every deploy.
 *
 * ## Why the tolerance is zero
 *
 * The harness is deterministic: seeded sampling over a frozen corpus. The same code gives the same
 * numbers on every run, so a lower number can only come from a code change. Allowing a small drop
 * would let a real regression through. A deliberate trade-off is accepted by lowering the baseline
 * in the same pull request, where review can see it.
 *
 * ## What else it refuses
 *
 * - Fewer instances than the baseline, or any skipped: the score would describe a different test.
 * - A different number of TMDB requests than the baseline run made. The run must read only the
 *   frozen corpus, or it measured different data. The count is not zero: a handful of films TMDB has
 *   deleted can never be cached and are asked for on every run (eval/baseline.json lists them). An
 *   expired corpus or a lookup of an uncached film changes the count.
 *
 * The harness is given a placeholder TMDB key. lib/tmdb.js refuses to run without a key before it
 * consults the cache, so a key is needed for cache hits to work at all; a fake one means a cache miss
 * can never quietly fetch real, newer data. Locally this also keeps .env's real key out of the run
 * (dotenv never overrides a variable that is already set).
 *
 * Usage:
 *   node eval/gate.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { DEFAULTS } = require('../lib/score');
const baseline = require('./baseline.json');

/**
 * Runs the harness with the baseline's settings and returns its results.
 *
 * The MMR strength is read from lib/score.js rather than copied into baseline.json, so a pull request
 * that changes the live setting is measured with the new value.
 *
 * @returns {object} The harness's results JSON.
 */
function runHarness() {
    const { run } = baseline;
    const out = path.join(os.tmpdir(), `eval-gate-${process.pid}.json`);
    const args = [
        path.join(__dirname, 'harness.js'),
        '--model', run.model,
        '--generator', run.generator,
        '--split', run.split,
        '--limit', String(run.limit),
        '--seed', String(run.seed),
        '--out', out
    ];
    if (run.mmr) args.push('--mmr', '--mmr-lambda', String(DEFAULTS.mmrLambda));

    const child = spawnSync(process.execPath, args, {
        stdio: 'inherit',
        env: { ...process.env, TMDB_API_KEY: 'offline-eval-gate-placeholder' }
    });
    if (child.status !== 0) {
        console.error(`\nEvaluation gate: the harness exited with status ${child.status}.`);
        process.exit(1);
    }

    const result = JSON.parse(fs.readFileSync(out, 'utf8'));
    fs.rmSync(out);
    return result;
}

/**
 * Compares a harness result with the baseline.
 *
 * @param {object} result - Harness results JSON.
 * @returns {Array<{check: string, required: string, actual: number, pass: boolean}>}
 */
function compare(result) {
    const checks = [
        {
            check: 'Instances evaluated',
            required: `= ${baseline.instances}`,
            actual: result.instancesEvaluated,
            pass: result.instancesEvaluated === baseline.instances
        },
        { check: 'Instances skipped', required: '= 0', actual: result.skipped, pass: result.skipped === 0 },
        {
            check: 'TMDB requests sent',
            required: `= ${baseline.tmdbRequestsSent} (deleted films)`,
            actual: result.tmdbRequestsSent,
            pass: result.tmdbRequestsSent === baseline.tmdbRequestsSent
        }
    ];

    for (const [metric, floor] of Object.entries(baseline.metrics)) {
        const actual = result.report.overall[metric];
        checks.push({ check: metric, required: `>= ${floor}`, actual, pass: actual >= floor });
    }
    return checks;
}

/**
 * Formats the checks as a Markdown table, for the terminal and the GitHub job summary.
 *
 * @param {ReturnType<typeof compare>} checks
 * @param {boolean} passed
 * @returns {string}
 */
function formatTable(checks, passed) {
    const rows = checks.map(c => `| ${c.check} | ${c.required} | ${c.actual} | ${c.pass ? 'pass' : '**FAIL**'} |`);
    return [
        `### Evaluation gate: ${passed ? 'passed' : 'FAILED'}`,
        '',
        `Baseline from \`${baseline.source}\` (${baseline.recordedAt}).`,
        '',
        '| Check | Required | This run | Result |',
        '|---|---|---|---|',
        ...rows,
        ''
    ].join('\n');
}

function main() {
    const result = runHarness();
    const checks = compare(result);
    const passed = checks.every(c => c.pass);
    let summary = formatTable(checks, passed);

    const improved = Object.entries(baseline.metrics)
        .filter(([metric, floor]) => result.report.overall[metric] > floor);
    if (passed && improved.length) {
        summary += `\nHigher than the baseline on ${improved.map(([m]) => m).join(', ')}. `
            + 'Raise eval/baseline.json in this pull request to keep the gain.\n';
    }

    console.log(`\n${summary}`);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);

    process.exit(passed ? 0 : 1);
}

main();
