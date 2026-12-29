"""Build the portable Windows ZIPs from dist, with no global installation."""
import argparse
import hashlib
import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.request import Request, urlopen
from zipfile import ZipFile, ZIP_DEFLATED, ZIP_STORED

root = Path(__file__).resolve().parents[1]
pins = json.loads((root / 'scripts/windows.json').read_text('utf-8'))
cache = root / '.work/windows'
out = root / 'release'
prefix = 'any@mixing/'


def verify(data, expected, filename):
    if hashlib.sha256(data).hexdigest() != expected:
        raise ValueError(f'Unexpected SHA-256 for {filename}')
    return data


def fetch(url, expected):
    target = cache / url.rsplit('/', 1)[1]
    if not target.exists():
        print('Downloading', target.name, flush=True)
        request = Request(url, headers={'User-Agent': 'ANY-MIXING-release'})
        with urlopen(request, timeout=90) as response:
            if not response.url.startswith('https://'):
                raise ValueError('Only HTTPS downloads are allowed')
            data = verify(response.read(64 * 1024**2), expected, target.name)
        target.write_bytes(data)
    else:
        verify(target.read_bytes(), expected, target.name)
    return target


def resources():
    # Keep profiles, tests, recordings and the Mac executable out of the Windows archive.
    names = ['ANY@MIXING.cmd', 'scripts/serve.mjs', 'scripts/local-files.mjs',
             'scripts/download.mjs', 'scripts/public-tunnel.mjs', 'scripts/yandex.mjs', 'yt-dlp/COPYING',
             'yt-dlp/LICENSE', 'yt-dlp/THIRD_PARTY_LICENSES.txt', 'yt-dlp/README.md']
    yield 'scripts/yandex-client.mjs', (root / 'node_modules/@dvxch/yandex-music/dist/index.mjs').read_bytes()
    yield 'scripts/browser-id3-writer.mjs', (root / 'node_modules/browser-id3-writer/dist/browser-id3-writer.mjs').read_bytes()
    dist = root / 'dist'
    for f in sorted(dist.rglob('*')):
        if f.is_symlink():
            raise ValueError(f'Unexpected link {f}')
        if f.is_dir() or f.name.startswith('.'):
            continue
        if f.suffix not in {'.html', '.css', '.js', '.wasm', '.woff2', '.txt', '.svg'}:
            raise ValueError(f'Unexpected dist file {f}')
        names.append(f.relative_to(root).as_posix())
    if not {'dist/index.html', 'dist/sw.js', 'dist/bpm-worker.js', 'dist/stretch-worklet.js'}.issubset(names):
        raise ValueError('Run npm run build first')
    for name in names:
        source = root / name
        if source.is_symlink() or source.stat().st_size > 16_000_000:
            raise ValueError(f'Unexpected file {source}')
        data = source.read_bytes()
        if name.endswith('.cmd'):
            data = data.replace(b'\r\n', b'\n').replace(b'\n', b'\r\n')
        yield name, data
    guide = (root / 'scripts/windows.txt').read_text('utf-8').replace('\n', '\r\n')
    yield 'README.txt', guide.encode('utf-8-sig')


def bundle(arch):
    pin = pins[arch]
    node = 'node-v' + pins['node'] + '-win-' + arch
    runtime = fetch(f"https://nodejs.org/dist/v{pins['node']}/{node}.zip", pin['nodeZipHash'])
    tool = fetch(f"https://github.com/yt-dlp/yt-dlp/releases/download/{pins['ytDlp']}/{pin['ytFile']}", pin['ytHash'])
    destination = out / f'ANY-MIXING-Windows-{arch}.zip'
    with NamedTemporaryFile(dir=out, delete=False) as tmp:
        temp = Path(tmp.name)
    try:
        with ZipFile(temp, 'w', compression=ZIP_DEFLATED, compresslevel=6) as result:
            for name, data in resources():
                result.writestr(prefix + name, data)
            with ZipFile(runtime) as z:
                for name, digest in [('node.exe', pin['nodeHash']), ('LICENSE', pins['licenseHash'])]:
                    data = verify(z.read(node + '/' + name), digest, name)
                    result.writestr(prefix + 'runtime/' + name, data)
            result.write(tool, prefix + 'yt-dlp/yt-dlp.exe', compress_type=ZIP_STORED)
        with ZipFile(temp) as z:
            if z.testzip() is not None:
                raise ValueError('Archive CRC failure')
        os.replace(temp, destination)
        print(destination.name, destination.stat().st_size, hashlib.sha256(destination.read_bytes()).hexdigest())
    finally:
        temp.unlink(missing_ok=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--arch', choices=('x64', 'arm64'))
    args = parser.parse_args()
    cache.mkdir(parents=True, exist_ok=True)
    out.mkdir(exist_ok=True)
    for target in ([args.arch] if args.arch else ['x64', 'arm64']):
        bundle(target)
