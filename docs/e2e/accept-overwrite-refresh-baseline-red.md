# Accept overwrite newer CI evidence baseline red (6112b32)

`scripts/accept-overwrite-refresh-e2e.mjs` run against detached worktree at
`6112b32c046eb3a262acaaa7a788c315a92fcccd`.

Process A is paused inside `acceptRunIfCurrent` before the final write while
process B refreshes the same SHA to green sequence 2. Baseline then writes the
acceptance snapshot built from sequence 1 over the database:

```
AssertionError [ERR_ASSERTION]: acceptance must preserve newer CI evidence
1 !== 2
```

The Run was accepted, but `ciEvidence.refreshSeq` was changed back to 1 while
`ci_refresh_seq` and the CI action receipt were 2.

Fixed candidate uses `json_patch(result_json, acceptancePatch)` inside the
conditional accept write, preserving the current `ciEvidence`. See
`demo/evidence/accept-overwrite-refresh/run.json`:
Run/evidence/action all sequence 2, one success event; new red refresh rejects
acceptance with no credentials.

Fixed test also covers the new-red case: process A pauses before accept write,
process B refreshes the same SHA to red. Acceptance returns 400
(`CI_EVIDENCE_CHANGED` by current checks), Run remains awaiting_acceptance with
CI_FAILED, no acceptedSha/acceptedAt/run_accepted event.
