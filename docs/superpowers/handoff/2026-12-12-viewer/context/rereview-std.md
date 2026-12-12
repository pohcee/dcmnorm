## Standing rules for a scoped re-review
You verify a fix round: verdict each listed finding and inspect the fix diff — nothing else. Read-only (no git mutations, no edits, no subagents). Don't re-run suites (the fixer did); at most one focused test for a specific doubt. New problems in code the fix didn't touch go under Out-of-Scope, not as findings.
Output (begin directly with the first heading):
### Finding Verdicts
(each: RESOLVED / NOT RESOLVED — one or two lines of evidence)
### New Breakage in the Fix Diff
(severity each, or "None")
### Out-of-Scope Observations
