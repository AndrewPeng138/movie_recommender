/**
 * Smoke test for one running copy of the backend. The deploy job runs it twice: against the new
 * revision's own address while it still has no visitors, and against the public address after
 * visitors are moved over. It exits non-zero on the first failed check, which stops the deploy.
 *
 * Usage: node scripts/smoke-check.js <base-url> <expected-git-sha>
 *
 * Checks, in order:
 *   1. /api/health answers, reports the expected commit, and says the TMDB key is present
 *   2. GET / serves the frontend
 *   3. POST /api/recommend returns 30 results from the TF-IDF model, with every pick loaded
 *
 * Check 1 is what proves the right copy answered. Without it, the old revision answering would look
 * like a pass. Check 3 is the only one that reaches TMDB, so it is what proves the key that came
 * out of Key Vault actually works.
 */

'use strict';

const [baseUrl, expectedSha] = process.argv.slice(2);
if (!baseUrl || !expectedSha) {
    console.error('Usage: node scripts/smoke-check.js <base-url> <expected-git-sha>');
    process.exit(2);
}

// La La Land, Inception, The Dark Knight. Long-lived TMDB entries, chosen so the test does not
// depend on a film that might be deleted (five films in the eval corpus already have been).
const MOVIE_IDS = [313369, 27205, 155];

// A revision with no traffic has scaled to zero, and waking one took 48 s on Day 3. Allow several
// times that before calling it a failure, so a slow wake-up is not mistaken for a broken release.
const WAKE_UP_LIMIT_MS = 4 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 60 * 1000;

function fail(message) {
    // The ::error:: prefix makes GitHub show the line as an annotation on the run's summary page.
    console.error(`::error::${message}`);
    process.exit(1);
}

function pass(message) {
    console.log(`ok   ${message}`);
}

async function waitForHealth() {
    const started = Date.now();
    let lastProblem = '';
    while (Date.now() - started < WAKE_UP_LIMIT_MS) {
        try {
            const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
            if (res.ok) {
                return { health: await res.json(), waitedMs: Date.now() - started };
            }
            lastProblem = `HTTP ${res.status}`;
        } catch (err) {
            lastProblem = err.message;
        }
        await new Promise(resolve => setTimeout(resolve, 5000));
    }
    return fail(`/api/health did not answer within ${WAKE_UP_LIMIT_MS / 1000} s (last: ${lastProblem})`);
}

async function main() {
    console.log(`Smoke test of ${baseUrl}, expecting commit ${expectedSha}`);

    const { health, waitedMs } = await waitForHealth();
    pass(`/api/health answered after ${(waitedMs / 1000).toFixed(1)} s`);
    if (health.version !== expectedSha) {
        fail(`/api/health reports commit ${health.version}, expected ${expectedSha}`);
    }
    pass(`running commit ${health.version}`);
    if (health.apiKeyConfigured !== true) {
        fail('/api/health reports the TMDB key is missing');
    }
    pass('TMDB key present');

    const page = await fetch(`${baseUrl}/`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    const html = await page.text();
    if (page.status !== 200 || !html.includes('<title>Movie Recommender</title>')) {
        fail(`GET / returned HTTP ${page.status} without the frontend's title`);
    }
    pass('frontend served');

    const started = Date.now();
    const rec = await fetch(`${baseUrl}/api/recommend`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ movieIds: MOVIE_IDS }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    if (rec.status !== 200) {
        fail(`POST /api/recommend returned HTTP ${rec.status}: ${await rec.text()}`);
    }
    const { results, meta } = await rec.json();
    if (results?.length !== 30) {
        fail(`POST /api/recommend returned ${results?.length} results, expected 30`);
    }
    if (meta?.model !== 'tfidf') {
        fail(`POST /api/recommend used model "${meta?.model}", expected "tfidf" (scoring files missing from the image?)`);
    }
    if (meta.failedPicks !== 0) {
        fail(`${meta.failedPicks} of ${MOVIE_IDS.length} picks failed to load from TMDB`);
    }
    // A failed candidate is a single film TMDB could not return, which happens with deleted entries.
    // It is reported, not failed on, because the 30 results above already prove the pipeline works.
    pass(`30 recommendations from the tfidf model in ${Date.now() - started} ms ` +
        `(${meta.failedCandidates} candidate lookups failed)`);

    console.log('Smoke test passed.');
}

main().catch(err => fail(err.stack || err.message));
