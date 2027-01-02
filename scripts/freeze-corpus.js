#!/usr/bin/env node
/**
 * Freezes the evaluation corpus and writes a manifest describing it.
 *
 * Ordinary caching is about freshness. A corpus needs the opposite guarantee — **reproducibility**.
 * If the corpus silently expires and re-fetches, a baseline recorded last month is no longer
 * comparable to a run today, because TMDB's data may have moved underneath it. Comparability is the
 * entire reason the baseline exists, so the corpus is pinned rather than refreshed.
 *
 * This rewrites entry expiry in place rather than re-fetching, which matters: the corpus costs
 * roughly 19,000 TMDB requests to build.
 *
 * Usage:
 *   node scripts/freeze-corpus.js [--months N]
 *
 * The default is five months because TMDB's API terms forbid keeping their data for more than six.
 * Freeze soon after building: the expiry counts from now, not from when the data was fetched, so
 * re-freezing an old corpus would keep TMDB data past that limit. Refresh it instead.
 *
 * @see docs/CORPUS.md for the refresh policy.
 */

const fs = require('fs');
const path = require('path');

const CACHE_DIR = process.env.CACHE_DIR || path.join(__dirname, '..', '.cache');
process.env.CACHE_DIR = CACHE_DIR;

const { createCache, DAY } = require('../lib/cache');
const { loadLinks, loadPopularity } = require('../lib/movielens');

const MANIFEST = path.join(__dirname, '..', 'data', 'corpus-manifest.json');

/**
 * A build outside the repo is recorded by its folder name, the way CI unpacks it, not as a long
 * relative path that would carry the local user name into the commit.
 *
 * @returns {string} CACHE_DIR relative to the repo, or just its folder name when it lies outside.
 */
function relativeCacheDir() {
    const rel = path.relative(path.join(__dirname, '..'), CACHE_DIR);
    return rel.startsWith('..') || path.isAbsolute(rel) ? path.basename(CACHE_DIR) : rel;
}

function main() {
    // A 30-day month, so five of them (150 days) always fall short of six calendar months.
    const monthsArg = process.argv.indexOf('--months');
    const months = monthsArg === -1 ? 5 : Number(process.argv[monthsArg + 1]);
    // A bad value would write a null expiry, and the next read would treat every entry as expired
    // and delete it: the whole corpus, silently.
    if (!Number.isFinite(months) || months <= 0 || months > 5) {
        console.error('--months must be a number above 0 and at most 5 (TMDB allows six months).');
        process.exit(1);
    }
    const ttlMs = 30 * DAY * months;

    const cache = createCache();
    const before = cache.stats();

    if (before.backend !== 'disk') {
        console.error(`Expected the disk cache but found "${before.backend}". Set CACHE_DIR.`);
        process.exit(1);
    }

    if (before.size === 0) {
        console.error(`No cache entries found in ${CACHE_DIR}. Run scripts/build-corpus.js first.`);
        process.exit(1);
    }

    console.log(`Freezing corpus at ${CACHE_DIR}`);
    console.log(`  entries: ${before.size.toLocaleString()}`);
    console.log(`  new expiry: ${months} month${months === 1 ? '' : 's'} (${months * 30} days) from now\n`);

    // Read the clock just before reExpire reads it, so the manifest states the entries' real expiry
    // rather than a time taken after the walk over every file.
    const frozenAt = Date.now();
    const updated = cache.reExpire(ttlMs);

    // The manifest makes any recorded metric traceable to the exact corpus it was measured against.
    // A result without one cannot be trusted, because there is no way to know what it was measured on.
    const links = loadLinks();
    const popularity = loadPopularity();

    const manifest = {
        frozenAt: new Date(frozenAt).toISOString(),
        expiresAt: new Date(frozenAt + ttlMs).toISOString(),
        dataset: 'ml-latest-small',
        cacheDir: relativeCacheDir(),
        entries: updated,
        moviesWithTmdbId: links.toTmdb.size,
        moviesRated: popularity.size,
        note: 'Frozen for evaluation reproducibility. Refresh deliberately and re-record the baseline '
            + 'in the same commit — see docs/CORPUS.md.'
    };

    fs.mkdirSync(path.dirname(MANIFEST), { recursive: true });
    fs.writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);

    console.log(`Froze ${updated.toLocaleString()} entries.`);
    console.log(`Manifest written to ${path.relative(process.cwd(), MANIFEST)}`);
    console.log(`\nExpires ${manifest.expiresAt.slice(0, 10)} — rebuild it from TMDB before then (docs/CORPUS.md).`);
}

main();
