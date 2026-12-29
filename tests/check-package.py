"""Audit the relocatable local release. Does not require a web server."""
from pathlib import Path, PurePosixPath
from zipfile import ZipFile, ZIP_STORED
from hashlib import sha256
from posixpath import normpath
from urllib.parse import unquote, urlsplit
import re, stat
archive=Path('release/ANY-MIXING.zip')
downloader='any@mixing/yt-dlp/yt-dlp_macos'
downloader_hash='1f5896e8d8f6a29c97ce1b9831923284cbe852d086a52b9d7286065e5bbed619'
downloader_files={downloader,'any@mixing/yt-dlp/COPYING','any@mixing/yt-dlp/LICENSE',
                  'any@mixing/yt-dlp/THIRD_PARTY_LICENSES.txt','any@mixing/yt-dlp/README.md'}
with ZipFile(archive) as z:
    names=z.namelist()
    assert len(set(n.casefold() for n in names))==len(names)
    assert {n for n in names if normpath(n).casefold().startswith('any@mixing/yt-dlp/')}==downloader_files
    assert z.testzip() is None
    private={'qa','.original','.work','.git','test-output','node_modules','samples','release','.vite','__pycache__'}
    for info in z.infolist():
        n=info.filename
        path=PurePosixPath(n)
        assert not path.is_absolute() and path.parts[0]=='any@mixing' and '..' not in path.parts
        assert private.isdisjoint(path.parts),n
        assert path.suffix.casefold() not in {'.zip','.aiff','.flac','.m4a','.mp3','.raw','.log','.wav','.map','.pyc'},n
        mode=info.external_attr>>16
        assert not stat.S_ISLNK(mode),n
        assert stat.S_IMODE(mode)==(0o755 if n==downloader or n.endswith('.command') else 0o644),n
        assert info.file_size <= (40_000_000 if n==downloader else 16_000_000),n
        source=Path(*path.parts[1:])
        if source.as_posix()=='scripts/yandex-client.mjs':
            source=Path('node_modules/@dvxch/yandex-music/dist/index.mjs')
        if source.as_posix()=='scripts/browser-id3-writer.mjs':
            source=Path('node_modules/browser-id3-writer/dist/browser-id3-writer.mjs')
        data=z.read(n)
        assert source.is_file() and data==source.read_bytes(),n
        if n==downloader:
            assert info.compress_type==ZIP_STORED,n
            assert sha256(data).hexdigest()==downloader_hash,n
    for required in ['package.json','package-lock.json','dist/sw.js','dist/index.html','dist/bpm-worker.js',
                     'dist/stretch-worklet.js','dist/licenses/LAME-COPYING.txt','ANY@MIXING.command',
                     'scripts/serve.mjs','scripts/local-files.mjs','scripts/download.mjs','scripts/public-tunnel.mjs',
                     'scripts/yandex.mjs','scripts/yandex-client.mjs','scripts/browser-id3-writer.mjs','README.md','QA.md']:
        assert 'any@mixing/'+required in names,required
    assert [n for n in names if n.endswith('.command')]==['any@mixing/ANY@MIXING.command']
    for folder in ('src','dist','scripts','public','licenses','tests'):
        for f in Path(folder).rglob('*'):
            if not f.is_file() or f.name.startswith('.') or '__pycache__' in f.parts:continue
            assert 'any@mixing/'+f.as_posix() in names,f
    links=0
    for name in ('README.md','QA.md','yt-dlp/README.md','tests/README.md'):
        doc=PurePosixPath('any@mixing',name)
        if str(doc) not in names:continue
        source=z.read(str(doc)).decode()
        for link in re.findall(r'\]\(([^)]+)\)',source):
            dest=urlsplit(link)
            if dest.scheme in ('http','https') or not dest.path:continue
            assert not dest.scheme and not dest.netloc and not dest.path.startswith('/'),(name,link)
            target=normpath(str(doc.parent/unquote(dest.path)))
            assert target in names,(name,link,target)
            links+=1
    print('Local documentation links',links)
    data=z.read('any@mixing/dist/sw.js').decode()
    print('Cache version',re.search(r"PREFIX \+ '([0-9a-f]{20})'",data)[1])
    print('PASS package',len(names),'files',archive.stat().st_size,'bytes',sha256(archive.read_bytes()).hexdigest())
