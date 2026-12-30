"""Build a self-contained Python zip application with no downloaded dependencies."""

from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
import zipapp

ROOT = Path(__file__).resolve().parent
TARGET = ROOT / "dist" / "fde-box.pyz"

if __name__ == "__main__":
    TARGET.parent.mkdir(exist_ok=True)
    with TemporaryDirectory() as staging:
        shutil.copytree(ROOT / "fdebox", Path(staging) / "fdebox",
                        ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
        zipapp.create_archive(staging, TARGET, interpreter="/usr/bin/env python3",
                              main="fdebox.server:main", compressed=True)
    print(TARGET)
