#!/bin/sh
# Install the ovd CLI from npm.
# Usage: curl -fsSL https://github.com/404-Page-Found/openvibedeck/releases/latest/download/install.sh | sh
# Set OVD_VERSION to install a specific version (default: latest).
set -eu

PACKAGE="openvibedeck"
MIN_NODE_MAJOR=22
MIN_NODE_MINOR=13

fail() {
  printf 'error: %s\n' "$1" >&2
  exit 1
}

require() {
  command -v "$1" >/dev/null 2>&1 || fail "$1 is required but was not found in PATH ($2)"
}

main() {
require node "install Node.js $MIN_NODE_MAJOR.$MIN_NODE_MINOR or newer: https://nodejs.org"
require npm "install Node.js $MIN_NODE_MAJOR.$MIN_NODE_MINOR or newer: https://nodejs.org"
require git "https://git-scm.com"
require gh "https://cli.github.com"

node -e "const [a, b] = process.versions.node.split('.').map(Number); process.exit(a > $MIN_NODE_MAJOR || (a === $MIN_NODE_MAJOR && b >= $MIN_NODE_MINOR) ? 0 : 1)" \
  || fail "Node.js $MIN_NODE_MAJOR.$MIN_NODE_MINOR or newer is required (found $(node -v))"

VERSION="${OVD_VERSION:-latest}"
printf 'Installing %s@%s...\n' "$PACKAGE" "$VERSION"
npm install -g "$PACKAGE@$VERSION"
printf 'Done. Run "ovd doctor" inside a repository clone to verify your setup.\n'
}

main "$@"
