#!/usr/bin/env bash
# Is this commit ProjectZTR's own: on its default branch, or in one of its tags? Exit 0 for yes, 1 for no.
#   bash .github/own-commit.sh <address of ProjectZTR> <commit>
# GitHub also hands out the commits of forks and pull requests under the address of the repository itself. The tools
# are built with the code of this commit, so one that nobody merged may not get into a release.
set -euo pipefail
address="$1"
commit="$2"
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || exit 1
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
# A clone has the branches and tags only, so a commit of a fork is not in it. HEAD is the default branch.
git clone --quiet --bare "$address" "$work/repository"
own() { git -C "$work/repository" "$@" 2>/dev/null; }
own merge-base --is-ancestor "$commit" HEAD || [ -n "$(own tag --contains "$commit")" ] || exit 1
