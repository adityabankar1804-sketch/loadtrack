import os
import re
import logging
import cv2
import numpy as np

logger = logging.getLogger("loadtrack.ocr")

_ocr_reader = None

VALID_INDIAN_STATE_CODES = {
    "AN", "AP", "AR", "AS", "BR", "CG", "CH", "DD", "DL", "DN", "GA", "GJ",
    "HP", "HR", "JH", "JK", "KA", "KL", "LA", "LD", "MH", "ML", "MN", "MP",
    "MZ", "NL", "OD", "OR", "PB", "PY", "RJ", "SK", "TN", "TR", "TS", "UK",
    "UA", "UP", "WB",
}

DIGIT_TO_LETTER = {
    "0": "O",
    "1": "I",
    "2": "Z",
    "4": "A",
    "5": "S",
    "6": "G",
    "7": "T",
    "8": "B",
}

LETTER_TO_DIGIT = {
    "O": "0",
    "Q": "0",
    "D": "0",
    "I": "1",
    "L": "1",
    "Z": "2",
    "A": "4",
    "S": "5",
    "G": "6",
    "T": "7",
    "B": "8",
}


def get_ocr_reader():
    """Lazy loader for EasyOCR reader instance."""
    global _ocr_reader
    if _ocr_reader is None:
        try:
            import easyocr
            model_dir = os.getenv("EASYOCR_MODULE_PATH") or None
            logger.info("Initializing EasyOCR Reader (English)...")
            kwargs = {"gpu": False, "verbose": False}
            if model_dir:
                kwargs["model_storage_directory"] = model_dir
            _ocr_reader = easyocr.Reader(["en"], **kwargs)
        except Exception as e:
            logger.error(f"Failed to initialize EasyOCR reader: {str(e)}")
            _ocr_reader = False
    return _ocr_reader if _ocr_reader is not False else None


def _to_letters(text: str) -> str:
    return "".join(DIGIT_TO_LETTER.get(ch, ch) for ch in text)


def _to_digits(text: str) -> str:
    return "".join(LETTER_TO_DIGIT.get(ch, ch) for ch in text)


def clean_and_format_plate(raw_text: str):
    """
    Normalizes extracted raw text into standard Indian license plate format
    using position-aware character correction.
    Example: 'MH20BT4471' -> 'MH 20 BT 4471', '0D02AZ9988' -> 'OD 02 AZ 9988'
    """
    if not raw_text:
        return None

    cleaned = re.sub(r"[^A-Za-z0-9]", "", raw_text).upper()
    # Strip common IND hologram prefix/suffix tokens if attached
    if cleaned.startswith("IND") and len(cleaned) >= 11:
        cleaned = cleaned[3:]
    if cleaned.endswith("IND") and len(cleaned) >= 11:
        cleaned = cleaned[:-3]

    if len(cleaned) < 8 or len(cleaned) > 11:
        return None

    # Standard format: 2 state letters + 2 district digits + 1-3 series letters + 4 digits
    # Total lengths: 9 (1-letter series), 10 (2-letter series), 11 (3-letter series)
    if 9 <= len(cleaned) <= 11:
        state = _to_letters(cleaned[:2])
        rto = _to_digits(cleaned[2:4])
        series = _to_letters(cleaned[4:-4])
        number = _to_digits(cleaned[-4:])

        if (
            re.fullmatch(r"[A-Z]{2}", state)
            and re.fullmatch(r"[0-9]{2}", rto)
            and re.fullmatch(r"[A-Z]{1,3}", series)
            and re.fullmatch(r"[0-9]{4}", number)
        ):
            return f"{state} {rto} {series} {number}"

    # Secondary format without series letters: SS DD NNNN (8 chars)
    if len(cleaned) == 8:
        state = _to_letters(cleaned[:2])
        rto = _to_digits(cleaned[2:4])
        number = _to_digits(cleaned[4:8])
        if (
            re.fullmatch(r"[A-Z]{2}", state)
            and re.fullmatch(r"[0-9]{2}", rto)
            and re.fullmatch(r"[0-9]{4}", number)
        ):
            return f"{state} {rto} {number}"

    return None


def is_valid_plate_format(plate: str) -> bool:
    if not plate:
        return False
    return bool(
        re.fullmatch(r"[A-Z]{2}\s[0-9]{2}\s[A-Z]{1,3}\s[0-9]{4}", plate)
        or re.fullmatch(r"[A-Z]{2}\s[0-9]{2}\s[0-9]{4}", plate)
    )


def _resize_for_ocr(img):
    """Normalizes image dimensions for reliable edge detection and OCR."""
    h, w = img.shape[:2]
    if w == 0 or h == 0:
        return img
    if w < 480:
        scale = 480.0 / w
        return cv2.resize(img, None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)
    if w > 1600:
        scale = 1600.0 / w
        return cv2.resize(img, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
    return img


def _detect_plate_crop(gray):
    """Attempts to locate a rectangular plate region using aspect-ratio and area filtering."""
    h_img, w_img = gray.shape[:2]
    img_area = float(h_img * w_img)

    bfilter = cv2.bilateralFilter(gray, 11, 17, 17)
    edged = cv2.Canny(bfilter, 30, 180)
    kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (3, 3))
    edged = cv2.dilate(edged, kernel, iterations=1)

    keypoints = cv2.findContours(edged.copy(), cv2.RETR_TREE, cv2.CHAIN_APPROX_SIMPLE)
    contours = keypoints[0] if len(keypoints) == 2 else keypoints[1]
    contours = sorted(contours, key=cv2.contourArea, reverse=True)[:15]

    for contour in contours:
        area = cv2.contourArea(contour)
        if area < img_area * 0.02:
            continue
        peri = cv2.arcLength(contour, True)
        approx = cv2.approxPolyDP(contour, 0.02 * peri, True)
        if len(approx) == 4:
            x, y, w, h = cv2.boundingRect(approx)
            if h == 0:
                continue
            aspect = w / float(h)
            if 1.6 <= aspect <= 6.5 and w >= 60 and h >= 20:
                pad_x = max(4, int(w * 0.03))
                pad_y = max(4, int(h * 0.05))
                x1 = max(0, x - pad_x)
                y1 = max(0, y - pad_y)
                x2 = min(w_img, x + w + pad_x)
                y2 = min(h_img, y + h + pad_y)
                return gray[y1:y2, x1:x2]
    return None


def preprocess_image_for_ocr(image_path):
    """
    OpenCV preprocessing pipeline producing multiple candidate views
    to handle varying resolutions and lighting conditions:
    1. Normalized grayscale
    2. CLAHE contrast-enhanced grayscale (handles shadows / uneven lighting)
    3. Cropped rectangular plate ROI (if confidently detected)
    4. Adaptive-thresholded high-contrast view
    """
    img = cv2.imread(image_path)
    if img is None:
        logger.error(f"Unable to read image at path: {image_path}")
        return None

    img = _resize_for_ocr(img)
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)

    # CLAHE for uneven lighting / glare / dark conditions
    clahe = cv2.createCLAHE(clipLimit=2.5, tileGridSize=(8, 8))
    enhanced = clahe.apply(gray)
    denoised = cv2.bilateralFilter(enhanced, 9, 15, 15)

    cropped = _detect_plate_crop(denoised)

    # High-contrast adaptive threshold variant for low-contrast plates
    blur = cv2.GaussianBlur(denoised, (3, 3), 0)
    thresh = cv2.adaptiveThreshold(
        blur, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY, 31, 10
    )

    variants = []
    if cropped is not None:
        variants.append(("cropped", _resize_for_ocr(cropped)))
        variants.append(("cropped_clahe", _resize_for_ocr(clahe.apply(cropped))))
    variants.append(("enhanced", denoised))
    variants.append(("gray", gray))
    variants.append(("adaptive_thresh", thresh))

    return variants


def _combine_ocr_boxes(results):
    """
    Builds plate candidates from individual EasyOCR detections as well as
    spatially sorted (top-to-bottom, left-to-right) multi-box combinations
    to support two-line or segmented truck plates.
    """
    filtered = []
    for bbox, text, prob in results:
        clean_token = re.sub(r"[^A-Za-z0-9]", "", text).upper()
        if not clean_token or clean_token == "IND" or prob < 0.15:
            continue
        ys = [pt[1] for pt in bbox]
        xs = [pt[0] for pt in bbox]
        cx = sum(xs) / len(xs)
        cy = sum(ys) / len(ys)
        h = max(ys) - min(ys)
        filtered.append({
            "text": text,
            "token": clean_token,
            "prob": float(prob),
            "cx": cx,
            "cy": cy,
            "h": max(h, 1.0),
        })

    if not filtered:
        return []

    candidates = []

    # 1. Single-box candidates
    for item in filtered:
        formatted = clean_and_format_plate(item["text"])
        if formatted:
            candidates.append((formatted, item["text"], item["prob"]))

    # 2. Sort top-to-bottom (row tolerance = half median box height), then left-to-right
    median_h = float(np.median([f["h"] for f in filtered]))
    row_tol = max(12.0, median_h * 0.6)
    sorted_items = sorted(filtered, key=lambda it: (round(it["cy"] / row_tol), it["cx"]))

    joined_text = " ".join(it["text"] for it in sorted_items)
    joined_formatted = clean_and_format_plate(joined_text)
    if joined_formatted:
        avg_prob = sum(it["prob"] for it in sorted_items) / len(sorted_items)
        candidates.append((joined_formatted, joined_text, avg_prob))

    # 3. Sliding window of 2..4 adjacent boxes (in case extra sticker text is present)
    n = len(sorted_items)
    for win in range(2, min(5, n + 1)):
        for start in range(0, n - win + 1):
            chunk = sorted_items[start : start + win]
            chunk_text = " ".join(it["text"] for it in chunk)
            formatted = clean_and_format_plate(chunk_text)
            if formatted:
                avg_prob = sum(it["prob"] for it in chunk) / len(chunk)
                candidates.append((formatted, chunk_text, avg_prob))

    # Score boost for known Indian state codes
    scored = []
    for formatted, raw, prob in candidates:
        state_bonus = 0.15 if formatted[:2] in VALID_INDIAN_STATE_CODES else 0.0
        scored.append((prob + state_bonus, prob, formatted, raw))

    scored.sort(key=lambda x: x[0], reverse=True)
    return scored


def extract_plate_number(image_path):
    """
    Extracts and validates an Indian license plate from an image using
    OpenCV preprocessing and EasyOCR multi-variant recognition.
    """
    if not image_path or not os.path.exists(image_path):
        return {
            "success": False,
            "plate_number": None,
            "raw_text": None,
            "confidence": 0.0,
            "error": "Uploaded image file could not be found.",
        }

    try:
        variants = preprocess_image_for_ocr(image_path)
        if not variants:
            return {
                "success": False,
                "plate_number": None,
                "raw_text": None,
                "confidence": 0.0,
                "error": "Unreadable or corrupted image file. Please upload a valid JPG or PNG image.",
            }

        reader = get_ocr_reader()
        if reader is None:
            return {
                "success": False,
                "plate_number": None,
                "raw_text": None,
                "confidence": 0.0,
                "error": "OCR engine is unavailable on the server. Please enter the plate number manually.",
            }

        best_match = None
        all_raw_texts = []

        for variant_name, target_img in variants:
            try:
                results = reader.readtext(
                    target_img,
                    detail=1,
                    allowlist="ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 -",
                )
            except Exception as ocr_err:
                logger.warning(f"EasyOCR failed on variant '{variant_name}': {ocr_err}")
                continue

            if not results:
                continue

            all_raw_texts.extend(t for _, t, p in results if p >= 0.15)
            scored = _combine_ocr_boxes(results)
            if scored:
                top_score, top_prob, formatted, raw_text = scored[0]
                if best_match is None or top_score > best_match[0]:
                    best_match = (top_score, top_prob, formatted, raw_text, variant_name)
                # High-confidence valid state-code hit -> return early
                if top_prob >= 0.70 and formatted[:2] in VALID_INDIAN_STATE_CODES:
                    break

        if best_match:
            _, top_prob, formatted, raw_text, variant_name = best_match
            logger.info(f"OCR matched '{formatted}' (raw='{raw_text}', conf={top_prob:.2f}, view={variant_name})")
            return {
                "success": True,
                "plate_number": formatted,
                "raw_text": raw_text,
                "confidence": round(float(top_prob), 4),
                "error": None,
            }

        raw_preview = " ".join(all_raw_texts)[:80] if all_raw_texts else None
        return {
            "success": False,
            "plate_number": None,
            "raw_text": raw_preview,
            "confidence": 0.0,
            "error": (
                "No valid Indian license plate could be read from the image. "
                "Try a clearer, well-lit image or enter the registration number manually."
            ),
        }

    except Exception as e:
        logger.error(f"OCR Processing Exception: {str(e)}")
        return {
            "success": False,
            "plate_number": None,
            "raw_text": None,
            "confidence": 0.0,
            "error": f"OCR processing failed: {str(e)}",
        }
