#!/bin/bash
#
# Build the iOS app and upload it to App Store Connect (TestFlight, then review), on the Mac (the same script in AG
# CuteMusic's and AG CutePhotos' mobile/, their names in release.conf):
#
#   ./build_ios.sh [-n] [-e] [rebuild]
#
#   -n         archive and export the .ipa only (ios/build/release/export), no upload
#   -e         no new archive: export (and upload) the one already built for this version and rebuild (default:
#              its last one)
#   rebuild    a number for another upload of the same version (2.0.2 a second time: ./build_ios.sh 1); App Store
#              Connect takes a build number only once. Default: the next one free, by the archives of this version
#              in ios/build/release (none: no rebuild, 20002; 20002 archived: 1; 20002.1 too: 2)
#
# The version is release.conf's VERSION_FILE's (./version.sh), as Android's: MARKETING_VERSION 2.0.2,
# CURRENT_PROJECT_VERSION made of it as the versionCode (2.0.2 -> 20002; with a rebuild: 20002.1), given to
# xcodebuild; a new release: ./bump-version.sh first.
#
# Signing: automatic, team 4DFEFUDLKZ, the Apple ID signed in to Xcode (Settings > Accounts). Without Xcode's
# account (a headless Mac), an App Store Connect API key:
#   ASC_KEY_PATH=<AuthKey_XXXX.p8> ASC_KEY_ID=<key id> ASC_ISSUER_ID=<issuer id>

set -e
cd "$(dirname "$(realpath "$0")")"
. ./release.conf

UPLOAD=1
EXPORT_ONLY=0
while [ "${1:0:1}" = "-" ]; do
    case "$1" in
        -n) UPLOAD=0 ;;
        -e) EXPORT_ONLY=1 ;;
        *) echo "unknown option $1" >&2; exit 1 ;;
    esac
    shift
done
REBUILD="$1"

VERSION=$(./version.sh)
BUILD=$(echo "$VERSION" | awk -F. '{ printf "%d", $1 * 10000 + $2 * 100 + $3 }')
OUT=ios/build/release
if [ -z "$REBUILD" ] && [ -d "$OUT/$XCODE-$VERSION-$BUILD.xcarchive" ]; then
    # this version archived already: the last rebuild archived (-e: that one; else the next)
    LAST=0
    for archive in "$OUT/$XCODE-$VERSION-$BUILD".*.xcarchive; do
        [ -d "$archive" ] || continue
        n=${archive%.xcarchive}
        n=${n##*.}
        [[ "$n" =~ ^[0-9]+$ ]] && [ "$n" -gt "$LAST" ] && LAST=$n
    done
    if [ $EXPORT_ONLY = 1 ]; then
        [ $LAST -gt 0 ] && REBUILD=$LAST
    else
        REBUILD=$((LAST + 1))
        echo "$VERSION archived before (last rebuild: $LAST): this one as rebuild $REBUILD"
    fi
fi
[ -n "$REBUILD" ] && BUILD="$BUILD.$REBUILD"
echo "$APP $VERSION ($BUILD)"

ARCHIVE=$OUT/$XCODE-$VERSION-$BUILD.xcarchive
EXPORT=$OUT/export
rm -rf "$EXPORT"
mkdir -p "$OUT"

AUTH=()
if [ -n "$ASC_KEY_PATH" ]; then
    AUTH=(-authenticationKeyPath "$(realpath "$ASC_KEY_PATH")" -authenticationKeyID "$ASC_KEY_ID"
          -authenticationKeyIssuerID "$ASC_ISSUER_ID")
fi

if [ $EXPORT_ONLY = 1 ]; then
    [ -d "$ARCHIVE" ] || { echo "no $ARCHIVE: build it first (without -e)" >&2; exit 1; }
else
rm -rf "$ARCHIVE"
# the JavaScript side and the pods as package.json and the Podfile say
npm install
(cd ios && bundle install --quiet && bundle exec pod install)

xcodebuild archive \
    -workspace "ios/$XCODE.xcworkspace" \
    -scheme "$XCODE" \
    -configuration Release \
    -destination 'generic/platform=iOS' \
    -archivePath "$ARCHIVE" \
    -allowProvisioningUpdates "${AUTH[@]}" \
    MARKETING_VERSION="$VERSION" \
    CURRENT_PROJECT_VERSION="$BUILD"
fi

OPTIONS=$OUT/ExportOptions.plist
cat > "$OPTIONS" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>method</key>
    <string>app-store-connect</string>
    <key>destination</key>
    <string>$([ $UPLOAD = 1 ] && echo upload || echo export)</string>
    <key>teamID</key>
    <string>4DFEFUDLKZ</string>
    <key>signingStyle</key>
    <string>automatic</string>
    <key>manageAppVersionAndBuildNumber</key>
    <false/>
    <key>uploadSymbols</key>
    <true/>
</dict>
</plist>
PLIST

# Apple's rsync first: Homebrew's (rsync 3) in the PATH breaks the export ("exportArchive Copy failed")
PATH="/usr/bin:/bin:/usr/sbin:/sbin:$PATH" xcodebuild -exportArchive \
    -archivePath "$ARCHIVE" \
    -exportPath "$EXPORT" \
    -exportOptionsPlist "$OPTIONS" \
    -allowProvisioningUpdates "${AUTH[@]}"

if [ $UPLOAD = 1 ]; then
    echo "uploaded $VERSION ($BUILD): in TestFlight once App Store Connect has processed it"
else
    echo "exported: $(ls "$EXPORT"/*.ipa)"
fi
