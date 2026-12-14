#!/usr/bin/env python
"""Fine-tune the onboard YOLOX detector on an auto-labelled dataset (tools/dataset/gen.js).

    python tools/dataset/finetune.py [--data datasets/sim] [--model agent/models/yolox_tiny.onnx]
                                     [--out agent/models/yolox_tiny_sim.onnx] [--epochs 12] [--batch 16]
                                     [--train-layers head|all] [--threads 6]
    python tools/dataset/finetune.py --eval-only --model agent/models/yolox_tiny_sim.onnx

CPU only, no YOLOX repo needed: the ONNX graph is converted to PyTorch (onnx2torch), the
backbone stays frozen and the detection head (stems, cls/reg branches, predictions of the three
levels) is trained with the YOLOX recipe: SimOTA label assignment, IoU-aware class targets,
objectness BCE and 1 - IoU^2 box loss.  Boxes the generator marked "ignore" (partly hidden,
tiny) do not count as background.  The result is exported back to ONNX with the same input
and output as the original, so agent/vision/detector.js loads it unchanged.

The same script works on real photos: any folder with <split>.json in the generator's format
(e.g. frames from the car's /stream labelled by hand) can be passed as --data.

Model output (1, 3549, 85): per anchor [dx, dy, log w, log h] (raw), sigmoid(objectness),
sigmoid(80 class scores); anchors = 52x52, 26x26, 13x13 grid cells of strides 8, 16, 32.
"""
import argparse, json, math, os, random, sys, time
import numpy as np
import cv2
import torch
import torch.nn.functional as F

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
COCO = ['person', 'bicycle', 'car', 'motorcycle', 'airplane', 'bus', 'train', 'truck', 'boat', 'traffic light', 'fire hydrant',
        'stop sign', 'parking meter', 'bench', 'bird', 'cat', 'dog', 'horse', 'sheep', 'cow', 'elephant', 'bear', 'zebra', 'giraffe',
        'backpack', 'umbrella', 'handbag', 'tie', 'suitcase', 'frisbee', 'skis', 'snowboard', 'sports ball', 'kite', 'baseball bat',
        'baseball glove', 'skateboard', 'surfboard', 'tennis racket', 'bottle', 'wine glass', 'cup', 'fork', 'knife', 'spoon', 'bowl',
        'banana', 'apple', 'sandwich', 'orange', 'broccoli', 'carrot', 'hot dog', 'pizza', 'donut', 'cake', 'chair', 'couch',
        'potted plant', 'bed', 'dining table', 'toilet', 'tv', 'laptop', 'mouse', 'remote', 'keyboard', 'cell phone', 'microwave',
        'oven', 'toaster', 'sink', 'refrigerator', 'book', 'clock', 'vase', 'scissors', 'teddy bear', 'hair drier', 'toothbrush']
S = 416
STRIDES = [8, 16, 32]


def make_grid():
    xs, ys, ss = [], [], []
    for s in STRIDES:
        n = S // s
        gy, gx = np.mgrid[0:n, 0:n]
        xs.append(gx.ravel()); ys.append(gy.ravel()); ss.append(np.full(n * n, s))
    return (torch.tensor(np.concatenate(xs), dtype=torch.float32), torch.tensor(np.concatenate(ys), dtype=torch.float32),
            torch.tensor(np.concatenate(ss), dtype=torch.float32))


GX, GY, GS = make_grid()
CX, CY = (GX + 0.5) * GS, (GY + 0.5) * GS  # anchor centres (input pixels)


LEVEL_N = [(S // s) ** 2 for s in STRIDES]


def unbatch(out, B):
    """The exported graph reshapes each level to (1, 85, -1), so a batch of B comes out as
    (1, B * 3549, 85) ordered level-major, image-minor.  Back to (B, 3549, 85)."""
    if out.shape[0] == B:
        return out
    parts, i = [], 0
    for n in LEVEL_N:
        # the level was (B, 85, n) in memory, reshaped to (85, B*n) and transposed: undo both
        c = out[0, i:i + B * n].transpose(0, 1).reshape(B, out.shape[-1], n)
        parts.append(c.transpose(1, 2))
        i += B * n
    return torch.cat(parts, 1)


def decode(out):
    """raw head output (B, A, 85) -> boxes x0, y0, x1, y1 in input pixels, obj, cls"""
    cx = (out[..., 0] + GX) * GS
    cy = (out[..., 1] + GY) * GS
    w = torch.exp(out[..., 2].clamp(max=8)) * GS
    h = torch.exp(out[..., 3].clamp(max=8)) * GS
    return torch.stack([cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2], -1), out[..., 4], out[..., 5:]


def iou_xyxy(a, b):
    """pairwise IoU: a (N, 4), b (M, 4) -> (N, M)"""
    lt = torch.max(a[:, None, :2], b[None, :, :2])
    rb = torch.min(a[:, None, 2:], b[None, :, 2:])
    inter = (rb - lt).clamp(min=0).prod(-1)
    area = lambda x: (x[:, 2] - x[:, 0]).clamp(min=0) * (x[:, 3] - x[:, 1]).clamp(min=0)
    return inter / (area(a)[:, None] + area(b)[None, :] - inter + 1e-9)


# ------------------------------------------------------------------ data
def letterbox(img, scale=1.0, flip=False, color=None):
    """BGR uint8 image -> (3, S, S) float tensor, raw 0..255 (what detector.js feeds), and the
    ratio used.  Image at the top-left, padding 114, like YOLOX."""
    h, w = img.shape[:2]
    r = min(S / w, S / h) * scale
    nw, nh = int(round(w * r)), int(round(h * r))
    im = cv2.resize(img, (nw, nh), interpolation=cv2.INTER_LINEAR)
    if flip:
        im = im[:, ::-1]
    if color is not None:
        hsv = cv2.cvtColor(im, cv2.COLOR_BGR2HSV).astype(np.float32)
        hsv[..., 0] = (hsv[..., 0] + color[0]) % 180
        hsv[..., 1] = np.clip(hsv[..., 1] * color[1], 0, 255)
        hsv[..., 2] = np.clip(hsv[..., 2] * color[2], 0, 255)
        im = cv2.cvtColor(hsv.astype(np.uint8), cv2.COLOR_HSV2BGR)
    canvas = np.full((S, S, 3), 114, np.uint8)
    canvas[:min(S, nh), :min(S, nw)] = im[:S, :S]
    return torch.from_numpy(canvas.transpose(2, 0, 1).astype(np.float32)), r, nw


def load_split(data, split):
    p = os.path.join(data, f'{split}.json')
    if not os.path.exists(p):
        return []
    return json.load(open(p, encoding='utf8'))


def sample(data, item, augment):
    img = cv2.imread(os.path.join(data, item['file']))  # BGR
    flip = augment and random.random() < 0.5
    scale = random.uniform(0.8, 1.0) if augment else 1.0
    color = (random.uniform(-8, 8), random.uniform(0.6, 1.4), random.uniform(0.6, 1.4)) if augment else None
    x, r, nw = letterbox(img, scale, flip, color)

    def tr(b):
        x0, y0, bw, bh = [v * r for v in b]
        if flip:
            x0 = nw - x0 - bw
        return [x0, y0, x0 + bw, y0 + bh]
    gts = [(int(b[0]), tr(b[1:])) for b in item['boxes']]
    ign = [tr(b) for b in item.get('ignore', [])]
    return x, gts, ign


# ------------------------------------------------------------------ assignment + loss
def simota(boxes, obj, cls, gt_boxes, gt_cls):
    """YOLOX SimOTA for one image.  Returns (pos anchor idx, matched gt idx, IoU)."""
    G = gt_boxes.shape[0]
    gcx = (gt_boxes[:, 0] + gt_boxes[:, 2]) / 2
    gcy = (gt_boxes[:, 1] + gt_boxes[:, 3]) / 2
    in_box = (CX[None] > gt_boxes[:, 0:1]) & (CX[None] < gt_boxes[:, 2:3]) & (CY[None] > gt_boxes[:, 1:2]) & (CY[None] < gt_boxes[:, 3:4])
    rad = 2.5 * GS[None]
    in_ctr = ((CX[None] - gcx[:, None]).abs() < rad) & ((CY[None] - gcy[:, None]).abs() < rad)
    cand = (in_box | in_ctr).any(0)
    idx = cand.nonzero().squeeze(1)
    if idx.numel() == 0:
        return idx, idx, torch.zeros(0)
    geo = (in_box & in_ctr)[:, idx]
    ious = iou_xyxy(gt_boxes, boxes[idx])
    with torch.no_grad():
        p = (cls[idx].clamp(1e-6, 1) * obj[idx, None].clamp(1e-6, 1)).sqrt()  # (C, 80)
        onehot = F.one_hot(gt_cls, 80).float()  # (G, 80)
        lp, l1p = torch.log(p.clamp(1e-6, 1 - 1e-6)), torch.log((1 - p).clamp(1e-6, 1))
        cls_cost = -(onehot @ lp.T + (1 - onehot) @ l1p.T)  # (G, C)
        cost = cls_cost + 3.0 * -torch.log(ious + 1e-8) + 1e5 * (~geo).float()
        match = torch.zeros_like(cost)
        k = min(10, idx.numel())
        dyn = torch.topk(ious, k, 1).values.sum(1).int().clamp(min=1)
        for g in range(G):
            sel = torch.topk(cost[g], int(dyn[g]), largest=False).indices
            match[g, sel] = 1
        multi = match.sum(0) > 1
        if multi.any():
            best = cost[:, multi].argmin(0)
            match[:, multi] = 0
            match[best, multi.nonzero().squeeze(1)] = 1
        pos = match.sum(0) > 0
        gidx = match[:, pos].argmax(0)
    return idx[pos], gidx, ious[gidx, pos.nonzero().squeeze(1)]


def loss_fn(out, batch_gts, batch_ign):
    boxes, obj, cls = decode(out)
    B = out.shape[0]
    obj_t = torch.zeros_like(obj)
    obj_w = torch.ones_like(obj)
    l_iou, l_cls, npos = out.new_zeros(()), out.new_zeros(()), 0
    for b in range(B):
        gts = batch_gts[b]
        for ig in batch_ign[b]:  # anchors centred in an "ignore" box: no objectness loss
            m = (CX > ig[0]) & (CX < ig[2]) & (CY > ig[1]) & (CY < ig[3])
            obj_w[b, m] = 0
        if not gts:
            continue
        gb = torch.tensor([g[1] for g in gts], dtype=torch.float32)
        gc = torch.tensor([g[0] for g in gts], dtype=torch.long)
        pos, gi, iou = simota(boxes[b].detach(), obj[b].detach(), cls[b].detach(), gb, gc)
        if pos.numel() == 0:
            continue
        obj_t[b, pos] = 1
        obj_w[b, pos] = 1
        pi = torch.diag(iou_xyxy(boxes[b, pos], gb[gi]))
        l_iou = l_iou + (1 - pi ** 2).sum()
        tgt = F.one_hot(gc[gi], 80).float() * iou[:, None].clamp(min=0.01)
        l_cls = l_cls + F.binary_cross_entropy(cls[b, pos].clamp(1e-6, 1 - 1e-6), tgt, reduction='sum')
        npos += pos.numel()
    l_obj = (F.binary_cross_entropy(obj.clamp(1e-6, 1 - 1e-6), obj_t, reduction='none') * obj_w).sum()
    n = max(1, npos)
    return (5 * l_iou + l_cls + l_obj) / n, {'iou': float(l_iou) / n, 'cls': float(l_cls) / n, 'obj': float(l_obj) / n, 'pos': npos}


# ------------------------------------------------------------------ evaluation
def nms(boxes, scores, cls, thr=0.45):
    keep = []
    order = scores.argsort(descending=True)
    while order.numel():
        i = order[0]
        keep.append(int(i))
        if order.numel() == 1:
            break
        rest = order[1:]
        ious = iou_xyxy(boxes[i:i + 1], boxes[rest])[0]
        order = rest[(ious <= thr) | (cls[rest] != cls[i])]
    return keep


@torch.no_grad()
def predict(run, x, min_score=0.01):
    out = run(x)
    res = []
    for b in range(out.shape[0]):
        boxes, obj, cls = decode(out[b:b + 1])
        boxes, obj, cls = boxes[0], obj[0], cls[0]
        sc, ci = cls.max(1)
        score = sc * obj
        m = score >= min_score
        bx, s, c = boxes[m], score[m], ci[m]
        if s.numel() > 300:
            top = s.topk(300).indices
            bx, s, c = bx[top], s[top], c[top]
        k = nms(bx, s, c) if s.numel() else []
        res.append([(int(c[i]), float(s[i]), bx[i].tolist()) for i in k])
    return res


def evaluate(run, data, items, batch=16, min_score=0.35):
    """AP50 per class over the split (all-point interpolation) + recall / precision at min_score"""
    preds, gts = [], []
    for i in range(0, len(items), batch):
        chunk = items[i:i + batch]
        xs, gs = [], []
        for it in chunk:
            x, g, ign = sample(data, it, False)
            xs.append(x); gs.append((g, ign))
        preds += predict(run, torch.stack(xs))
        gts += gs
    classes = sorted({c for g, _ in gts for c, _ in g})
    rows, tp_t, fp_t, gt_t = {}, 0, 0, 0
    for c in classes:
        dets, n_gt = [], 0
        for k, (p, (g, ign)) in enumerate(zip(preds, gts)):
            gb = [b for cc, b in g if cc == c]
            n_gt += len(gb)
            for cc, s, b in p:
                if cc == c:
                    dets.append((s, k, b))
        dets.sort(key=lambda d: -d[0])
        used = set()
        tps = []
        for s, k, b in dets:
            g, ign = gts[k]
            gb = [(j, bb) for j, (cc, bb) in enumerate(g) if cc == c]
            best, bj = 0, None
            for j, bb in gb:
                v = float(iou_xyxy(torch.tensor([b]), torch.tensor([bb]))[0, 0])
                if v > best:
                    best, bj = v, j
            if best >= 0.5 and (k, bj) not in used:
                used.add((k, bj)); tps.append((s, 1))
            elif ign and max(float(iou_xyxy(torch.tensor([b]), torch.tensor([ib]))[0, 0]) for ib in ign) >= 0.3:
                continue  # a box on an "ignore" object: neither right nor wrong
            else:
                tps.append((s, 0))
        tp = np.cumsum([t for _, t in tps]) if tps else np.zeros(0)
        fp = np.cumsum([1 - t for _, t in tps]) if tps else np.zeros(0)
        rec = tp / max(1, n_gt)
        prec = tp / np.maximum(1, tp + fp)
        mrec = np.concatenate([[0], rec, [1]])
        mpre = np.concatenate([[1], prec, [0]])
        for i in range(len(mpre) - 2, -1, -1):
            mpre[i] = max(mpre[i], mpre[i + 1])
        ap = float(np.sum((mrec[1:] - mrec[:-1]) * mpre[1:]))
        at = [t for s, t in tps if s >= min_score]
        tp_c, fp_c = sum(at), len(at) - sum(at)
        rows[COCO[c]] = {'ap50': round(ap, 3), 'gt': n_gt, 'recall': round(tp_c / max(1, n_gt), 3), 'precision': round(tp_c / max(1, tp_c + fp_c), 3)}
        tp_t += tp_c; fp_t += fp_c; gt_t += n_gt
    m = float(np.mean([r['ap50'] for r in rows.values()])) if rows else 0
    return {'mAP50': round(m, 3), 'recall': round(tp_t / max(1, gt_t), 3), 'precision': round(tp_t / max(1, tp_t + fp_t), 3), 'classes': rows}


# ------------------------------------------------------------------ main
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--data', default=os.path.join(ROOT, 'datasets', 'sim'))
    ap.add_argument('--model', default=os.path.join(ROOT, 'agent', 'models', 'yolox_tiny.onnx'))
    ap.add_argument('--out', default=os.path.join(ROOT, 'agent', 'models', 'yolox_tiny_sim.onnx'))
    ap.add_argument('--epochs', type=int, default=12)
    ap.add_argument('--batch', type=int, default=16)
    ap.add_argument('--lr', type=float, default=2e-3)
    ap.add_argument('--train-layers', default='head', choices=['head', 'all'])
    ap.add_argument('--threads', type=int, default=6)
    ap.add_argument('--limit', type=int, default=0, help='use only the first N training images (smoke test)')
    ap.add_argument('--eval-only', action='store_true')
    a = ap.parse_args()
    torch.set_num_threads(a.threads)
    torch.manual_seed(0); random.seed(0)

    import onnx
    from onnx2torch import convert
    net = convert(onnx.load(a.model))
    train_items = load_split(a.data, 'train')
    val_items = load_split(a.data, 'val')
    if a.limit:
        train_items = train_items[:a.limit]; val_items = val_items[:max(16, a.limit // 8)]
    run = lambda x: unbatch(net(x), x.shape[0])

    t0 = time.time()
    base = evaluate(run, a.data, val_items)
    print(f'{os.path.basename(a.model)} on {len(val_items)} val images: mAP50 {base["mAP50"]}  recall {base["recall"]}  precision {base["precision"]}  ({time.time() - t0:.0f} s)', flush=True)
    if a.eval_only:
        print(json.dumps(base, indent=1))
        return

    # trainable: the head = the last 8 convolutions of each of the three levels (stem, 2 cls
    # convs, 2 reg convs, cls / reg / obj predictions), i.e. the last 24 Conv modules in graph order
    convs = []
    for node in net.graph.nodes:
        if node.op == 'call_module' and isinstance(net.get_submodule(node.target), torch.nn.Conv2d):
            convs.append(net.get_submodule(node.target))
    for p in net.parameters():
        p.requires_grad = a.train_layers == 'all'
    head = convs[-24:]
    for c in head:
        for p in c.parameters():
            p.requires_grad = True
    params = [p for p in net.parameters() if p.requires_grad]
    print(f'training {sum(p.numel() for p in params) / 1e6:.2f} M of {sum(p.numel() for p in net.parameters()) / 1e6:.2f} M parameters '
          f'on {len(train_items)} images, {a.epochs} epochs', flush=True)
    opt = torch.optim.AdamW(params, lr=a.lr, weight_decay=5e-4)
    steps = a.epochs * math.ceil(len(train_items) / a.batch)
    sched = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=a.lr, total_steps=steps, pct_start=0.1)
    best, log = None, []
    for ep in range(a.epochs):
        random.shuffle(train_items)
        t1, agg, nb = time.time(), {'iou': 0, 'cls': 0, 'obj': 0, 'pos': 0}, 0
        for i in range(0, len(train_items), a.batch):
            chunk = train_items[i:i + a.batch]
            xs, gts, igns = [], [], []
            for it in chunk:
                x, g, ign = sample(a.data, it, True)
                xs.append(x); gts.append(g); igns.append(ign)
            xb = torch.stack(xs)
            out = run(xb)
            loss, parts = loss_fn(out, gts, igns)
            opt.zero_grad()
            loss.backward()
            torch.nn.utils.clip_grad_norm_(params, 10.0)
            opt.step(); sched.step()
            for k in agg:
                agg[k] += parts[k]
            nb += 1
        ev = evaluate(run, a.data, val_items)
        row = {'epoch': ep + 1, 'sec': round(time.time() - t1), **{k: round(v / nb, 3) for k, v in agg.items()},
               'mAP50': ev['mAP50'], 'recall': ev['recall'], 'precision': ev['precision']}
        log.append(row)
        print(json.dumps(row), flush=True)
        if best is None or ev['mAP50'] > best[0]['mAP50']:
            best = (ev, {k: v.detach().clone() for k, v in net.state_dict().items()})
    net.load_state_dict(best[1])
    net.eval()
    torch.onnx.export(net, torch.zeros(1, 3, S, S), a.out, input_names=['images'], output_names=['output'], opset_version=13, dynamo=False)
    # the exported model must give what PyTorch gives
    import onnxruntime as ort
    x = sample(a.data, val_items[0], False)[0][None]
    ref = net(x).detach().numpy()
    got = ort.InferenceSession(a.out, providers=['CPUExecutionProvider']).run(None, {'images': x.numpy()})[0]
    diff = float(np.abs(ref - got).max())
    report = {'at': time.strftime('%Y-%m-%d %H:%M'), 'base_model': os.path.basename(a.model), 'out': os.path.basename(a.out),
              'train_images': len(train_items), 'val_images': len(val_items), 'epochs': a.epochs, 'train_layers': a.train_layers,
              'before': base, 'after': best[0], 'log': log, 'onnx_max_abs_diff': diff}
    rp = os.path.splitext(a.out)[0] + '.report.json'
    json.dump(report, open(rp, 'w', encoding='utf8'), indent=1)
    print(f'saved {a.out} (onnx vs torch max diff {diff:.2e}); val mAP50 {base["mAP50"]} -> {best[0]["mAP50"]}; report {rp}')


if __name__ == '__main__':
    main()
