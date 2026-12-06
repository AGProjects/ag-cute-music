"""The headless service's settings: /etc/ag-cute-music/server.ini (another: --config FILE), for a NAS or a server.

    [server]
    listen = 0.0.0.0        ; the address listened on (empty or 0.0.0.0: all)
    port = 47100            ; taken: another free one (announced)
    name =                  ; what the clients list it by (empty: the host's name)
    rescan = 60             ; minutes between two reads of the folders (0: only at start)
    levels_workers = 1      ; processes working out the VU levels ahead (1: one song at a time; 0: one a core)
    levels_nice = 0         ; their niceness (0: as the service; 19: only what is left)

    [libraries]             ; name = folder, one a line: each shared, the clients choosing all or some
    Music = /srv/media/Music
    Kids = /srv/media/Kids

The command line wins over it (--listen, --port, --name, --rescan; --music FOLDER: that one folder alone); without
libraries here or there, the application's own music folder. Read at start (restart the service to apply).
"""

import configparser
import os


__all__ = ['PATH', 'load', 'ConfigError']


PATH = '/etc/ag-cute-music/server.ini'


class ConfigError(Exception):
    pass


def load(path=None):
    """The settings: {file (read, or None), listen, port, name, rescan, libraries: [(name, folder)]}; ConfigError."""
    path = path or PATH
    parser = configparser.ConfigParser(inline_comment_prefixes=(';', '#'), interpolation=None)
    parser.optionxform = str        # the libraries' names as written
    found = None
    if os.path.exists(path):
        try:
            with open(path, encoding='utf-8') as f:
                parser.read_file(f)
        except (OSError, configparser.Error) as e:
            raise ConfigError(f'{path}: {e}')
        found = path
    server = parser['server'] if parser.has_section('server') else {}
    try:
        port = int(server.get('port') or 0) or None
        rescan = float(server['rescan']) if (server.get('rescan') or '').strip() else None
        workers = int(server['levels_workers']) if (server.get('levels_workers') or '').strip() else 1
        nice = int(server['levels_nice']) if (server.get('levels_nice') or '').strip() else 0
    except ValueError:
        raise ConfigError(f'{path}: port, rescan, levels_workers and levels_nice are numbers')
    libraries = []
    if parser.has_section('libraries'):
        for name, folder in parser.items('libraries'):
            name, folder = name.strip(), (folder or '').strip()
            if not folder:
                continue
            if '/' in name or not name:
                raise ConfigError(f'{path}: library "{name}": a name without "/"')
            libraries.append((name, os.path.abspath(os.path.expanduser(folder))))
    listen = (server.get('listen') or '').strip()
    return dict(file=found, listen='' if listen in ('', '0.0.0.0', '*') else listen, port=port,
                name=(server.get('name') or '').strip(), rescan=rescan, libraries=libraries,
                levels_workers=max(0, workers), levels_nice=min(19, max(0, nice)))
