import base64, json, sys, time

def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

def main():
    try:
        import numpy as np
        from PIL import Image
        from rapidocr_onnxruntime import RapidOCR
    except Exception as exc:
        emit({"ready": False, "error": str(exc)})
        return
    try:
        engine = RapidOCR()
    except Exception as exc:
        emit({"ready": False, "error": str(exc)})
        return
    emit({"ready": True})
    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        rid = None
        try:
            req = json.loads(raw)
            rid = req.get("id")
            path = base64.b64decode(req.get("pathB64", "")).decode("utf-8")
            t0 = time.time()
            img = Image.open(path).convert("RGB")
            width, height = img.size
            result, _ = engine(np.array(img))
            lines = []
            for item in (result or []):
                box, text, score = item[0], str(item[1]), float(item[2])
                xs = [float(p[0]) for p in box]
                ys = [float(p[1]) for p in box]
                lines.append({"text": text, "score": score, "box": [min(xs), min(ys), max(xs), max(ys)]})
            emit({"id": rid, "ok": True, "width": width, "height": height, "lines": lines, "elapsedMs": int((time.time() - t0) * 1000)})
        except Exception as exc:
            emit({"id": rid, "ok": False, "error": str(exc)})

if __name__ == "__main__":
    main()
