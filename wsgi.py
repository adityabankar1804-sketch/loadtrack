import os
import sys

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
if BASE_DIR not in sys.path:
    sys.path.insert(0, BASE_DIR)

from app import app  # noqa: E402

if __name__ == "__main__":
    from waitress import serve

    port = int(os.getenv("PORT", "5000"))
    serve(app, host="0.0.0.0", port=port, threads=4)
