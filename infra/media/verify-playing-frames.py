"""Check for visible motion in the center of two lossless iOS screenshots of the same published card."""
import argparse
import json
from PIL import Image, ImageChops, ImageStat


def motion(first, second):
    if first.size != second.size:
        raise ValueError("Capture both screenshots on the same screen at the same scale")
    width, height = first.size
    # Exclude the status bar, credits, action rail, caption, and bottom navigation.
    box = (round(width * .12), round(height * .32), round(width * .72), round(height * .67))
    def patch(image):
        return image.convert("RGB").crop(box).resize((120, 160), Image.Resampling.BOX)
    delta = ImageChops.difference(patch(first), patch(second))
    mean = sum(ImageStat.Stat(delta).mean) / 3
    hist = delta.convert("L").histogram()
    changed = sum(hist[8:]) / sum(hist)
    return {"meanChannelDifference": round(mean, 3), "changedFraction": round(changed, 4),
            "visibleChange": mean >= 1 and changed >= .025}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("first")
    parser.add_argument("second")
    args = parser.parse_args()
    with Image.open(args.first) as first, Image.open(args.second) as second:
        result = motion(first, second)
    print(json.dumps(result))
    raise SystemExit(0 if result["visibleChange"] else 1)
