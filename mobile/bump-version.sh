#!/bin/bash
#
# Raise the mobile app's version for a new release, Android and iOS (the same script in AG CuteMusic's and AG
# CutePhotos' mobile/; what differs between them is in release.conf):
#
#   ./bump-version.sh [version] ["note" ...]
#
#   version    as given (3.3.0); default the last number + 1 (3.2.8 -> 3.2.9)
#   note ...   with a CHANGELOG (release.conf): the bullets of its new entry, the release notes upload_beta.sh gives
#              the update dialogs (default: Bug fixes)
#
# The version is written where release.conf's VERSION_FILE has it (a Python __version__, or package.json's
# "version"); the build number is made of it (3.2.9 -> 30209): Android's versionCode (what the installed apps
# compare, src/updater.ts) and iOS's CURRENT_PROJECT_VERSION, MARKETING_VERSION the version. build.gradle's
# versionName and versionCode and the Xcode project are written too when they hold them (a build.gradle reading
# VERSION_FILE has nothing to write).

set -e
cd "$(dirname "$(realpath "$0")")"
. ./release.conf

NEW="${1:-}"
[ $# -gt 0 ] && shift
NOTES=("$@")

python3 - "$VERSION_FILE" "$NEW" "${CHANGELOG:-}" "${NOTES[@]}" <<'PYTHON'
import glob, json, re, sys
from email.utils import formatdate

version_file, new, changelog, notes = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:] or ['Bug fixes']

source = open(version_file).read()
if version_file.endswith('.json'):
    pattern = r'("version"\s*:\s*")([^"]*)(")'
else:
    pattern = r"(^__version__\s*=\s*')([^']*)(')"
match = re.search(pattern, source, re.M)
if not match:
    sys.exit(f'no version in {version_file}')
current = match.group(2)
if not new:
    parts = current.split('.')
    parts[-1] = str(int(re.match(r'\d+', parts[-1]).group()) + 1)
    new = '.'.join(parts)
if not re.fullmatch(r'\d+\.\d+\.\d+', new):
    sys.exit(f'not a version: {new} (as 3.2.9)')
major, minor, patch = (int(p) for p in new.split('.'))
build = major * 10000 + minor * 100 + patch

if changelog:
    log = open(changelog).read()
    package, top = re.match(r'(\S+) \(([^)]+)\)', log).groups()
    if top == new:
        sys.exit(f'{changelog} has an entry for {new} already')

open(version_file, 'w').write(re.sub(pattern, lambda m: m.group(1) + new + m.group(3), source, count=1, flags=re.M))
print(f'{version_file}: {current} -> {new} (build {build})')

gradle = 'android/app/build.gradle'
text = open(gradle).read()
written = re.sub(r'^(\s*versionCode\s+)\d+', lambda m: m.group(1) + str(build), text, flags=re.M)
written = re.sub(r'^(\s*versionName\s+)"[^"]*"', lambda m: m.group(1) + f'"{new}"', written, flags=re.M)
if written != text:
    open(gradle, 'w').write(written)
    print(f'{gradle}: versionName {new}, versionCode {build}')

for project in glob.glob('ios/*.xcodeproj/project.pbxproj'):
    xcode = open(project).read()
    xcode = re.sub(r'MARKETING_VERSION = [^;]+;', f'MARKETING_VERSION = {new};', xcode)
    xcode = re.sub(r'CURRENT_PROJECT_VERSION = [^;]+;', f'CURRENT_PROJECT_VERSION = {build};', xcode)
    open(project, 'w').write(xcode)
    print(f'{project}: {new} ({build})')

if changelog:
    bullets = ''.join(f'  * {note}\n' for note in notes)
    entry = (f'{package} ({new}) unstable; urgency=medium\n\n{bullets}\n'
             f' -- AG Projects <support@ag-projects.com>  {formatdate(localtime=True)}\n\n')
    open(changelog, 'w').write(entry + log)
    print(f'{changelog}:\n    ' + entry.rstrip().replace('\n', '\n    '))
PYTHON
