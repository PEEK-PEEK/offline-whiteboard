#!/bin/bash
# Neutralino 软件组装:下载 → powershell 解压 → MSYS cp 组装
# (本地 python 的文件 IO 异常,全部用 powershell 原生操作)
set -e
cd "$(dirname "$0")"

WIN_DIR=$(cd "$(dirname "$0")" && pwd -W)
TDIR="C:\\Users\\55056\\AppData\\Local\\Temp\\dsh-nl-setup"

echo "[1/4] 下载 Neutralino 运行时(约 8MB)..."
if [ ! -f "$TDIR\\neutralinojs-v6.11.0.zip" ] && [ ! -f "/c/Users/55056/AppData/Local/Temp/dsh-nl-setup/neutralinojs-v6.11.0.zip" ]; then
  gh release download v6.11.0 --repo neutralinojs/neutralinojs --pattern "neutralinojs-v6.11.0.zip" --dir "$TDIR" --clobber
else
  echo "  已存在,跳过下载"
fi

echo "[2/4] 解压(powershell 原生)..."
powershell -NoProfile -Command "Expand-Archive -Path 'C:\Users\55056\AppData\Local\Temp\dsh-nl-setup\neutralinojs-v6.11.0.zip' -DestinationPath 'C:\Users\55056\AppData\Local\Temp\dsh-nl-setup' -Force"

echo "[3/4] 组装软件文件夹..."
mkdir -p "离线白板"
cp "/c/Users/55056/AppData/Local/Temp/dsh-nl-setup/neutralino-win_x64.exe" "离线白板/离线白板.exe"
cp ../dist/index.html "离线白板/index.html"

echo "[4/4] 完成!"
ls -la "离线白板/"
