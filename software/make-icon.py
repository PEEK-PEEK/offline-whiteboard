# 生成软件图标:蓝底圆角方块 + 白色点阵 + 黄色便签(呼应 favicon)
from PIL import Image, ImageDraw

size = 256
img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
d = ImageDraw.Draw(img)

# 蓝底圆角方块
r = 48
d.rounded_rectangle([8, 8, size - 8, size - 8], radius=r, fill=(37, 99, 235, 255))

# 白色点阵(4x4)
for i in range(4):
    for j in range(4):
        cx, cy = 56 + i * 48, 56 + j * 48
        d.ellipse([cx - 8, cy - 8, cx + 8, cy + 8], fill=(255, 255, 255, 230))

# 黄色便签(右下角,呼应 favicon)
d.rounded_rectangle([160, 160, 232, 232], radius=12, fill=(255, 213, 74, 255))

img.save(r"F:\DSH\工作区\工程区\offline-whiteboard\software\离线白板\icon.png")
print("icon.png saved")
