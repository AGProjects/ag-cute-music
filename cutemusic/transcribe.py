"""Speech in a recording (a memo) written down: Whisper run here, on this computer (no audio sent anywhere), its
timed segments saved as synced lyrics (<file>.lrc next to it: Lyrics, the strip under the VU meter follow them).

- mlx-whisper on a Mac with Apple Silicon (its GPU: a 50-minute memo in a few minutes), else faster-whisper (CPU).
  Found in the Python running AG CuteMusic or a python3 of the system's (tried in turn: python_for()); else
  installed on first use, as the negatives' separator is (negatives.py), into a venv of its own (ENV_DIR,
  ~/.ag-cute-music/whisper, made with the system's python3: install()), with an ffmpeg of its own (imageio-ffmpeg,
  linked into its bin: Whisper reads the audio with it), so an installed application (the DMG) needs nothing else.
- Run in a process of its own (Transcription): stopped at once (Stop), the window never waiting; its timed lines
  ([mm:ss.xxx --> mm:ss.xxx] text, as Whisper says them) read as they come: how far (progress) and the result.
- The model: MODEL (ui.conf transcribe/model), downloaded once by Whisper itself (Hugging Face, ~1.6 GB for the
  large turbo one); the language: LANGUAGE (en), else told by Whisper.
- Resumed after a quit (or Stop): the songs asked and each one's lines so far kept in PENDING (written as each line
  comes); the next time, offered again, each one going on from the end of its last line (Whisper's clip_timestamps),
  never from the start. A process still running when the application quits: ended with it (atexit).
"""

import atexit
import json
import os
import re
import shutil
import subprocess
import sys
import threading

from cutemusic import util
from cutemusic.util import log

__all__ = ['MLX_MODEL', 'FASTER_MODEL', 'LANGUAGE', 'PENDING', 'python_for', 'Transcription', 'segments_lrc',
           'pending', 'set_pending', 'key_of']

PENDING = os.path.join(util.CONFIG_DIR, 'transcribing.json')
ENV_DIR = os.path.join(util.CONFIG_DIR, 'whisper')
INSTALL = '1'           # what install() put there (.ready): another one, installed again
_running = set()        # the processes going: ended when the application quits
atexit.register(lambda: [process.kill() for process in list(_running) if process.poll() is None])


def key_of(track):
    """A song's key in PENDING: another computer's by its library and path there, this computer's by its file."""
    return f'{track.get("library") or track.get("remote")}:{track["rel"]}' if track.get('remote') else track.path


def pending():
    """[{key, track: the song (its dict), segments: [[start, end, text]] so far, until: s}] not done yet, in order."""
    try:
        with open(PENDING, encoding='utf-8') as f:
            entries = json.load(f)
        return [entry for entry in entries if isinstance(entry, dict) and entry.get('key') and entry.get('track')]
    except (OSError, ValueError):
        return []


def set_pending(entries):
    temporary = PENDING + '.tmp'
    try:
        os.makedirs(os.path.dirname(PENDING), exist_ok=True)
        if not entries:
            if os.path.exists(PENDING):
                os.remove(PENDING)
            return
        with open(temporary, 'w', encoding='utf-8') as f:
            json.dump(entries, f, ensure_ascii=False)
        os.replace(temporary, PENDING)
    except OSError as e:
        log.warning(f'[transcribe] cannot keep {PENDING}: {e}')

MLX_MODEL = 'mlx-community/whisper-large-v3-turbo'
FASTER_MODEL = 'small.en'
LANGUAGE = 'en'

# the script run by the other process: the engine given, its segments printed one a line (tab separated)
_SCRIPT = r'''
import sys
engine, path, model, language, start = sys.argv[1:6]
language = language or None
start = float(start or 0)
clip = [start] if start > 0 else '0'          # (resumed: from the end of the last line kept)
def say(start, end, text):
    print(f"SEG\t{start:.3f}\t{end:.3f}\t{' '.join(text.split())}", flush=True)
if engine == 'mlx':
    import mlx_whisper
    # verbose: each segment printed as it is done ([mm:ss.xxx --> mm:ss.xxx] text): how far, read by the window
    result = mlx_whisper.transcribe(path, path_or_hf_repo=model, language=language, verbose=True,
                                    condition_on_previous_text=False, clip_timestamps=clip)
    for segment in result.get('segments') or []:
        say(segment['start'], segment['end'], segment['text'])
else:
    import av
    av_open = av.open
    def open_audio(*args, **options):       # (faster-whisper 1.2.1 gives metadata_errors, which PyAV 19 no longer takes)
        try:
            return av_open(*args, **options)
        except TypeError:
            if options.pop('metadata_errors', None) is None:
                raise
            return av_open(*args, **options)
    av.open = open_audio
    from faster_whisper import WhisperModel
    segments, info = WhisperModel(model, device='auto', compute_type='int8').transcribe(
        path, language=language, vad_filter=start <= 0, clip_timestamps=clip)
    for segment in segments:
        say(segment.start, segment.end, segment.text)
print("DONE", flush=True)
'''


_VERBOSE = re.compile(r'^\[(?:(\d+):)?(\d+):(\d+\.\d+) --> (?:(\d+):)?(\d+):(\d+\.\d+)\]\s*(.*)$')


def _has(python, module):
    try:
        return subprocess.run([python, '-c', f'import {module}'], capture_output=True, timeout=60).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


_found = None


def _engine():
    """The one to install here: mlx-whisper on a Mac with Apple Silicon, else faster-whisper."""
    import platform
    return 'mlx' if sys.platform == 'darwin' and platform.machine() == 'arm64' else 'faster'


def env_python():
    return os.path.join(ENV_DIR, 'Scripts' if sys.platform == 'win32' else 'bin',
                        'python.exe' if sys.platform == 'win32' else 'python')


def env_ready():
    try:
        with open(os.path.join(ENV_DIR, '.ready')) as f:
            return f.read().split() == [INSTALL, _engine()]
    except OSError:
        return False


def install(say=None):
    """Whisper installed into ENV_DIR (a venv of the system's python3, as the negatives' separator: negatives.py):
    mlx-whisper or faster-whisper, and an ffmpeg (imageio-ffmpeg's, linked as bin/ffmpeg). say(line) as pip goes.
    None when done, else why not. Minutes, the first time (and the model, downloaded by Whisper at its first use)."""
    global _found
    from cutemusic.negatives import _python
    engine = _engine()
    package = 'mlx-whisper' if engine == 'mlx' else 'faster-whisper'
    log.info(f'[transcribe] installing {package} into {ENV_DIR} (with {_python()})')

    def run(arguments):
        process = subprocess.Popen(arguments, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
        _running.add(process)
        lines = []
        for line in process.stdout:
            lines.append(line.rstrip())
            if say is not None and line.strip():
                say(line.strip()[:200])
        process.wait()
        _running.discard(process)
        if process.returncode:
            log.warning('[transcribe] ' + ' '.join(arguments[:4]) + ':\n' + '\n'.join(lines[-30:]))
        return process.returncode == 0, (lines[-1] if lines else '')
    if not os.path.exists(env_python()):
        ok, last = run([_python(), '-m', 'venv', ENV_DIR])
        if not ok:
            return f'cannot make {ENV_DIR} (python3 -m venv): {last}'
    pip = [env_python(), '-m', 'pip', 'install', '--upgrade', '--progress-bar', 'off']
    ok, last = run(pip + ['pip'])
    ok, last = run(pip + [package, 'imageio-ffmpeg'])
    if not ok:
        return f'pip could not install {package}: {last}'
    ok, ffmpeg = run([env_python(), '-c', 'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())'])
    link = os.path.join(os.path.dirname(env_python()), 'ffmpeg')
    if ok and ffmpeg and not os.path.exists(link):
        try:
            os.symlink(ffmpeg, link)
        except OSError as e:
            log.warning(f'[transcribe] no ffmpeg in {link}: {e}')
    with open(os.path.join(ENV_DIR, '.ready'), 'w') as f:
        f.write(f'{INSTALL} {engine}\n')
    log.info(f'[transcribe] {package} installed into {ENV_DIR}')
    _found = None
    return None


def python_for():
    """(python, engine 'mlx' or 'faster') that can transcribe here, else (None, why not): 'install' when none is
    here yet (install() makes one)."""
    global _found
    if _found is not None and _found[0] is not None:
        return _found
    if env_ready() and os.path.exists(env_python()):        # (its own: installed on first use)
        _found = (env_python(), _engine())
        return _found
    candidates = []
    for python in (sys.executable, shutil.which('python3'), '/opt/homebrew/bin/python3', '/opt/local/bin/python3',
                   '/usr/local/bin/python3'):
        if python and os.path.exists(python) and python not in candidates:
            candidates.append(python)
    for python in candidates:
        if sys.platform == 'darwin' and _has(python, 'mlx_whisper'):
            _found = (python, 'mlx')
            return _found
        if _has(python, 'faster_whisper'):
            _found = (python, 'faster')
            return _found
    log.info(f'[transcribe] no Whisper in {", ".join(candidates)}: to be installed into {ENV_DIR}')
    return None, 'install'


def plausible(text, language):
    """Whether a line can be what was said: in a language written in Latin letters (en, es, nl...), not one mostly in
    other letters (Whisper hearing words in silence or noise: "StickIch初ман", "의견")."""
    letters = [character for character in text if character.isalpha()]
    if not letters or language not in ('en', 'es', 'nl', 'de', 'fr', 'it', 'pt', 'ro'):
        return bool(text.strip())
    latin = sum(1 for character in letters if ord(character) < 0x250)
    return latin / len(letters) >= 0.8


def sentence_case(text):
    """A line as written: its first letter, and the first after a sentence's end (. ! ?), in upper case; the rest as
    Whisper wrote it ("one first time was in Holland. was it?" -> "One first time was in Holland. Was it?")."""
    def upper(match):       # (a word written in mixed case kept as it is: iPhone, eBay)
        word = match.group(2)
        return match.group(1) + (word if any(c.isupper() for c in word[1:]) else word[:1].upper() + word[1:])
    text = re.sub(r'^([^\w]*)(\w+)', upper, text.strip(), count=1)
    return re.sub(r'([.!?]["\')\]]?\s+["\'(\[]?)(\w+)', upper, text)


def clean_lrc(text, language=LANGUAGE):
    """A transcript (.lrc) cleaned: each phrase begun with a capital (sentence_case), the lines Whisper heard in
    silence or noise left out (not plausible in its language), a line said again right after itself left out (Whisper
    going round on silence: "Thank you." "Thank you."). (text, [what was done, for the log and the dialog]); its
    other lines (no time: [ar:...]) as they were. More cleaning added here later."""
    stamp = re.compile(r'^((?:\[\d+:\d+(?:\.\d+)?\])+)(.*)$')
    kept, dropped, repeated, recased = [], [], 0, 0
    last = None
    for line in text.splitlines():
        match = stamp.match(line)
        if not match:
            kept.append(line)
            continue
        stamps, words = match.groups()
        if not plausible(words, language):
            dropped.append(words.strip())
            continue
        cased = sentence_case(words)
        if last is not None and cased.lower().strip(' .!?') == last.lower().strip(' .!?') and cased.strip():
            repeated += 1
            continue
        recased += cased != words.strip()
        kept.append(stamps + cased)
        last = cased
    done = ([f'{len(dropped)} line' + ('s' if len(dropped) != 1 else '') + ' heard in silence left out ('
             + ', '.join(repr(words) for words in dropped[:5]) + (', ...' if len(dropped) > 5 else '') + ')'] if dropped else []) + \
        ([f'{repeated} line' + ('s' if repeated != 1 else '') + ' said again right after itself left out'] if repeated else []) + \
        ([f'{recased} line' + ('s' if recased != 1 else '') + ' begun with a capital'] if recased else [])
    return '\n'.join(kept).rstrip('\n') + '\n', done


def _clock(seconds, millis=False):
    seconds = max(0.0, seconds)
    whole = int(seconds)
    text = f'{whole // 3600:02d}:{whole // 60 % 60:02d}:{whole % 60:02d}' if whole >= 3600 or millis else \
        f'{whole // 60:02d}:{whole % 60:02d}'
    return text + (f',{int(round((seconds - whole) * 1000)) % 1000:03d}' if millis else '')


EXPORTS = (('Text with times (*.txt)', 'timed'), ('Plain text (*.txt)', 'plain'), ('Subtitles, SubRip (*.srt)', 'srt'))


def export_transcript(text, kind, title='', markers=(), duration=0.0):
    """A transcript (.lrc text) for another application: 'timed' ([mm:ss] a line, the markers as headings with their
    notes), 'plain' (its phrases as paragraphs, a marker's title and note starting one), 'srt' (subtitles: each line
    until the next, the last for 4 s). Phrases begun with a capital (sentence_case)."""
    from cutemusic.library import parse_lrc
    lines = [(seconds, sentence_case(words)) for seconds, words in parse_lrc(text) or [] if words.strip()]
    markers = sorted(markers or [])
    if kind == 'srt':
        out = []
        for number, (seconds, words) in enumerate(lines, 1):
            end = lines[number][0] if number < len(lines) else (min(duration, seconds + 4.0) if duration else seconds + 4.0)
            out.append(f'{number}\n{_clock(seconds, True)} --> {_clock(max(end, seconds + 0.5), True)}\n{words}\n')
        return '\n'.join(out)
    # the lines and the markers in their order: a marker before the line said at its time
    items = [(seconds, 0, name, note) for seconds, name, note in markers] + [(seconds, 1, words, '') for seconds, words in lines]
    items.sort(key=lambda item: (item[0], item[1]))
    out = [title, '=' * len(title), ''] if title else []
    if kind == 'timed':
        for seconds, is_line, words, note in items:
            if is_line:
                out.append(f'[{_clock(seconds)}] {words}')
            else:
                out += ['', f'## {words} [{_clock(seconds)}]'] + ([note, ''] if note else [''])
        return '\n'.join(out).strip() + '\n'
    paragraph = []
    for seconds, is_line, words, note in items:     # plain: the phrases run on, a paragraph a marker
        if is_line:
            paragraph.append(words)
            continue
        if paragraph:
            out += [' '.join(paragraph), '']
            paragraph = []
        out += [f'{words}:'] + ([note] if note else []) + ['']
    if paragraph:
        out.append(' '.join(paragraph))
    return '\n'.join(out).strip() + '\n'


def segments_lrc(segments):
    """[(start, end, text)] as a synced .lrc text (a line a segment, at its start, sentence_case)."""
    lines = []
    for start, end, text in segments:
        if text.strip():
            lines.append(f'[{int(start // 60):02d}:{start % 60:05.2f}]{sentence_case(text)}')
    return '\n'.join(lines) + '\n'


class Transcription:
    """The speech of the recording at path, written down by Whisper in a process of its own. progress(seconds done)
    as its segments come (a thread's: not the GUI's); run() -> ([(start, end, text)], None) or (None, why not);
    stop() from any thread."""

    def __init__(self, path, progress=None, language=LANGUAGE, model=None, start=0.0, segment=None, status=None):
        """start: from there (resumed); segment(start, end, text): each line as it comes (kept: PENDING); status(text):
        what Whisper says meanwhile (its model downloaded, loading: its error stream's lines, progress bars too)."""
        self.path, self.progress, self.language, self.model = path, progress, language, model
        self.start, self.segment, self.status = start, segment, status
        self.process = None
        self.stopped = False
        self._lock = threading.Lock()

    def stop(self):
        with self._lock:
            self.stopped = True
            if self.process is not None and self.process.poll() is None:
                self.process.kill()

    def run(self):
        python, engine = python_for()
        if python is None:
            return None, engine
        model = self.model or (MLX_MODEL if engine == 'mlx' else FASTER_MODEL)
        environment = dict(os.environ)
        environment['PYTHONUNBUFFERED'] = '1'       # (its lines as they are printed: else in blocks, at the end)
        environment['PATH'] = os.pathsep.join([os.path.dirname(env_python()), environment.get('PATH', '')])  # its ffmpeg
        for folder in ('/opt/homebrew/bin', '/opt/local/bin', '/usr/local/bin'):     # (ffmpeg, which Whisper reads with)
            if folder not in environment.get('PATH', '').split(os.pathsep):
                environment['PATH'] = environment.get('PATH', '') + os.pathsep + folder
        log.info(f'[transcribe] {self.path}: {engine} ({model}, {self.language or "any language"}) with {python}')
        with self._lock:
            if self.stopped:
                return None, 'stopped'
            self.process = subprocess.Popen([python, '-u', '-c', _SCRIPT, engine, self.path, model, self.language or '',
                                             f'{self.start:.3f}'], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                            text=True, env=environment, bufsize=1)
            _running.add(self.process)
        errors = []

        def read_errors():      # (text mode: a progress bar's \r ends a line too, each step read)
            for line in self.process.stderr:
                errors.append(line)
                del errors[:-200]
                if self.status is not None and line.strip():
                    self.status(' '.join(line.split())[:160])
        threading.Thread(target=read_errors, daemon=True).start()
        if self.status is not None:
            self.status('starting Whisper (its model downloaded the first time: about 1.6 GB)')
        segments, done = [], False

        def found(start, end, text):
            if end <= max(self.start, segments[-1][1] if segments else 0.0) + 0.01:
                return      # (kept already: resumed, or said again in the end)
            if not plausible(text, self.language):
                log.info(f'[transcribe] {start:.1f} s: left out, not {self.language}: {text!r}')
                return
            segments.append((start, end, text))
            if self.segment is not None:
                self.segment(start, end, text)
            if self.status is not None:
                self.status('')
            if self.progress is not None:
                self.progress(end)
        for line in self.process.stdout:
            if line.startswith('SEG\t'):
                _, start, end, text = line.rstrip('\n').split('\t', 3)
                found(float(start), float(end), text)
            elif line.strip() == 'DONE':
                done = True
            else:       # mlx's verbose lines, each one as it is done: kept at once (resumed from there)
                match = _VERBOSE.match(line)
                if match:
                    h0, m0, s0, h1, m1, s1, text = match.groups()
                    found(int(h0 or 0) * 3600 + int(m0) * 60 + float(s0), int(h1 or 0) * 3600 + int(m1) * 60 + float(s1),
                          ' '.join(text.split()))
        self.process.wait()
        _running.discard(self.process)
        if self.stopped:
            return None, 'stopped'
        if not done:
            why = next((line.strip() for line in reversed(errors) if line.strip() and not line.startswith(' ')),
                       f'Whisper ended ({self.process.returncode})')
            log.warning(f'[transcribe] {self.path}: {why}\n' + ''.join(errors[-30:]))
            return None, re.sub(r'\s+', ' ', why)[:300]
        log.info(f'[transcribe] {self.path}: {len(segments)} segments')
        return segments, None
