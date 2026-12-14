#!/usr/bin/env python3
"""Read length-prefixed JPEG frames on stdin and write a video with OpenCV.

    encode.py OUT FPS WIDTH HEIGHT     (.mp4 -> MPEG-4 Part 2 'mp4v'; .webm/.mkv -> VP9)
Each frame: 4-byte little-endian length, then the JPEG bytes.  Used by render.js.
"""
import struct
import sys

import cv2
import numpy as np

out, fps, w, h = sys.argv[1], float(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])
fourcc = 'VP90' if out.endswith(('.webm', '.mkv')) else 'mp4v'
vw = cv2.VideoWriter(out, cv2.VideoWriter_fourcc(*fourcc), fps, (w, h))
if not vw.isOpened():
    sys.exit('cannot open video writer for ' + out)
inp = sys.stdin.buffer
n = 0
while True:
    head = inp.read(4)
    if len(head) < 4:
        break
    size = struct.unpack('<I', head)[0]
    img = cv2.imdecode(np.frombuffer(inp.read(size), np.uint8), cv2.IMREAD_COLOR)
    if img.shape[1] != w or img.shape[0] != h:
        img = cv2.resize(img, (w, h))
    vw.write(img)
    n += 1
vw.release()
print(f'{n} frames -> {out}', flush=True)
