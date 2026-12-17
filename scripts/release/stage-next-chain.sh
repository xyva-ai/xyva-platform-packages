#!/usr/bin/env bash
set -euo pipefail

# Submit immutable artifacts to npm staging only. Human approval remains a
# separate npm-side action; this script never makes a public release.
stage_if_missing() {
  local package_name="$1"
  local package_version="$2"
  local tarball="$3"
  local published_version published_shasum local_shasum

  if published_version="$(npm view "${package_name}@${package_version}" version --registry=https://registry.npmjs.org 2>/dev/null)" && [ -n "$published_version" ]; then
    test "$published_version" = "$package_version"
    published_shasum="$(npm view "${package_name}@${package_version}" dist.shasum --registry=https://registry.npmjs.org)"
    if command -v sha1sum >/dev/null 2>&1; then
      local_shasum="$(sha1sum "$tarball")"
    elif command -v shasum >/dev/null 2>&1; then
      local_shasum="$(shasum -a 1 "$tarball")"
    else
      echo 'Neither sha1sum nor shasum is available to verify published artifacts' >&2
      exit 1
    fi
    local_shasum="${local_shasum%% *}"
    test "$published_shasum" = "$local_shasum"
    echo "already-published-and-matching ${package_name}@${package_version}"
    return
  fi

  npm stage publish "./$tarball" --tag next --access public
  echo "staged-for-human-approval ${package_name}@${package_version}"
}

if command -v sha256sum >/dev/null 2>&1; then
  sha256sum --check SHA256SUMS
elif command -v shasum >/dev/null 2>&1; then
  shasum -a 256 -c SHA256SUMS
else
  echo 'Neither sha256sum nor shasum is available to verify release artifacts' >&2
  exit 1
fi
stage_if_missing @xyva/contracts 0.1.2 xyva-contracts-0.1.2.tgz
stage_if_missing @xyva/bridge-types 0.1.3 xyva-bridge-types-0.1.3.tgz
stage_if_missing @xyva/bridge-browser 0.1.2 xyva-bridge-browser-0.1.2.tgz
stage_if_missing @xyva/platform 0.2.0 xyva-platform-0.2.0.tgz
