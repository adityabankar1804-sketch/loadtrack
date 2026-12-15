
"""
LOAD TRACK - Auxiliary Sensor Simulation Module

Provides simulated axle, dimension, height, clearance,
and camera shape-matching readings.

These are software simulations, not physical sensor readings.
"""

def read_axle(certified_axle_count, sim_mode="normal"):
    """Simulate axle count."""
    if sim_mode == "modification":
        return min(certified_axle_count + 1, 14)

    return certified_axle_count


def read_dimensions(certified_length_mm, certified_width_mm, sim_mode="normal"):
    """Simulate vehicle length and width."""
    if sim_mode == "modification":
        length = round(certified_length_mm * 1.08)
        width = round(certified_width_mm * 1.05)
        return length, width

    return certified_length_mm, certified_width_mm


def read_height(certified_height_mm, sim_mode="normal"):
    """Simulate vehicle height."""
    if sim_mode == "modification":
        return round(certified_height_mm * 1.20)

    return certified_height_mm


def read_clearance(base_clearance_mm=300, weight_deviation_pct=0):
    """Estimate ground clearance based on weight deviation."""
    deviation = abs(float(weight_deviation_pct))

    reduction = min(deviation * 1.5, 150)

    return max(100, round(base_clearance_mm - reduction))


def read_shape_match(is_modified=False):
    """Simulate camera-based vehicle shape matching."""
    if is_modified:
        return 65.0

    return 98.0
