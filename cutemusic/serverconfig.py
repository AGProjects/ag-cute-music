"""The headless service's settings: /etc/ag-cute-music/server.ini (another: --config FILE), for a NAS or a server.

    [server]
    listen = 0.0.0.0        ; the address listened on (empty or 0.0.0.0: all)
    port = 47100            ; taken: another free one (announced)
    name =                  ; what the clients list it by (empty: the host's name)
    rescan = 60             ; minutes between two reads of the folders (0: only at start)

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
    except ValueError:
        raise ConfigError(f'{path}: port and rescan are numbers')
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
                name=(server.get('name') or '').strip(), rescan=rescan, libraries=libraries)
