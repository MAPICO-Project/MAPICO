"""운영 중인 mafico-service 배포에서 백엔드 코드만 교체한다.

운영 배포본에는 Git에 없는 client/ 폴더와 vercel.json(서울 리전, 화면 경로)이 있다.
그래서 현재 배포의 원본을 내려받고 backend/lib, backend/api, package 파일만 바꿔 배포한다.
DB 마이그레이션은 적용하지 않는다. DB 변경은 dry-run 확인과 승인 후 따로 적용한다.
"""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from urllib.error import HTTPError
from urllib.request import urlopen

TEAM = 'iscream'
PROJECT = 'prj_tOli62LLkBTG8wC5TO6vG2V220Wp'
ORG = 'team_B2VGuP59v9RmvVQ2ISmlNbAx'
HOST = 'mafico-service.vercel.app'
TEAM_TEST = 'mafico-demo.vercel.app'
CLI = shutil.which('vercel.cmd' if os.name == 'nt' else 'vercel')
BACKEND = Path('backend').resolve()
CODE = ('lib', 'api', 'deploy')
# 함수 지역. DB(Supabase MAPICO)가 싱가포르(ap-southeast-1)에 있어서 같은 지역에 둔다(2026-12-14 측정: 서울에서 DB 왕복 약 0.1초).
# 되돌리려면 'icn1'로 바꾼다. 운영 vercel.json의 다른 설정(client 정적 화면 등)은 그대로 둔다.
REGION = 'sin1'
PACKAGE = ('package.json', 'package-lock.json')


def vc(*args, directory=None):
    command = [CLI, *args, '--scope', TEAM]
    token = os.environ.get('MAFICO_SERVICE_DEPLOY_TOKEN')
    if token:
        command.extend(['--token', token])
    result = subprocess.run(command, cwd=directory, stdout=subprocess.PIPE)
    if result.returncode:
        # 명령 전체에는 토큰이 들어갈 수 있다.
        raise RuntimeError(f'Vercel {args[0]} 실패 ({result.returncode})')
    return result.stdout


def api(path):
    return json.loads(vc('api', path, '--raw'))


def deployment_id(raw):
    """vercel deploy --json의 출력 형식이 버전마다 달라 여러 위치에서 배포 ID를 찾는다."""
    text = raw.decode('utf-8', errors='replace')
    try:
        data = json.loads(text)
    except ValueError:
        data = {}
    if isinstance(data, dict):
        nested = data.get('deployment')
        for value in ((nested or {}).get('id') if isinstance(nested, dict) else None, data.get('id'), data.get('uid')):
            if isinstance(value, str) and re.fullmatch(r'dpl_[A-Za-z0-9]+', value):
                return value
    found = re.search(r'dpl_[A-Za-z0-9]+', text)
    if found:
        return found[0]
    url = re.search(r'https://([a-z0-9-]+\.vercel\.app)', text)
    if url:
        return api('/v13/deployments/' + url[1])['id']
    raise RuntimeError('배포 결과에서 배포 ID를 찾지 못했습니다.')


def live():
    deployment = api('/v13/deployments/' + HOST)
    if deployment['projectId'] != PROJECT:
        raise RuntimeError('공개 주소가 mafico-service 프로젝트와 일치하지 않습니다.')
    return deployment['id']


def download(deployment, digest):
    data = base64.b64decode(api(f'/v8/deployments/{deployment}/files/{digest}')['data'], validate=True)
    if hashlib.sha1(data).hexdigest() != digest:
        raise RuntimeError('기준 배포 파일 해시가 다릅니다.')
    return data


def unpack_files(deployment, rows, target):
    """압축하지 않고 올린 배포는 파일을 하나씩 받는다."""
    for row in rows:
        if not re.fullmatch(r'[^/\\]+', row['name']) or row['name'] in ('.', '..'):
            raise RuntimeError('기준 배포에 허용하지 않는 파일 이름이 있습니다.')
        path = target / row['name']
        if row['type'] == 'directory':
            path.mkdir(parents=True, exist_ok=True)
            unpack_files(deployment, row.get('children') or [], path)
        elif row['type'] == 'file':
            path.write_bytes(download(deployment, row['uid']))
        else:
            raise RuntimeError('기준 배포에 보통 파일이나 폴더가 아닌 항목이 있습니다.')


def restore(deployment, work):
    files = api(f'/v6/deployments/{deployment}/files')
    src = next(row for row in files if row['name'] == 'src')
    package = work / 'site'
    package.mkdir()
    folder = next((row for row in src['children'] if row['name'] == '.vercel'), None)
    parts = {int(m[1]): row['uid'] for row in (folder or {}).get('children') or []
             if (m := re.fullmatch(r'source\.tgz\.part(\d+)', row['name']))}
    if parts:
        if sorted(parts) != list(range(1, len(parts) + 1)):
            raise RuntimeError('기준 배포의 원본 압축 파일이 불완전합니다.')
        archive = work / 'source.tgz'
        with archive.open('wb') as out:
            for number in sorted(parts):
                out.write(download(deployment, parts[number]))
        with tarfile.open(archive) as tf:
            if any(not (entry.isfile() or entry.isdir()) for entry in tf.getmembers()):
                raise RuntimeError('기준 배포에 보통 파일이나 폴더가 아닌 항목이 있습니다.')
            tf.extractall(package, filter='data')
    else:
        unpack_files(deployment, src['children'], package)
    for required in ('vercel.json', 'deploy/dispatch.js', 'client/index.html', 'package.json'):
        if not (package / required).is_file():
            raise RuntimeError(f'기준 배포 파일 누락: {required}')
    return package


def assemble(package):
    for name in CODE:
        shutil.rmtree(package / name, ignore_errors=True)
        shutil.copytree(BACKEND / name, package / name)
    for name in PACKAGE:
        shutil.copy2(BACKEND / name, package / name)
    config_path = package / 'vercel.json'
    config = json.loads(config_path.read_text(encoding='utf-8'))
    config['regions'] = [REGION]
    config_path.write_text(json.dumps(config, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    meta = package / '.vercel'
    meta.mkdir(exist_ok=True)
    (meta / 'project.json').write_text(json.dumps({'orgId': ORG, 'projectId': PROJECT}))


def status(url):
    try:
        with urlopen(url, timeout=20) as response:
            return response.status
    except HTTPError as error:
        return error.code


def verify(candidate):
    checks = [(f'https://{HOST}/api/health', 200), (f'https://{HOST}/api/v1/me', 401),
              (f'https://{TEAM_TEST}/api/v1/me', 401)]
    for attempt in range(6):
        try:
            if live() != candidate:
                raise RuntimeError('공개 주소가 새 배포를 가리키지 않습니다.')
            for url, expected in checks:
                if status(url) != expected:
                    raise RuntimeError(f'{url} 응답이 {expected}가 아닙니다.')
            return
        except (OSError, RuntimeError):
            if attempt == 5:
                raise
            time.sleep(5)


def deploy(sha):
    if not re.fullmatch(r'[0-9a-f]{40}', sha):
        raise ValueError('커밋 SHA를 확인하세요.')
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=os.name == 'nt') as tmp:
        baseline = live()
        package = restore(baseline, Path(tmp))
        assemble(package)
        raw = vc('deploy', '--json', '--yes', '--prod', '--skip-domain', '--archive=tgz',
                 '-m', 'serviceBackendCommit=' + sha, directory=package)
        candidate = deployment_id(raw)
        if live() != baseline:
            raise RuntimeError('작업 중 공개 배포가 바뀌었습니다. 최신 배포로 다시 실행하세요.')
        if os.environ.get('GITHUB_ACTIONS') == 'true':
            ref = subprocess.check_output(['git', 'ls-remote', 'origin', 'refs/heads/main']).split()
            if not ref or ref[0].decode() != sha:
                print('더 최근 main 커밋이 있어 공개 주소를 유지합니다.')
                return
        vc('promote', candidate, '--yes', directory=package)
        try:
            verify(candidate)
        except Exception:
            if live() == candidate:
                vc('promote', baseline, '--yes', directory=package)
            raise
        print(f'백엔드 배포 확인: {sha} / {candidate} (이전 {baseline})', flush=True)


if __name__ == '__main__':
    deploy(sys.argv[1])
