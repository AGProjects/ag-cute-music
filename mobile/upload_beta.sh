#!/bin/bash
#
# Upload the release APK (release-apk.sh, or cd android && ./gradlew assembleRelease) to the download server, with
# the feed the installed apps check for updates (src/updater.ts, Updater.kt); the same script in AG CuteMusic's and
# AG CutePhotos' mobile/, their names in release.conf:
#
#   ./upload_beta.sh ["release notes"]        (default: the bullets of this version's CHANGELOG entry, as
#                                             bump-version.sh wrote them, when release.conf has one; else Bug fixes)
#
#   $APK_NAME                    this build, always under this name (the feed's url adds ?v=<build>, past caches)
#   $FEED                        {version, build, url, sha256, size, notes}: uploaded last, so the apps see the new
#                                version only once its APK is there (one fetching the APK while it is replaced gets
#                                a file that fails the sha256 check: nothing installed, offered again later)
#
# The APK must be the version of release.conf's VERSION_FILE; a new release: ./bump-version.sh first.
#
# Environment overrides:
#   UPLOAD_TO=<host:folder>   default download:/var/www/download/Cute/
#   BASE_URL=<url>            default https://download.ag-projects.com/Cute/

set -e
cd "$(dirname "$(realpath "$0")")"
. ./release.conf

UPLOAD_TO="${UPLOAD_TO:-download:/var/www/download/Cute/}"
BASE_URL="${BASE_URL:-https://download.ag-projects.com/Cute/}"
NOTES="${1:-}"
OUT=android/app/build/outputs/apk/release
APK=$OUT/app-release.apk

[ -f "$APK" ] || { echo "no $APK: ./release-apk.sh, or cd android && ./gradlew assembleRelease" >&2; exit 1; }

VERSION=$(./version.sh)
read -r BUILT_VERSION BUILD < <(node -p "const e = require('./$OUT/output-metadata.json').elements[0]; e.versionName + ' ' + e.versionCode")
if [ "$BUILT_VERSION" != "$VERSION" ]; then
    echo "the APK is $BUILT_VERSION, $VERSION_FILE says $VERSION: build it again" >&2
    exit 1
fi

if [ -z "$NOTES" ] && [ -n "$CHANGELOG" ]; then
    # this version's entry in the changelog: its bullets, one a line
    NOTES=$(awk -v v="$VERSION" '
        /^[^ ]+ \(/ { mine = index($0, "(" v ")") > 0; next }
        mine && /^  \* / { sub(/^  \* /, "- "); print; next }
        mine && /^    / { sub(/^ +/, "  "); print }' "$CHANGELOG")
fi
NOTES="${NOTES:-Bug fixes}"

STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT
SHA256=$(shasum -a 256 "$APK" 2>/dev/null || sha256sum "$APK")
SHA256=${SHA256%% *}
SIZE=$(wc -c < "$APK" | tr -d ' ')

VERSION="$VERSION" BUILD="$BUILD" URL="$BASE_URL$APK_NAME?v=$BUILD" SHA256="$SHA256" SIZE="$SIZE" NOTES="$NOTES" node -e '
const e = process.env;
process.stdout.write(JSON.stringify({version: e.VERSION, build: Number(e.BUILD), url: e.URL, sha256: e.SHA256,
                                     size: Number(e.SIZE), notes: e.NOTES}, null, 2) + "\n");
' > "$STAGE/$FEED"

echo "$APP $VERSION (build $BUILD), $SIZE bytes, sha256 $SHA256"
cat "$STAGE/$FEED"

rsync -avz --partial --progress "$APK" "$UPLOAD_TO$APK_NAME"
rsync -avz "$STAGE/$FEED" "$UPLOAD_TO"

echo
echo "uploaded: $BASE_URL$APK_NAME, the feed $BASE_URL$FEED"
