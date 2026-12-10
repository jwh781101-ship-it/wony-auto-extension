#!/usr/bin/env bash
# 배포용 zip 만들기: 확장 실행에 필요한 파일만 담는다(테스트·개발 파일 제외).
set -euo pipefail

cd "$(dirname "$0")/.."
OUT_DIR="dist"
NAME="wony-auto-extension"
VERSION="$(python3 -c "import json;print(json.load(open('manifest.json'))['version'])")"

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR/$NAME"

cp manifest.json background.js popup.html popup.js popup.css options.html options.js options.css ui.css offscreen.html offscreen.js README.md "$OUT_DIR/$NAME/"
cp -r lib content icons "$OUT_DIR/$NAME/"

find "$OUT_DIR/$NAME" -name '.DS_Store' -delete

# zip 명령이 없는 환경도 있어 python 으로 만든다(파일 순서·경로 고정).
python3 - "$OUT_DIR" "$NAME" <<'PY'
import os, sys, zipfile

out_dir, name = sys.argv[1], sys.argv[2]
src = os.path.join(out_dir, name)
target = os.path.join(out_dir, name + '.zip')
files = []
for root, _dirs, names in os.walk(src):
    for f in sorted(names):
        full = os.path.join(root, f)
        files.append((full, os.path.relpath(full, out_dir).replace(os.sep, '/')))
files.sort(key=lambda item: item[1])
with zipfile.ZipFile(target, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    for full, arc in files:
        zf.write(full, arc)
print('files:', len(files))
PY

echo "만들었습니다: $OUT_DIR/$NAME.zip ($(du -h "$OUT_DIR/$NAME.zip" | cut -f1))"
python3 -c "import zipfile,sys; z=zipfile.ZipFile('$OUT_DIR/$NAME.zip'); print('\n'.join(z.namelist()[:40]))"
