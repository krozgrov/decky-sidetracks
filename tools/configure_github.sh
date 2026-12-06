#!/usr/bin/env bash
# Applies SideTracks' own GitHub repository settings: wiki and projects off, Pages,
# the "release" and "github-pages" environments, the main-branch and release-tag rulesets
# and immutable releases.
#
# The shared baseline (merge rules, security features, Actions permissions) lives in the
# private krozgrov/github-baseline repo. Run it first, then this script, on your own
# computer with the GitHub CLI logged in as the repo owner:
#     gh auth login        # once
#     bash ../github-baseline/github_baseline.sh krozgrov/decky-sidetracks
#     bash tools/configure_github.sh
# Safe to run again: every step sets the same values.
set -euo pipefail
REPO="${REPO:-krozgrov/decky-sidetracks}"
api() { gh api -H "Accept: application/vnd.github+json" "$@" >/dev/null; }
step() { printf '• %s\n' "$*"; }

step "Wiki and projects: off"
api -X PATCH "repos/$REPO" -F has_wiki=false -F has_projects=false

step "Pages: publish from GitHub Actions (phone sign-in page)"
api -X POST "repos/$REPO/pages" -f build_type=workflow 2>/dev/null || api -X PUT "repos/$REPO/pages" -f build_type=workflow

OWNER_ID=$(gh api "users/${REPO%%/*}" --jq .id)

# Deploying either environment waits for the owner's approval in the Actions run.
protect_env() { # name, branch
  api -X PUT "repos/$REPO/environments/$1" --input - <<JSON
{"prevent_self_review": false, "reviewers": [{"type": "User", "id": $OWNER_ID}],
 "deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true}}
JSON
  local policies
  policies=$(gh api "repos/$REPO/environments/$1/deployment-branch-policies" --jq '.branch_policies[] | "\(.id) \(.name)"')
  while read -r id name; do
    if [[ -n "$id" && "$name" != "$2" ]]; then
      api -X DELETE "repos/$REPO/environments/$1/deployment-branch-policies/$id"
    fi
  done <<<"$policies"
  grep -q " $2$" <<<"$policies" ||
    api -X POST "repos/$REPO/environments/$1/deployment-branch-policies" -f name="$2" -f type=branch
}

step "Environment \"release\": only main, after the owner approves (holds the MusicKit key)"
protect_env release main

step "Environment \"github-pages\": only main, after the owner approves (serves the sign-in page)"
protect_env github-pages main

step "Ruleset \"Protect release tags\": v* tags can't be moved or deleted"
# Creation stays open: only organization repos can let the GitHub Actions app bypass a rule,
# and the release job's token creates the tag. A tag pushed by hand starts nothing, and the
# release job refuses one that doesn't point at the commit it is releasing.
TAG_RULESET=$(cat <<'JSON'
{
  "name": "Protect release tags",
  "target": "tag",
  "enforcement": "active",
  "conditions": {"ref_name": {"include": ["refs/tags/v*"], "exclude": []}},
  "bypass_actors": [],
  "rules": [{"type": "update"}, {"type": "deletion"}, {"type": "non_fast_forward"}]
}
JSON
)
id=$(gh api "repos/$REPO/rulesets" --jq '.[] | select(.name=="Protect release tags") | .id')
if [[ -n "$id" ]]; then api -X PUT "repos/$REPO/rulesets/$id" --input - <<<"$TAG_RULESET"
else api -X POST "repos/$REPO/rulesets" --input - <<<"$TAG_RULESET"; fi

step "Immutable releases: a published zip can't be replaced"
api -X PUT "repos/$REPO/immutable-releases"

step "Ruleset \"Protect main\": pull requests only, required checks, no force-push or deletion, linear history"
RULESET=$(cat <<'JSON'
{
  "name": "Protect main",
  "target": "branch",
  "enforcement": "active",
  "conditions": {"ref_name": {"include": ["~DEFAULT_BRANCH"], "exclude": []}},
  "bypass_actors": [{"actor_id": 5, "actor_type": "RepositoryRole", "bypass_mode": "pull_request"}],
  "rules": [
    {"type": "deletion"},
    {"type": "non_fast_forward"},
    {"type": "required_linear_history"},
    {"type": "pull_request", "parameters": {
      "required_approving_review_count": 0,
      "dismiss_stale_reviews_on_push": true,
      "require_code_owner_review": false,
      "require_last_push_approval": false,
      "required_review_thread_resolution": true,
      "allowed_merge_methods": ["squash"]}},
    {"type": "required_status_checks", "parameters": {
      "strict_required_status_checks_policy": true,
      "required_status_checks": [
        {"context": "build"}, {"context": "ruff"}, {"context": "secrets"},
        {"context": "dependency-audit"}, {"context": "analyze (javascript-typescript)"},
        {"context": "analyze (python)"}, {"context": "analyze (actions)"}]}}
  ]
}
JSON
)
id=$(gh api "repos/$REPO/rulesets" --jq '.[] | select(.name=="Protect main") | .id')
if [[ -n "$id" ]]; then api -X PUT "repos/$REPO/rulesets/$id" --input - <<<"$RULESET"
else api -X POST "repos/$REPO/rulesets" --input - <<<"$RULESET"; fi

echo
echo "Done. Still to do by hand (secrets can't be set safely from a script you share):"
echo "  Settings → Environments → release → add secrets MUSICKIT_KEY_P8, MUSICKIT_KEY_ID, MUSICKIT_TEAM_ID"
