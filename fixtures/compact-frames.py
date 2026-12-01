#!/usr/bin/env python3
"""Build and identify the static compact renditions beside a film's WebP frames."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory


def encode(source, target, width, quality, alpha_quality):
    from PIL import Image

    with TemporaryDirectory(dir=source.parent) as directory:
        scratch = Path(directory)
        raster, encoded = scratch / "frame.png", scratch / "frame.avif"
        with Image.open(source) as frame:
            height = round(width * frame.height / frame.width / 2) * 2
            frame.resize((width, height), Image.Resampling.LANCZOS).save(raster, compress_level=1)
        subprocess.run(
            ["avifenc", "-j", "1", "-s", "7", "-q", str(quality), "--qalpha", str(alpha_quality),
             "-y", "420", str(raster), str(encoded)],
            capture_output=True,
            check=True,
        )
        encoded.replace(target)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("--portrait-directory", required=True)
    parser.add_argument("--portrait-width", type=int, required=True)
    parser.add_argument("--landscape-width", type=int, required=True)
    parser.add_argument("--quality", type=int, required=True)
    parser.add_argument("--alpha-quality", type=int, default=47)
    parser.add_argument("--jobs", type=int, default=4)
    parser.add_argument("--verify", metavar="SHA256", help="Check the existing rendition set against its digest.")
    args = parser.parse_args()
    if min(args.portrait_width, args.landscape_width, args.jobs) < 1 or any(
        not 0 <= quality <= 100 for quality in (args.quality, args.alpha_quality)
    ):
        parser.error("Widths and job count must be positive. Qualities must be between 0 and 100.")
    files = sorted(path for path in args.source.rglob("*.webp") if re.fullmatch(r"[cf]\d+", path.stem))
    if not files:
        parser.error("No numbered film WebP frames found.")
    targets = [source.with_suffix(".compact.avif") for source in files]

    def render(pair):
        source, target = pair
        width = args.portrait_width if source.parent.name == args.portrait_directory else args.landscape_width
        encode(source, target, width, args.quality, args.alpha_quality)

    if args.verify is None:
        with ThreadPoolExecutor(max_workers=args.jobs) as executor:
            list(executor.map(render, zip(files, targets)))

    inventory = sha256()
    for target in targets:
        name = target.relative_to(args.source).as_posix()
        blob = target.read_bytes()
        if len(blob) < 16 or blob[4:12] != b"ftypavif":
            raise ValueError(f"Invalid compact frame {name}")
        inventory.update(f"{sha256(blob).hexdigest()}  {name}\n".encode())
    digest = inventory.hexdigest()
    if args.verify is not None and args.verify != digest:
        raise ValueError(f"Expected compact frame digest {args.verify}, got {digest}")
    print(f"{len(targets)} compact frames, digest {digest}")


if __name__ == "__main__":
    main()
