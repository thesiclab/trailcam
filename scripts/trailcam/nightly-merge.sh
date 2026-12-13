#!/usr/bin/env bash
# Merge the newest stable Oh My Pi release into a copy of main for the nightly build.
#
# Clean merge: pushes the merged commit to the `nightly-build` branch and writes `commit` and `version`
# to GITHUB_OUTPUT, unless the last nightly already holds the same tree. Conflict: pushes main plus the
# conflicted merge (with conflict markers) to `upstream/<tag>`, unless that branch already exists, opens or
# updates the PR `upstream: Oh My Pi <tag>`, and fails. DRY_RUN=1 uses cached refs and writes nothing.
# shellcheck disable=SC2016 # Markdown backticks in the PR body.
set -euo pipefail
export LC_ALL=C

fail() { printf '%s\n' "$*" >&2; exit 1; }

repo=${GITHUB_REPOSITORY:-thesiclab/trailcam}
upstream_url=${UPSTREAM_URL:-https://github.com/can1357/oh-my-pi.git}
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
dry_run=${DRY_RUN:-0}
output=${GITHUB_OUTPUT:-/dev/stdout}
summary=${GITHUB_STEP_SUMMARY:-/dev/stderr}
marker=.trailcam/upstream.json
tag_pattern='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
cd -- "$(git rev-parse --show-toplevel)"

# Keep the token out of the checkout; authenticate only origin operations.
origin_git() {
  git -c credential.https://github.com.helper= \
    -c 'credential.https://github.com.helper=!gh auth git-credential' "$@"
}
push() {
  if [[ $dry_run == 1 ]]; then
    printf 'DRY_RUN: would push %s to %s\n' "$1" "$2"
  else
    origin_git push --force origin "$1:refs/heads/$2"
  fi
}

if [[ $dry_run != 1 ]]; then
  origin_git fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main
  git fetch --no-tags --prune "$upstream_url" '+refs/tags/*:refs/upstream-tags/*'
fi
main=$(git rev-parse --verify refs/remotes/origin/main)

tag=
while IFS= read -r candidate; do
  if [[ $candidate =~ $tag_pattern ]]; then tag=$candidate; break; fi
done < <(git for-each-ref --sort=-version:refname --format='%(refname:strip=2)' refs/upstream-tags/)
[[ -n $tag ]] || fail 'No upstream tags matching vX.Y.Z'
tag_commit=$(git rev-parse --verify "refs/upstream-tags/$tag^{commit}")
printf 'main: %s\nOh My Pi: %s (%s)\n' "$main" "$tag" "$tag_commit"

# Squash-merged syncs leave no merge in main's history; the marker records the upstream commit merged last.
previous_tag=
if git cat-file -e "$main:$marker" 2>/dev/null; then
  recorded=$(git show "$main:$marker")
  base=$(jq -er '.commit | strings | select(test("^[0-9a-f]{40}$"))' <<< "$recorded") ||
    fail "Invalid upstream commit in main:$marker"
  previous_tag=$(jq -er '.tag | strings' <<< "$recorded") || fail "Invalid upstream tag in main:$marker"
  printf '%s\n' "$previous_tag" "$tag" | sort -V -C || fail "Newest upstream tag $tag is older than $previous_tag on main"
else
  base=$(git merge-base "$main" "$tag_commit")
fi

stable=$(git show "$main:trailcam.version.json" | jq -er '.version | strings | select(test("^[0-9]+\\.[0-9]+\\.[0-9]+$"))') ||
  fail 'trailcam.version.json on main must hold a stable X.Y.Z version'
# Sorts after the release on main and before the next patch release, so the update notice stays quiet until then.
version="${stable%.*}.$(( ${stable##*.} + 1 ))-nightly.$(date -u +%Y%m%d)"

# Restore Trailcam's workflows and record the merged upstream release in the marker.
fork_tree() {
  (
    set -e
    tmp_index=$(mktemp)
    trap 'rm -f -- "$tmp_index"' EXIT
    export GIT_INDEX_FILE=$tmp_index
    git read-tree "$1"
    git ls-files -z -- .github/workflows | git update-index --force-remove -z --stdin
    if git cat-file -e "$main:.github/workflows" 2>/dev/null; then
      git read-tree --prefix=.github/workflows/ "$main:.github/workflows"
    fi
    blob=$(jq -n --arg tag "$tag" --arg commit "$tag_commit" '{tag: $tag, commit: $commit}' | git hash-object -w --stdin)
    git update-index --add --replace --cacheinfo "100644,$blob,$marker"
    git write-tree
  )
}
commit() {
  git -c user.name='Trailcam Nightly' -c user.email='trailcam-nightly@users.noreply.github.com' \
    commit-tree --no-gpg-sign "$1" -p "$main" -m "$2"
}

if [[ $tag == "$previous_tag" ]]; then
  printf 'main already has %s\n' "$tag"
  tree=$(git rev-parse --verify "$main^{tree}")
  subject="Nightly $version: main"
else
  status=0
  merged=$(mktemp)
  git merge-tree --write-tree --merge-base="$base" --name-only --no-messages -z "$main" "$tag_commit" > "$merged" || status=$?
  mapfile -d '' -t result < "$merged"
  rm -f -- "$merged"
  case $status in
    0) ;;
    1)
      branch=upstream/$tag
      conflict=$(commit "$(fork_tree "${result[0]}")" "upstream: Oh My Pi $tag (unresolved conflicts)")
      if origin_git ls-remote --exit-code --heads origin "refs/heads/$branch" >/dev/null; then
        printf '%s already exists; leaving it as it is\n' "$branch"
      else
        push "$conflict" "$branch"
      fi
      title="upstream: Oh My Pi $tag"
      body=$(
        printf 'Oh My Pi %s does not merge cleanly into main, so no nightly was published.\n\n' "$tag"
        printf 'This branch holds main plus the merge with conflict markers. Resolve them here, get CI green, then merge. Workflow run: https://github.com/%s/actions/runs/%s\n\nConflicted paths:\n\n' \
          "$repo" "${GITHUB_RUN_ID:-local}"
        for file in "${result[@]:1}"; do [[ -z $file ]] || printf -- '- `%s`\n' "$file"; done
      )
      pr=
      if [[ $dry_run != 1 ]]; then
        pr=$(gh pr list --repo "$repo" --head "$branch" --state open --json url --jq '.[0].url // empty')
        if [[ -n $pr ]]; then
          gh pr edit "$pr" --repo "$repo" --body "$body" >/dev/null
        else
          pr=$(gh pr create --repo "$repo" --draft --base main --head "$branch" --title "$title" --body "$body") ||
            printf 'Could not open the PR; open it from the link in the run summary\n' >&2
        fi
      fi
      printf '## %s\n\nPR: %s\n\n%s\n\nOpen the PR by hand if it is missing: https://github.com/%s/compare/main...%s?expand=1\n' \
        "$title" "${pr:-not opened}" "$body" "$repo" "$branch" >> "$summary"
      fail "Oh My Pi $tag conflicts with main: ${pr:-see the run summary}"
      ;;
    *) fail "git merge-tree failed with status $status" ;;
  esac
  tree=$(fork_tree "${result[0]}")
  bash "$script_dir/check-tree.sh" "$tag_commit" "$tree"
  subject="Nightly $version: main + Oh My Pi $tag"
fi

if [[ $dry_run != 1 ]] &&
  last=$(gh api "repos/$repo/commits/nightly" --jq .commit.tree.sha 2>/dev/null) && [[ $last == "$tree" ]]; then
  printf 'The last nightly already has tree %s; nothing to publish\n' "$tree" | tee -a "$summary"
  exit 0
fi
nightly=$(commit "$tree" "$subject")
push "$nightly" nightly-build
printf 'commit=%s\nversion=%s\nupstream=%s\n' "$nightly" "$version" "$tag" >> "$output"
