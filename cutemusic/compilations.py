"""Which albums of a library are compilations (Browser: grouped, hidden or only them), from the tags and paths alone,
each time a library is shown: nothing read from the files, kept or shared. The mobile app has the same rules
(mobile/src/compilations.ts): change both.

An album is one when any of these is so:
- a song's album artist (or artist) is Various Artists, or the like
- it is in a folder named Compilations (as iTunes files them)
- in its folder, songs of 4 lead artists or more, none of them with over half of the songs (Diana Krall feat. X is
  Diana Krall's: an album of duets is not one)
- it is spread over <base>/<artist>/<album> folders of 4 lead artists or more, 2 songs at most in each, every one
  with a track number of its own (so not the Greatest Hits of several artists; titles like that are never joined)
The recordings (My Memos, Blink Calls) never are.
"""

import collections
import os
import re

__all__ = ['find', 'VARIOUS']


VARIOUS = 'Various artists'
MIN_ARTISTS = 4
SCATTERED = 2           # songs an artist's folder has at most, of an album spread over several
_VARIOUS = {'various artists', 'various artist', 'various', 'va', 'v a', 'varios artistas', 'varios', 'artistes divers',
            'artisti vari', 'verschiedene interpreten', 'diverse artiesten', 'compilation', 'compilations'}
_COMMON_TITLES = {'', 'unknown album', 'unknown', 'greatest hits', 'the greatest hits', 'best of', 'the best of',
                  'the very best of', 'hits', 'singles', 'the singles', 'the collection', 'collection', 'live',
                  'unplugged', 'mtv unplugged', 'gold', 'the essential', 'anthology'}
_RECORDINGS = {'my memos', 'blink calls'}


def _words(text):
    return ' '.join(re.sub(r'[\W_]+', ' ', (text or '').lower()).split())


def _many_artists(counts):
    return len(counts) >= MIN_ARTISTS and max(counts.values()) * 2 <= sum(counts.values())


def find(tracks, root, album_key, lead_artist):
    """{path: (key, year)} of the songs on compilations: the same key for a compilation's songs, and its year (the
    latest of theirs: the songs often have the year each first came out). album_key(track): its (title, folder);
    lead_artist(name): the first of the artists in it."""
    albums = collections.defaultdict(list)
    for track in tracks:
        if not track.get('pending') and not _RECORDINGS & {_words(genre) for genre in track.get('genres') or ()}:
            albums[album_key(track)].append(track)

    def lead(track):
        return lead_artist(track.album_artist).lower()

    found, scattered = {}, collections.defaultdict(list)
    for (title, folder), members in albums.items():
        top = members[0].get('root') or root or ''
        relative = folder[len(top):] if top and folder.startswith(top) else folder
        if any(_words(track.album_artist) in _VARIOUS for track in members) or \
                'compilations' in relative.lower().split(os.sep) or \
                _many_artists(collections.Counter(lead(track) for track in members)):
            found[title, folder] = members
        elif len(members) <= SCATTERED and _words(title) not in _COMMON_TITLES:
            scattered[title, os.path.dirname(os.path.dirname(folder))].append((folder, members))
    for (title, base), parts in scattered.items():
        members = [track for folder, songs in parts for track in songs]
        numbers = {(track.get('disc') or 0, track.get('track')) for track in members if track.get('track')}
        if len(numbers) == len(members) and _many_artists(collections.Counter(lead(track) for track in members)):
            found[title, base] = found.get((title, base), []) + members
    result = {}
    for key, members in found.items():
        year = max(track.get('year') or 0 for track in members)
        for track in members:
            result[track.path] = (key, year)
    return result
