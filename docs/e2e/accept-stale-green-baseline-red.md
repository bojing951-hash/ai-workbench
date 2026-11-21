# Stale green acceptance baseline red (de5ba04)

`scripts/accept-stale-ci-green-e2e.mjs` run against a detached worktree at
`de5ba04d4559b2d0c44f6cb9a1b30ca5707a90ce`.

The test first writes a valid green, then makes the red refresh receipt fail
(CI action missing). The Run keeps the old green evidence with refreshSeq=1,
but `ci_refresh_seq` has advanced to 2. Baseline `/accept` still returned 200:

```
AssertionError: {"status":200,... "status":"accepted", ... "ci_refresh_seq":2,
"ciEvidence":{"refreshSeq":1,...},"acceptedSha":"..."}
200 !== 400
```

Fixed candidate requires `ciEvidence.refreshSeq === ci_refresh_seq` both before
and inside the SQLite conditional accept; stale green is rejected with
`CI_REFRESH_STALE`. See `demo/evidence/accept-stale-green/run.json`.

Fixed test additionally covers temporary CI action write failure (SQLite trigger):
both fault cases leave Run waiting with old evidence seq, accept 400
`CI_REFRESH_STALE`, no acceptance credentials; after fault removal a new green
writes run/action seq 3 and accepts normally.
