#!/bin/bash
# Electron 软件组装:解压运行时 → 组装绿色软件文件夹
set -e
cd "$(dirname "$0")"
TDIR="$LOCALAPPDATA/Temp/dsh-electron"

echo "[1/3] 解压 Electron 运行时(ASCII 临时目录)..."
python -c "
import zipfile
z = zipfile.ZipFile(r'$TDIR\\electron.zip')
z.extractall(r'$TDIR\\electron-dist')
print('extracted ok')
"
TDIR_MSYS="/c/Users/55056/AppData/Local/Temp/dsh-electron"

echo "[2/3] 组装绿色软件文件夹..."
mkdir -p "离线白板/resources/app"
cp -r "$TDIR_MSYS/electron-dist/"* "离线白板/"
mv "离线白板/electron.exe" "离线白板/离线白板.exe"
cp ../main.js "离线白板/resources/app/main.js"
cp ../dist/index.html "离线白板/resources/app/index.html"

echo "[3/3] 完成!"
du -sh "离线白板/"
ls "离线白板/"
