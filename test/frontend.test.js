/**
 * Frontend DOM tests.
 *
 * Drives the real `public/index.html` in jsdom against stubbed TMDB responses and asserts on the
 * resulting DOM. Lint and `curl` cannot catch a DOM-construction bug: a card that renders with an
 * empty explanation panel, a chip that removes the wrong movie, or a title interpolated into markup
 * all pass both while being broken on screen.
 *
 * These assertions have caught real regressions repeatedly — a stale emoji check after the 6.2
 * redesign, a `sizes` attribute that counted breakpoint widths as rendered widths, and a dialog that
 * failed to return focus to the card that opened it.
 *
 * **The tests share one page and run in order.** Selecting movies, requesting recommendations, and
 * removing a chip are steps in one user session, not independent cases — later tests depend on the
 * state earlier ones leave behind. Node's test runner executes top-level tests in a file
 * sequentially, which is what makes that safe.
 *
 * What this cannot do: jsdom has no layout engine and no device pixel ratio, so anything about
 * *rendered size* — which poster variant a browser picks, whether a 44px target is really 44px — can
 * only be asserted as "the rule is present". Those need a real device.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const APP = path.join(__dirname, '..', 'public', 'index.html');

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Clears the 500ms search debounce plus the stubbed fetch. */
const DEBOUNCE_WAIT = 900;

// ---------------------------------------------------------------------------------------------
// Canned TMDB payloads.
//
// "Bad Movie" carries a hostile title — quotes, angle brackets, and a script tag — to verify the
// escaping. If any rendering path still builds innerHTML from API strings, a <script> or stray
// element appears in the DOM and the escaping assertions below fail. TMDB data is community-edited,
// so this is a real attack surface rather than a hypothetical one.
// ---------------------------------------------------------------------------------------------
const HOSTILE = 'Bad "Movie" <img src=x onerror=alert(1)><script>alert(2)</script>';

/**
 * Builds a canned TMDB movie-details payload.
 *
 * @param {number} id - TMDB id.
 * @param {string} title - Movie title.
 * @param {number} year - Release year.
 * @param {string[]} genres - Genre names.
 * @param {string} director - Director name, placed in `credits.crew`.
 * @param {string[]} cast - Cast names, placed in `credits.cast`.
 * @returns {object} A TMDB-shaped details object including `credits`.
 */
function details(id, title, year, genres, director, cast) {
    return {
        id, title,
        release_date: `${year}-01-01`,
        vote_average: 7.5,
        // Odd ids get no poster, so the placeholder path is exercised alongside the real one.
        poster_path: id % 2 === 0 ? `/poster${id}.jpg` : null,
        overview: 'An overview long enough that the card renderer must clamp it, which is what makes '
            + 'the dialog assertion below meaningful: the dialog has to show all of this text.',
        genres: genres.map((g, i) => ({ id: i + 1, name: g })),
        credits: {
            crew: [{ job: 'Director', name: director }],
            cast: cast.map(n => ({ name: n }))
        }
    };
}

const DB = {
    1: details(1, 'Arrival', 2016, ['Sci-Fi', 'Drama'], 'Denis Villeneuve', ['Amy Adams', 'Jeremy Renner']),
    2: details(2, 'Ex Machina', 2014, ['Sci-Fi', 'Thriller'], 'Alex Garland', ['Alicia Vikander']),
    3: details(3, 'Her', 2013, ['Sci-Fi', 'Romance'], 'Spike Jonze', ['Joaquin Phoenix']),
    4: details(4, HOSTILE, 2018, ['Sci-Fi', 'Drama'], 'Alex Garland', ['Natalie Portman']),
    5: details(5, 'Moon', 2009, ['Sci-Fi'], 'Duncan Jones', ['Sam Rockwell'])
};

const searchResults = [DB[1], DB[2], DB[3], DB[4]].map(m => ({
    id: m.id, title: m.title, release_date: m.release_date,
    vote_average: m.vote_average, poster_path: m.poster_path
}));

/**
 * Stands in for the API. Returns TMDB-shaped payloads without a network call, so the suite is
 * deterministic and runnable offline — including in CI, which has no TMDB key.
 *
 * @param {string} url - Requested URL.
 * @param {object} [init] - Fetch options; `body` is read for the recommend POST.
 * @returns {Promise<object>} A minimal Response-alike with `ok`, `status`, and `json()`.
 */
function stubFetch(url, init) {
    const u = String(url);
    let body;

    if (u.includes('/recommend')) {
        // Phase 4 shape: one POST replaces the browser-side fan-out. 30 results, like the server,
        // so paging through "Show 10 more" is exercised: two real films, then 28 fillers.
        const picked = JSON.parse(init.body).movieIds;
        const fillers = Array.from({ length: 28 }, (_, i) =>
            details(100 + i, `Filler ${i + 1}`, 2000 + i, ['Drama'], 'Someone', ['Someone Else']));
        body = {
            results: [DB[4], DB[5], ...fillers].map((m, i) => ({
                id: m.id,
                title: m.title,
                year: String(2018 - i),
                poster_path: m.poster_path,
                vote_average: m.vote_average,
                overview: m.overview,
                // 9.1 shape: runtime and genre names ride along for the ticket's meta line.
                runtime: 118,
                genres: m.genres.map(g => g.name),
                // US age rating; null when TMDB has none, as for the second film here.
                certification: i === 1 ? null : 'R',
                matchScore: 90 - i,
                // Phase 3 shape: named feature contributions replace fixed category totals.
                contributions: [
                    { label: 'Alex Garland', type: 'd', share: 0.31 },
                    { label: 'Body horror', type: 'k', share: 0.22 },
                    { label: 'Sci-Fi', type: 'g', share: 0.08 }
                ],
                similarTo: ['Arrival', 'Ex Machina', 'Her']
            })),
            meta: {
                generator: 'tmdb', picks: picked.length, candidatePoolSize: 42,
                returned: 30, durationMs: 120, failedPicks: 0, failedCandidates: 0
            }
        };
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    }

    if (u.includes('/search')) {
        body = { results: searchResults };
    } else if (/\/movie\/\d+\/similar/.test(u)) {
        body = { results: [DB[4], DB[5]] };
    } else if (/\/movie\/\d+\/recommendations/.test(u)) {
        body = { results: [DB[5]] };
    } else {
        const id = Number(u.match(/\/movie\/(\d+)/)?.[1]);
        body = DB[id] || DB[1];
    }

    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
}

// Shared across every test in this file — see the note on ordering at the top.
let dom, window, doc, html, input;
const pageErrors = [];

/**
 * Opens the page in a fresh jsdom.
 *
 * @param {Array<string>} errors - Receives page errors, so a test can assert none occurred.
 * @param {(w: object) => void} [prepare] - Runs before the page's scripts, e.g. to seed storage.
 * @returns {JSDOM}
 */
function openPage(errors, prepare) {
    // Route page errors into an array instead of the console: an uncaught error inside the page's
    // own script would otherwise vanish, and several tests assert that none accumulated.
    const virtualConsole = new VirtualConsole();
    virtualConsole.on('jsdomError', e => errors.push(e.message));
    virtualConsole.on('error', (...a) => errors.push(a.join(' ')));

    return new JSDOM(html, {
        url: 'http://localhost:3001/',
        runScripts: 'dangerously',
        virtualConsole,
        pretendToBeVisual: true,
        beforeParse(w) {
            // jsdom has no matchMedia; the colour-mode script needs it before first paint. The
            // device is treated as being in light mode.
            w.matchMedia = media => ({ media, matches: false, addEventListener() {}, removeEventListener() {} });
            w.fetch = stubFetch;
            // Not implemented in jsdom; displayRecommendations and the suggestion list call it.
            w.HTMLElement.prototype.scrollIntoView = function () {};
            if (prepare) prepare(w);
        }
    });
}

before(() => {
    html = fs.readFileSync(APP, 'utf8');
    dom = openPage(pageErrors);
    ({ window } = dom);
    doc = window.document;
    input = doc.getElementById('searchInput');
});

after(() => dom.window.close());

/**
 * Types into the search box and waits for the debounced request to render.
 *
 * @param {string} text - Query text. The stub ignores it; distinct values only avoid the search
 *   cache returning a previous result.
 */
async function search(text) {
    input.value = text;
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    await sleep(DEBOUNCE_WAIT);
}

/** Dispatches a keydown on the search input, as a real keyboard user would produce. */
const press = key => input.dispatchEvent(
    new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));

/** Dispatches a bubbling click, which is what the delegated handlers listen for. */
const click = el => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

test('page loads without script errors', () => {
    assert.deepEqual(pageErrors, [], 'uncaught errors on load');
    assert.ok(doc.getElementById('searchInput'), 'search input missing');
    assert.equal(doc.getElementById('getRecommendations').disabled, true,
        'button should start disabled below the 3-movie minimum');
});

test('search renders debounced suggestions', async () => {
    await search('sci fi');

    const suggestions = doc.querySelectorAll('#suggestions .suggestion-item');
    assert.equal(suggestions.length, 4, `expected 4 suggestions, got ${suggestions.length}`);
    assert.match(doc.querySelector('.suggestion-title').textContent, /Arrival \(2016\)/);
    assert.ok(doc.querySelectorAll('.suggestion-poster')[0].src.startsWith('data:image/svg+xml'),
        'a null poster_path should fall back to the inline SVG placeholder');
});

test('a hostile title renders as text, never as markup', () => {
    const hostile = [...doc.querySelectorAll('.suggestion-title')]
        .find(el => el.textContent.includes('Bad'));

    assert.ok(hostile, 'hostile title should be present as text');
    assert.equal(doc.querySelectorAll('#suggestions script').length, 0, '<script> was injected');
    assert.ok([...doc.querySelectorAll('#suggestions img')].every(i => !i.getAttribute('onerror')),
        'an onerror handler was injected from the title');
    assert.ok(hostile.textContent.includes('<script>'),
        'the tag should survive verbatim as text rather than being parsed');
});

test('selecting a movie builds a chip', async () => {
    click(doc.querySelectorAll('#suggestions .suggestion-item')[0]);
    await sleep(150);

    assert.equal(doc.querySelectorAll('#selectedMovies .movie-chip').length, 1);
    assert.equal(doc.getElementById('getRecommendations').disabled, true,
        'still below the 3-movie minimum');
});

test('a rapid double-click adds exactly one movie', async () => {
    // The `>= 10` and "already selected" guards both ran before `await fetch`, so two clicks landed
    // before either could see the other. Guarding requires marking the id pending before awaiting.
    await search('again');
    const fresh = doc.querySelectorAll('#suggestions .suggestion-item');

    click(fresh[1]);
    click(fresh[1]);              // deliberately no await between the two
    await sleep(300);

    const count = doc.querySelectorAll('#selectedMovies .movie-chip').length;
    assert.equal(count, 2, `chip count should be 2, got ${count}`);
});

test('the third selection enables the button', async () => {
    await search('third');
    click(doc.querySelectorAll('#suggestions .suggestion-item')[2]);
    await sleep(300);

    assert.equal(doc.querySelectorAll('#selectedMovies .movie-chip').length, 3);
    assert.equal(doc.getElementById('getRecommendations').disabled, false);
    // 9.1 replaced the bare "3/10" counter with what the person can still do.
    assert.equal(doc.getElementById('room').textContent, 'You can add up to 7 more');
});

test('recommendations render with their explanations', async () => {
    click(doc.getElementById('getRecommendations'));
    await sleep(2500);

    // 9.1: the first 10 of 30 appear; "Show 10 more" reveals the rest.
    const cards = doc.querySelectorAll('#movieGrid .movie-card');
    assert.equal(cards.length, 10, `expected the first 10 tickets, got ${cards.length}`);
    assert.equal(doc.getElementById('recommendationsSection').hidden, false);
    assert.match(doc.querySelector('.movie-card .stub .pct').textContent, /^\d+%$/);
    assert.equal(doc.querySelector('.movie-card .rank').textContent, '1');

    // The try/finally split: anything thrown outside the inner loop used to leave the button
    // permanently disabled.
    const button = doc.getElementById('getRecommendations');
    assert.equal(button.disabled, false, 'button should be re-enabled after the run');
    assert.match(button.textContent, /Get recommendations/);

    assert.equal(doc.querySelectorAll('#movieGrid script').length, 0, '<script> injected via a card');

    // The ticket states the reason in the programme's voice. The named contributions moved to the
    // dialog in 9.1 (asserted there): keywords on the ticket read as random to the user.
    assert.match(doc.querySelector('.movie-card .fans').textContent, /^Because you liked Arrival, Ex Machina and Her\.$/);
    assert.equal(doc.querySelectorAll('#movieGrid .match-breakdown').length, 0,
        'the contribution list belongs in the dialog, not on the ticket');
    // Runtime and genres come from the 9.1 fields on the recommendation itself.
    // The box shows "R"; screen readers hear "Rated R".
    assert.match(doc.querySelector('.movie-card .meta').textContent, /^2018 Rated R 1 h 58 min, Sci-Fi, Drama/);
    assert.equal(doc.querySelector('.movie-card .meta .cert .sr-only').textContent, 'Rated ');
    // No rating: no empty box, and the comma after the year comes back.
    const second = doc.querySelectorAll('.movie-card .meta')[1];
    assert.equal(second.querySelector('.cert'), null);
    assert.match(second.textContent, /^2017, 1 h 58 min/);
    assert.equal(doc.querySelector('.movie-card .rating').getAttribute('aria-label'),
        'Rated 7.5 out of 10 by TMDB users');

    // The release year is already on the card, and lang:en carries the lowest IDF in the corpus.
    assert.doesNotMatch(doc.getElementById('movieGrid').textContent, /Era|Language/,
        'decade and English should never be offered as reasons');
    assert.doesNotMatch(doc.getElementById('movieGrid').textContent, /[\u{1F300}-\u{1FAFF}]/u,
        'emoji should be gone from tickets');

    // The stub's "N of M picks" must never claim more picks than were actually selected.
    const picks = doc.querySelectorAll('#selectedMovies .movie-chip').length;
    assert.ok([...doc.querySelectorAll('.movie-card .of')].every(el => {
        const [, n, m] = /(\d+) of (\d+) picks/.exec(el.textContent) || [];
        return Number(n) <= picks && Number(m) === picks;
    }), 'a stub claimed more picks than were selected');
});

test('"Show 10 more" pages through all 30 and then hides', () => {
    const more = doc.getElementById('moreButton');
    assert.equal(more.hidden, false);
    assert.equal(doc.getElementById('shown').textContent, 'Showing 10 of 30');

    click(more);
    const tickets = doc.querySelectorAll('#movieGrid .movie-card');
    assert.equal(tickets.length, 20);
    // Focus lands on the first new ticket, not back on the button.
    assert.equal(doc.activeElement, tickets[10].querySelector('.open'));
    assert.equal(tickets[10].querySelector('.rank').textContent, '11');

    click(more);
    assert.equal(doc.querySelectorAll('#movieGrid .movie-card').length, 30);
    assert.equal(doc.getElementById('shown').textContent, 'Showing 30 of 30');
    assert.equal(more.hidden, true, 'the button should hide once everything is shown');
});

test('result posters are offered at several widths', () => {
    // jsdom cannot choose a variant — that needs a layout engine and a real pixel density — so these
    // pin the contract rather than the outcome.
    const poster = doc.querySelector('#movieGrid .movie-poster[srcset]');
    assert.ok(poster, 'no poster carries a srcset');

    // 9.1 shrank the poster to 86px (64px on phones), so w185 covers a 2x screen and w342 a 3x one.
    assert.match(poster.srcset, /\/w92\S+ 92w/);
    assert.match(poster.srcset, /\/w185\S+ 185w/);
    assert.match(poster.srcset, /\/w342\S+ 342w/);
    // Anything larger would only cost bandwidth at this size.
    assert.doesNotMatch(poster.srcset, /w500|w780|original/, 'nothing above w342 should be offered');

    // Asserted literally rather than by count: the media condition contains a px value too (520px).
    for (const width of ['64px', '86px']) {
        assert.match(poster.sizes, new RegExp(`(^|[,\\s)])${width}(,|$)`),
            `sizes is missing the ${width} width`);
    }

    assert.match(poster.src, /\/w185\//, 'the no-srcset fallback should be w185');
    assert.ok([...doc.querySelectorAll('#movieGrid .movie-poster')].every(i => i.loading === 'lazy'),
        'every poster should be lazily loaded');
    assert.ok([...doc.querySelectorAll('#movieGrid .movie-poster')]
        .filter(i => i.src.startsWith('data:'))
        .every(i => !i.getAttribute('srcset')),
    'placeholder posters have nothing to resize and should carry no srcset');
});

test('a card opens the detail dialog', async () => {
    // 6.2 replaced expand-in-place, which was useless because the card renderer had already cut the
    // overview to 100 characters — "expanding" revealed the same truncated string. Hence the
    // assertion on the FULL text below.
    const overlay = doc.getElementById('detailOverlay');
    // 9.1: the ticket's title is a real <button>, stretched over the ticket by CSS, so a screen
    // reader meets a heading and a button named by the film instead of a div pretending to be one.
    const opener = doc.querySelector('#movieGrid .movie-card h3 .open');

    assert.equal(overlay.hidden, true, 'dialog should start hidden');
    assert.equal(opener.tagName, 'BUTTON');
    assert.equal(opener.getAttribute('aria-haspopup'), 'dialog');

    click(opener);
    await sleep(300);

    assert.equal(overlay.hidden, false, 'selecting a ticket should open the dialog');
    assert.equal(doc.querySelector('.detail-dialog').getAttribute('aria-modal'), 'true');
    assert.ok(doc.getElementById('detailTitle').textContent.length > 0, 'dialog has no accessible name');

    assert.equal(doc.querySelector('.detail-synopsis').textContent, DB[4].overview,
        'the dialog must show the full synopsis, not the card truncation');

    const body = doc.getElementById('detailBody').textContent;
    assert.match(body, /Why it is on your list/, 'the dialog should say why the film matched');
    // The named contributions, stated in words: this is the explanation the app exists to give.
    const why = doc.querySelector('#detailBody .match-breakdown').textContent;
    assert.match(why, /directed by Alex Garland/);
    assert.match(why, /themes of body horror/);
    assert.match(body, /Because you liked Arrival, Ex Machina and Her/);
    assert.equal(doc.querySelector('#detailMeta .cert').textContent, 'Rated R');
    assert.match(body, /Natalie Portman/, 'cast should come from the fetched credits');
    assert.match(doc.querySelector('#detailBody .facts').textContent, /Directed by\s*Alex Garland/);
    assert.equal(doc.querySelector('#detailStub .rank').textContent, '1');
    assert.equal(doc.querySelectorAll('#detailOverlay script').length, 0,
        '<script> injected via the dialog — the hostile title is the film being shown');

    doc.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleep(100);

    assert.equal(overlay.hidden, true, 'Escape should close the dialog');
    assert.equal(doc.activeElement, opener, 'focus should return to the ticket that opened it');

    // A second open must rebuild the stub for the new film (a replaced node once made it stick).
    const eleventh = doc.querySelectorAll('#movieGrid .movie-card .open')[10];
    click(eleventh);
    await sleep(300);
    assert.equal(doc.querySelector('#detailStub .rank').textContent, '11');
    click(doc.getElementById('detailClose'));
    await sleep(50);
    assert.equal(overlay.hidden, true, 'the close button should close the dialog');
});

test('the remove button removes the right chip', async () => {
    // Removing the FIRST chip was the fragile case under the old index-based inline onclick.
    const before = doc.querySelectorAll('#selectedMovies .movie-chip').length;
    click(doc.querySelector('#selectedMovies .remove-btn'));
    await sleep(150);

    const after = doc.querySelectorAll('#selectedMovies .movie-chip').length;
    assert.equal(after, before - 1, `chip count went ${before} -> ${after}`);
    assert.equal(doc.getElementById('getRecommendations').disabled, true,
        'button should disable again below the minimum');
    assert.ok(doc.querySelector('#selectedMovies .remove-btn').getAttribute('aria-label'),
        'remove buttons need an accessible label');
});

test('no page errors accumulated across the whole session', () => {
    assert.deepEqual(pageErrors, [], 'uncaught errors during the run');
});

test('search exposes ARIA combobox semantics', async () => {
    assert.equal(input.getAttribute('role'), 'combobox');
    assert.equal(input.getAttribute('aria-controls'), 'suggestions');
    assert.equal(doc.getElementById('suggestions').getAttribute('role'), 'listbox');
    assert.ok(doc.querySelector('label[for="searchInput"]'), 'search input needs a label');

    await search('sci');

    assert.equal(input.getAttribute('aria-expanded'), 'true',
        'aria-expanded should flip when results open');
    assert.ok([...doc.querySelectorAll('.suggestion-item')].every(i => i.getAttribute('role') === 'option'));
});

test('the dropdown is fully keyboard operable', async () => {
    press('ArrowDown');
    assert.ok(doc.querySelectorAll('.suggestion-item')[0].classList.contains('active'));
    // Focus stays in the input; aria-activedescendant is what tells a screen reader which option is
    // highlighted. Moving real focus into the list would break typing.
    assert.equal(input.getAttribute('aria-activedescendant'), 'suggestion-0');

    press('ArrowDown');
    assert.ok(doc.querySelectorAll('.suggestion-item')[1].classList.contains('active'));
    press('ArrowUp');
    assert.ok(doc.querySelectorAll('.suggestion-item')[0].classList.contains('active'));

    press('Escape');
    assert.equal(doc.getElementById('suggestions').style.display, 'none');
    assert.equal(input.getAttribute('aria-expanded'), 'false');

    const before = doc.querySelectorAll('#selectedMovies .movie-chip').length;
    await search('keyboard only');
    press('ArrowDown');
    press('Enter');
    await sleep(250);

    assert.equal(doc.querySelectorAll('#selectedMovies .movie-chip').length, before + 1,
        'Enter should add a movie with no mouse involved');
});

test('picks survive a refresh via localStorage', () => {
    const saved = window.localStorage.getItem('movieRecommender.picks.v1');
    assert.ok(saved, 'picks were not written to localStorage');

    const picks = JSON.parse(saved);
    assert.ok(Array.isArray(picks) && picks.length > 0, `expected a non-empty array, got ${saved}`);
    assert.ok(picks.every(m => typeof m.id === 'number' && typeof m.title === 'string'),
        'stored picks should carry id and title');
    // Storing the full TMDB payload would blow the ~5 MB quota after a few dozen picks.
    assert.ok(saved.length < 4000, `stored payload is ${saved.length} bytes — too large`);
});

test('status is announced politely', () => {
    const region = doc.getElementById('statusRegion');
    assert.ok(region, 'no live region for announcements');
    assert.equal(region.getAttribute('aria-live'), 'polite');
});

test('responsive and accessibility rules are present in the stylesheet', () => {
    // Source assertions, not behaviour: jsdom has no layout engine, so these pin rules that would
    // otherwise disappear in a refactor with nothing failing to notice. Each still needs a device.
    assert.ok((html.match(/@media/g) || []).length >= 2, 'no media queries found');
    assert.match(html, /overflow-x: hidden/, 'horizontal overflow is not prevented');
    assert.match(html, /prefers-reduced-motion/, 'reduced motion is not respected');
    assert.match(html, /@media \(pointer: coarse\)[^}]*\.detail-close\s*\{[^}]*44px/,
        'the dialog close button is not sized for touch');
    // 9.1 self-hosts the fonts: no request to Google at runtime.
    assert.doesNotMatch(html, /fonts\.googleapis|fonts\.gstatic/, 'fonts should be self-hosted');
});

test('the colour toggle switches mode and remembers it', () => {
    const root = doc.documentElement;
    const toggle = doc.getElementById('modeToggle');

    // The stubbed device is in light mode and nothing is saved yet.
    assert.equal(root.dataset.mode, 'light');
    assert.equal(toggle.getAttribute('aria-label'), 'Switch to dark mode');

    click(toggle);
    assert.equal(root.dataset.mode, 'dark');
    assert.equal(toggle.getAttribute('aria-label'), 'Switch to light mode');
    assert.equal(window.localStorage.getItem('movieRecommender.mode.v1'), 'dark');

    click(toggle);
    assert.equal(root.dataset.mode, 'light');
});

test('a saved colour choice wins over the device setting', () => {
    const errors = [];
    const page = openPage(errors, w => w.localStorage.setItem('movieRecommender.mode.v1', 'dark'));
    assert.equal(page.window.document.documentElement.dataset.mode, 'dark');
    assert.deepEqual(errors, []);
    page.window.close();
});

test('ten picks shows the maximum and refuses an eleventh', async () => {
    const errors = [];
    const ten = Array.from({ length: 10 }, (_, i) => ({ id: 200 + i, title: `Saved ${i + 1}`, year: '2001' }));
    const page = openPage(errors, w => w.localStorage.setItem('movieRecommender.picks.v1', JSON.stringify(ten)));
    const d = page.window.document;

    assert.equal(d.querySelectorAll('#selectedMovies .movie-chip').length, 10);
    assert.equal(d.getElementById('room').textContent, 'That’s the maximum. Remove one to add another.');
    assert.match(d.getElementById('statusRegion').textContent, /Restored 10 films/);

    const box = d.getElementById('searchInput');
    box.value = 'one more';
    box.dispatchEvent(new page.window.Event('input', { bubbles: true }));
    await sleep(DEBOUNCE_WAIT);
    d.querySelector('#suggestions .suggestion-item')
        .dispatchEvent(new page.window.MouseEvent('click', { bubbles: true }));
    await sleep(150);

    assert.equal(d.querySelectorAll('#selectedMovies .movie-chip').length, 10, 'an eleventh pick got in');
    assert.match(d.getElementById('warning').textContent, /up to 10 films/);
    assert.deepEqual(errors, []);
    page.window.close();
});

test('a slow request explains the wait, then clears it', async () => {
    // The backend scales to zero, and waking it has taken 16 to 64 seconds. Without a notice the
    // first visitor after a quiet spell sees a search box that does nothing.
    let release;
    const gate = new Promise(r => { release = r; });
    window.fetch = (url, init) => gate.then(() => stubFetch(url, init));

    await search('slow wake');
    const region = doc.getElementById('statusRegion');
    assert.doesNotMatch(region.textContent, /wake up/, 'the notice should not appear straight away');

    await sleep(4000);
    assert.match(region.textContent, /up to a minute to wake up/, 'no notice after 4 s of waiting');

    release();
    await sleep(100);
    assert.equal(region.textContent, '', 'the notice should clear once the answer arrives');
    assert.ok(doc.querySelectorAll('#suggestions .suggestion-item').length > 0);
    window.fetch = stubFetch;
});

/** Three saved picks, so a fresh page can request recommendations straight away. */
const threePicks = w => w.localStorage.setItem('movieRecommender.picks.v1',
    JSON.stringify([1, 2, 3].map(id => ({ id, title: DB[id].title, year: '2016' }))));

test('the page still runs where matchMedia has no addEventListener (Safari before 14)', () => {
    const errors = [];
    const page = openPage(errors, w => {
        w.matchMedia = media => ({ media, matches: true, addListener() {} });
    });
    const d = page.window.document;
    assert.deepEqual(errors, [], 'the colour-mode script must not stop the page');
    assert.equal(d.documentElement.dataset.mode, 'dark');
    assert.ok(d.getElementById('room').textContent.length > 0, 'the main script never ran');
    page.window.close();
});

test('an abandoned search never shows the wake-up notice or reopens the list', async () => {
    const errors = [];
    const page = openPage(errors);
    const w = page.window, d = w.document;
    let release;
    const gate = new Promise(r => { release = r; });
    w.fetch = (url, init) => gate.then(() => stubFetch(url, init));

    const box = d.getElementById('searchInput');
    box.value = 'abandoned';
    box.dispatchEvent(new w.Event('input', { bubbles: true }));
    await sleep(DEBOUNCE_WAIT);
    box.value = '';
    box.dispatchEvent(new w.Event('input', { bubbles: true }));

    await sleep(4200);
    assert.doesNotMatch(d.getElementById('statusRegion').textContent, /wake up/,
        'the notice appeared for a search the person cleared');
    release();
    await sleep(100);
    assert.notEqual(d.getElementById('suggestions').style.display, 'block',
        'the old answer reopened the list under an empty box');
    assert.deepEqual(errors, []);
    page.window.close();
});

test('only one recommendation request runs at a time', async () => {
    const errors = [];
    const four = w => w.localStorage.setItem('movieRecommender.picks.v1',
        JSON.stringify([1, 2, 3, 5].map(id => ({ id, title: DB[id].title, year: '2016' }))));
    const page = openPage(errors, four);
    const w = page.window, d = w.document;
    let release, calls = 0;
    const gate = new Promise(r => { release = r; });
    w.fetch = (url, init) => {
        if (String(url).includes('/recommend')) calls++;
        return gate.then(() => stubFetch(url, init));
    };

    const button = d.getElementById('getRecommendations');
    button.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    // Removing a pick while the request runs used to re-enable the button.
    d.querySelector('#selectedMovies .remove-btn').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    await sleep(50);
    assert.equal(button.disabled, true, 'changing picks re-enabled the button mid-request');
    button.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    assert.equal(calls, 1, 'a second request started while the first was in flight');

    release();
    await sleep(300);
    assert.equal(button.disabled, false, 'the button should come back once the request ends');
    assert.deepEqual(errors, []);
    page.window.close();
});

test('Tab from the dialog itself stays inside it', async () => {
    const errors = [];
    const page = openPage(errors, threePicks);
    const w = page.window, d = w.document;
    d.getElementById('getRecommendations').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    await sleep(400);
    d.querySelector('#movieGrid .movie-card h3 .open').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    await sleep(300);

    // A click on the dialog's text focuses the dialog container, which is not a Tab stop.
    const dialog = d.querySelector('.detail-dialog');
    dialog.focus();
    for (const shiftKey of [false, true]) {
        dialog.focus();
        const e = new w.KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true });
        d.dispatchEvent(e);
        assert.equal(e.defaultPrevented, true, `Tab${shiftKey ? ' with Shift' : ''} escaped the dialog`);
        assert.ok(dialog.contains(d.activeElement), 'focus left the dialog');
    }
    assert.deepEqual(errors, []);
    page.window.close();
});

test('tickets render from the older response shape, without runtime, genres or contributions', async () => {
    // The page is live on Vercel before the Azure release finishes, and Render stays on older code,
    // so it must cope with results that lack the 9.1 fields and with the legacy scorer's shape.
    const errors = [];
    const page = openPage(errors, threePicks);
    const w = page.window, d = w.document;
    w.fetch = (url, init) => {
        if (!String(url).includes('/recommend')) return stubFetch(url, init);
        const results = Array.from({ length: 30 }, (_, i) => ({
            id: 300 + i, title: `Legacy ${i + 1}`, year: '2000', poster_path: null,
            vote_average: 6.5, overview: 'Older shape.', matchScore: 80 - i, matchCount: 1,
            breakdown: { genres: 10, director: 15 }, similarTo: ['Arrival']
        }));
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ results, meta: {} }) });
    };
    d.getElementById('getRecommendations').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    await sleep(400);

    assert.equal(d.querySelectorAll('#movieGrid .movie-card').length, 10);
    // Year, then straight to the rating: no empty runtime or genre slots.
    assert.match(d.querySelector('.movie-card .meta').textContent, /^2000★/);
    assert.deepEqual(errors, []);
    page.window.close();
});
