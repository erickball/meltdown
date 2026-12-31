<#
.SYNOPSIS
  Deploy what is on origin/master to Firebase: hosting always, functions when
  they changed since the last functions deploy.

.DESCRIPTION
  Ships the commit the `last-green` tag marks: the newest one on master that
  passed the full test suite (.github\workflows\full-suite.yml moves the tag).
  Changes land on master before the full suite has run on them, so the tip of
  master may be broken; -Tip ships it anyway.

  Builds in a worktree of its own (.claude\worktrees\deploy), reset to that
  commit every time, so it does not matter what the main checkout is doing and
  nothing uncommitted can ship. The worktree is kept for the next deploy.

  Steps, stopping at the first failure:
  1. Fetch origin and pick the commit. Refuses if the live site is not behind
     it, which would take back something already deployed.
  2. Decide whether functions need deploying: yes if anything under
     functions\ differs from the commit the `deployed-functions` tag marks
     (or there is no tag yet). Tags live on origin, so any machine agrees.
  3. Optionally run npm test (-Test).
  4. npm run build, so a type error stops everything before anything ships.
  5. Functions first (with the 60 s discovery timeout the default 10 s trips
     on), because a new client can depend on a new function but not the other
     way round. A failure here stops before hosting, leaving the old pair.
  6. Hosting, with the commit in the release message.
  Each successful deploy moves its `deployed-hosting` / `deployed-functions`
  tag to the commit and pushes the tag.

.PARAMETER Tip
  Deploy the tip of origin/master, whether or not the full suite has passed it.

.PARAMETER Functions
  Deploy functions even if functions\ looks unchanged.

.PARAMETER SkipFunctions
  Never deploy functions (hosting only).

.PARAMETER SkipHosting
  Do not deploy hosting (functions only, if they are due or -Functions).

.PARAMETER Test
  Run npm test before building.

.PARAMETER DryRun
  Report what would be deployed; change nothing (no worktree, build, deploy or
  tag).

.EXAMPLE
  npm run deploy
  npm run deploy -- -DryRun
  npm run deploy -- -Tip
  npm run deploy -- -Functions -Test
  powershell -File scripts\deploy.ps1 -SkipFunctions
#>
param(
  [switch]$Tip,
  [switch]$Functions,
  [switch]$SkipFunctions,
  [switch]$SkipHosting,
  [switch]$Test,
  [switch]$DryRun
)

# Native tools (git, npm, firebase) report failure through exit codes and
# write progress to stderr; each call is checked explicitly instead of letting
# Windows PowerShell turn stderr lines into errors.
$ErrorActionPreference = 'Continue'

function Fail([string]$msg) {
  Write-Host ""
  Write-Host "DEPLOY ABORTED: $msg" -ForegroundColor Red
  exit 1
}

function Step([string]$label) {
  Write-Host ""
  Write-Host "==> $label" -ForegroundColor Cyan
}

function Check([string]$what) {
  if ($LASTEXITCODE -ne 0) { Fail "$what failed (exit code $LASTEXITCODE)" }
}

if ($Functions -and $SkipFunctions) { Fail "-Functions and -SkipFunctions contradict each other" }

$repo = (git rev-parse --path-format=absolute --git-common-dir).Trim() -replace '[\\/]\.git$', ''
$repo = $repo -replace '/', '\'
Check "locating the repository"
Write-Host "Main checkout: $repo"

# --- 1. which commit ------------------------------------------------------
Step "Choosing the commit"
git -C $repo fetch --quiet origin master "+refs/tags/deployed-*:refs/tags/deployed-*" "+refs/tags/last-green*:refs/tags/last-green*"
Check "git fetch"
$tipSha = (git -C $repo rev-parse origin/master).Trim()
Check "finding origin/master"
if ($Tip) {
  $sha = $tipSha
  Write-Host "The tip of master (-Tip), tested or not"
} else {
  $sha = "$(git -C $repo rev-parse -q --verify 'refs/tags/last-green^{commit}' 2>$null)".Trim()
  if (-not $sha) { Fail "there is no last-green tag on origin: the full suite has not passed on master yet (GitHub, Actions, Full suite). -Tip deploys the tip anyway" }
  git -C $repo merge-base --is-ancestor $sha origin/master
  if ($LASTEXITCODE -ne 0) { Fail "last-green ($($sha.Substring(0, 12))) is not on origin/master" }
  $waiting = [int](git -C $repo rev-list --count "$sha..origin/master").Trim()
  if ($waiting -gt 0) {
    Write-Host "last-green is $waiting commit(s) behind master; those are still being tested, or failed (GitHub, Actions, Full suite)" -ForegroundColor Yellow
  } else {
    Write-Host "last-green is the tip of master"
  }
}
$live = "$(git -C $repo rev-parse -q --verify 'refs/tags/deployed-hosting^{commit}' 2>$null)".Trim()
if ($live -and -not $SkipHosting) {
  git -C $repo merge-base --is-ancestor $live $sha
  if ($LASTEXITCODE -ne 0) { Fail "the live site ($($live.Substring(0, 12))) has commits that $($sha.Substring(0, 12)) does not, so this would take them back. Wait for the full suite to pass, or use -Tip" }
}
$short = $sha.Substring(0, 12)
$subject = (git -C $repo log -1 --format=%s $sha).Trim()
Write-Host "Deploying $short  $subject"

# --- 2. do the functions need deploying? ----------------------------------
$deployFunctions = $false
$fnReason = ''
if ($SkipFunctions) {
  $fnReason = 'skipped (-SkipFunctions)'
} elseif ($Functions) {
  $deployFunctions = $true; $fnReason = 'forced (-Functions)'
} else {
  $lastFn = (git -C $repo rev-parse -q --verify "refs/tags/deployed-functions^{commit}" 2>$null)
  if (-not $lastFn) {
    $deployFunctions = $true; $fnReason = 'no deployed-functions tag yet (first tracked deploy)'
  } else {
    $lastFn = $lastFn.Trim()
    $changed = @(git -C $repo diff --name-only $lastFn $sha -- functions)
    Check "diffing functions\"
    if ($changed.Count -gt 0) {
      $deployFunctions = $true
      $fnReason = "$($changed.Count) file(s) changed since $($lastFn.Substring(0, 12)): $($changed -join ', ')"
    } else {
      $fnReason = "unchanged since $($lastFn.Substring(0, 12))"
    }
  }
}
Write-Host ("Functions: " + $(if ($deployFunctions) { 'DEPLOY' } else { 'no' }) + " - $fnReason")
Write-Host ("Hosting:   " + $(if ($SkipHosting) { 'no - skipped (-SkipHosting)' } else { 'DEPLOY' }))

if (-not $deployFunctions -and $SkipHosting) { Write-Host "Nothing to deploy."; exit 0 }
if ($DryRun) { Write-Host ""; Write-Host "Dry run - nothing changed."; exit 0 }

function Move-Tag([string]$tag) {
  git -C $repo tag -f $tag $sha | Out-Null
  Check "tagging $tag"
  git -C $repo push --quiet --force origin "refs/tags/${tag}"
  if ($LASTEXITCODE -ne 0) {
    Write-Host "WARNING: the deploy succeeded but pushing tag $tag failed; other machines will not see it" -ForegroundColor Yellow
  }
}

# An install counts as broken if any tool the build or tests run is missing
# from node_modules\.bin - checking that the folder exists is not enough: a
# worktree cleanup that followed a node_modules junction once left the main
# checkout's folder standing with most of its contents gone.
function Repair-Dependencies([string]$dir, [string[]]$tools, [string]$label) {
  $missing = @($tools | Where-Object { -not (Test-Path (Join-Path $dir "node_modules\.bin\$_.cmd")) })
  if ($missing.Count -eq 0) { return }
  Write-Host ""
  Write-Host "WARNING: $label node_modules is missing $($missing -join ', ') - reinstalling with npm ci" -ForegroundColor Yellow
  npm --prefix $dir ci
  Check "npm ci for $label"
  $still = @($tools | Where-Object { -not (Test-Path (Join-Path $dir "node_modules\.bin\$_.cmd")) })
  if ($still.Count -gt 0) { Fail "npm ci finished but $label node_modules still lacks $($still -join ', ')" }
}

# The worktree outlives a deploy, so its packages can be older than its lock file.
function Update-Dependencies([string]$dir, [string[]]$tools, [string]$label) {
  $hash = (git hash-object (Join-Path $dir 'package-lock.json')).Trim()
  Check "reading the $label lock file"
  $stamp = Join-Path $dir 'node_modules\.installed-lock'
  if (-not (Test-Path $stamp) -or "$(Get-Content $stamp)".Trim() -ne $hash) {
    Step "Installing $label packages"
    npm --prefix $dir ci
    Check "npm ci for $label"
    Set-Content -Path $stamp -Value $hash
  }
  Repair-Dependencies $dir $tools $label
}

# Reset in place, never removed: see dev-preview.ts, which keeps one the same way.
$tree = Join-Path $repo '.claude\worktrees\deploy'
Step "Checking out $short in $tree"
if (-not (Test-Path (Join-Path $tree '.git'))) {
  git -C $repo worktree prune
  git -C $repo worktree add --quiet --detach $tree $sha
  Check "creating the deploy worktree"
}
git -C $tree reset --quiet --hard
Check "resetting the deploy worktree"
git -C $tree clean -fdq
Check "cleaning the deploy worktree"
git -C $tree checkout --quiet --detach $sha
Check "checking out $short"

Push-Location $tree
try {
  Update-Dependencies $tree @('tsc', 'vite', 'tsx') 'site'

  # --- 3. tests -------------------------------------------------------------
  if ($Test) {
    Step "npm test"
    npm test
    Check "npm test"
  }

  # --- 4. build -------------------------------------------------------------
  Step "npm run build"
  npm run build
  Check "npm run build"
  if (-not (Test-Path (Join-Path $tree 'dist\meltdown.html'))) {
    Fail "the build finished but dist\meltdown.html is missing"
  }

  # --- 5. functions ---------------------------------------------------------
  if ($deployFunctions) {
    Update-Dependencies (Join-Path $tree 'functions') @('tsc') 'functions'
    Step "Deploying functions"
    $env:FUNCTIONS_DISCOVERY_TIMEOUT = '60'
    npx firebase-tools deploy --only functions
    Check "the functions deploy (hosting NOT deployed)"
    Move-Tag 'deployed-functions'
  }

  # --- 6. hosting -----------------------------------------------------------
  if (-not $SkipHosting) {
    Step "Deploying hosting"
    npx firebase-tools deploy --only hosting --message "master $short"
    Check "the hosting deploy"
    Move-Tag 'deployed-hosting'
  }
} finally {
  Pop-Location
}

Write-Host ""
Write-Host "Deployed $short ($subject)" -ForegroundColor Green
