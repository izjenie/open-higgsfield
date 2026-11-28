#!/usr/bin/env python3
"""Ambil frame terakhir dari video hasil generate Open Higgsfield dan simpan
sebagai PNG di folder gambar hasil generate.

Sumber: <storage>/downloads/videos  → output: <storage>/downloads/images/<nama>_last-frame.png
Storage default ~/Programming/open-higgsfield-data, bisa diganti lewat
OPEN_HIGGSFIELD_STORAGE_DIR.
"""

import json
import os
import shutil
import subprocess
import sys
from datetime import datetime
from pathlib import Path

VIDEO_EXTS = {".mp4"}

# Hasil generate Open Higgsfield: <storage>/downloads/videos dan <storage>/downloads/images
STORAGE_DEFAULT = Path.home() / "Programming" / "open-higgsfield-data"


def load_task_times(storage: Path) -> dict[str, float]:
    """Waktu pembuatan task dari tasks_history.json, dipakai untuk urutan."""
    try:
        data = json.loads((storage / "tasks_history.json").read_text())
    except (OSError, json.JSONDecodeError):
        return {}

    times: dict[str, float] = {}
    for task in data.get("tasks", []):
        task_id, created = task.get("task_id"), task.get("created_at")
        if not task_id or not created:
            continue
        try:
            times[task_id] = datetime.fromisoformat(created.replace("Z", "+00:00")).timestamp()
        except ValueError:
            continue
    return times


def video_time(path: Path, task_times: dict[str, float]) -> float:
    task_id = path.name.split("_", 1)[0]
    return task_times.get(task_id) or path.stat().st_mtime


def find_videos(folder: Path, recursive: bool, task_times: dict[str, float]) -> list[Path]:
    if recursive:
        files = [p for p in folder.rglob("*") if p.is_file() and p.suffix.lower() in VIDEO_EXTS]
    else:
        files = [p for p in folder.iterdir() if p.is_file() and p.suffix.lower() in VIDEO_EXTS]
    # Terbaru di atas.
    files.sort(key=lambda p: video_time(p, task_times), reverse=True)
    return files


def human_size(num: int) -> str:
    for unit in ("B", "KB", "MB", "GB"):
        if num < 1024 or unit == "GB":
            return f"{num:.1f} {unit}" if unit != "B" else f"{num} B"
        num /= 1024
    return f"{num:.1f} GB"


def print_table(files: list[Path], base: Path, task_times: dict[str, float]) -> None:
    num_width = len(str(len(files)))
    for i, f in enumerate(files, 1):
        rel = f.relative_to(base) if base in f.parents or f.parent == base else f
        st = f.stat()
        when = datetime.fromtimestamp(video_time(f, task_times)).strftime("%Y-%m-%d %H:%M")
        print(f"  [{i:>{num_width}}] {when}  {str(rel):<50} {human_size(st.st_size):>9}")


def extract_with_ffmpeg(video: Path, out: Path) -> bool:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return False
    # -sseof -1 ambil 1 detik terakhir, akan menimpa output hingga frame terakhir.
    result = subprocess.run(
        [
            ffmpeg, "-y", "-sseof", "-1", "-i", str(video),
            "-update", "1", "-q:v", "1", "-frames:v", "1", str(out),
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return result.returncode == 0 and out.exists()


def extract_with_opencv(video: Path, out: Path) -> bool:
    try:
        import cv2  # type: ignore
    except ImportError:
        return False

    cap = cv2.VideoCapture(str(video))
    if not cap.isOpened():
        return False

    last_frame = None
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        last_frame = frame
    cap.release()

    if last_frame is None:
        return False
    return bool(cv2.imwrite(str(out), last_frame))


def extract_last_frame(video: Path, out: Path) -> bool:
    if extract_with_ffmpeg(video, out):
        return True
    out.unlink(missing_ok=True)
    return extract_with_opencv(video, out)


def storage_root() -> Path:
    env = os.environ.get("OPEN_HIGGSFIELD_STORAGE_DIR")
    return Path(env).expanduser() if env else STORAGE_DEFAULT


def main() -> int:
    storage = storage_root()
    folder = storage / "downloads" / "videos"
    out_dir = storage / "downloads" / "images"
    recursive = "--recursive" in sys.argv or "-r" in sys.argv
    base = folder
    task_times = load_task_times(storage)

    if not folder.is_dir():
        print(f"Folder video tidak ditemukan: {folder}")
        print("Set OPEN_HIGGSFIELD_STORAGE_DIR ke folder storage Open Higgsfield.")
        return 1

    files = find_videos(folder, recursive, task_times)
    if not files:
        print(f"Tidak ada file .mp4 di {folder}" + (" (termasuk subfolder)" if recursive else ""))
        return 1

    print_table(files, base, task_times)
    print()

    while True:
        try:
            raw = input("Pilih nomor file (Enter untuk batal): ").strip()
        except (EOFError, KeyboardInterrupt):
            print("\nDibatalkan.")
            return 130

        if not raw:
            print("Dibatalkan.")
            return 0

        try:
            idx = int(raw)
        except ValueError:
            print("Masukkan angka nomor file.")
            continue

        if not 1 <= idx <= len(files):
            print(f"Nomor harus antara 1 dan {len(files)}.")
            continue

        video = files[idx - 1]
        break

    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / f"{video.stem}_last-frame.png"
    print(f"\nMemproses: {video.name}")

    if extract_last_frame(video, out):
        print(f"Tersimpan: {out}")
        return 0

    print(
        "Gagal mengambil frame terakhir.\n"
        "Pastikan 'ffmpeg' terpasang (brew install ffmpeg) "
        "atau 'opencv-python' (pip install opencv-python)."
    )
    return 1


if __name__ == "__main__":
    sys.exit(main())
