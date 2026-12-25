import io
import os
import subprocess
import sys
from PIL import Image, ImageOps


def compress_image_to_kb(in_path, out_path, target_kb):
    target_bytes = max(5 * 1024, int(target_kb * 1024))
    img = Image.open(in_path)
    img = ImageOps.exif_transpose(img)
    if img.mode in ("RGBA", "P", "LA"):
        bg = Image.new("RGB", img.size, (255, 255, 255))
        if img.mode == "P":
            img = img.convert("RGBA")
        bg.paste(img, mask=img.split()[-1] if "A" in img.mode else None)
        img = bg
    elif img.mode != "RGB":
        img = img.convert("RGB")

    # Try progressive downscaling + binary search on JPEG quality
    best_data = None
    scale = 1.0
    for _ in range(8):
        w = max(120, int(img.width * scale))
        h = max(120, int(img.height * scale))
        cur = img if scale == 1.0 else img.resize((w, h), Image.Resampling.LANCZOS)

        lo, hi = 12, 95
        found_at_scale = None
        while lo <= hi:
            mid = (lo + hi) // 2
            buf = io.BytesIO()
            cur.save(buf, format="JPEG", quality=mid, optimize=True)
            data = buf.getvalue()
            if len(data) <= target_bytes:
                found_at_scale = data
                lo = mid + 1
            else:
                hi = mid - 1

        if found_at_scale is not None:
            best_data = found_at_scale
            break

        # Keep smallest attempt as fallback
        buf = io.BytesIO()
        cur.save(buf, format="JPEG", quality=12, optimize=True)
        best_data = buf.getvalue()
        scale *= 0.78

    with open(out_path, "wb") as f:
        f.write(best_data)
    print(f"OK {len(best_data)}")


def compress_pdf_to_kb(in_path, out_path, target_kb):
    target_bytes = max(20 * 1024, int(target_kb * 1024))
    attempts = [
        ("/ebook", 150),
        ("/screen", 110),
        ("/screen", 90),
        ("/screen", 72),
        ("/screen", 55),
    ]
    best_tmp = None
    best_size = None

    for idx, (preset, dpi) in enumerate(attempts):
        cand = f"{out_path}.try{idx}.pdf"
        cmd = [
            "gs",
            "-sDEVICE=pdfwrite",
            "-dCompatibilityLevel=1.4",
            f"-dPDFSETTINGS={preset}",
            "-dDownsampleColorImages=true",
            "-dDownsampleGrayImages=true",
            "-dDownsampleMonoImages=true",
            f"-dColorImageResolution={dpi}",
            f"-dGrayImageResolution={dpi}",
            f"-dMonoImageResolution={dpi}",
            "-dNOPAUSE",
            "-dQUIET",
            "-dBATCH",
            f"-sOutputFile={cand}",
            in_path,
        ]
        res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=90)
        if res.returncode == 0 and os.path.exists(cand):
            sz = os.path.getsize(cand)
            if best_size is None or sz < best_size:
                if best_tmp and os.path.exists(best_tmp):
                    os.remove(best_tmp)
                best_tmp = cand
                best_size = sz
            else:
                os.remove(cand)
            if sz <= target_bytes:
                break
        elif os.path.exists(cand):
            os.remove(cand)

    if not best_tmp or not os.path.exists(best_tmp):
        raise RuntimeError("Ghostscript failed to compress PDF")

    os.replace(best_tmp, out_path)
    print(f"OK {os.path.getsize(out_path)}")


if __name__ == "__main__":
    if len(sys.argv) < 5:
        print("Usage: exact_compress.py <image|pdf> <in> <out> <target_kb>", file=sys.stderr)
        sys.exit(1)
    kind, inp, outp, kb = sys.argv[1], sys.argv[2], sys.argv[3], float(sys.argv[4])
    if kind == "pdf":
        compress_pdf_to_kb(inp, outp, kb)
    else:
        compress_image_to_kb(inp, outp, kb)
