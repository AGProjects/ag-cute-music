"""Markers in a file's tags, as chapters ([(seconds, name, note)]: a note, longer text kept at that time, '' none):
read and written with mutagen alone (no GStreamer: the headless server writes them too, sharing.py POST /markers).

- FLAC, Ogg Vorbis, Opus: CHAPTER001=hh:mm:ss.mmm, CHAPTER001NAME Vorbis comments (CHAPTER001NOTE: its note).
- MP3: ID3 CHAP frames under a CTOC (each to the next marker, the last to the file's end): its name a TIT2, its
  note a TIT3 (the chapter's description) in it.
- M4A (iPhone voice memos): read, its Nero chapters (audiobooks, podcasts); written (mutagen does not write
  chapters there), a tag of AG CuteMusic's own, ----:com.apple.iTunes:AG MARKERS (JSON), read back first.
- Others (WAV...): none.
"""

import json

from cutemusic.util import log

__all__ = ['VORBIS_COMMENTS', 'MP4', 'writable', 'read_tag_markers', 'write_markers', 'normalized']

VORBIS_COMMENTS = ('.flac', '.ogg', '.oga', '.opus')
MP4 = ('.m4a', '.m4b', '.mp4', '.aac', '.m4p')
MP4_KEY = '----:com.apple.iTunes:AG MARKERS'


def writable(path):
    """Whether markers can be written into the file at path (its format)."""
    return (path or '').lower().endswith(VORBIS_COMMENTS + ('.mp3',) + MP4) and not path.lower().endswith('.aac')


def normalized(markers):
    """[(seconds, name, note)] in order, from [(seconds, name)] or [(seconds, name, note)] ([seconds, name, note] lists
    too: JSON's)."""
    return sorted((float(marker[0]), str(marker[1]), str(marker[2]) if len(marker) > 2 and marker[2] else '')
                  for marker in markers or [])


def _stamp(seconds):
    milliseconds = int(round(seconds * 1000))
    return (f'{milliseconds // 3600000:02d}:{milliseconds // 60000 % 60:02d}:{milliseconds // 1000 % 60:02d}'
            f'.{milliseconds % 1000:03d}')


def read_tag_markers(path):
    """The markers its tags hold, [(seconds, name, note)] in order; [] for none (or no mutagen)."""
    try:
        import mutagen
    except ImportError:
        return []
    lowered = path.lower()
    markers = []
    try:
        if lowered.endswith(VORBIS_COMMENTS):
            tags = mutagen.File(path).tags or {}
            keys = {key.upper(): key for key in tags.keys()}
            numbers = sorted({key[7:10] for key in keys if key.startswith('CHAPTER') and key[7:10].isdigit() and len(key) == 10})
            for number in numbers:
                value = (tags.get(keys[f'CHAPTER{number}']) or [''])[0]
                name_key = keys.get(f'CHAPTER{number}NAME')
                name = ((tags.get(name_key) if name_key else None) or [f'Chapter {int(number)}'])[0]
                note_key = keys.get(f'CHAPTER{number}NOTE')
                note = ((tags.get(note_key) if note_key else None) or [''])[0]
                try:
                    hours, minutes, seconds = value.split(':')
                    markers.append((int(hours) * 3600 + int(minutes) * 60 + float(seconds), name, note))
                except ValueError:
                    continue
        elif lowered.endswith('.mp3'):
            from mutagen.id3 import ID3
            for frame in ID3(path).getall('CHAP'):
                texts = {getattr(sub, 'FrameID', ''): sub.text[0] for sub in frame.sub_frames.values()
                         if getattr(sub, 'FrameID', '') in ('TIT2', 'TIT3') and sub.text}
                markers.append((frame.start_time / 1000.0, texts.get('TIT2') or frame.element_id, texts.get('TIT3') or ''))
        elif lowered.endswith(MP4):
            from mutagen.mp4 import MP4 as _MP4
            audio = _MP4(path)
            own = (audio.tags or {}).get(MP4_KEY)
            if own:
                markers = normalized(json.loads(bytes(own[0]).decode('utf-8')))
            else:
                for index, chapter in enumerate(getattr(audio, 'chapters', None) or []):       # (mutagen 1.45+)
                    markers.append((float(chapter.start), chapter.title or f'Chapter {index + 1}', ''))
    except Exception as e:
        log.warning(f'[markers] cannot read the chapters of {path}: {e}')
        return []
    return sorted(markers)


def write_markers(path, markers, length=None):
    """The markers ([(seconds, name[, note])]) as the file's chapters, in place of any it had ([]: none left);
    length: the file's (None: read). False when they could not be written (its format, an error)."""
    try:
        import mutagen
    except ImportError:
        return False
    markers = normalized(markers)
    lowered = path.lower()
    try:
        if lowered.endswith(VORBIS_COMMENTS):
            audio = mutagen.File(path)
            if audio.tags is None:
                audio.add_tags()
            for key in [key for key in audio.tags.keys() if key.upper().startswith('CHAPTER')]:
                del audio.tags[key]
            for number, (seconds, name, note) in enumerate(markers, 1):
                audio[f'CHAPTER{number:03d}'] = _stamp(seconds)
                audio[f'CHAPTER{number:03d}NAME'] = name
                if note:
                    audio[f'CHAPTER{number:03d}NOTE'] = note
            audio.save()
        elif lowered.endswith('.mp3'):
            from mutagen.id3 import CHAP, CTOC, CTOCFlags, ID3, ID3NoHeaderError, TIT2, TIT3
            from mutagen.mp3 import MP3
            if length is None:
                length = MP3(path).info.length
            try:
                tags = ID3(path)
            except ID3NoHeaderError:
                tags = ID3()
            tags.delall('CHAP')
            tags.delall('CTOC')
            if markers:
                ids = []
                ends = [marker[0] for marker in markers[1:]] + [max(length, markers[-1][0])]
                for number, ((seconds, name, note), end) in enumerate(zip(markers, ends), 1):
                    element = f'chp{number}'
                    ids.append(element)
                    tags.add(CHAP(element_id=element, start_time=int(seconds * 1000), end_time=int(end * 1000),
                                  sub_frames=[TIT2(encoding=3, text=[name])] + ([TIT3(encoding=3, text=[note])] if note else [])))
                tags.add(CTOC(element_id='toc', flags=CTOCFlags.TOP_LEVEL | CTOCFlags.ORDERED, child_element_ids=ids,
                              sub_frames=[TIT2(encoding=3, text=['Markers'])]))
            tags.save(path)
        elif lowered.endswith(MP4) and writable(path):
            from mutagen.mp4 import MP4 as _MP4, MP4FreeForm
            audio = _MP4(path)
            if audio.tags is None:
                audio.add_tags()
            if markers:
                audio.tags[MP4_KEY] = [MP4FreeForm(json.dumps([[round(seconds, 3), name] + ([note] if note else [])
                                                               for seconds, name, note in markers],
                                                              ensure_ascii=False).encode('utf-8'))]
            else:
                audio.tags.pop(MP4_KEY, None)
            audio.save()
        else:
            if markers:
                log.info(f'[markers] {path}: no chapters in this format, {len(markers)} markers not kept')
            return False
        log.info(f'[markers] {path}: {len(markers)} markers ({", ".join(_stamp(marker[0]) for marker in markers)})')
        return True
    except Exception as e:
        log.warning(f'[markers] cannot write the markers into {path}: {e}')
        return False
