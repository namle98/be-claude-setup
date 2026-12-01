#!/usr/bin/env bash
# Pull third-party skills listed in vendor.lock into .claude/skills/ at their pinned SHA,
# then re-apply our edits from patches/<dest>.patch (if present).
#   scripts/sync-vendor.sh                 # re-sync at pinned SHAs
#   scripts/sync-vendor.sh --latest        # bump every SHA to branch HEAD, rewrite vendor.lock, then sync
#   scripts/sync-vendor.sh --pristine DIR  # download unpatched copies into DIR (to regenerate a patch)
# Requires: gh (authenticated), patch. Review `git diff .claude/skills` after every sync.
#
# Editing a vendored skill:
#   scripts/sync-vendor.sh --pristine /tmp/p
#   (edit .claude/skills/<dest>)
#   (cd /tmp/p && diff -ruN <dest> "$OLDPWD/.claude/skills/<dest>") > patches/<dest>.patch   # paths: a/… b/… stripped by -p1
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LOCK="$ROOT/vendor.lock"
SKILLS="$ROOT/.claude/skills"
PRISTINE=""

case "${1:-}" in
  --latest)
    tmp="$(mktemp)"
    while IFS= read -r line; do
      if [[ "$line" =~ ^# || -z "$line" ]]; then echo "$line" >>"$tmp"; continue; fi
      read -r repo branch _ src dest <<<"$line"
      sha="$(gh api "repos/$repo/commits/$branch" --jq .sha)" # ponytail: 1 call/line, fine for ~25 lines (macOS bash 3.2 has no assoc arrays)
      printf '%-28s %-7s %s  %-49s %s\n' "$repo" "$branch" "$sha" "$src" "$dest" >>"$tmp"
    done <"$LOCK"
    mv "$tmp" "$LOCK" ;;
  --pristine) PRISTINE="${2:?--pristine needs a directory}"; mkdir -p "$PRISTINE" ;;
esac

grep -vE '^\s*(#|$)' "$LOCK" | while read -r repo _ sha src dest; do
  echo "→ $repo@${sha:0:7} $src → $dest"
  stage="$(mktemp -d)"
  gh api "repos/$repo/git/trees/$sha?recursive=1" --jq '.tree[] | select(.type=="blob") | .path' |
    grep "^$src/" | grep -vE '\.zip$|/evals/' |
    while read -r path; do
      out="$stage/${path#"$src"/}"
      mkdir -p "$(dirname "$out")"
      gh api -H "Accept: application/vnd.github.raw" "repos/$repo/contents/$path?ref=$sha" >"$out"
    done
  [[ -f "$stage/SKILL.md" ]] || { echo "  ✗ no SKILL.md in $src — skipped" >&2; rm -rf "$stage"; continue; }
  if [[ -n "$PRISTINE" ]]; then rm -rf "${PRISTINE:?}/$dest"; mv "$stage" "$PRISTINE/$dest"; continue; fi
  if [[ -f "$ROOT/patches/$dest.patch" ]]; then
    patch -p1 -E -s -d "$stage" <"$ROOT/patches/$dest.patch" ||
      { echo "  ✗ patches/$dest.patch no longer applies — upstream changed; fix the patch (see header)" >&2; exit 1; }
    find "$stage" -name '*.orig' -delete
  fi
  rm -rf "${SKILLS:?}/$dest"
  mv "$stage" "$SKILLS/$dest"
done
echo "done. review: git diff --stat .claude/skills"
