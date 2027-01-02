/**
 * Age-rating tests.
 *
 * The first fixture is TMDB's real US release list for Arrival (329865), fetched 2027-01-02: a rated
 * physical release listed before the theatrical one, and several premieres with no rating at all.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { usCertification } = require('../lib/tmdb');

/** Builds a release_dates response from [country, [[certification, type], ...]] pairs. */
function releases(...countries) {
    return {
        id: 1,
        results: countries.map(([iso, dates]) => ({
            iso_3166_1: iso,
            release_dates: dates.map(([certification, type]) => ({ certification, type }))
        }))
    };
}

test('the US theatrical rating wins, even when another release is listed first', () => {
    const arrival = releases(
        ['GB', [['12A', 3]]],
        ['US', [['PG-13', 5], ['', 1], ['PG-13', 3], ['', 1], ['', 1], ['', 1]]]
    );
    assert.equal(usCertification(arrival), 'PG-13');
    // A differently rated later release must not override the theatrical one.
    assert.equal(usCertification(releases(['US', [['NR', 5], ['R', 3]]])), 'R');
});

test('falls back to any rated US release when the theatrical one is unrated', () => {
    assert.equal(usCertification(releases(['US', [['', 3], ['PG', 4]]])), 'PG');
    // A limited cinema release counts as a cinema release.
    assert.equal(usCertification(releases(['US', [['PG', 4], ['R', 2]]])), 'R');
});

test('a real rating beats "NR", and "NR" is kept only when it is all there is', () => {
    assert.equal(usCertification(releases(['US', [['NR', 5], ['R', 2]]])), 'R');
    assert.equal(usCertification(releases(['US', [['NR', 3], ['PG-13', 4]]])), 'PG-13');
    assert.equal(usCertification(releases(['US', [['NR', 4]]])), 'NR');
});

test('no US rating means null, not another country\'s rating', () => {
    assert.equal(usCertification(releases(['GB', [['15', 3]]])), null);
    assert.equal(usCertification(releases(['US', [['', 3], ['', 1]]])), null);
    assert.equal(usCertification({ id: 1, results: [] }), null);
    assert.equal(usCertification(undefined), null);
});
