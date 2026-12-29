"""Audit both ready-to-run Windows archives without executing their binaries."""
import json
import re
import stat
from hashlib import sha256
from pathlib import Path, PurePosixPath
from struct import unpack_from
from zipfile import ZipFile

pins = json.loads(Path('scripts/windows.json').read_text('utf-8'))
modules = {
    'scripts/yandex-client.mjs': 'node_modules/@dvxch/yandex-music/dist/index.mjs',
    'scripts/browser-id3-writer.mjs': 'node_modules/browser-id3-writer/dist/browser-id3-writer.mjs',
}
files = {'ANY@MIXING.cmd', 'README.txt', 'runtime/node.exe', 'runtime/LICENSE',
         'scripts/yandex.mjs', *modules,
         'scripts/serve.mjs', 'scripts/download.mjs', 'scripts/public-tunnel.mjs', 'scripts/local-files.mjs',
         'yt-dlp/yt-dlp.exe', 'yt-dlp/COPYING', 'yt-dlp/LICENSE', 'yt-dlp/README.md', 'yt-dlp/THIRD_PARTY_LICENSES.txt'}
sw = Path('dist/sw.js').read_text('utf-8')
cache = json.loads(re.search(r'new Set\((\[.*?\])\.map', sw)[1])
files.update(('dist'+item) for item in cache)
files.add('dist/sw.js')
assert {'dist/index.html', 'dist/stretch-worklet.js', 'dist/bpm-worker.js', 'dist/licenses/LAME-COPYING.txt'} <= files
for arch, machine in [('x64', 0x8664), ('arm64', 0xaa64)]:
    path = Path('release', f'ANY-MIXING-Windows-{arch}.zip')
    expected = {'runtime/node.exe': pins[arch]['nodeHash'], 'runtime/LICENSE': pins['licenseHash'],
                'yt-dlp/yt-dlp.exe': pins[arch]['ytHash']}
    with ZipFile(path) as archive:
        assert archive.testzip() is None
        names = archive.namelist()
        assert len(names) == len(set(n.casefold() for n in names))
        assert set(names) == {'any@mixing/' + f for f in files}
        for entry in archive.infolist():
            file = PurePosixPath(entry.filename).relative_to('any@mixing').as_posix()
            assert not stat.S_ISLNK(entry.external_attr >> 16)
            assert not re.search(r'[:\\]|(^|/)\.', file)
            assert len(file) < 100 and not file.endswith(('.map', '.mp3', '.wav', '.ogg', '.flac', '.m4a'))
            data = archive.read(entry)
            if file in expected:
                assert sha256(data).hexdigest() == expected[file]
                if file.endswith('.exe'):
                    assert data[:2] == b'MZ'
                    pe = unpack_from('<I', data, 60)[0]
                    assert data[pe:pe+4] == b'PE\0\0'
                    assert unpack_from('<H', data, pe+4)[0] == machine
            elif file.endswith('.cmd'):
                assert b'\n' not in data.replace(b'\r\n', b'')
                assert data.decode('ascii').replace('\r\n', '\n') == Path(file).read_text('ascii')
            elif file == 'README.txt':
                assert data.decode('utf-8-sig').replace('\r\n', '\n') == Path('scripts/windows.txt').read_text('utf-8')
            else:
                assert data == Path(modules.get(file, file)).read_bytes(), file
    print('PASS Windows ZIP', arch, len(files), 'files', path.stat().st_size, sha256(path.read_bytes()).hexdigest())
