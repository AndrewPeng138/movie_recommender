/**
 * recommend() attaches each result's age rating, and a failed rating lookup never fails the request.
 *
 * TMDB is replaced by a stub of the global fetch that lib/tmdb.js calls, so this runs the real
 * pipeline (generation, hydration, ranking, then the rating step) with no network access.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.TMDB_API_KEY = 'test-key-not-real';
delete process.env.CACHE_DIR;      // in-memory cache, as in production

const { recommend } = require('../lib/recommend');
const { cache } = require('../lib/tmdb');

const PICKS = ['1', '2', '3'];
const CANDIDATES = Array.from({ length: 12 }, (_, i) => 100 + i);
/** Candidates whose rating lookup fails (TMDB 500), and one with no US rating at all. */
const FAILING = new Set([100, 101]);
const UNRATED = 102;

/**
 * A plausible movie-details payload: enough genres, crew, cast and keywords for the model to score.
 *
 * @param {number} id
 * @returns {object}
 */
function movie(id) {
    return {
        id,
        title: `Film ${id}`,
        release_date: '2015-06-01',
        poster_path: null,
        overview: 'Stub.',
        runtime: 110,
        vote_average: 7.1,
        vote_count: 2000,
        popularity: 20,
        genres: [{ id: 878, name: 'Science Fiction' }],
        credits: {
            cast: [{ id: 7, name: 'Shared Actor', order: 0 }],
            crew: [{ id: 9, name: 'Shared Director', job: 'Director' }]
        },
        keywords: { keywords: [{ id: 11, name: 'time travel' }] }
    };
}

/**
 * Builds a fetch Response-like object.
 *
 * @param {number} status
 * @param {object} body
 * @returns {object}
 */
function reply(status, body) {
    return { ok: status < 400, status, headers: new Map(), json: async () => body };
}

test('results carry a certification, and failed lookups become null without failing the request', async () => {
    const originalFetch = global.fetch;
    global.fetch = async url => {
        const path = new URL(url).pathname.replace('/3', '');
        let m;
        if ((m = path.match(/^\/movie\/(\d+)\/(similar|recommendations)$/))) {
            return reply(200, { results: CANDIDATES.map(id => ({ id })) });
        }
        if ((m = path.match(/^\/movie\/(\d+)\/release_dates$/))) {
            const id = Number(m[1]);
            if (FAILING.has(id)) return reply(500, { status_message: 'boom' });
            const country = id === UNRATED ? 'GB' : 'US';
            return reply(200, { id, results: [{ iso_3166_1: country, release_dates: [{ certification: 'R', type: 3 }] }] });
        }
        if ((m = path.match(/^\/movie\/(\d+)$/))) return reply(200, movie(Number(m[1])));
        throw new Error(`unexpected request ${path}`);
    };
    const quiet = console.error;
    console.error = () => {};

    try {
        cache.clear();
        const { results } = await recommend(PICKS);

        assert.equal(results.length, CANDIDATES.length, 'every candidate should still be returned');
        const byId = new Map(results.map(r => [r.id, r.certification]));
        for (const id of FAILING) assert.equal(byId.get(id), null, `failed lookup for ${id} should be null`);
        assert.equal(byId.get(UNRATED), null, 'no US rating should be null');
        const rated = results.filter(r => !FAILING.has(r.id) && r.id !== UNRATED);
        assert.ok(rated.length > 0);
        for (const r of rated) assert.equal(r.certification, 'R');
    } finally {
        global.fetch = originalFetch;
        console.error = quiet;
        cache.clear();
    }
});
