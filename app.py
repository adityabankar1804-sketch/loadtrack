import os
import re
import sys
import csv
import io
import uuid
import secrets
import logging
from datetime import datetime, timezone
from functools import wraps

from dotenv import load_dotenv
from flask import (
    Flask,
    Response,
    g,
    jsonify,
    redirect,
    request,
    send_file,
    send_from_directory,
    session,
    url_for,
)
from flask_cors import CORS
from itsdangerous import BadSignature, SignatureExpired, URLSafeTimedSerializer
import openpyxl
from sqlalchemy import func, text
from sqlalchemy.orm import joinedload
from werkzeug.security import check_password_hash
from werkzeug.utils import secure_filename

# Ensure backend directory is in path
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
if BASE_DIR not in sys.path:
    sys.path.append(BASE_DIR)

load_dotenv(os.path.join(BASE_DIR, ".env"))

from models import Challan, Officer, OfficerNotification, Scan, Vehicle, db
from composite_score import classify, composite_score, deviation_pct
from ocr import clean_and_format_plate, extract_plate_number
from challan_engine import process_overload
from sensors import (
    read_axle,
    read_clearance,
    read_dimensions,
    read_height,
    read_shape_match,
)

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO"),
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("loadtrack.app")

# Persistent storage paths
DATA_DIR = os.path.abspath(os.getenv("DATA_DIR", BASE_DIR))
os.makedirs(DATA_DIR, exist_ok=True)

UPLOAD_FOLDER = os.path.abspath(os.getenv("UPLOAD_FOLDER", os.path.join(DATA_DIR, "uploads")))
SAMPLE_FOLDER = os.path.join(BASE_DIR, "sample_images")
os.makedirs(UPLOAD_FOLDER, exist_ok=True)
os.makedirs(SAMPLE_FOLDER, exist_ok=True)

ALLOWED_EXTENSIONS = {"jpg", "jpeg", "png", "webp", "bmp"}
MAX_UPLOAD_MB = int(os.getenv("MAX_UPLOAD_MB", "5"))
TOKEN_MAX_AGE_SECONDS = int(os.getenv("OFFICER_TOKEN_TTL_SECONDS", "43200"))  # 12 hours

FRONTEND_DIR = os.path.abspath(os.path.join(BASE_DIR, "..", "frontend"))

app = Flask(__name__, static_folder=FRONTEND_DIR, static_url_path="")

env_secret = os.getenv("SECRET_KEY", "").strip()
if not env_secret:
    env_secret = secrets.token_hex(32)
    logger.warning(
        "SECRET_KEY is not set in environment; generated an ephemeral secret key. "
        "Set SECRET_KEY in production so sessions and tokens persist across restarts."
    )
app.config["SECRET_KEY"] = env_secret

# Database configuration (supports PostgreSQL via DATABASE_URL or persistent SQLite)
database_url = os.getenv("DATABASE_URL", "").strip()
if database_url.startswith("postgres://"):
    database_url = database_url.replace("postgres://", "postgresql://", 1)
if not database_url:
    sqlite_path = os.path.join(DATA_DIR, "loadtrack.db")
    database_url = f"sqlite:///{sqlite_path}"

app.config["SQLALCHEMY_DATABASE_URI"] = database_url
app.config["SQLALCHEMY_TRACK_MODIFICATIONS"] = False
app.config["SQLALCHEMY_ENGINE_OPTIONS"] = {"pool_pre_ping": True}
app.config["UPLOAD_FOLDER"] = UPLOAD_FOLDER
app.config["SAMPLE_FOLDER"] = SAMPLE_FOLDER
app.config["MAX_CONTENT_LENGTH"] = MAX_UPLOAD_MB * 1024 * 1024
app.config["SESSION_COOKIE_HTTPONLY"] = True
app.config["SESSION_COOKIE_SAMESITE"] = os.getenv("SESSION_COOKIE_SAMESITE", "Lax")
app.config["SESSION_COOKIE_SECURE"] = os.getenv("SESSION_COOKIE_SECURE", "false").lower() == "true"

# CORS configuration
cors_origins_raw = os.getenv("CORS_ORIGINS", "").strip()
if cors_origins_raw:
    allowed_origins = [o.strip() for o in cors_origins_raw.split(",") if o.strip()]
    CORS(app, resources={r"/api/*": {"origins": allowed_origins}}, supports_credentials=True)
else:
    CORS(app)

db.init_app(app)


def _ensure_sqlite_migrations():
    """Adds newly introduced columns on pre-existing SQLite databases without dropping data."""
    if not database_url.startswith("sqlite:///"):
        return
    try:
        cols = {row[1] for row in db.session.execute(text("PRAGMA table_info(scans)")).fetchall()}
        if "sms_status" not in cols:
            db.session.execute(text("ALTER TABLE scans ADD COLUMN sms_status VARCHAR(40) DEFAULT 'none'"))
            db.session.commit()
    except Exception as exc:
        db.session.rollback()
        logger.warning(f"SQLite schema check note: {exc}")


with app.app_context():
    db.create_all()
    _ensure_sqlite_migrations()
    if os.getenv("AUTO_SEED", "false").lower() == "true":
        from seed_data import seed_if_empty

        if seed_if_empty():
            logger.info("AUTO_SEED enabled: populated empty database with initial dataset.")


SCAN_LOG_COLUMNS = [
    "id",
    "timestamp",
    "toll_plaza",
    "plate",
    "model",
    "owner",
    "registered_gvw",
    "actual_weight",
    "weight_pct",
    "axle_count",
    "axle_pct",
    "length_mm",
    "length_pct",
    "height_mm",
    "height_pct",
    "volume_m3",
    "volume_pct",
    "cnn_shape_match",
    "composite_score",
    "classification",
    "offence_level",
    "penalty_amount",
    "challan_status",
    "sms_status",
    "officer_status",
]


# ---------------- HELPERS & VALIDATION ----------------


def _get_token_serializer():
    return URLSafeTimedSerializer(app.config["SECRET_KEY"], salt="loadtrack-officer-auth")


def generate_officer_token(officer):
    return _get_token_serializer().dumps({"officer_id": officer.id, "badge_id": officer.badge_id})


def verify_officer_token(token):
    try:
        payload = _get_token_serializer().loads(token, max_age=TOKEN_MAX_AGE_SECONDS)
        officer_id = payload.get("officer_id")
        if officer_id:
            return db.session.get(Officer, officer_id)
    except (BadSignature, SignatureExpired, Exception):
        return None
    return None


def get_authenticated_officer():
    auth_header = request.headers.get("Authorization", "").strip()
    if auth_header.lower().startswith("bearer "):
        token = auth_header[7:].strip()
        officer = verify_officer_token(token)
        if officer:
            return officer

    officer_id = session.get("officer_id")
    if officer_id:
        return db.session.get(Officer, officer_id)
    return None


def officer_required(f):
    @wraps(f)
    def decorated(*args, **kwargs):
        officer = get_authenticated_officer()
        if not officer:
            return jsonify({"success": False, "error": "Officer authentication required."}), 401
        g.current_officer = officer
        return f(*args, **kwargs)

    return decorated


def allowed_file(filename):
    return "." in filename and filename.rsplit(".", 1)[1].lower() in ALLOWED_EXTENSIONS


def normalize_plate_display(raw_plate):
    if not raw_plate:
        return ""
    cleaned = clean_and_format_plate(raw_plate)
    if cleaned:
        return cleaned
    return re.sub(r"\s+", " ", raw_plate.strip().upper())


def normalize_plate_compact(raw_plate):
    return re.sub(r"[^A-Z0-9]", "", (raw_plate or "").upper())


def find_vehicle_by_plate(raw_plate):
    compact = normalize_plate_compact(raw_plate)
    if not compact:
        return None
    formatted = normalize_plate_display(raw_plate)
    vehicle = Vehicle.query.filter_by(plate_number=formatted).first()
    if vehicle:
        return vehicle
    return Vehicle.query.filter(
        func.replace(func.upper(Vehicle.plate_number), " ", "") == compact
    ).first()


def recalculate_vehicle_status(vehicle):
    if not vehicle:
        return
    escalated_count = Challan.query.filter(
        Challan.vehicle_id == vehicle.id,
        Challan.status.in_(["escalated", "seizure_ordered"]),
    ).count()
    first_offense_count = Challan.query.filter(
        Challan.vehicle_id == vehicle.id,
        Challan.status == "pending_rto_verification",
    ).count()

    if escalated_count > 0:
        vehicle.status = "escalated"
    elif first_offense_count > 0:
        vehicle.status = "1st_offense"
    else:
        vehicle.status = "compliant"


def notify_officers_for_scan(scan, vehicle, message):
    try:
        officers = Officer.query.filter(Officer.jurisdiction_area == scan.toll_plaza).all()
        if not officers:
            officers = Officer.query.all()

        for officer in officers:
            existing = OfficerNotification.query.filter_by(officer_id=officer.id, scan_id=scan.id).first()
            if not existing:
                notif = OfficerNotification(
                    officer_id=officer.id,
                    vehicle_id=vehicle.id,
                    scan_id=scan.id,
                    message=message,
                    is_read=False,
                    status="pending_inspection",
                )
                db.session.add(notif)
        db.session.commit()
    except Exception as err:
        db.session.rollback()
        logger.error(f"Error creating officer notification: {err}")


def fetch_all_scan_logs():
    scans = (
        Scan.query.options(
            joinedload(Scan.vehicle),
            joinedload(Scan.challan),
            joinedload(Scan.notifications),
        )
        .order_by(Scan.timestamp.desc(), Scan.id.desc())
        .all()
    )
    rows = []
    for s in scans:
        v = s.vehicle
        c = s.challan
        latest_notif = max(s.notifications, key=lambda n: n.id) if s.notifications else None
        rows.append(
            {
                "id": s.id,
                "timestamp": s.timestamp.isoformat() if s.timestamp else "",
                "toll_plaza": s.toll_plaza,
                "plate": v.plate_number if v else "",
                "model": v.model_name if v else "",
                "owner": v.owner_name if v else "",
                "registered_gvw": v.certified_capacity_kg if v else 0,
                "actual_weight": s.actual_weight_kg,
                "weight_pct": round(s.weight_deviation_pct if s.weight_deviation_pct is not None else s.load_percentage, 1),
                "axle_count": s.measured_axle_count or 0,
                "axle_pct": round(s.axle_deviation_pct or 100.0, 1),
                "length_mm": s.measured_length_mm or 0,
                "length_pct": round(s.length_deviation_pct or 100.0, 1),
                "height_mm": s.measured_height_mm or 0,
                "height_pct": round(s.height_deviation_pct or 100.0, 1),
                "volume_m3": round(s.measured_volume_m3 or 0.0, 2),
                "volume_pct": round(s.volume_deviation_pct or 100.0, 1),
                "cnn_shape_match": round(s.camera_shape_match_pct or 0.0, 1),
                "composite_score": round(s.composite_score, 1),
                "classification": s.classification,
                "offence_level": c.offense_number if c else 0,
                "penalty_amount": c.fine_amount if c else 0,
                "challan_status": c.status if c else "none",
                "sms_status": s.sms_status or "none",
                "officer_status": latest_notif.status if latest_notif else "none",
            }
        )
    return rows


# ---------------- GLOBAL ERROR HANDLERS ----------------


@app.errorhandler(400)
def handle_bad_request(err):
    if request.path.startswith("/api/"):
        return jsonify({"success": False, "error": "Bad request."}), 400
    return err


@app.errorhandler(404)
def handle_not_found(err):
    if request.path.startswith("/api/"):
        return jsonify({"success": False, "error": "API endpoint not found."}), 404
    return err


@app.errorhandler(413)
def handle_file_too_large(err):
    return jsonify({"success": False, "error": f"Uploaded image exceeds maximum size of {MAX_UPLOAD_MB}MB."}), 413


@app.errorhandler(500)
def handle_internal_error(err):
    logger.exception("Unhandled server error")
    if request.path.startswith("/api/"):
        return jsonify({"success": False, "error": "Internal server error."}), 500
    return "Internal Server Error", 500


# ---------------- STATIC FRONTEND ROUTES ----------------


@app.route("/")
def serve_frontend():
    return send_from_directory(app.static_folder, "index.html")


@app.route("/rto-app/")
@app.route("/rto-app/index.html")
def serve_rto_app():
    rto_path = os.path.join(app.static_folder, "rto-app")
    return send_from_directory(rto_path, "index.html")


@app.route("/rto-app/<path:filename>")
def serve_rto_static(filename):
    rto_path = os.path.join(app.static_folder, "rto-app")
    return send_from_directory(rto_path, filename)


@app.route("/api/assets/rto-reference-truck.svg")
def serve_reference_truck_svg():
    svg = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 200">
  <rect width="420" height="200" fill="#111418"/>
  <rect x="20" y="155" width="380" height="8" rx="4" fill="#2b313a"/>
  <rect x="45" y="55" width="235" height="90" rx="6" fill="#232830" stroke="#ffc933" stroke-width="3"/>
  <rect x="285" y="78" width="85" height="67" rx="8" fill="#2e3540" stroke="#ffc933" stroke-width="3"/>
  <rect x="302" y="88" width="52" height="28" rx="4" fill="#0d1117" stroke="#48505a" stroke-width="2"/>
  <circle cx="95" cy="150" r="18" fill="#181b1e" stroke="#9aa5b1" stroke-width="5"/>
  <circle cx="235" cy="150" r="18" fill="#181b1e" stroke="#9aa5b1" stroke-width="5"/>
  <circle cx="330" cy="150" r="18" fill="#181b1e" stroke="#9aa5b1" stroke-width="5"/>
  <text x="162" y="104" text-anchor="middle" fill="#ffc933" font-family="monospace" font-size="14" font-weight="bold">RTO BASELINE SPEC</text>
</svg>"""
    return Response(svg, mimetype="image/svg+xml")


# ---------------- HEALTH CHECK ----------------


@app.route("/api/health", methods=["GET"])
def health_check():
    try:
        db.session.execute(text("SELECT 1"))
        return jsonify({"success": True, "status": "ok", "database": "connected"}), 200
    except Exception as exc:
        logger.error(f"Health check failed: {exc}")
        return jsonify({"success": False, "status": "error", "database": "disconnected"}), 500


# ---------------- SCAN & WEIGHBRIDGE ENDPOINTS ----------------


@app.route("/api/scan", methods=["POST"])
def scan_vehicle():
    saved_upload_path = None
    try:
        data = request.form if request.form else (request.get_json(silent=True) or {})

        toll_plaza = str(data.get("toll_plaza", "Kharegaon Toll Plaza")).strip() or "Kharegaon Toll Plaza"
        manual_plate = str(data.get("plate_number", "")).strip()
        sim_mode = str(data.get("simulation_mode", "normal")).strip() or "normal"
        if sim_mode not in {"normal", "modification", "overload", "underload"}:
            sim_mode = "normal"

        def parse_int(key):
            try:
                val = data.get(key)
                if val is not None and str(val).strip() != "":
                    return int(float(val))
            except (ValueError, TypeError):
                pass
            return None

        # Weighbridge weight MUST come from real input (never fabricate fake weight)
        actual_weight = parse_int("weight")
        if actual_weight is None or actual_weight < 500 or actual_weight > 200000:
            return jsonify(
                {
                    "success": False,
                    "error": "Valid weighbridge scale weight (500 to 200,000 kg) is required.",
                }
            ), 400

        plate_detected = None
        raw_ocr_text = None
        ocr_confidence = 0.0
        ocr_error = None
        image_url = None

        if "image" in request.files and request.files["image"].filename:
            file = request.files["image"]
            if not allowed_file(file.filename):
                return jsonify(
                    {
                        "success": False,
                        "error": "Unsupported image format. Please upload a JPG, PNG, WEBP, or BMP image.",
                    }
                ), 400

            safe_name = secure_filename(file.filename) or "plate.jpg"
            unique_name = f"{uuid.uuid4().hex[:10]}_{safe_name}"
            saved_upload_path = os.path.join(app.config["UPLOAD_FOLDER"], unique_name)
            file.save(saved_upload_path)

            ocr_res = extract_plate_number(saved_upload_path)
            if ocr_res.get("success"):
                plate_detected = ocr_res.get("plate_number")
                raw_ocr_text = ocr_res.get("raw_text")
                ocr_confidence = ocr_res.get("confidence", 0.0)
            else:
                raw_ocr_text = ocr_res.get("raw_text")
                ocr_error = ocr_res.get("error")

            image_url = f"/api/uploads/{unique_name}"

        elif data.get("sample_filename"):
            sample_fn = secure_filename(str(data.get("sample_filename")))
            filepath = os.path.join(app.config["SAMPLE_FOLDER"], sample_fn)
            if not os.path.exists(filepath):
                return jsonify({"success": False, "error": f"Sample image '{sample_fn}' not found."}), 404

            ocr_res = extract_plate_number(filepath)
            if ocr_res.get("success"):
                plate_detected = ocr_res.get("plate_number")
                raw_ocr_text = ocr_res.get("raw_text")
                ocr_confidence = ocr_res.get("confidence", 0.0)
            else:
                raw_ocr_text = ocr_res.get("raw_text")
                ocr_error = ocr_res.get("error")

            image_url = f"/api/samples/{sample_fn}"

        formatted_manual = normalize_plate_display(manual_plate) if manual_plate else None
        final_plate = plate_detected or formatted_manual

        if not final_plate:
            if saved_upload_path and os.path.exists(saved_upload_path):
                os.remove(saved_upload_path)
            return jsonify(
                {
                    "success": False,
                    "error": ocr_error or "License plate could not be detected from the image and no manual plate was entered.",
                    "ocr": {
                        "detected_plate": None,
                        "raw_text": raw_ocr_text,
                        "confidence": 0.0,
                        "error": ocr_error,
                    },
                }
            ), 422

        # Match against registered RTO vehicle database
        vehicle = find_vehicle_by_plate(final_plate)
        if not vehicle:
            if saved_upload_path and os.path.exists(saved_upload_path):
                os.remove(saved_upload_path)
            return jsonify(
                {
                    "success": False,
                    "code": "VEHICLE_NOT_REGISTERED",
                    "detected_plate": final_plate,
                    "ocr": {
                        "detected_plate": plate_detected,
                        "raw_text": raw_ocr_text,
                        "confidence": round(ocr_confidence, 2) if ocr_confidence else 0.0,
                        "error": ocr_error,
                    },
                    "error": (
                        f"Vehicle '{final_plate}' is not registered in the RTO database. "
                        "Please register the vehicle first to verify against certified GVW."
                    ),
                }
            ), 404

        # Auxiliary sensor readings (accept explicit sensor values or simulate auxiliary dimensions)
        provided_axles = parse_int("measured_axle_count")
        measured_axles = (
            provided_axles
            if (provided_axles and 2 <= provided_axles <= 14)
            else read_axle(vehicle.certified_axle_count, sim_mode)
        )

        provided_l = parse_int("measured_length_mm")
        provided_w = parse_int("measured_width_mm")
        if provided_l and provided_w and provided_l > 0 and provided_w > 0:
            measured_l, measured_w = provided_l, provided_w
        else:
            measured_l, measured_w = read_dimensions(vehicle.certified_length_mm, vehicle.certified_width_mm, sim_mode)

        provided_h = parse_int("measured_height_mm")
        measured_h = (
            provided_h
            if (provided_h and provided_h > 0)
            else read_height(vehicle.certified_height_mm, sim_mode)
        )

        measured_volume = round((measured_l * measured_w * measured_h) / 1e9, 2)
        weight_dev = deviation_pct(actual_weight, vehicle.certified_capacity_kg)
        measured_clearance = read_clearance(300, weight_dev)

        is_mod_sim = (
            sim_mode == "modification"
            or measured_axles != vehicle.certified_axle_count
            or measured_h > vehicle.certified_height_mm * 1.15
        )
        shape_match_pct = read_shape_match(is_modified=is_mod_sim)

        deviations = {
            "weight": weight_dev,
            "axle": deviation_pct(measured_axles, vehicle.certified_axle_count),
            "length": deviation_pct(measured_l, vehicle.certified_length_mm),
            "width": deviation_pct(measured_w, vehicle.certified_width_mm),
            "height": deviation_pct(measured_h, vehicle.certified_height_mm),
            "volume": deviation_pct(measured_volume, vehicle.certified_volume_m3),
        }

        score = composite_score(deviations)
        classification = classify(score, deviations)
        modification_flag = classification == "overload_modification_flag"

        scan = Scan(
            vehicle_id=vehicle.id,
            timestamp=datetime.now(timezone.utc).replace(tzinfo=None),
            actual_weight_kg=actual_weight,
            measured_length_mm=measured_l,
            measured_width_mm=measured_w,
            measured_height_mm=measured_h,
            measured_axle_count=measured_axles,
            measured_volume_m3=measured_volume,
            measured_ground_clearance_mm=measured_clearance,
            camera_shape_match_pct=shape_match_pct,
            load_percentage=weight_dev,
            weight_deviation_pct=deviations["weight"],
            axle_deviation_pct=deviations["axle"],
            length_deviation_pct=deviations["length"],
            height_deviation_pct=deviations["height"],
            width_deviation_pct=deviations["width"],
            volume_deviation_pct=deviations["volume"],
            composite_score=score,
            classification=classification,
            modification_flag=modification_flag,
            recheck_flag=False,
            image_url=image_url,
            sms_status="none",
            toll_plaza=toll_plaza,
        )
        db.session.add(scan)
        db.session.commit()

        challan_data = None
        if classification in ["overload", "overload_modification_flag"]:
            challan = process_overload(scan, vehicle)
            challan_dict = challan.to_dict()
            sms_info = getattr(challan, "sms_dispatch", None)
            if sms_info:
                challan_dict["sms_dispatch"] = sms_info
                scan.sms_status = str(sms_info.get("mode") or ("sent" if sms_info.get("sent") else "failed"))
                db.session.commit()
            challan_data = challan_dict

            msg = f"OVERLOAD/MODIFICATION FLAGGED: Vehicle {vehicle.plate_number} composite score {score}% at {toll_plaza}."
            notify_officers_for_scan(scan, vehicle, msg)

        return jsonify(
            {
                "success": True,
                "scan": scan.to_dict(),
                "vehicle": vehicle.to_dict(),
                "classification": classification,
                "composite_score": score,
                "load_percentage": round(weight_dev, 1),
                "deviations": deviations,
                "modification_flag": modification_flag,
                "ocr": {
                    "detected_plate": plate_detected,
                    "raw_text": raw_ocr_text,
                    "confidence": round(ocr_confidence, 2) if ocr_confidence else 0.0,
                    "image_url": image_url,
                    "error": ocr_error,
                },
                "challan": challan_data,
            }
        ), 200

    except Exception as e:
        db.session.rollback()
        logger.exception("Error processing scan")
        return jsonify({"success": False, "error": f"Internal scan error: {str(e)}"}), 500


@app.route("/api/scans", methods=["GET"])
def get_scans():
    limit = min(max(request.args.get("limit", 50, type=int), 1), 200)
    scans = Scan.query.order_by(Scan.timestamp.desc(), Scan.id.desc()).limit(limit).all()
    return jsonify({"success": True, "scans": [s.to_dict() for s in scans]}), 200


@app.route("/api/scan/<int:scan_id>/recheck", methods=["POST"])
def flag_scan_recheck(scan_id):
    scan = db.session.get(Scan, scan_id)
    if not scan:
        return jsonify({"success": False, "error": f"Scan #{scan_id} not found."}), 404

    if scan.recheck_flag:
        return jsonify(
            {
                "success": True,
                "message": f"Scan #{scan_id} is already flagged for officer review.",
                "scan": scan.to_dict(),
            }
        ), 200

    scan.recheck_flag = True
    db.session.commit()

    vehicle = scan.vehicle
    msg = f"MANUAL RE-CHECK REQUEST: Toll Operator requested review for Vehicle {vehicle.plate_number} (Scan #{scan.id})."
    notify_officers_for_scan(scan, vehicle, msg)

    return jsonify(
        {
            "success": True,
            "message": f"Scan #{scan_id} successfully flagged for human officer review.",
            "scan": scan.to_dict(),
        }
    ), 200


# ---------------- VEHICLE REGISTRATION & MANAGEMENT ----------------


def _validate_vehicle_payload(data, is_update=False):
    errors = []
    cleaned = {}

    if not is_update:
        plate_raw = str(data.get("plate_number", "")).strip()
        formatted_plate = normalize_plate_display(plate_raw)
        if not formatted_plate or len(normalize_plate_compact(formatted_plate)) < 6:
            errors.append("Valid license plate number is required (e.g. MH 20 BT 4471).")
        else:
            cleaned["plate_number"] = formatted_plate

    for field, label in [("model_name", "Model name"), ("manufacturer", "Manufacturer"), ("owner_name", "Owner name")]:
        if not is_update or field in data:
            val = str(data.get(field, "")).strip()
            if not val or len(val) < 2:
                errors.append(f"{label} is required.")
            else:
                cleaned[field] = val[:100]

    if not is_update or "owner_phone" in data:
        phone = re.sub(r"[\s\-()]", "", str(data.get("owner_phone", "")).strip())
        if not re.fullmatch(r"\+?[0-9]{10,15}", phone):
            errors.append("Valid owner phone number (10-15 digits, e.g. +919820112233) is required.")
        else:
            cleaned["owner_phone"] = phone

    int_specs = [
        ("certified_capacity_kg", "Certified capacity (GVW kg)", 1000, 150000, not is_update, None),
        ("certified_length_mm", "Certified length (mm)", 2000, 30000, False, 10500),
        ("certified_width_mm", "Certified width (mm)", 1000, 5000, False, 2500),
        ("certified_height_mm", "Certified height (mm)", 1000, 6000, False, 3800),
        ("certified_axle_count", "Certified axle count", 2, 12, False, 3),
    ]
    for field, label, low, high, required, default_val in int_specs:
        if field in data and str(data.get(field)).strip() != "":
            try:
                num = int(float(data.get(field)))
                if num < low or num > high:
                    errors.append(f"{label} must be between {low} and {high}.")
                else:
                    cleaned[field] = num
            except (ValueError, TypeError):
                errors.append(f"{label} must be a valid integer.")
        elif required:
            errors.append(f"{label} is required.")
        elif not is_update and default_val is not None:
            cleaned[field] = default_val

    return cleaned, errors


@app.route("/api/vehicles", methods=["GET"])
def get_vehicles():
    search = request.args.get("search", "").strip()
    query = Vehicle.query.order_by(Vehicle.id.desc())
    if search:
        like_term = f"%{search}%"
        query = query.filter(
            Vehicle.plate_number.ilike(like_term)
            | Vehicle.model_name.ilike(like_term)
            | Vehicle.owner_name.ilike(like_term)
        )
    vehicles = query.all()
    return jsonify({"success": True, "vehicles": [v.to_dict() for v in vehicles]}), 200


@app.route("/api/vehicles", methods=["POST"])
def register_vehicle():
    data = request.get_json(silent=True) or request.form or {}
    cleaned, errors = _validate_vehicle_payload(data, is_update=False)
    if errors:
        return jsonify({"success": False, "error": " ".join(errors)}), 400

    existing = find_vehicle_by_plate(cleaned["plate_number"])
    if existing:
        return jsonify(
            {
                "success": False,
                "error": f"Vehicle '{existing.plate_number}' is already registered.",
                "vehicle": existing.to_dict(),
            }
        ), 409

    vol = round(
        (cleaned["certified_length_mm"] * cleaned["certified_width_mm"] * cleaned["certified_height_mm"]) / 1e9,
        2,
    )
    vehicle = Vehicle(
        plate_number=cleaned["plate_number"],
        model_name=cleaned["model_name"],
        manufacturer=cleaned["manufacturer"],
        certified_capacity_kg=cleaned["certified_capacity_kg"],
        certified_length_mm=cleaned["certified_length_mm"],
        certified_width_mm=cleaned["certified_width_mm"],
        certified_height_mm=cleaned["certified_height_mm"],
        certified_axle_count=cleaned["certified_axle_count"],
        certified_volume_m3=vol,
        owner_name=cleaned["owner_name"],
        owner_phone=cleaned["owner_phone"],
        violation_count=0,
        status="compliant",
    )
    db.session.add(vehicle)
    db.session.commit()

    return jsonify(
        {
            "success": True,
            "message": f"Vehicle {vehicle.plate_number} registered successfully.",
            "vehicle": vehicle.to_dict(),
        }
    ), 201


@app.route("/api/vehicles/<plate>", methods=["GET"])
def get_vehicle_detail(plate):
    vehicle = find_vehicle_by_plate(plate)
    if not vehicle:
        return jsonify({"success": False, "error": f"Vehicle with plate '{plate}' not found."}), 404

    scans = Scan.query.filter_by(vehicle_id=vehicle.id).order_by(Scan.timestamp.desc()).all()
    challans = Challan.query.filter_by(vehicle_id=vehicle.id).order_by(Challan.created_at.desc()).all()

    return jsonify(
        {
            "success": True,
            "vehicle": vehicle.to_dict(),
            "scans": [s.to_dict() for s in scans],
            "challans": [c.to_dict() for c in challans],
        }
    ), 200


@app.route("/api/vehicles/<plate>", methods=["PUT"])
def update_vehicle(plate):
    vehicle = find_vehicle_by_plate(plate)
    if not vehicle:
        return jsonify({"success": False, "error": f"Vehicle with plate '{plate}' not found."}), 404

    data = request.get_json(silent=True) or request.form or {}
    cleaned, errors = _validate_vehicle_payload(data, is_update=True)
    if errors:
        return jsonify({"success": False, "error": " ".join(errors)}), 400

    for key, val in cleaned.items():
        setattr(vehicle, key, val)

    vehicle.certified_volume_m3 = round(
        (vehicle.certified_length_mm * vehicle.certified_width_mm * vehicle.certified_height_mm) / 1e9,
        2,
    )
    db.session.commit()

    return jsonify(
        {
            "success": True,
            "message": f"Vehicle {vehicle.plate_number} updated successfully.",
            "vehicle": vehicle.to_dict(),
        }
    ), 200


# ---------------- CHALLANS & DASHBOARD ----------------


@app.route("/api/challans", methods=["GET"])
def get_challans():
    status_filter = request.args.get("status", "").strip()
    query = Challan.query.order_by(Challan.created_at.desc())
    if status_filter:
        query = query.filter(Challan.status == status_filter)
    challans = query.all()
    return jsonify({"success": True, "challans": [c.to_dict() for c in challans]}), 200


@app.route("/api/challans/<int:challan_id>/verify", methods=["POST"])
def verify_challan(challan_id):
    challan = db.session.get(Challan, challan_id)
    if not challan:
        return jsonify({"success": False, "error": f"Challan #{challan_id} not found."}), 404

    challan.status = "confirmed"
    challan.rto_verified_at = datetime.now(timezone.utc).replace(tzinfo=None)

    vehicle = db.session.get(Vehicle, challan.vehicle_id)
    recalculate_vehicle_status(vehicle)

    OfficerNotification.query.filter_by(scan_id=challan.scan_id).update(
        {"status": "confirmed", "is_read": True}
    )

    db.session.commit()

    return jsonify(
        {
            "success": True,
            "message": f"Challan #{challan_id} successfully verified by RTO.",
            "challan": challan.to_dict(),
            "vehicle": vehicle.to_dict() if vehicle else None,
        }
    ), 200


# ---------------- RTO OFFICER APP ENDPOINTS ----------------


@app.route("/api/officer/login", methods=["POST"])
def officer_login():
    data = request.get_json(silent=True) or request.form or {}
    badge_id = str(data.get("badge_id", "")).strip().upper()
    password = str(data.get("password", "")).strip()

    if not badge_id or not password:
        return jsonify({"success": False, "error": "Badge ID and password are required."}), 400

    officer = Officer.query.filter_by(badge_id=badge_id).first()
    if not officer or not check_password_hash(officer.password_hash, password):
        return jsonify({"success": False, "error": "Invalid Badge ID or Password."}), 401

    session["officer_id"] = officer.id
    session["badge_id"] = officer.badge_id
    token = generate_officer_token(officer)

    return jsonify(
        {
            "success": True,
            "message": f"Welcome {officer.name}!",
            "officer": officer.to_dict(),
            "session_token": token,
        }
    ), 200


@app.route("/api/officer/me", methods=["GET"])
@officer_required
def get_current_officer():
    return jsonify({"success": True, "officer": g.current_officer.to_dict()}), 200


@app.route("/api/officer/logout", methods=["POST"])
def officer_logout():
    session.pop("officer_id", None)
    session.pop("badge_id", None)
    return jsonify({"success": True, "message": "Successfully logged out."}), 200


@app.route("/api/officer/notifications", methods=["GET"])
@officer_required
def get_officer_notifications():
    notifications = (
        OfficerNotification.query.filter_by(officer_id=g.current_officer.id)
        .order_by(OfficerNotification.created_at.desc())
        .all()
    )
    unread_count = sum(1 for n in notifications if not n.is_read)

    return jsonify(
        {
            "success": True,
            "unread_count": unread_count,
            "notifications": [n.to_dict() for n in notifications],
        }
    ), 200


@app.route("/api/officer/notifications/<int:notif_id>/read", methods=["POST"])
@officer_required
def mark_notification_read(notif_id):
    notif = db.session.get(OfficerNotification, notif_id)
    if not notif:
        return jsonify({"success": False, "error": f"Notification #{notif_id} not found."}), 404
    if notif.officer_id != g.current_officer.id:
        return jsonify({"success": False, "error": "Access denied for this notification."}), 403

    notif.is_read = True
    db.session.commit()
    return jsonify({"success": True, "notification": notif.to_dict()}), 200


@app.route("/api/officer/inspections/<int:notif_id>", methods=["GET"])
@officer_required
def get_inspection_detail(notif_id):
    notif = db.session.get(OfficerNotification, notif_id)
    if not notif:
        return jsonify({"success": False, "error": f"Notification #{notif_id} not found."}), 404
    if notif.officer_id != g.current_officer.id:
        return jsonify({"success": False, "error": "Access denied for this inspection."}), 403

    scan = notif.scan_ref
    vehicle = notif.vehicle
    challan = scan.challan if scan else None

    registered_photo = "/api/assets/rto-reference-truck.svg"
    scan_photo = scan.image_url if (scan and scan.image_url) else registered_photo

    return jsonify(
        {
            "success": True,
            "notification": notif.to_dict(),
            "scan": scan.to_dict() if scan else None,
            "vehicle": vehicle.to_dict() if vehicle else None,
            "challan": challan.to_dict() if challan else None,
            "images": {
                "registered_rto_photo": registered_photo,
                "toll_camera_photo": scan_photo,
            },
        }
    ), 200


@app.route("/api/officer/inspections/<int:notif_id>/verify", methods=["POST"])
@officer_required
def confirm_inspection_violation(notif_id):
    notif = db.session.get(OfficerNotification, notif_id)
    if not notif:
        return jsonify({"success": False, "error": f"Notification #{notif_id} not found."}), 404
    if notif.officer_id != g.current_officer.id:
        return jsonify({"success": False, "error": "Access denied for this inspection."}), 403

    scan = notif.scan_ref
    vehicle = notif.vehicle

    if scan and scan.challan:
        challan = scan.challan
        challan.status = "confirmed"
        challan.rto_verified_at = datetime.now(timezone.utc).replace(tzinfo=None)
    elif scan and vehicle:
        challan = process_overload(scan, vehicle)
        challan.status = "confirmed"
        challan.rto_verified_at = datetime.now(timezone.utc).replace(tzinfo=None)
        sms_info = getattr(challan, "sms_dispatch", None)
        if sms_info:
            scan.sms_status = str(sms_info.get("mode", "simulated"))

    OfficerNotification.query.filter_by(scan_id=notif.scan_id).update(
        {"status": "confirmed", "is_read": True}
    )
    recalculate_vehicle_status(vehicle)
    db.session.commit()

    return jsonify(
        {
            "success": True,
            "message": f"Violation confirmed! Challan for vehicle {vehicle.plate_number if vehicle else ''} verified.",
            "notification": notif.to_dict(),
        }
    ), 200


@app.route("/api/officer/inspections/<int:notif_id>/dismiss", methods=["POST"])
@officer_required
def dismiss_inspection_violation(notif_id):
    notif = db.session.get(OfficerNotification, notif_id)
    if not notif:
        return jsonify({"success": False, "error": f"Notification #{notif_id} not found."}), 404
    if notif.officer_id != g.current_officer.id:
        return jsonify({"success": False, "error": "Access denied for this inspection."}), 403

    scan = notif.scan_ref
    vehicle = notif.vehicle

    OfficerNotification.query.filter_by(scan_id=notif.scan_id).update(
        {"status": "dismissed", "is_read": True}
    )

    if scan:
        scan.recheck_flag = False
        scan.classification = "false_positive"
        if scan.challan and scan.challan.status != "dismissed":
            scan.challan.status = "dismissed"
            if vehicle and (vehicle.violation_count or 0) > 0:
                vehicle.violation_count = max(0, vehicle.violation_count - 1)

    recalculate_vehicle_status(vehicle)
    db.session.commit()

    return jsonify(
        {
            "success": True,
            "message": f"Inspection #{notif_id} dismissed as false positive. No penalty applied.",
            "notification": notif.to_dict(),
        }
    ), 200


@app.route("/api/officer/history", methods=["GET"])
@officer_required
def get_officer_history():
    history = (
        OfficerNotification.query.filter(
            OfficerNotification.officer_id == g.current_officer.id,
            OfficerNotification.status.in_(["confirmed", "dismissed"]),
        )
        .order_by(OfficerNotification.created_at.desc())
        .all()
    )
    return jsonify({"success": True, "history": [h.to_dict() for h in history]}), 200


# ---------------- STATS & SAMPLE/UPLOAD FILES ----------------


@app.route("/api/stats", methods=["GET"])
def get_dashboard_stats():
    now_utc = datetime.now(timezone.utc).replace(tzinfo=None)
    start_of_utc_day = datetime(now_utc.year, now_utc.month, now_utc.day)

    scanned_today = Scan.query.filter(Scan.timestamp >= start_of_utc_day).count()
    total_scans = Scan.query.count()

    overloads_today = Scan.query.filter(
        Scan.timestamp >= start_of_utc_day,
        Scan.classification.in_(["overload", "overload_modification_flag"]),
    ).count()
    total_overloads = Scan.query.filter(
        Scan.classification.in_(["overload", "overload_modification_flag"])
    ).count()

    active_challans = Challan.query.filter(
        Challan.status.in_(["pending_rto_verification", "confirmed"])
    ).count()
    seizure_orders = Challan.query.filter(
        Challan.status.in_(["escalated", "seizure_ordered"])
    ).count()

    return jsonify(
        {
            "success": True,
            "stats": {
                "scanned_today": scanned_today,
                "total_scans": total_scans,
                "overloads_today": overloads_today,
                "total_overloads": total_overloads,
                "active_challans": active_challans,
                "seizure_orders": seizure_orders,
            },
        }
    ), 200


@app.route("/api/samples", methods=["GET"])
def list_sample_images():
    sample_dir = app.config["SAMPLE_FOLDER"]
    files = []
    if os.path.exists(sample_dir):
        for f in sorted(os.listdir(sample_dir)):
            if f.lower().endswith((".jpg", ".jpeg", ".png")):
                plate_formatted = f.rsplit(".", 1)[0].replace("_", " ")
                files.append({"filename": f, "plate": plate_formatted, "url": f"/api/samples/{f}"})
    return jsonify({"success": True, "samples": files}), 200


@app.route("/api/uploads/<filename>")
def serve_upload(filename):
    safe = secure_filename(filename)
    return send_from_directory(app.config["UPLOAD_FOLDER"], safe)


@app.route("/api/samples/<filename>")
def serve_sample(filename):
    safe = secure_filename(filename)
    return send_from_directory(app.config["SAMPLE_FOLDER"], safe)


# ---------------- ADMIN LIVE VIEW & EXPORTS ----------------


def admin_required(f):
    @wraps(f)
    def decorated(*args, **kwargs):
        if not session.get("admin_authenticated"):
            if request.path.startswith("/admin/api/"):
                return jsonify({"success": False, "error": "Unauthorized"}), 401
            return redirect(url_for("admin_page"))
        return f(*args, **kwargs)

    return decorated


@app.route("/admin", methods=["GET", "POST"])
def admin_page():
    expected_pw = os.getenv("ADMIN_PASSWORD", "").strip()
    error = ""
    if request.method == "POST":
        if not expected_pw:
            error = "Admin login is disabled until ADMIN_PASSWORD is configured in environment."
        else:
            password = request.form.get("password", "")
            if password == expected_pw:
                session["admin_authenticated"] = True
                return redirect(url_for("admin_page"))
            error = "Invalid admin password."

    if not session.get("admin_authenticated"):
        err_html = f'<p style="color:#f87171;margin:0 0 12px;font-size:13px;">{error}</p>' if error else ""
        return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>LOAD TRACK Admin Login</title>
<style>
  body {{ margin:0; font-family:system-ui,-apple-system,sans-serif; background:#0b0f14; color:#e5e7eb; display:flex; align-items:center; justify-content:center; min-height:100vh; padding:16px; }}
  .card {{ background:#141a22; border:1px solid #26303d; border-radius:8px; padding:24px; width:100%; max-width:340px; }}
  h2 {{ margin:0 0 16px; font-size:18px; color:#facc15; }}
  input {{ width:100%; box-sizing:border-box; padding:10px; border-radius:6px; border:1px solid #334155; background:#0b0f14; color:#e5e7eb; margin-bottom:12px; }}
  button {{ width:100%; padding:10px; border:none; border-radius:6px; background:#facc15; color:#0b0f14; font-weight:700; cursor:pointer; }}
</style>
</head>
<body>
  <form class="card" method="POST" action="/admin">
    <h2>LOAD TRACK Admin</h2>
    {err_html}
    <input type="password" name="password" placeholder="Admin Password" required autofocus>
    <button type="submit">Sign In</button>
  </form>
</body>
</html>"""

    headers_html = "".join(f"<th>{col}</th>" for col in SCAN_LOG_COLUMNS)
    cols_js = ", ".join(f'"{col}"' for col in SCAN_LOG_COLUMNS)
    return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>LOAD TRACK — Live Scan Log</title>
<style>
  body {{ margin:0; padding:16px; font-family:system-ui,-apple-system,sans-serif; background:#0b0f14; color:#e5e7eb; }}
  .bar {{ display:flex; align-items:center; justify-content:space-between; gap:12px; margin-bottom:14px; flex-wrap:wrap; }}
  h1 {{ margin:0; font-size:18px; color:#facc15; }}
  .actions {{ display:flex; gap:8px; align-items:center; flex-wrap:wrap; }}
  .btn {{ display:inline-block; padding:8px 12px; border-radius:6px; text-decoration:none; font-size:13px; font-weight:600; background:#1e293b; color:#e5e7eb; border:1px solid #334155; }}
  .btn-primary {{ background:#facc15; color:#0b0f14; border-color:#facc15; }}
  .meta {{ font-size:12px; color:#94a3b8; }}
  .wrap {{ overflow-x:auto; border:1px solid #26303d; border-radius:8px; background:#141a22; }}
  table {{ width:100%; border-collapse:collapse; font-size:12px; white-space:nowrap; }}
  th, td {{ padding:8px 10px; border-bottom:1px solid #26303d; text-align:left; }}
  th {{ background:#1b232e; color:#facc15; position:sticky; top:0; }}
  tr:hover td {{ background:#1a222d; }}
</style>
</head>
<body>
  <div class="bar">
    <div>
      <h1>LOAD TRACK — Live Scans</h1>
      <span class="meta" id="status">Loading...</span>
    </div>
    <div class="actions">
      <a class="btn" href="/">Main Dashboard</a>
      <a class="btn btn-primary" href="/admin/export.xlsx">Download Excel</a>
      <a class="btn" href="/admin/export.csv">Download CSV</a>
      <a class="btn" href="/admin/logout">Logout</a>
    </div>
  </div>
  <div class="wrap">
    <table>
      <thead><tr>{headers_html}</tr></thead>
      <tbody id="tbody"></tbody>
    </table>
  </div>
<script>
const COLS = [{cols_js}];
async function refresh() {{
  try {{
    const res = await fetch('/admin/api/scans');
    if (res.status === 401) {{ window.location.reload(); return; }}
    const data = await res.json();
    const tbody = document.getElementById('tbody');
    tbody.innerHTML = '';
    for (const row of (data.scans || [])) {{
      const tr = document.createElement('tr');
      for (const c of COLS) {{
        const td = document.createElement('td');
        td.textContent = row[c] ?? '';
        tr.appendChild(td);
      }}
      tbody.appendChild(tr);
    }}
    document.getElementById('status').textContent = `${{(data.scans || []).length}} scans · Updated ${{new Date().toLocaleTimeString()}}`;
  }} catch (err) {{
    document.getElementById('status').textContent = 'Refresh error';
  }}
}}
refresh();
setInterval(refresh, 5000);
</script>
</body>
</html>"""


@app.route("/admin/logout")
def admin_logout():
    session.pop("admin_authenticated", None)
    return redirect(url_for("admin_page"))


@app.route("/admin/api/scans", methods=["GET"])
@admin_required
def admin_api_scans():
    return jsonify({"success": True, "scans": fetch_all_scan_logs()}), 200


@app.route("/admin/export.xlsx", methods=["GET"])
@admin_required
def admin_export_xlsx():
    rows = fetch_all_scan_logs()
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Scans"
    ws.append(SCAN_LOG_COLUMNS)
    for r in rows:
        ws.append([r.get(col) for col in SCAN_LOG_COLUMNS])
    bio = io.BytesIO()
    wb.save(bio)
    bio.seek(0)
    return send_file(
        bio,
        mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        as_attachment=True,
        download_name="loadtrack_scans.xlsx",
    )


@app.route("/admin/export.csv", methods=["GET"])
@admin_required
def admin_export_csv():
    rows = fetch_all_scan_logs()
    out = io.StringIO()
    writer = csv.writer(out)
    writer.writerow(SCAN_LOG_COLUMNS)
    for r in rows:
        writer.writerow([r.get(col) for col in SCAN_LOG_COLUMNS])
    return Response(
        out.getvalue(),
        mimetype="text/csv",
        headers={"Content-Disposition": "attachment; filename=loadtrack_scans.csv"},
    )


if __name__ == "__main__":
    port = int(os.getenv("PORT", "5000"))
    debug_mode = os.getenv("FLASK_DEBUG", "false").lower() == "true"
    logger.info(f"Starting LOAD TRACK Server on http://0.0.0.0:{port} (debug={debug_mode})...")
    app.run(host="0.0.0.0", port=port, debug=debug_mode)
