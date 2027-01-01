# 备用:把应用文件打包成 resources.neu(Neutralino 资源包,zip 格式)
# 仅当 exe 不支持文件夹分发时使用
import zipfile, os, sys

base = r"F:\DSH\工作区\工程区\offline-whiteboard\software\离线白板"
out = os.path.join(base, "resources.neu")

with zipfile.ZipFile(out, "w") as z:
    z.write(os.path.join(base, "index.html"), "index.html")
    icon = os.path.join(base, "icon.png")
    if os.path.exists(icon):
        z.write(icon, "icon.png")

print("resources.neu:", os.path.getsize(out), "bytes")
