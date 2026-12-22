"""Shrinks the HDR skies to 256 x 128 (image-based light needs no more): python skies.py"""
import glob, os, re
os.environ['OPENCV_IO_ENABLE_OPENEXR'] = '1'
import cv2
here = os.path.dirname(os.path.abspath(__file__))
src = open(os.path.join(here, 'assets.mjs'), encoding='utf8').read().split('export const SKIES')[1]
out = os.path.join(here, '..', '..', 'hub', 'web', 'assets', 'real', 'sky')
os.makedirs(out, exist_ok=True)
for name, slug in re.findall(r"(\w+): \{ slug: '(\w+)'", src):
    img = cv2.imread(os.path.join(here, 'cache', 'skies', slug, 'env.hdr'), cv2.IMREAD_UNCHANGED)
    if name not in ('park', 'street'):  # indoors: white balance, as a camera does, or a room lit by one lamp turns orange
        m = img.mean(axis=(0, 1)); img = img * (m.mean() / m) ** 0.8
        img = (0.4 * img + 0.6 * img.mean(axis=2, keepdims=True)).astype('float32')
    cv2.imwrite(os.path.join(out, name + '.hdr'), cv2.resize(img, (256, 128), interpolation=cv2.INTER_AREA))
    print(name, img.shape, 'mean', round(float(img.mean()), 2))
