/** Scripts run by the bundled Python with an isolated import path and explicit subprocess inputs. */

const offline = String.raw`
import os, sys

def offline(event, _args):
    if event.startswith('socket.') or event in ('subprocess.Popen', 'os.system', 'os.exec', 'os.posix_spawn'):
        raise PermissionError('Network and child processes are disabled during wheel preparation')
sys.addaudithook(offline)
`

const packaging = String.raw`
import json
sys.path.append(sys.argv[1])
from pip._vendor.packaging.requirements import Requirement
from pip._vendor.packaging.tags import sys_tags
from pip._vendor.packaging.utils import canonicalize_name, parse_wheel_filename
from pip._vendor.packaging.version import Version
`

/** Select active wheel records using bundled Python's interpreter tags and PEP 508 marker environment. */
export const selectWheels = offline + packaging + String.raw`
tags = {tag: rank for rank, tag in enumerate(sys_tags())}
selected = []
for line, files in json.loads(sys.argv[2]):
    requirement = Requirement(line)
    if requirement.marker and not requirement.marker.evaluate({'extra': ''}):
        selected.append(None)
        continue
    candidates = []
    for name in files:
        project, version, _build, wheel_tags = parse_wheel_filename(name)
        if project != canonicalize_name(requirement.name) or version not in requirement.specifier:
            continue
        ranks = [tags[tag] for tag in wheel_tags if tag in tags]
        if ranks:
            candidates.append((min(ranks), name))
    if not candidates:
        sys.exit(2)
    selected.append(min(candidates)[1])
print(json.dumps(selected))
`

const wheelArchive = String.raw`
import hashlib, os, stat
from contextlib import contextmanager
from pathlib import Path
import re
from zipfile import ZipFile


def read_hash(file, size, prefix=b''):
    result = hashlib.sha256(prefix)
    remaining = size
    while remaining:
        chunk = file.read(min(remaining, 1048576))
        if not chunk:
            raise ValueError('Incomplete file')
        result.update(chunk)
        remaining -= len(chunk)
    if file.read(1):
        raise ValueError('File grew during verification')
    return result.hexdigest()


def re_invalid(part):
    return re.search(r'[\x00-\x1f\x7f:\\<>"|?*]|[. ]$', part) or re.match(
        r'^(?:con|conin\$|conout\$|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:[. ]|$)', part, re.I
    )


def is_reparse(info):
    return bool(getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def regular(info):
    return stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and not is_reparse(info)


def stamp(info):
    return info.st_dev, info.st_ino, info.st_mode, info.st_size, info.st_mtime_ns, info.st_ctime_ns


@contextmanager
def verified_file(path, original):
    if not regular(original):
        raise ValueError('Unexpected file type')
    flags = os.O_RDONLY | getattr(os, 'O_BINARY', 0) | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
    with os.fdopen(os.open(path, flags), 'rb') as file:
        expected = stamp(original)
        if stamp(os.fstat(file.fileno())) != expected:
            raise ValueError('File identity changed')
        yield file
        if stamp(os.fstat(file.fileno())) != expected or stamp(path.lstat()) != expected:
            raise ValueError('File identity changed')


@contextmanager
def pinned_archive(path, size, digest):
    before = path.lstat()
    with verified_file(path, before) as file:
        if before.st_size != size or read_hash(file, size) != digest:
            raise ValueError('Invalid cached wheel')
        file.seek(0)
        with ZipFile(file) as archive:
            yield archive
`

/** Check the complete local wheel dependency graph, then install with pip's offline, hashed target mode. */
export const installWheels = offline + packaging + wheelArchive + String.raw`
from configparser import ConfigParser
from email.parser import BytesParser
from itertools import chain
from pip._internal.cli.main import main as pip_main

target = Path(sys.argv[2])
expected, limits = json.loads(sys.argv[3])
root_extras, metadata, versions, locations = {}, {}, {}, []
entries = expanded = 0
for line, file, size, digest, _version in expected:
    path = Path(file)
    requirement = Requirement(line)
    name, version, _build, _tags = parse_wheel_filename(path.name)
    if name in metadata or name != canonicalize_name(requirement.name) or version not in requirement.specifier:
        sys.exit(3)
    with pinned_archive(path, size, digest) as archive:
        items = archive.infolist()
        entries += len(items)
        expanded += sum(item.file_size for item in items)
        if entries > limits['maxEntries'] or expanded > limits['maxExpandedBytes']:
            sys.exit(3)
        matches = [item for item in items if item.filename.endswith('.dist-info/METADATA')]
        if len(matches) != 1 or matches[0].file_size > 1048576:
            sys.exit(3)
        record = BytesParser().parsebytes(archive.read(matches[0]))
        for item in items:
            parts = item.filename.rstrip('/').split('/')
            if not all(part and part not in ('.', '..') and not re_invalid(part) for part in parts):
                sys.exit(3)
            if not item.is_dir() and parts[0].endswith('.data') and (len(parts) < 3 or parts[1] not in ('purelib', 'platlib', 'data', 'scripts')):
                sys.exit(3)
            if item.filename == matches[0].filename.removesuffix('METADATA') + 'entry_points.txt':
                config = ConfigParser(interpolation=None)
                config.read_string(archive.read(item).decode('utf-8'))
                if any(config.has_section(section) and config.items(section) for section in ('console_scripts', 'gui_scripts')):
                    sys.exit(3)
    if canonicalize_name(record['Name']) != name or Version(record['Version']) != version:
        sys.exit(3)
    metadata[name] = record
    versions[name] = version
    root_extras[name] = set(map(canonicalize_name, requirement.extras))
    locations.append(path.as_uri() + '#sha256=' + digest)

# Edges may request extras of another wheel. Revisit that wheel when its active extras expand.
queue = list(root_extras)
while queue:
    name = queue.pop()
    record = metadata[name]
    extras = root_extras[name].copy()
    if not extras <= set(map(canonicalize_name, record.get_all('Provides-Extra', []))):
        sys.exit(3)
    for spec in record.get_all('Requires-Dist', []):
        dependency = Requirement(spec)
        if dependency.url is not None:
            sys.exit(3)
        if dependency.marker and not any(dependency.marker.evaluate({'extra': extra}) for extra in chain([''], extras)):
            continue
        child = canonicalize_name(dependency.name)
        if child not in versions or not dependency.specifier.contains(versions[child], prereleases=True):
            sys.exit(3)
        before = len(root_extras[child])
        root_extras[child].update(map(canonicalize_name, dependency.extras))
        if len(root_extras[child]) != before:
            queue.append(child)

if any(target.iterdir()):
    sys.exit(3)
os.environ['PIP_CONFIG_FILE'] = os.devnull
sys.exit(pip_main([
    '--isolated', 'install', '--disable-pip-version-check', '--no-cache-dir', '--no-index', '--no-deps',
    '--only-binary=:all:', '--require-hashes', '--no-compile', '--no-warn-script-location',
    '--target', str(target), *locations,
]))
`

/** Verify the full installed tree, import from it, and return its exact digest for publication. */
export const verifyImports = offline + wheelArchive + String.raw`
import base64, csv, importlib, importlib.machinery, importlib.metadata, importlib.util, io, json
from email.parser import BytesParser

sys.path.append(sys.argv[3])
from pip._internal.locations import get_scheme
sys.path.pop()

root = Path(sys.argv[1])
scheme = get_scheme('', home=str(root))
expected, limits = json.loads(sys.argv[2])
files, versions, folders = {}, {}, set()


def hash_bytes(data):
    return len(data), hashlib.sha256(data).hexdigest()


def hash_row(pin):
    size, sha256 = pin
    encoded = base64.urlsafe_b64encode(bytes.fromhex(sha256)).decode().rstrip('=')
    return 'sha256=' + encoded, str(size)


def add_file(name, pin):
    if name in files or name in folders:
        sys.exit(5)
    files[name] = pin
    while '/' in name:
        name = name.rsplit('/', 1)[0]
        if name in files:
            sys.exit(5)
        folders.add(name)


for requirement, wheel, size, digest, version in expected:
    project = requirement.split('==', 1)[0].split('[', 1)[0].strip()
    versions[project] = version
    path = Path(wheel)
    with pinned_archive(path, size, digest) as archive:
        metadata = [info.filename for info in archive.infolist() if info.filename.endswith('.dist-info/METADATA')]
        if len(metadata) != 1:
            sys.exit(5)
        info_dir = metadata[0].removesuffix('METADATA')
        wheel_info = BytesParser().parsebytes(archive.read(info_dir + 'WHEEL'))
        lib = scheme.purelib if wheel_info['Root-Is-Purelib'].lower() == 'true' else scheme.platlib
        record = info_dir + 'RECORD'
        skipped = {record, info_dir + 'INSTALLER', info_dir + 'REQUESTED', info_dir + 'direct_url.json'}
        rows = {row[0]: tuple(row[1:]) for row in csv.reader(io.StringIO(archive.read(record).decode('utf-8'))) if len(row) == 3}
        own = {}
        for item in archive.infolist():
            if item.is_dir() or item.filename in skipped:
                continue
            original = item.filename.split('/')
            if not all(part and part not in ('.', '..') and not re_invalid(part) for part in original):
                sys.exit(5)
            kind = 'root'
            relative = item.filename
            if original[0].endswith('.data'):
                if len(original) < 3 or original[1] not in ('purelib', 'platlib', 'data', 'scripts'):
                    sys.exit(5)
                kind, relative = original[1], '/'.join(original[2:])
            parent = lib if kind == 'root' else getattr(scheme, kind)
            record_name = os.path.relpath(Path(parent) / relative, lib).replace(os.sep, '/')
            name = os.path.relpath(Path(parent) / relative, scheme.data).replace(os.sep, '/') if kind == 'scripts' else relative
            with archive.open(item) as file:
                size = item.file_size
                changed = False
                if kind == 'scripts':
                    first = file.readline(1048577)
                    if len(first) > 1048576:
                        sys.exit(5)
                    changed = first.startswith(b'#!python')
                    prefix = b'#!' + os.fsencode(sys.executable) + os.linesep.encode('ascii') if changed else first
                    size = item.file_size - len(first) + len(prefix)
                    pin = size, read_hash(file, item.file_size - len(first), prefix)
                else:
                    pin = size, read_hash(file, size)
            own[record_name] = hash_row(pin) if changed or item.filename not in rows else rows[item.filename]
            add_file(name, pin)
        direct = json.dumps({'archive_info': {'hash': 'sha256=' + digest, 'hashes': {'sha256': digest}}, 'url': path.as_uri()}, sort_keys=True)
        for name, data in (('INSTALLER', b'pip\n'), ('REQUESTED', b''), ('direct_url.json', direct.encode('utf-8'))):
            name = info_dir + name
            pin = hash_bytes(data)
            own[name] = hash_row(pin)
            add_file(name, pin)
        own[record] = '', ''
        table = io.StringIO()
        csv.writer(table).writerows((name, *own[name]) for name in sorted(own))
        add_file(record, hash_bytes(table.getvalue().encode('utf-8')))


def verify_tree():
    result = hashlib.sha256()
    remaining = set(files)
    dirs = set(folders)
    bytes_seen = 0
    entries = 0
    def visit(directory, prefix=''):
        nonlocal bytes_seen, entries
        before = directory.lstat()
        if not stat.S_ISDIR(before.st_mode) or is_reparse(before):
            sys.exit(5)
        for child in sorted(directory.iterdir(), key=lambda path: path.name.encode('utf-8')):
            entries += 1
            if entries > limits['maxEntries']:
                sys.exit(5)
            name = prefix + child.name
            info = child.lstat()
            if stat.S_ISDIR(info.st_mode):
                if name not in dirs:
                    sys.exit(5)
                dirs.remove(name)
                result.update(('D' + name + '\0\n').encode('utf-8'))
                visit(child, name + '/')
            else:
                bytes_seen += info.st_size
                if name not in remaining or not regular(info) or bytes_seen > limits['maxExpandedBytes']:
                    sys.exit(5)
                remaining.remove(name)
                with verified_file(child, info) as file:
                    digest = read_hash(file, info.st_size)
                    if (info.st_size, digest) != files[name]:
                        sys.exit(5)
                result.update(('F' + name + '\0' + digest + '\n').encode('utf-8'))
        after = directory.lstat()
        if (before.st_ino, before.st_mtime_ns, before.st_ctime_ns) != (after.st_ino, after.st_mtime_ns, after.st_ctime_ns):
            sys.exit(5)
    visit(root)
    if remaining or dirs:
        sys.exit(5)
    return result.hexdigest()


try:
    initial = verify_tree()
except (OSError, ValueError):
    sys.exit(5)

received = {}
imports = set()

def name_key(name):
    return re.sub(r'[-_.]+', '-', name).lower()

for dist in importlib.metadata.distributions(path=[str(root)]):
    name = name_key(dist.metadata['Name'])
    if name in received:
        sys.exit(4)
    received[name] = dist.metadata['Version']
    modules = set((dist.read_text('top_level.txt') or '').split())
    if not modules:
        for file in dist.files or []:
            first = file.parts[0]
            if len(file.parts) > 1 and first.isidentifier() and file.suffix in ('.py', '.so', '.pyd'):
                modules.add(first)
            elif len(file.parts) == 1:
                for suffix in importlib.machinery.all_suffixes():
                    if first.endswith(suffix) and first[:-len(suffix)].isidentifier():
                        modules.add(first[:-len(suffix)])
                        break
    if not modules or not all(module.isidentifier() for module in modules):
        sys.exit(4)
    imports.update(modules)
if received != versions:
    sys.exit(4)

sys.path.insert(0, str(root))
for name in sorted(imports):
    spec = importlib.util.find_spec(name)
    if spec is None:
        sys.exit(4)
    locations = [spec.origin] if spec.origin is not None else list(spec.submodule_search_locations or [])
    if not locations or not all(Path(location).resolve(strict=True).is_relative_to(root) for location in locations):
        sys.exit(4)
    importlib.import_module(name)

try:
    if verify_tree() != initial:
        sys.exit(5)
except (OSError, ValueError):
    sys.exit(5)
print('DSH-PYTHON-TARGET:' + initial)
`
