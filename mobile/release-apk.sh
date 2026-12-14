#!/bin/bash
#
# Make and publish a new Android release (the same script in AG CuteMusic's and AG CutePhotos' mobile/):
#
#   ./release-apk.sh ["release notes"] [version]     (version default: the last number + 1)
#
# 1. ./bump-version.sh [version] ["release notes"]   raise the version (Android and iOS)
# 2. cd android && ./gradlew assembleRelease         build the APK
# 3. ./upload_beta.sh ["release notes"]              upload the APK, then the feed the installed apps check
#
# If the build fails after the version was raised, fix it and run again with NOBUMP=1, so the version is not raised
# twice:
#
#   NOBUMP=1 ./release-apk.sh ["release notes"]
#
# iOS, the same version afterwards: ./build_ios.sh

set -e
cd "$(dirname "$(realpath "$0")")"

NOTES="${1:-}"

if [ -z "$NOBUMP" ]; then
    if [ -n "$NOTES" ]; then
        ./bump-version.sh "${2:-}" "$NOTES"
    else
        ./bump-version.sh "${2:-}"
    fi
fi

chmod +x android/gradlew
(cd android && ./gradlew assembleRelease)

./upload_beta.sh "$NOTES"
