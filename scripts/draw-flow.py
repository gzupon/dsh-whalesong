"""生成 DSH-WHALESONG 运行流程图（0.4.0）。仅用 Pillow。"""
import os
from PIL import Image, ImageDraw, ImageFont

W, H = 1520, 840
BG = (247, 248, 250)
TEXT = (31, 35, 40)
MUTED = (107, 114, 128)

FONT_REG = "C:/Windows/Fonts/msyh.ttc"
FONT_BOLD = "C:/Windows/Fonts/msyhbd.ttc"


def font(size, bold=False):
    return ImageFont.truetype(FONT_BOLD if bold else FONT_REG, size)


EST = font(17, True)
ESUB = font(13)
ETITLE = font(33, True)
ESMALL = font(13)
EBAND = font(15, True)

STYLES = {
    "source": ((232, 238, 247), (124, 147, 184)),
    "parse": ((230, 240, 255), (59, 130, 246)),
    "card": ((231, 247, 239), (16, 185, 129)),
    "seal": ((255, 244, 224), (217, 119, 6)),
    "store": ((241, 240, 255), (109, 91, 208)),
    "run": ((253, 242, 248), (219, 39, 119)),
}


def wrap(text, fnt, max_w):
    lines = []
    for raw in str(text).split("\n"):
        cur = ""
        for ch in raw:
            if fnt.getlength(cur + ch) <= max_w:
                cur += ch
            else:
                lines.append(cur)
                cur = ch
        lines.append(cur)
    return [line for line in lines if line != ""] or [""]


def box(draw, x, y, w, h, title, body, style, badge=None, dash=False):
    fill, edge = STYLES[style]
    if dash:
        draw.rounded_rectangle([x, y, x + w, y + h], radius=12, fill=fill, outline=(255, 255, 255), width=1)
        # 手画虚线边框
        step = 10
        for px in range(x, x + w, step * 2):
            draw.line([px, y, min(px + step, x + w), y], fill=edge, width=2)
            draw.line([px, y + h, min(px + step, x + w), y + h], fill=edge, width=2)
        for py in range(y, y + h, step * 2):
            draw.line([x, py, x, min(py + step, y + h)], fill=edge, width=2)
            draw.line([x + w, py, x + w, min(py + step, y + h)], fill=edge, width=2)
    else:
        draw.rounded_rectangle([x, y, x + w, y + h], radius=12, fill=fill, outline=edge, width=2)

    draw.text((x + 16, y + 12), title, font=EST, fill=TEXT)
    body_lines = []
    for chunk in str(body).split("\n"):
        body_lines.extend(wrap(chunk, ESUB, w - 32))
    ty = y + 40
    for text_line in body_lines[:5]:
        draw.text((x + 16, ty), text_line, font=ESUB, fill=MUTED)
        ty += 20
    if badge:
        bw = ESMALL.getlength(badge) + 18
        bx = x + w - bw - 10
        by = y + 10
        draw.rounded_rectangle([bx, by, bx + bw, by + 22], radius=11, fill=(255, 255, 255), outline=edge, width=1)
        draw.text((bx + 9, by + 3), badge, font=ESMALL, fill=edge)


def arrow(draw, pts, color=(120, 128, 140), width=2, dash=False):
    for i in range(len(pts) - 1):
        x1, y1 = pts[i]
        x2, y2 = pts[i + 1]
        if dash:
            total = ((x2 - x1) ** 2 + (y2 - y1) ** 2) ** 0.5
            seg = 9
            t = 0.0
            while t < 1:
                ta = min(t + seg / total, 1)
                draw.line([x1 + (x2 - x1) * t, y1 + (y2 - y1) * t, x1 + (x2 - x1) * ta, y1 + (y2 - y1) * ta], fill=color, width=width)
                t += (seg * 2) / total
        else:
            draw.line([x1, y1, x2, y2], fill=color, width=width)
    # 箭头
    x1, y1 = pts[-2]
    x2, y2 = pts[-1]
    import math

    ang = math.atan2(y2 - y1, x2 - x1)
    size = 9
    left = (x2 - size * math.cos(ang - 0.45), y2 - size * math.sin(ang - 0.45))
    right = (x2 - size * math.cos(ang + 0.45), y2 - size * math.sin(ang + 0.45))
    draw.polygon([(x2, y2), left, right], fill=color)


img = Image.new("RGB", (W, H), BG)
d = ImageDraw.Draw(img)

d.text((45, 26), "DSH-WHALESONG · 0.5.0 运行流程", font=ETITLE, fill=TEXT)
d.text((45, 74), "写：dsh-fish → 解析 → 三卡 → 只读　　读：每轮注入 + 四个工具 + 设置页（order 49）", font=ESMALL, fill=MUTED)

# ---------------- ① 建卡（写路径） ----------------
d.text((45, 112), "① 建卡（写路径）", font=EBAND, fill=(59, 130, 246))
row_y, box_h, box_w, gap = 140, 118, 260, 35
total = box_w * 5 + gap * 4
x0 = (W - total) // 2
xs = [x0 + i * (box_w + gap) for i in range(5)]

box(d, xs[0], row_y, box_w, box_h, "dsh-fish（只读）", "events.jsonl · 她的身份.md · 她认识的人.md\ndiary / out / talk-recent / notes", "source", "不写")
box(d, xs[1], row_y, box_w, box_h, "lib/dshfish.js", "读材料：meta 跳过 · 正文截断\n缺文件不抛错", "parse", "只读")
box(d, xs[2], row_y, box_w, box_h, "lib/persona.js", "取源：seed ＞「你是谁」＞ 全文\n切段 → 抽八类字段 + 六维基质", "parse", "规则式")
box(d, xs[3], row_y, box_w, box_h, "lib/cards.js", "三卡 payload\n记忆 / 人格 / 性格（各四段）", "card")
box(d, xs[4], row_y, box_w, box_h, "lib/seal.js", "版本链（无哈希）\nv1 → vN，逐版追加", "seal", "只读")

for i in range(4):
    arrow(d, [(xs[i] + box_w + 4, row_y + box_h // 2), (xs[i + 1] - 4, row_y + box_h // 2)])

# ---------------- ② 存储 ----------------
store_x, store_y, store_w, store_h = 430, 330, 660, 112
d.text((45, 300), "② 落盘（一个状态目录）", font=EBAND, fill=(109, 91, 208))
arrow(d, [(xs[4] + box_w // 2, row_y + box_h + 4), (xs[4] + box_w // 2, 302), (store_x + store_w // 2, 302), (store_x + store_w // 2, store_y - 4)])
d.text((xs[4] + box_w // 2 - 250, 274), "pending → versions → head → state", font=ESMALL, fill=MUTED)
box(d, store_x, store_y, store_w, store_h, "~/.dsh/whalesong", "cards/memory.json · memory.versions.json · persona/character 同构\nstate.json · pending-build.json（写一半崩了下次载入重放）", "store", "pending 自愈")

# ---------------- ③ 读路径 ----------------
d.text((45, 492), "③ 运行（读路径）", font=EBAND, fill=(219, 39, 119))
run_y, run_h, run_w, run_gap = 520, 150, 420, 55
run_total = run_w * 3 + run_gap * 2
rx0 = (W - run_total) // 2
rxs = [rx0 + i * (run_w + run_gap) for i in range(3)]

arrow(d, [(store_x + store_w // 2, store_y + store_h + 4), (store_x + store_w // 2, 486)])
d.line([(rxs[0] + run_w // 2, 486), (rxs[2] + run_w // 2, 486)], fill=(120, 128, 140), width=2)
for x in rxs:
    arrow(d, [(x + run_w // 2, 486), (x + run_w // 2, run_y - 4)])

box(d, rxs[0], run_y, run_w, run_h, "每轮注入：lib/engine.js", "promptText()：verify → 预算 6000 裁剪\ndefault 顺序：我是 → 我在意 → 性子 → 说话\n→ L1 事实 → 近期事件\n→ systemPrompt.section（order 20）", "run", "链断 → 空")
box(d, rxs[1], run_y, run_w, run_h, "工具（4 个）", "fish_build：唯一写口，force 才追加版本\nfish_status：版本/链/四段计数\nfish_verify：结构校验\nfish_recall：长期记忆 + 事件检索", "run")
box(d, rxs[2], run_y, run_w, run_h, "页面：设置 → 鲸歌 · 记忆", "order 49 · 注意力条（未建卡/链断/空/正常）\n三卡四段 · 提示段预览 · 细节折叠\nclient.js ← /whalesong/api/*（64 格候选）", "run", "只读")

# ---------------- 图例 ----------------
legend_y = 700
d.text((45, legend_y - 26), "图例", font=ESMALL, fill=MUTED)
legend = [
    ("source", "只读数据源"),
    ("parse", "解析（规则、确定性）"),
    ("card", "三卡"),
    ("seal", "版本链"),
    ("store", "状态目录"),
    ("run", "运行时出口"),
]
lx = 45
for style, label in legend:
    fill, line = STYLES[style]
    d.rounded_rectangle([lx, legend_y, lx + 26, legend_y + 16], radius=4, fill=fill, outline=line, width=2)
    d.text((lx + 34, legend_y - 2), label, font=ESMALL, fill=MUTED)
    lx += 34 + ESMALL.getlength(label) + 34

d.text((45, legend_y + 34), "注：pending 意图在载入时重放，写入幂等；结构坏了 → 提示段为空；payload 手改不可检测（0.5.0 删了哈希封条）。", font=ESMALL, fill=MUTED)
d.text((45, legend_y + 58), "详细见 docs/00-开发文档-总览与目标台账.md §2 / §7。", font=ESMALL, fill=MUTED)

out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "docs", "flow.png")
out = os.path.normpath(out)
img.save(out, "PNG")
print("saved", out, img.size)
