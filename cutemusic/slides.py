"""A memo's slides: images dropped on its transcript (Lyrics), each one tied to the time of the line it was dropped
on and shown under that line, as a vertical strip beside the text (visuals.LyricsView).

Kept on this computer only, never uploaded or synced: copies of the images in ~/.ag-cute-music/slides/<memo>/, with
index.json listing them ([{"file", "t", "group", "seq"}]: the copy's name, the line's time in s, the folder it came from
(its sub-folders kept: "Left_knee/1_Axial"), the order it came in). A memo is known by its file name without the
extension (a memo's name is its timestamp), so its slides show whichever library it is played from.
"""

import json
import os
import re
import shutil
import threading

from cutemusic import util
from cutemusic.util import log

__all__ = ['IMAGE_EXTENSIONS', 'memo_key', 'folder', 'load', 'add', 'remove_group', 'images_in']

IMAGE_EXTENSIONS = ('.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.tif', '.tiff', '.heic', '.avif')
ROOT = os.path.join(util.CONFIG_DIR, 'slides')
_lock = threading.Lock()


def _natural(text):
    return [int(part) if part.isdigit() else part.lower() for part in re.split(r'(\d+)', text)]


def memo_key(track):
    """The memo's name (its file's, without the extension), made safe as a folder name; None: no track."""
    if track is None:
        return None
    path = (track.get('rel') or track.get('path') or '').replace('\\', '/')
    name = os.path.splitext(path.rsplit('/', 1)[-1])[0]
    return re.sub(r'[^\w.\- ]', '_', name) or None


def _folder(track):
    key = memo_key(track)
    return os.path.join(ROOT, key) if key else None


def folder(track):
    """Where the memo's slides are kept (whether or not it has any yet); None: no track."""
    return _folder(track)


def load(track):
    """The memo's slides, in order (time, then the order they came in): [{'t', 'path', 'group', 'seq'}]; [] none."""
    folder = _folder(track)
    if not folder:
        return []
    try:
        with open(os.path.join(folder, 'index.json'), encoding='utf-8') as file:
            entries = json.load(file)
    except FileNotFoundError:
        return []
    except (OSError, ValueError) as error:
        log.warning('slides: %s unreadable: %s', folder, error)
        return []
    slides = []
    for entry in entries:
        path = os.path.join(folder, entry.get('file', ''))
        if os.path.isfile(path):
            slides.append({'t': float(entry.get('t', 0.0)), 'path': path, 'group': entry.get('group', ''),
                           'seq': int(entry.get('seq', 0)), 'file': entry['file']})
    slides.sort(key=lambda slide: (slide['t'], slide['seq']))
    return slides


def _save(folder, slides):
    entries = [{'file': slide['file'], 't': round(slide['t'], 3), 'group': slide['group'], 'seq': slide['seq']}
               for slide in slides]
    temp = os.path.join(folder, 'index.json.new')
    with open(temp, 'w', encoding='utf-8') as file:
        json.dump(entries, file, indent=1)
    os.replace(temp, os.path.join(folder, 'index.json'))


def images_in(paths):
    """The images among dropped paths, folders walked (natural order: 2 before 10): [(path, group)], the group the
    dropped folder's name and its sub-folders (images dropped alone: their folder's name)."""
    found = []
    for path in paths:
        if os.path.isdir(path):
            top = os.path.dirname(os.path.normpath(path))
            for folder, folders, files in os.walk(path):
                folders.sort(key=_natural)
                group = os.path.relpath(folder, top).replace(os.sep, '/')
                found.extend((os.path.join(folder, name), group) for name in sorted(files, key=_natural)
                             if name.lower().endswith(IMAGE_EXTENSIONS) and not name.startswith('.'))
        elif path.lower().endswith(IMAGE_EXTENSIONS):     # (dropped alone: under its folder's name)
            found.append((path, os.path.basename(os.path.dirname(os.path.abspath(path)))))
    return found


def add(track, paths, seconds):
    """The images in paths (files or folders) copied in as the memo's slides at seconds (after the ones already
    there); how many were added."""
    folder = _folder(track)
    images = images_in(paths)
    if not folder or not images:
        return 0
    with _lock:
        os.makedirs(folder, exist_ok=True)
        slides = load(track)
        seq = max((slide['seq'] for slide in slides), default=0)
        number = max((int(slide['file'].split('_', 1)[0]) for slide in slides
                      if slide['file'].split('_', 1)[0].isdigit()), default=0)
        for path, group in images:
            seq += 1
            number += 1
            name = f'{number:05d}_' + re.sub(r'[^\w.\-]', '_', os.path.basename(path))
            try:
                shutil.copy2(path, os.path.join(folder, name))
            except OSError as error:
                log.warning('slides: %s not copied: %s', path, error)
                continue
            slides.append({'t': float(seconds), 'path': os.path.join(folder, name), 'group': group, 'seq': seq,
                           'file': name})
        _save(folder, slides)
    log.info('slides: %d image(s) added to %s at %.2f s', len(images), memo_key(track), seconds)
    return len(images)


def remove_group(track, group, seconds):
    """The slides of a folder (a set "A/B/C", or a whole dropped folder "A") dropped at seconds removed (their copies
    deleted); how many."""
    folder = _folder(track)
    if not folder:
        return 0
    with _lock:
        slides = load(track)
        gone = [slide for slide in slides if (slide['group'] == group or slide['group'].startswith(group + '/'))
                and abs(slide['t'] - seconds) < 0.001]
        for slide in gone:
            try:
                os.remove(slide['path'])
            except OSError:
                pass
        kept = [slide for slide in slides if slide not in gone]
        if kept:
            _save(folder, kept)
        else:
            shutil.rmtree(folder, ignore_errors=True)
    log.info('slides: %d image(s) of %r removed from %s', len(gone), group, memo_key(track))
    return len(gone)
