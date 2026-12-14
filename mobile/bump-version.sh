#!/bin/bash
#
# Raise AG CuteMusic's version for a new mobile release: __version__ in cutemusic/__init__.py, the one version of the
# desktop, Debian and mobile apps. Android (android/app/build.gradle: versionName, versionCode made of it, 2.2.5 ->
# 20205) and iOS (build_ios.sh: MARKETING_VERSION, its build number the same) read it: nothing else to change.
#
#   ./bump-version.sh            the last number raised (2.2.4 -> 2.2.5)
#   ./bump-version.sh 2.3.0      that one
#
# The desktop's macos/release.sh, run later, goes on with it (not out yet: no second bump); the Windows build starts
# from the version raised once recorded and pushed.

set -e
cd "$(dirname "$(realpath "$0")")"

INIT=../cutemusic/__init__.py
CURRENT=$(sed -n "s/^__version__ = '\(.*\)'.*/\1/p" "$INIT")
if [ -n "$1" ]; then
    NEW="$1"
else
    NEW=$(echo "$CURRENT" | awk -F. '{ printf "%d.%d.%d", $1, $2, $3 + 1 }')
fi
echo "$NEW" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || { echo "not a version: $NEW (as 2.2.5)" >&2; exit 1; }

sed -i.bak "s/^__version__ = '[^']*'/__version__ = '$NEW'/" "$INIT"
rm -f "$INIT.bak"
BUILD=$(echo "$NEW" | awk -F. '{ printf "%d", $1 * 10000 + $2 * 100 + $3 }')
echo "AG CuteMusic: $CURRENT -> $(sed -n "s/^__version__ = '\(.*\)'.*/\1/p" "$INIT") (Android versionCode, iOS build: $BUILD)"
