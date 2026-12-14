"""
LOAD TRACK — Multi-Parameter Vehicle Modification & Overload Composite Scoring Engine
"""

WEIGHTS = {
    "weight": 0.35,
    "axle": 0.20,
    "volume": 0.15,
    "length": 0.10,
    "height": 0.10,
    "width": 0.10,
}


def deviation_pct(measured: float, certified: float) -> float:
    """
    Calculates percentage of measured value relative to certified registered spec.
    100.0% means exact match. >100% means exceeded/overloaded.
    """
    if certified <= 0:
        return 100.0
    return round((measured / certified) * 100.0, 2)


def composite_score(deviations: dict) -> float:
    """
    Calculates weighted average deviation percentage across all 6 parameters.
    deviations is a dict with keys matching WEIGHTS ('weight', 'axle', 'volume', 'length', 'height', 'width').
    """
    total = sum(deviations.get(k, 100.0) * WEIGHTS[k] for k in WEIGHTS)
    return round(total, 2)


def classify(score: float, deviations: dict) -> str:
    """
    Classifies scan based on composite score, hard structural modification
    overrides, and legal GVW weight limits.
    Returns one of:
      - "underload" (score <= 90 and weight <= 100%)
      - "moderate" (90 < score <= 100 and weight <= 100%)
      - "overload" (weight > 100% or 100 < score <= 115)
      - "overload_modification_flag" (score > 115 or any single parameter deviation >= 130%)
    """
    hard_flag_threshold = 130.0
    if any(v >= hard_flag_threshold for v in deviations.values()) or score > 115.0:
        return "overload_modification_flag"

    # Any vehicle exceeding certified GVW (>100%) must always be flagged as overload
    # even if dimensional sensor tolerances pull the composite score slightly down.
    if deviations.get("weight", 0.0) > 100.0 or score > 100.0:
        return "overload"

    if score <= 90.0:
        return "underload"
    return "moderate"
