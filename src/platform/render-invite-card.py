import base64
import io
import json
import os
import sys
from PIL import Image, ImageDraw, ImageFont


FONT_BOLD_CANDIDATES = [
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc',
    '/usr/share/fonts/noto-cjk/NotoSansCJK-Bold.ttc',
    '/usr/share/fonts/truetype/noto/NotoSansCJK-Bold.ttc',
    '/usr/share/fonts/opentype/noto/NotoSerifCJK-Bold.ttc',
    '/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf',
]

FONT_REG_CANDIDATES = [
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc',
    '/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf',
]


def load_font(candidates, size):
    for path in candidates:
        if os.path.exists(path):
            try:
                return ImageFont.truetype(path, size)
            except Exception:
                pass
    return ImageFont.load_default()


def text_size(draw, text, font):
    if hasattr(draw, 'textbbox'):
        l, t, r, b = draw.textbbox((0, 0), text, font=font)
        return r - l, b - t
    return draw.textsize(text, font=font)


def draw_rounded_rect(draw, box, radius, fill=None, outline=None, width=1):
    if hasattr(draw, 'rounded_rectangle'):
        draw.rounded_rectangle(box, radius=radius, fill=fill, outline=outline, width=width)
        return
    x0, y0, x1, y1 = [int(v) for v in box]
    r = max(0, min(int(radius), (x1 - x0) // 2, (y1 - y0) // 2))
    if fill is not None:
        draw.rectangle([x0 + r, y0, x1 - r, y1], fill=fill)
        draw.rectangle([x0, y0 + r, x1, y1 - r], fill=fill)
        draw.pieslice([x0, y0, x0 + 2 * r, y0 + 2 * r], 180, 270, fill=fill)
        draw.pieslice([x1 - 2 * r, y0, x1, y0 + 2 * r], 270, 360, fill=fill)
        draw.pieslice([x0, y1 - 2 * r, x0 + 2 * r, y1], 90, 180, fill=fill)
        draw.pieslice([x1 - 2 * r, y1 - 2 * r, x1, y1], 0, 90, fill=fill)
    if outline is not None:
        for i in range(max(1, int(width))):
            ax0, ay0, ax1, ay1 = x0 + i, y0 + i, x1 - i, y1 - i
            ar = max(0, r - i)
            draw.line([ax0 + ar, ay0, ax1 - ar, ay0], fill=outline)
            draw.line([ax0 + ar, ay1, ax1 - ar, ay1], fill=outline)
            draw.line([ax0, ay0 + ar, ax0, ay1 - ar], fill=outline)
            draw.line([ax1, ay0 + ar, ax1, ay1 - ar], fill=outline)
            draw.arc([ax0, ay0, ax0 + 2 * ar, ay0 + 2 * ar], 180, 270, fill=outline)
            draw.arc([ax1 - 2 * ar, ay0, ax1, ay0 + 2 * ar], 270, 360, fill=outline)
            draw.arc([ax0, ay1 - 2 * ar, ax0 + 2 * ar, ay1], 90, 180, fill=outline)
            draw.arc([ax1 - 2 * ar, ay1 - 2 * ar, ax1, ay1], 0, 90, fill=outline)


def lerp_color(c1, c2, t):
    return tuple(int(c1[i] + (c2[i] - c1[i]) * t) for i in range(3))


def draw_vertical_gradient(img, box, top_color, bottom_color):
    x0, y0, x1, y1 = box
    draw = ImageDraw.Draw(img)
    h = max(1, y1 - y0)
    for y in range(y0, y1):
        t = (y - y0) / float(h)
        draw.line([(x0, y), (x1, y)], fill=lerp_color(top_color, bottom_color, t))


def clip_text(draw, text, font, max_w):
    if text_size(draw, text, font)[0] <= max_w:
        return text
    out = text
    while len(out) > 1 and text_size(draw, out + '…', font)[0] > max_w:
        out = out[:-1]
    return out + '…'


def render_card(payload):
    code = str(payload.get('code') or 'INV-XXXXXX')
    inviter = str(payload.get('inviterName') or '好友').strip() or '好友'
    site_label = str(payload.get('siteLabel') or 'wxbot.wakaka007.cn').strip()
    total_days = int(payload.get('invitedTrialTotalDays') or 7)
    natural_days = int(payload.get('naturalTrialDays') or 3)
    bonus_days = max(0, total_days - natural_days)
    min_turns = int(payload.get('minWechatTurns') or 3)
    cap_usd = payload.get('trialMaxCapUsd', 20)
    pro_usd = payload.get('purchaseProUsd', 8)
    max_usd = payload.get('purchaseMaxUsd', 15)
    qr_b64 = payload.get('qrPngBase64') or ''

    W, H = 760, 1140
    img = Image.new('RGB', (W, H), (244, 249, 246))
    draw = ImageDraw.Draw(img)

    # Top hero gradient band
    HERO_H = 380
    draw_vertical_gradient(img, (0, 0, W, HERO_H), (7, 29, 21), (20, 82, 59))
    draw = ImageDraw.Draw(img)

    # Subtle decorative grid in hero
    for gx in range(36, W, 44):
        draw.line([(gx, 0), (gx, HERO_H)], fill=(25, 96, 70), width=1)
    for gy in range(36, HERO_H, 44):
        draw.line([(0, gy), (W, gy)], fill=(25, 96, 70), width=1)

    # Fonts
    f_brand = load_font(FONT_BOLD_CANDIDATES, 26)
    f_brand_sub = load_font(FONT_REG_CANDIDATES, 15)
    f_pill = load_font(FONT_BOLD_CANDIDATES, 15)
    f_h1 = load_font(FONT_BOLD_CANDIDATES, 42)
    f_sub = load_font(FONT_REG_CANDIDATES, 19)
    f_sec = load_font(FONT_BOLD_CANDIDATES, 22)
    f_card_t = load_font(FONT_BOLD_CANDIDATES, 21)
    f_card_b = load_font(FONT_REG_CANDIDATES, 16)
    f_big = load_font(FONT_BOLD_CANDIDATES, 34)
    f_code = load_font(FONT_BOLD_CANDIDATES, 26)
    f_small = load_font(FONT_REG_CANDIDATES, 14)

    # Brand icon (ClawBot rounded green chat mark)
    draw_rounded_rect(draw, (44, 38, 92, 86), 14, fill=(23, 104, 72), outline=(110, 231, 183), width=2)
    draw.rectangle((56, 51, 80, 69), outline=(255, 255, 255), width=2)
    draw.ellipse((62, 58, 66, 62), fill=(255, 255, 255))
    draw.ellipse((70, 58, 74, 62), fill=(255, 255, 255))

    draw.text((106, 38), 'ClawBot · wxbot', font=f_brand, fill=(255, 255, 255))
    draw.text((106, 70), '微信里的全能私人 AI 助手', font=f_brand_sub, fill=(167, 243, 208))

    # Top-right event badge
    badge_text = '好友专属邀请'
    bw, bh = text_size(draw, badge_text, f_pill)
    draw_rounded_rect(draw, (W - 44 - bw - 28, 44, W - 44, 44 + bh + 16), 18, fill=(245, 158, 11))
    draw.text((W - 44 - bw - 14, 51), badge_text, font=f_pill, fill=(28, 25, 23))

    # Inviter personalization pill
    inviter_line = clip_text(draw, f'来自「{inviter}」的专属邀请 · 注册绑微信即享福利', f_pill, W - 120)
    iw, ih = text_size(draw, inviter_line, f_pill)
    draw_rounded_rect(draw, (44, 118, 44 + iw + 28, 118 + ih + 16), 16, fill=(15, 64, 46), outline=(52, 211, 153), width=1)
    draw.text((58, 125), inviter_line, font=f_pill, fill=(209, 250, 229))

    # Main hero headline
    draw.text((44, 174), f'扫码立享 {total_days} 天 Max 旗舰体验', font=f_h1, fill=(255, 255, 255))
    draw.text((44, 232), f'全模型含 Astra · 站内 ${cap_usd:g} 封顶', font=f_h1, fill=(253, 230, 138))
    draw.text((44, 300), '免折腾 API · 免装客户端 · 在微信里直接查资料、读文档、写代码、设定时提醒', font=f_sub, fill=(209, 250, 229))

    # Card 1: Two benefit highlights
    card_x0, card_x1 = 36, W - 36
    draw_rounded_rect(draw, (card_x0, 354, card_x1, 742), 22, fill=(255, 255, 255), outline=(214, 230, 222), width=2)

    draw_rounded_rect(draw, (60, 380, 152, 410), 10, fill=(23, 104, 72))
    draw.text((74, 384), '专属礼遇', font=f_pill, fill=(255, 255, 255))
    draw.text((166, 380), '受邀注册享双阶段福利', font=f_sec, fill=(15, 23, 42))

    # Benefit box 1 (Activation)
    draw_rounded_rect(draw, (60, 428, W - 60, 566), 16, fill=(240, 253, 247), outline=(167, 243, 208), width=2)
    draw.text((82, 444), '福利 01 · 新人绑微信激活', font=f_pill, fill=(4, 120, 87))
    draw.text((82, 472), f'{total_days} 天 Max 体验（${cap_usd:g} 站内封顶）', font=f_card_t, fill=(6, 95, 70))
    draw.text((82, 506), f'扫码注册绑新微信立得 {natural_days} 天，微信聊满 {min_turns} 轮自动加赠 +{bonus_days} 天；', font=f_card_b, fill=(51, 65, 85))
    draw.text((82, 532), '解锁全模型含旗舰 Astra，仅限 wxbot 站内使用（不含外部 API Key）。', font=f_card_b, fill=(51, 65, 85))

    # Benefit box 2 (First Purchase)
    draw_rounded_rect(draw, (60, 584, W - 60, 718), 16, fill=(255, 251, 235), outline=(253, 211, 77), width=2)
    draw.text((82, 600), '福利 02 · 首充月卡双方再拿永久加油包', font=f_pill, fill=(180, 83, 9))
    draw.text((82, 628), f'首充 Pro 各得 +${pro_usd:g}  /  首充 Max 各得 +${max_usd:g}', font=f_card_t, fill=(146, 64, 14))
    draw.text((82, 662), '首次开通正式月卡（Pro ¥29 / Max ¥60）后自动到账，永不过期，', font=f_card_b, fill=(51, 65, 85))
    draw.text((82, 688), '支持 wxbot 站内与第三方工具外部 API Key 直连使用。', font=f_card_b, fill=(51, 65, 85))

    # Bottom Dark CTA + Personal QR Code
    cta_y0, cta_y1 = 766, 1084
    draw_rounded_rect(draw, (card_x0, cta_y0, card_x1, cta_y1), 22, fill=(10, 42, 31))

    draw.text((64, cta_y0 + 30), '微信长按识别 / 扫码注册', font=f_sec, fill=(255, 255, 255))
    draw.text((64, cta_y0 + 66), '自动绑定好友邀请关系，无需手动复制链接', font=f_card_b, fill=(167, 243, 208))

    # Invite Code Box
    draw_rounded_rect(draw, (64, cta_y0 + 108, 434, cta_y0 + 190), 14, fill=(18, 68, 50), outline=(52, 211, 153), width=1)
    draw.text((82, cta_y0 + 118), '我的专属邀请码（注册页也可手动填写）', font=f_small, fill=(167, 243, 208))
    draw.text((82, cta_y0 + 142), code, font=f_code, fill=(253, 230, 138))

    draw.text((64, cta_y0 + 214), f'官网：{site_label}', font=f_card_b, fill=(209, 250, 229))
    draw.text((64, cta_y0 + 244), '每个微信号终身限领 1 次体验与受邀激活奖', font=f_small, fill=(110, 231, 183))
    draw.text((64, cta_y0 + 268), '注册完成后回到微信发 /invite 也能邀好友赚时长', font=f_small, fill=(110, 231, 183))

    # QR code card on right
    qr_card = (464, cta_y0 + 26, W - 62, cta_y1 - 26)
    draw_rounded_rect(draw, qr_card, 18, fill=(255, 255, 255))
    if qr_b64:
        qr_img = Image.open(io.BytesIO(base64.b64decode(qr_b64))).convert('RGB')
        qr_size = 212
        resample = getattr(getattr(Image, 'Resampling', Image), 'NEAREST', Image.NEAREST)
        qr_img = qr_img.resize((qr_size, qr_size), resample)
        qr_x = qr_card[0] + (qr_card[2] - qr_card[0] - qr_size) // 2
        qr_y = qr_card[1] + 12
        img.paste(qr_img, (qr_x, qr_y))
    cap = '微信扫一扫立即领'
    cw, _ = text_size(draw, cap, f_pill)
    cx = qr_card[0] + (qr_card[2] - qr_card[0] - cw) // 2
    draw.text((cx, qr_card[3] - 32), cap, font=f_pill, fill=(11, 43, 32))

    # Subtle bottom footer
    foot = 'ClawBot · 微信私人 AI 助手 · 绑定微信即享旗舰模型体验'
    fw, _ = text_size(draw, foot, f_small)
    draw.text(((W - fw) // 2, 1102), foot, font=f_small, fill=(100, 116, 139))

    # Quantize to compact, lossless-sharp 8-bit PNG (~45-70 KB)
    out = io.BytesIO()
    qmethod = getattr(getattr(Image, 'Quantize', Image), 'FASTOCTREE', 2)
    img.quantize(colors=256, method=qmethod).save(out, format='PNG', optimize=True)
    return out.getvalue()


if __name__ == '__main__':
    raw = sys.stdin.read()
    data = json.loads(raw or '{}')
    png = render_card(data)
    sys.stdout.buffer.write(png)
