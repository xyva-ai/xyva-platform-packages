#!/usr/bin/env bash
set -euo pipefail

# Stage exactly one immutable artifact. Human approval and publication remain
# separate npm-side actions. Dependent candidates cannot be staged until the
# exact prerequisite version is visible in the registry.
if [ "$#" -ne 1 ]; then
  echo 'Usage: stage-next-chain.sh contracts|bridge-types|bridge-browser|platform' >&2
  exit 2
fi

case "$1" in
  contracts)
    package_name='@xyva/contracts'; package_version='0.1.2'; tarball='xyva-contracts-0.1.2.tgz';;
  bridge-types)
    package_name='@xyva/bridge-types'; package_version='0.1.3'; tarball='xyva-bridge-types-0.1.3.tgz'
    prerequisite_name='@xyva/contracts'; prerequisite_version='0.1.2'; prerequisite_tarball='xyva-contracts-0.1.2.tgz';;
  bridge-browser)
    package_name='@xyva/bridge-browser'; package_version='0.1.2'; tarball='xyva-bridge-browser-0.1.2.tgz'
    prerequisite_name='@xyva/bridge-types'; prerequisite_version='0.1.3'; prerequisite_tarball='xyva-bridge-types-0.1.3.tgz';;
  platform)
    package_name='@xyva/platform'; package_version='0.2.0'; tarball='xyva-platform-0.2.0.tgz';;
  *) echo "Unknown package target: $1" >&2; exit 2;;
esac

if command -v sha256sum >/dev/null 2>&1; then
  sha256sum --check SHA256SUMS
elif command -v shasum >/dev/null 2>&1; then
  shasum -a 256 -c SHA256SUMS
else
  echo 'Neither sha256sum nor shasum is available to verify release artifacts' >&2
  exit 1
fi

registry_version_or_404() {
  local package_spec="$1" result
  if result="$(npm view "$package_spec" version --registry=https://registry.npmjs.org 2>&1)"; then
    if [ -z "$result" ]; then return 1; fi
    printf '%s' "$result"
    return 0
  fi
  case "$result" in
    *"npm ERR! code E404"*|*"npm error code E404"*) return 1;;
    *) echo "npm registry query failed for ${package_spec}: ${result}" >&2; return 2;;
  esac
}

sha1_file() {
  local result
  if command -v sha1sum >/dev/null 2>&1; then
    result="$(sha1sum "$1")"
  elif command -v shasum >/dev/null 2>&1; then
    result="$(shasum -a 1 "$1")"
  else
    echo 'Neither sha1sum nor shasum is available to verify published artifacts' >&2
    exit 1
  fi
  printf '%s' "${result%% *}"
}

require_exact_registry_artifact() {
  local name="$1" version="$2" file="$3" found_version registry_shasum local_shasum
  if ! found_version="$(registry_version_or_404 "${name}@${version}")"; then
    echo "Blocked: approve and publish ${name}@${version} before staging ${package_name}@${package_version}" >&2
    exit 1
  fi
  if [ "$found_version" != "$version" ]; then
    echo "Blocked: registry returned unexpected version for ${name}@${version}" >&2
    exit 1
  fi
  registry_shasum="$(npm view "${name}@${version}" dist.shasum --registry=https://registry.npmjs.org)"
  local_shasum="$(sha1_file "$file")"
  if [ "$registry_shasum" != "$local_shasum" ]; then
    echo "Blocked: published bytes for ${name}@${version} do not match the reviewed tarball" >&2
    exit 1
  fi
}

if [ -n "${prerequisite_name:-}" ]; then
  require_exact_registry_artifact "$prerequisite_name" "$prerequisite_version" "$prerequisite_tarball"
fi

if published_version="$(registry_version_or_404 "${package_name}@${package_version}")"; then
  require_exact_registry_artifact "$package_name" "$package_version" "$tarball"
  echo "already-published-and-matching ${package_name}@${package_version}"
  exit 0
else
  registry_status=$?
  if [ "$registry_status" -ne 1 ]; then exit 1; fi
fi

npm stage publish "./$tarball" --tag next --access public
echo "staged-for-human-approval ${package_name}@${package_version}"
