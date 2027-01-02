# The evaluation corpus

## Short answer: refresh it every five months, and otherwise leave it alone

The corpus is **frozen on purpose**. Entries carry a five-month TTL and a manifest records exactly what
was built and when.

That is not laziness about freshness — it is the requirement that makes evaluation meaningful.

The one thing that does force a refresh is the calendar: **TMDB's API terms forbid keeping their data
for more than six months**, so the corpus is rebuilt from TMDB every five months (see
[Refresh schedule](#refresh-schedule)).

## Why freezing is the correct default

The corpus exists to produce a **baseline**: a number that later models are compared against. That
comparison is only valid if both runs measured the same thing.

If the corpus refreshed itself, then a month from now:

- TMDB's `similar` and `recommendations` lists would have shifted (their algorithm evolves)
- `vote_average` and `vote_count` would have drifted
- Some keywords would have been added or edited by TMDB's community

Re-run the baseline and you would get a different number — with **no way to tell** whether the model
changed or the ground beneath it did. A moving corpus makes every measurement uninterpretable.

So: freshness is the wrong goal here. Reproducibility is the goal.

## What is actually in the corpus, and how stale it can get

| Data | Changes over time? | Matters? |
|---|---|---|
| Genres, cast, crew, release date | Effectively never for released films | No |
| Keywords | Occasionally — community-edited | Barely |
| `vote_average`, `vote_count` | Slowly, continuously | Only as a quality prior |
| `similar` / `recommendations` | Yes — TMDB's algorithm evolves | Yes, if fetched |

The bulk of what the scoring model reads — genres, cast, crew, keywords — is **immutable for released
films**. A film's director does not change. This is why a frozen corpus stays valid for a long time.

## When you actually should refresh

Four cases, and only these:

1. **You need data the corpus doesn't have.** Adding a new feature to the model — a new TMDB endpoint
   or field — requires fetching it. Do it as a full rebuild (the next section), not by adding to the
   current corpus. The cache is keyed per endpoint, so adding `/videos` on top would fetch only
   `/videos`, and the freeze that follows would push every old entry's expiry out by another five
   months, past TMDB's limit. (This is why keywords were fetched up front in Phase 1.)

2. **You scale to a bigger dataset.** Moving from `ml-latest-small` (9.7k films) to `ml-25m` (62k
   films) for final validation. That is a new corpus, and it needs its own baseline.

3. **You want candidate-generation metrics.** `--candidates` additionally fetches each film's
   `similar` and `recommendations` lists, roughly doubling the request count. Needed to measure the
   candidate-recall ceiling that gates Phase 5.

4. **The TTL is about to expire.** Rebuild from TMDB and record a new baseline. Do **not** re-run
   `freeze-corpus.js` on the old data to extend it: that would keep TMDB data past the six months
   their terms allow.

Apart from that fixed schedule, "it has been a while" is not a reason.

## How to refresh, if you must

**Treat a refresh as a versioned event, not a maintenance chore.** The rule:

> Refreshing the corpus and re-recording the baseline must happen in the **same commit**.

Otherwise the recorded baseline silently stops describing the corpus in the repository, and every
comparison made afterwards is against a number that no longer means anything.

Build into an **empty** directory, never over the old corpus: every entry must come from TMDB again,
or old data survives the refresh. `CACHE_DIR` points every script at it.

```bash
export CACHE_DIR=/path/to/new/.cache   # empty; step 8 deletes the old corpus once the new one is in CI

# 1. Details, keywords and similar/recommendations lists for every MovieLens film
node scripts/build-corpus.js --candidates

# 2. Details for the candidates those lists and the collaborative-filtering neighbours name.
#    Most are films MovieLens doesn't have, so step 1 never fetched them. Running the harness with
#    the real key caches every candidate it looks up. The model doesn't matter (popularity is the
#    fastest): candidates are fetched before any scoring. hybrid covers the tmdb and cf generators
#    too. --out keeps these runs out of data/, where they would overwrite recorded results.
for split in test tune all; do
    node eval/harness.js --model popularity --generator hybrid --split $split --limit 300 \
        --seed 42 --out /tmp/fill-$split.json
done

# 3. Freeze for five months and regenerate the manifest
node scripts/freeze-corpus.js

# 4. Re-measure with a placeholder key, so a miss cannot fetch, using eval/gate.js's settings
#    (--mmr-lambda is DEFAULTS.mmrLambda in lib/score.js). Run it twice: the numbers must match.
TMDB_API_KEY=placeholder node eval/harness.js --model tfidf --generator tmdb --split test \
    --limit 300 --seed 42 --mmr --mmr-lambda 0.9 --out data/results-...-corpusYYYY-MM-DD.json

# 5. Update eval/baseline.json from step 4 and run node eval/gate.js against the new corpus

# 6. Archive it the way CI unpacks it (a top-level .cache/ directory), then hash it
tar -czf corpus.tar.gz -C /path/to/new .cache
sha256sum corpus.tar.gz    # replaces the corpus.tar.gz line in eval/corpus.sha256

# 7. Commit the baseline, the manifest and eval/corpus.sha256 together. Upload the archive just
#    before merging. From then until the merge, every other PR and any re-run on main fails the
#    checksum, so keep that window short.
az storage blob upload --auth-mode login --account-name stmovierecf082bd \
    --container-name corpus --name corpus.tar.gz --file corpus.tar.gz --overwrite

# 8. After the merge's CI passes, delete the old data. Blob versioning keeps the replaced archive
#    as an older version with no expiry, so delete that version explicitly (soft delete then keeps
#    it 7 more days). Replace your local .cache with the new corpus too.
az storage blob list --auth-mode login --account-name stmovierecf082bd --container-name corpus \
    --include v --query "[?name=='corpus.tar.gz'].{version:versionId, current:isCurrentVersion}" -o table
az storage blob delete --auth-mode login --account-name stmovierecf082bd --container-name corpus \
    --name corpus.tar.gz --version-id <the version where current is false>
```

Step 2 exists because a run reads far more than MovieLens films. On the 2027-01-02 corpus, a hybrid
run on the test split without it asked TMDB for 39,915 lookups (7,383 distinct films). The old
corpus only passed because earlier harness runs with a real key had filled those in after it was
frozen: it held 48,066 entries against the 37,852 its manifest recorded.

After step 2, runs still send a few requests: for films TMDB has deleted, which return 404 and are
never cached. The gate's run sends 6 (5 films). A hybrid run on the test split sends 115, all for 10
deleted films that collaborative filtering keeps suggesting (TMDB ids 876, 8677, 13905, 14301,
192040, 202249, 206216, 225130, 253768, 370646; each confirmed 404 on 2027-01-02). No refresh can
bring that to zero; a gate on the hybrid generator must expect 115.

## Refresh schedule

| Refreshed | Entries | Expires | Refresh due by |
|---|---|---|---|
| 2026-07-31 | 37,852 at freeze (48,066 later) | 2027-07-31 (one-year TTL, past TMDB's limit) | replaced early |
| **2027-01-02** | **48,897** | **2027-06-01** | **2027-06-01** |

The expiry is five months (150 days) from freezing. After it, the gate fails on its TMDB request
count rather than refetching quietly. Rebuild a few days before it, so the new archive is uploaded
and its baseline merged in time.

Baselines measured on different corpora are not comparable. On the 2027-01-02 rebuild, the same code
and settings scored hitRate@30 0.7067 ± 0.0516 (was 0.75 ± 0.0491) and precision@30 0.093 ± 0.0118
(was 0.100 ± 0.0128): 13 fewer of 300 users found a film they liked, and 0.2 fewer liked films per
screen of 30. Each drop is more than half its interval but smaller than the whole of it, so both
are directionally lower, not established. The likely cause is that TMDB's
similar/recommendations lists changed: the held-out film reached the candidate pool for 75.0% of
users, against 79.7% before.

## Cost

| Operation | Requests | Time |
|---|---|---|
| `ml-latest-small`, details + keywords | ~19,400 | ~10 min |
| `ml-latest-small`, with `--candidates` | ~39,000 | ~20 min |
| `ml-25m`, details + keywords | ~124,000 | ~1 hr |

Measured on the actual build: 9,715 films in **9m 48s**, 12 concurrent requests, zero rate-limit
retries. TMDB's soft ceiling is around 40 requests/second; `lib/tmdb.js` stays well under it.

The 2027-01-02 refresh, measured: step 1 with `--candidates` sent 38,632 requests in **17m 18s**;
step 2 sent 7,488 (test, 6m 31s), 2,106 (tune, 3m 24s) and 1,182 (all, 2m 26s). Zero rate-limit
retries.

Builds are **resumable** — everything is written through the disk cache, so an interrupted run picks
up where it left off. Re-running is safe into the same new directory during a build; never run one
over an old corpus (see "How to refresh").

## Known gaps

**113 of 9,715 films failed** (114 at the 2027-01-02 refresh) with a 404 — MovieLens entries pointing
at TMDB ids that have since been deleted or merged. That is expected and handled: those films are
simply excluded from evaluation. It is about 1.2% of the corpus and does not bias results in any
direction worth correcting for.

**The data is gitignored.** MovieLens is licensed for research and personal use and may not be
redistributed, and the corpus is far too large to commit. Anyone cloning the repo runs
`fetch-dataset.js` and `build-corpus.js` to reproduce it. Only the *manifest* is committed, so results
remain traceable to a corpus description even though the corpus itself is not in the repo.
