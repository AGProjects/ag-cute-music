#!/bin/bash
#
# The mobile app's version, as release.conf's VERSION_FILE has it (bump-version.sh writes it): upload_beta.sh and
# build_ios.sh read it here.

set -e
cd "$(dirname "$(realpath "$0")")"
. ./release.conf

case "$VERSION_FILE" in
    *.json) node -p "require('./$VERSION_FILE').version" ;;
    *) sed -n "s/^__version__ *= *'\([^']*\)'.*/\1/p" "$VERSION_FILE" ;;
esac
