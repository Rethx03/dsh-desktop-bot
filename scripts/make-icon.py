"""从 build/icon-source.png 生成应用图标（Windows 多尺寸 ICO + PNG）。

源图是 RGBA（透明底 + 蓝色鲸鱼）：不抠白底，直接裁 alpha 边界、补正方形、
预乘 alpha 缩放（避免透明边缘发黑），再出 build/icon.ico / build/icon.png / app/public/icon.png。

用法（仓库根）：
    python scripts/make-icon.py
依赖 Pillow。
"""

from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "build" / "icon-source.png"
BUILD = ROOT / "build"
PUBLIC = ROOT / "app" / "public"

image = Image.open(SOURCE).convert("RGBA")
bbox = image.getchannel("A").getbbox()
image = image.crop(bbox)

# 正方形画布：左右/上下居中，四周留 6% 呼吸位
side = max(image.size)
padding = round(side * 0.06)
canvas = Image.new("RGBA", (side + padding * 2, side + padding * 2), (0, 0, 0, 0))
canvas.paste(image, ((canvas.width - image.width) // 2, (canvas.height - image.height) // 2))

# 预乘 alpha 再缩放，透明边缘不会泛黑
master = canvas.convert("RGBa").resize((1024, 1024), Image.LANCZOS).convert("RGBA")

master.save(BUILD / "icon-1024.png")
master.resize((512, 512), Image.LANCZOS).save(BUILD / "icon.png")
master.resize((256, 256), Image.LANCZOS).save(BUILD / "icon-256.png")
master.resize((256, 256), Image.LANCZOS).save(PUBLIC / "icon.png")
master.save(
    BUILD / "icon.ico",
    format="ICO",
    sizes=[(16, 16), (20, 20), (24, 24), (32, 32), (40, 40), (48, 48), (64, 64), (128, 128), (256, 256)],
)

print(f"icon ok {master.size} bbox={bbox}")
