## ENV NOTES
In windows file paths, always use backslashes. Using forward slashes will cause file edits to fail. It will look like the file keeps getting modified.

## PROJECT GUIDELINES
This project is intended as a sandbox environment with game-like aspects, to allow users to experiment with a wide variety of reactor designs. We don't need perfect accuracy, but I want all the qualitative behavior to be physically plausible, so a knowledgeable engineer looking at the simulation would not be able to tell anything is off unless they check the numbers. That also means it needs to be robust to weird configurations and poorly set up initial conditions by having a fully internally consistent physics model. It is best to avoid special cases, hard-coded values, thresholds, hysteresis, clamping, and other simplifications that may cause unstable simulation behavior. If normal methods fail (especially related to calculating water properties) any fallback assumptions must come with a very noticeable error message. Don't clamp anything. If simplifications or heuristics are needed, please discuss with me before adding them. The components should be generic building blocks as much as possible. This sandbox can simulate PWRs, BWRs, advanced reactors, or new and weird ideas for reactor designs. All the physics needs to be robust to all configurations the user might throw at us. To get there, we should follow the "anti-robustness principle" - fail loudly so we can find the source of the problem. Do not add band-aids.
Whenever there's something potentially confusing in an interface, add a tooltip to explain.
**As a rule, do not run the full `npm test` before landing. GitHub runs it on master
afterwards** (`.github/workflows/full-suite.yml`). Several sessions work here at
once: when each had to pass the full suite on the newest master, whichever
finished first sent all the others back to the start. Work outward from the
cheapest check that could fail:

- `npx tsx scripts/run-tests.ts <word>` - only the tests whose file name
  contains that word, usually seconds. **This is the default while a change is
  in progress.** A rendering change runs the rendering tests, and nothing else
  can tell you anything new yet.
- `npm run test:fast` - about a minute on an idle machine. Once, when you believe
  the change is done, before saying so. **This is the last check before
  landing.** Where no test beyond the matching ones could be affected (a view, a
  dialog, a tooltip, a dev script), `npm run typecheck` and the matching tests
  are enough on their own.
- **A change to what the simulation computes also gets the long tests in its
  area**, by name: the physics, water and gas properties, the operators, the
  solver, how a plant is turned into a simulation, or the controllers. The fast
  set leaves out the tests marked `fast: false` in `scripts/run-tests.ts`; pick
  the ones that run through what you changed (`run-tests.ts otsg loops` for a
  boiler tube change). Once, at the end.
- `npm test` - everything, about 3 minutes on an idle machine. Only when a
  change is so broad that no choice of long tests covers it (the solver's step
  control, the water properties), and then once, not again after a merge.

Decide which applies from what the change can affect, not from its size: a
one-line edit to a correlation gets its long tests, a large rendering rework
does not. Changing something many tests run THROUGH (`run-tests.ts`,
`scripts/lib/*`, a harness) gets `test:fast` plus the tests that import it: grep
for the filename to find them.

The same goes for simulations you launch yourself (level runs, probes,
recordings). If other sessions are also using the machine, prefer to have no more
than 4 going at a time from one session, counting background runs, and queue the
rest.

New tests go in the TESTS list in `scripts/run-tests.ts` (no longer in
package.json); mark one `fast: true` if it runs in a few seconds, so it joins
the fast set.
All three start with `npm run typecheck` (tsc over `src`, then over
`scripts` via `scripts/tsconfig.json`) and runs no test if it fails - about 5 s.
`scripts/` is type-checked too, and must stay that way: the tests run through
tsx, which strips types without checking them, so an unchecked script reads a
renamed field as `undefined` and reports NaN rather than failing to compile.
`NO_TYPECHECK=1 npm test` skips the gate if a test has to run against a tree
that is mid-edit elsewhere.
For investigating plant behaviour, prefer short runs from a saved snapshot with `scripts/probe-record.ts` (records every node, flow, valve and event, plus resumable snapshots) and question the recording with `scripts/probe-record-query.ts` instead of rerunning with new print statements.
To post-mortem a run the user made IN THE BROWSER, do not try to replay it from a preset - manual operator actions are not in the design, and a long transient is expensive to repeat. Have them use "Export run data" in the History dialog, which writes the whole rewind history (every state, the step log, the design at each rebuild, the event log) to a file, then read it with `scripts/history-bundle.ts <file> info|events|run|snap|design`. `run <outDir>` renders it into a probe-record-shaped directory that `probe-record-query.ts` questions unchanged, and `design` + `snap` feed `probe-record.ts --from` to continue the real run headlessly.
You can run specific scenario tests like this to see console output: npx tsx scripts/test-simulation.ts scripts/tankburst.json 100000 0.01
Style note: please avoid starting a response by telling me I'm right, unless I specifically ask whether I'm right. This is a pet peeve of mine.

## GIT WORKFLOW (handle this autonomously - the user does not want to do branch management)
Multiple Claude sessions often run in this repo at the same time, sharing this working tree. Manage all branching, merging, and pushing yourself, without being asked:
- For any task that edits code, do NOT edit the shared tree directly. Create a git worktree with a fresh feature branch (EnterWorktree) and work there. This is what keeps parallel sessions from trampling each other.
- Stage files explicitly by name. Never use `git add -A` or `git add .` (another session's stray files may be present).
- When the work is complete and the checks it needs have passed (PROJECT GUIDELINES): merge the latest master into your branch, then merge the branch into master and push to origin. If the push is refused because master moved, merge again and push again.
  - **What to re-run after each merge, and nothing more.** A merge that says `Already up to date`, or that fast-forwards, has produced a tree that was already tested - run nothing. A merge that brings real changes in gets `npm run test:fast`, plus your long tests again only if there were conflicts to resolve in the code they cover. The goal is that master always accumulates every finished feature/fix from every session. Do not leave finished work stranded on a feature branch or unpushed.
  - **Give merge commits your session link too**, the same `Claude-Session:` line your other commits end with: `git merge -m "Merge master" -m "Claude-Session: <link>" origin/master`. Two changes that each pass can break together, and then the merge is what gets blamed.
  - **After landing, wait for the full suite in the background, not in the foreground.** From the main checkout, once your worktree is cleaned up, start `npx tsx scripts/await-suite.ts <the commit you pushed> --session <your session link>` as a background task with a 2-hour timeout, then finish your turn and report the work as landed. It wakes you when a run that includes your commit has finished. If it says YOURS, fix the failure and land the fix as usual. Anything else: there is nothing to do and nothing to tell the user.
  - **How a failure finds its owner.** GitHub runs the full suite on master, one run at a time, covering everything that landed since the last. A pass moves the `last-green` tag, which is what `npm run deploy` ships (`-- -Tip` ships the tip of master regardless). A failure is bisected to a commit and written into the `last-red` tag. The script above, in the session that wrote that commit, claims it by pushing a branch `claims/<commit>`, so one session fixes it. Every session has Erick's permission to push `claims/` branches, through that script only; GitHub deletes them when master passes. If nobody claims a failure in 10 minutes, or a claimed one still fails after 2 hours, GitHub opens the issue "Master is failing the full test suite", which emails him.
  - **Handed a failure you did not write** (that issue, or a merge you made without a link)? Claim it before starting: `npx tsx scripts/await-suite.ts --claim <blamed commit> --session <your session link>`. If it says TAKEN, tell the user who has it instead of fixing it twice.
  - **So master can be broken for a while by someone else's change.** If a test fails that your change cannot explain, see whether master is known to fail it (`git fetch origin tag last-red --force`, then `git tag -n99 last-red`; it is out of date if `last-green` is newer), or run the test at `last-green`, before looking for the cause in your own work. If it is someone else's, leave it, and base new work on `last-green` until master passes. A test that failed and then passed on the same commit gets an issue of its own, "Unreliable test: ...".
- **A change Erick would judge by LOOKING at it waits for him to look.** Anything whose result is visual - rendering, the 2.5D/3D/grid views, UI, dialogs, tooltips, layout - is not finished when its tests pass, because tests have repeatedly passed on a thing that was invisible, the wrong colour, or missing entirely on screen. So for visual work: finish it, test it, screenshot it yourself, then run `npm run preview -- <your-branch>` and tell him it is waiting at http://localhost:3010/, NAMING the branch so he can restart it himself (`npm run preview -- --list` shows every branch with a worktree, which is every session in flight). Land it only once he says so. Physics, solver, tooling and anything with no visual result still lands autonomously, as below.
  - `scripts/dev-preview.ts` serves `master` with your branch merged in, so he sees the work as it will be once landed. A preset edit made only to get a screenshot must never be committed.
  - It must be run from the main checkout, so `ExitWorktree` first - the same isolation rule as below. It is a snapshot: after a fix, run it again.
- **Finishing the work means leaving the worktree.** A session that entered a worktree is isolated in it: every git command is pinned to that worktree, and git aimed at the main checkout is refused, with a message about the shared checkout. The last three steps above all need the main checkout - merging into a branch that is checked out there, and running `cleanup-worktrees.ts`. So when the tests pass and the branch is ready, call `ExitWorktree` with `action: "keep"`, which returns the session to the main checkout and drops the isolation, and finish from there. Use `keep`, not `remove`: removal has to go through the cleanup script, for the junction reason below. Do not report the isolation refusal to the user as if it blocked the work - it is a step you have not taken yet, not an obstacle.
- Resolve merge conflicts yourself. Only ask the user if a resolution genuinely requires a judgment call about intended behavior.
- This applies to work YOU complete. Do not auto-merge pre-existing experimental branches (game-mode, atom-jack, xe100, iso-zoom, ...) - those are parked deliberately.
- After merging, clean up: remove your worktree and delete the merged feature branch HERE (`git branch -d`). **Leave the branch on GitHub alone.** Cloud sessions are refused (HTTP 403) if they try to delete it, and need not: when the full suite passes on master, GitHub deletes every `claude/` and `worktree-` branch whose commits are all in what passed. Do not try, and do not mention it to the user. (If you go on working, your next push makes the branch again.) Remove the worktree with `npx tsx scripts/cleanup-worktrees.ts --path <worktree>`, run from the main checkout (`--sweep` clears folders a failed removal left behind; `--dry-run` previews). Do NOT use a bare `git worktree remove`: an `npm install` inside a worktree leaves directory junctions behind, git follows them, and the removal then deletes the contents of whatever they point at. The script unlinks them first, and skips any worktree git reports as locked.
  - If it reports `deferred <folder>`, a dev server or test run started from that worktree still holds its files open. That is handled and FINISHED as far as you are concerned: the folder is already detached from git, so `git worktree list` is clean and the branch deletes normally, and the next run of the script deletes the folder once the process has exited. Do not report it to the user, do not ask them to run anything, and do not go looking for the process - they do not want to hear about leftover folders.

## WATER PROPERTIES NOTES
- Our saturated steam table data goes all the way from the triple point to the critical point.
- It is critical to determine phase PURELY by comparing whether a node's (energy, volume) pair is inside the saturation dome in (u,v) space. Any thresholds, approximations, or special case rules will cause problems down the line.
- Representing the dome boundary as a single curve that concatenates the saturated liquid and saturated vapor lines DOES correctly represent the two-phase region. Testing whether u < u_sat(v) is the ONLY valid way to determine if a node is two-phase (or v > v_sat(u) if u < 50).
- If we ever fail to find a good match between x_u and x_v, we need to stop and throw a big error message. Do NOT use any fallback assumptions unless you get explicit user approval.


