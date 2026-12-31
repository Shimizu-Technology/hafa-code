"""
Rebuilds the front page's paper map and prints Guam's coastline for src/lib/guamCoast.ts.

    python3 -m venv /tmp/map && /tmp/map/bin/pip install numpy pillow scipy tifffile contourpy
    curl -o guam.tif "https://gis.ngdc.noaa.gov/arcgis/rest/services/DEM_mosaics/DEM_all/ImageServer/exportImage?bbox=144.30,13.05,145.20,13.85&bboxSR=4326&imageSR=4326&size=2700,2400&format=tiff&pixelType=F32&interpolation=RSP_BilinearInterpolation&f=image"
    /tmp/map/bin/python scripts/guam_map.py paper guam.tif public/images/guam-paper-1860 40
    /tmp/map/bin/python scripts/guam_map.py paper guam.tif public/images/guam-paper-1116 24
    /tmp/map/bin/python scripts/guam_map.py coast guam.tif

Data: NOAA NCEI CUDEM (see THIRD_PARTY_NOTICES.md). One unit is one statute mile: x runs east
from 144.52 E and y runs south from 13.70 N. The boat stops at the same line the picture is cut on.
"""
import os
import sys

import contourpy
import numpy as np
import tifffile
from PIL import Image
from scipy import ndimage as nd

WEST, EAST, SOUTH, NORTH = 144.30, 145.20, 13.05, 13.85
MILES_PER_LON, MILES_PER_LAT = 67.31, 68.75
LEFT, RIGHT, TOP, BOTTOM = -7.0, 39.5, -8.0, 41.4  # PAPER_MAP in guamCoast.ts
SHORE_HEIGHT, SHORE_SMOOTHING = 0.4, 0.07
SHADOW = np.array([4, 26, 38.0])
# (lowest height in metres, colour, smoothing in miles)
SHEETS = [
    (-1500, "0b4f61", 0.8), (-700, "0c5d6f", 0.6), (-250, "0f7181", 0.42), (-45, "1c919b", 0.22), (-4.5, "62cbc0", 0.11),
    (SHORE_HEIGHT, "f2dfae", SHORE_SMOOTHING), (9, "2d7a4e", 0.13), (75, "3f9159", 0.17), (135, "5fa964", 0.19),
    (190, "8cc276", 0.17), (265, "bcd98c", 0.13),
]


def smooth(heights, miles):
    return nd.gaussian_filter(heights, miles * heights.shape[1] / (EAST - WEST) / MILES_PER_LON)


def paper(source, target, pixels_per_mile):
    heights = tifffile.imread(source).astype(float)
    rows, columns = heights.shape
    scale = pixels_per_mile * 2  # drawn at twice the size, then reduced
    width, height = int((RIGHT - LEFT) * scale), int((BOTTOM - TOP) * scale)
    xs = LEFT + (np.arange(width) + 0.5) / scale
    ys = TOP + (np.arange(height) + 0.5) / scale
    grid = np.meshgrid(
        (NORTH - (13.70 - ys / MILES_PER_LAT)) / (NORTH - SOUTH) * rows - 0.5,
        (xs / MILES_PER_LON + 144.52 - WEST) / (EAST - WEST) * columns - 0.5, indexing="ij")

    def shifted(mask, dx, dy):
        return nd.shift(mask, (dy * scale, dx * scale), order=1, mode="nearest")

    def soft(mask, miles):
        return nd.gaussian_filter(mask, miles * scale)

    def lay(colour, alpha, top, cover):
        """Puts one sheet (or its shadow) over the picture so far."""
        total = cover + alpha * (1 - cover)
        mixed = (top * cover[..., None] + colour * (alpha * (1 - cover))[..., None]) / np.maximum(total, 1e-6)[..., None]
        return np.where(total[..., None] > 1e-6, mixed, colour), total

    noise = np.random.default_rng(7)
    grain = nd.gaussian_filter(noise.standard_normal((height, width)), 2.2)
    fibre = nd.gaussian_filter(noise.standard_normal((height, width)), (1.4, 10))
    texture = grain / grain.std() * 0.55 + fibre / fibre.std() * 0.45

    colour, alpha = np.zeros((height, width, 3)), np.zeros((height, width))
    for lowest, tint, smoothing in SHEETS:
        land = lowest > 0
        mask = (nd.map_coordinates(smooth(heights, smoothing), grid, order=1, mode="nearest") > lowest).astype(float)
        # Drop crumbs and pinholes smaller than scissors would leave.
        for keep_land in (True, False):
            shape = mask if keep_land else 1 - mask
            labels, count = nd.label(shape)
            if not count:
                continue
            sizes = np.concatenate([[0], nd.sum(shape, labels, range(1, count + 1))])
            smallest = (0.02 if keep_land and lowest == SHORE_HEIGHT else 0.05) * scale ** 2
            mask = (sizes > smallest)[labels].astype(float) if keep_land else np.maximum(mask, ((sizes < smallest) & (sizes > 0))[labels])
        mask = nd.gaussian_filter(mask, 1.1)
        strength = 0.42 if land else 0.30
        shade = shifted(soft(mask, 0.16 if land else 0.3), 0.12 if land else 0.2, 0.2 if land else 0.32) * strength
        shade += shifted(soft(mask, 0.04), 0.03, 0.06) * strength * 0.8
        colour, alpha = lay(colour, alpha, SHADOW, np.clip(shade, 0, 0.7) * (1 - mask))
        base = np.array([int(tint[i:i + 2], 16) for i in (0, 2, 4)], float)
        lit_edge = np.clip(mask - shifted(mask, 0.035, 0.05), 0, 1)  # light from the north-west; brightest on the reef
        sheet = base * (1 + texture[..., None] * 0.012) + (255 - base) * lit_edge[..., None] * (0.5 if land else 0.7 if lowest == -4.5 else 0.25)
        colour, alpha = lay(colour, alpha, sheet, mask)

    # Fade out before the picture's own edge, so it never ends in a straight line.
    fade = np.clip(np.minimum(np.minimum(xs - LEFT, RIGHT - xs)[None, :], np.minimum(ys - TOP, BOTTOM - ys)[:, None]) / 4, 0, 1)
    alpha = alpha * fade * fade * (3 - 2 * fade)
    image = Image.fromarray(np.dstack([np.clip(colour, 0, 255), alpha * 255]).astype(np.uint8), "RGBA")
    image = image.resize((width // 2, height // 2), Image.LANCZOS)
    image.save(f"{target}.webp", quality=82, method=6, alpha_quality=80)
    print(image.size, os.path.getsize(f"{target}.webp"), "bytes")


def simplified(line, tolerance=0.035):
    """Douglas-Peucker."""
    keep = np.zeros(len(line), bool)
    keep[[0, -1]] = True
    spans = [(0, len(line) - 1)]
    while spans:
        first, last = spans.pop()
        if last - first < 2:
            continue
        along, offsets = line[last] - line[first], line[first + 1:last] - line[first]
        length = np.hypot(*along)
        away = np.abs(along[0] * offsets[:, 1] - along[1] * offsets[:, 0]) / length if length > 1e-9 else np.hypot(*offsets.T)
        farthest = away.argmax()
        if away[farthest] > tolerance:
            middle = first + 1 + farthest
            keep[middle] = True
            spans += [(first, middle), (middle, last)]
    return line[keep]


def coast(source):
    heights = tifffile.imread(source).astype(float)
    rows, columns = heights.shape
    x = (WEST + (np.arange(columns) + 0.5) / columns * (EAST - WEST) - 144.52) * MILES_PER_LON
    y = (13.70 - (NORTH - (np.arange(rows) + 0.5) / rows * (NORTH - SOUTH))) * MILES_PER_LAT
    lines = contourpy.contour_generator(x, y, smooth(heights, SHORE_SMOOTHING)).lines(SHORE_HEIGHT)
    size = lambda p: abs(np.sum(p[:-1, 0] * p[1:, 1] - p[1:, 0] * p[:-1, 1])) / 2
    guam, cocos = sorted((line for line in lines if np.allclose(line[0], line[-1])), key=size, reverse=True)[:2]
    for name, line in (("GUAM_COAST", guam), ("COCOS_COAST", cocos)):
        print(name, " ".join("%g,%g" % tuple(point) for point in simplified(line).round(2)[:-1]))


if __name__ == "__main__":
    if sys.argv[1] == "paper":
        paper(sys.argv[2], sys.argv[3], float(sys.argv[4]))
    else:
        coast(sys.argv[2])
