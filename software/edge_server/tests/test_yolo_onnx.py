"""YOLO ONNX 后处理单元测试：letterbox / NMS / 各种输出布局（不需要 onnxruntime）。"""

import json

import numpy as np
import pytest

from edge_server.core.yolo_onnx import (
    YoloOnnxDetector,
    YoloUnavailable,
    decode_outputs,
    letterbox,
    load_label_file,
    nms,
    resolve_model_path,
    unletterbox_boxes,
)


def _raw_v8(boxes, scores, classes, num_classes=80):
    """构造 ultralytics 默认布局 [1, 4+nc, N]。"""
    count = len(boxes)
    output = np.zeros((1, 4 + num_classes, count), dtype=np.float32)
    for index, (box, score, class_id) in enumerate(zip(boxes, scores, classes)):
        cx, cy, width, height = box
        output[0, 0:4, index] = [cx, cy, width, height]
        output[0, 4 + class_id, index] = score
    return output


def test_letterbox_roundtrip_boxes():
    image = np.zeros((360, 480, 3), dtype=np.uint8)
    padded, ratio, pad_x, pad_y = letterbox(image, 320, 320)
    assert padded.shape == (320, 320, 3)
    # 4:3 原图缩到 320x240，上下各 40 灰边。
    assert abs(ratio - 320.0 / 480.0) < 1e-6
    assert (pad_x, pad_y) == (0, 40)

    boxes = np.array([[40.0, 30.0, 120.0, 130.0]], dtype=np.float32)
    in_letterbox = np.array(
        [
            [
                boxes[0, 0] * ratio + pad_x,
                boxes[0, 1] * ratio + pad_y,
                boxes[0, 2] * ratio + pad_x,
                boxes[0, 3] * ratio + pad_y,
            ]
        ],
        dtype=np.float32,
    )
    restored = unletterbox_boxes(in_letterbox, ratio, pad_x, pad_y, 480, 360)
    assert np.allclose(restored, boxes, atol=0.01)


def test_unletterbox_clips_to_image():
    boxes = np.array([[-20.0, -10.0, 900.0, 900.0]], dtype=np.float32)
    clipped = unletterbox_boxes(boxes, 1.0, 0, 0, 640, 480)
    assert clipped.tolist() == [[0.0, 0.0, 640.0, 480.0]]


def test_nms_suppresses_overlaps_and_keeps_different_classes():
    boxes = np.array(
        [
            [0.0, 0.0, 100.0, 100.0],
            [5.0, 5.0, 105.0, 105.0],  # 与第 1 个高度重叠
            [200.0, 200.0, 260.0, 260.0],
        ],
        dtype=np.float32,
    )
    scores = np.array([0.9, 0.8, 0.7], dtype=np.float32)
    keep = nms(boxes, scores, 0.45)
    assert keep.tolist() == [0, 2]


def test_decode_v8_layout_and_transposed():
    boxes = [(100.0, 100.0, 40.0, 40.0), (300.0, 220.0, 60.0, 30.0)]
    scores = [0.9, 0.6]
    classes = [7, 2]
    output = _raw_v8(boxes, scores, classes)

    decoded_boxes, decoded_scores, decoded_classes = decode_outputs(
        output, num_classes=80, conf=0.25, iou=0.45
    )
    assert decoded_classes.tolist() == [7, 2]
    np.testing.assert_allclose(decoded_scores, [0.9, 0.6], atol=1e-6)
    np.testing.assert_allclose(
        decoded_boxes,
        [[80.0, 80.0, 120.0, 120.0], [270.0, 205.0, 330.0, 235.0]],
        atol=1e-4,
    )

    # 转置导出 [1, N, 4+nc] 结果应一致。
    transposed_boxes, transposed_scores, transposed_classes = decode_outputs(
        output.transpose(0, 2, 1), num_classes=80, conf=0.25, iou=0.45
    )
    np.testing.assert_allclose(transposed_boxes, decoded_boxes, atol=1e-4)
    np.testing.assert_allclose(transposed_scores, decoded_scores, atol=1e-6)
    assert transposed_classes.tolist() == [7, 2]


def test_decode_without_class_count_infers_layout():
    output = _raw_v8([(100.0, 100.0, 40.0, 40.0)], [0.8], [3], num_classes=80)
    boxes, scores, classes = decode_outputs(output, num_classes=0, conf=0.2)
    assert boxes.shape == (1, 4)
    assert classes.tolist() == [3]
    assert scores[0] == pytest.approx(0.8)


def test_decode_yolov5_objectness_layout():
    num_classes = 80
    output = np.zeros((1, 3, 5 + num_classes), dtype=np.float32)
    output[0, 0] = [100.0, 100.0, 40.0, 40.0, 0.9, *([0.0] * num_classes)]
    output[0, 1] = [102.0, 101.0, 40.0, 40.0, 0.85, *([0.0] * num_classes)]
    output[0, 2] = [300.0, 300.0, 20.0, 20.0, 0.5, *([0.0] * num_classes)]
    output[0, 0, 5 + 3] = 0.8
    output[0, 1, 5 + 3] = 0.7
    output[0, 2, 5 + 9] = 0.6

    boxes, scores, classes = decode_outputs(
        output, num_classes=num_classes, conf=0.3, iou=0.45
    )
    # 第 2 个框与第 1 个重叠被 NMS 抑制；置信度 = objectness * class score。
    assert classes.tolist() == [3, 9]
    np.testing.assert_allclose(scores, [0.9 * 0.8, 0.5 * 0.6], atol=1e-6)
    assert boxes.shape == (2, 4)


def test_decode_end2end_layout():
    output = np.zeros((1, 2, 6), dtype=np.float32)
    output[0, 0] = [10.0, 20.0, 50.0, 80.0, 0.9, 2.0]
    output[0, 1] = [60.0, 60.0, 90.0, 90.0, 0.4, 5.0]
    boxes, scores, classes = decode_outputs(output, conf=0.25, end2end=True, max_det=10)
    assert classes.tolist() == [2, 5]
    np.testing.assert_allclose(scores, [0.9, 0.4], atol=1e-6)
    np.testing.assert_allclose(boxes[0], [10.0, 20.0, 50.0, 80.0], atol=1e-6)


def test_decode_respects_confidence_and_max_det():
    boxes = [(100.0, 100.0, 40.0, 40.0), (300.0, 100.0, 40.0, 40.0)]
    scores = [0.9, 0.3]
    output = _raw_v8(boxes, scores, [1, 2])
    _, low_scores, low_classes = decode_outputs(output, num_classes=80, conf=0.5)
    np.testing.assert_allclose(low_scores, [0.9], atol=1e-6)
    assert low_classes.tolist() == [1]

    limited, _, _ = decode_outputs(output, num_classes=80, conf=0.1, max_det=1)
    assert limited.shape[0] == 1


def test_decode_empty_and_malformed():
    assert decode_outputs(None)[0].shape == (0, 4)
    assert decode_outputs(np.zeros((0,), dtype=np.float32))[0].shape == (0, 4)
    assert decode_outputs(np.zeros((1, 2, 3), dtype=np.float32))[0].shape == (0, 4)


def test_resolve_model_path_prefers_existing_file(tmp_path):
    model = tmp_path / "custom.onnx"
    model.write_bytes(b"fake")
    resolved = resolve_model_path("custom.onnx", model_dir=str(tmp_path))
    assert resolved == str(model)


def test_resolve_model_path_defaults_to_package_model():
    resolved = resolve_model_path("")
    assert resolved.endswith("model/yolov8n.onnx")


def test_load_label_file_txt_and_json(tmp_path):
    txt = tmp_path / "labels.txt"
    txt.write_text("person\nchair\n", encoding="utf-8")
    assert load_label_file(str(txt)) == ["person", "chair"]

    raw = tmp_path / "labels.json"
    raw.write_text(json.dumps({"0": "cat", "1": "dog"}), encoding="utf-8")
    assert load_label_file(str(raw)) == ["cat", "dog"]


def test_detector_raises_when_model_missing(tmp_path):
    detector = YoloOnnxDetector(str(tmp_path / "missing.onnx"))
    with pytest.raises(YoloUnavailable):
        detector.load()


def test_detector_detect_empty_frame_is_noop():
    detector = YoloOnnxDetector("model/yolov8n.onnx")
    assert detector.detect(None) == []
    assert detector.detect(np.zeros((0, 0, 3), dtype=np.uint8)) == []
