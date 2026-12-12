# YOLO 模型目录

`http://<edge-server>/yolo` 的识别模型放在这里，由 `edge_server_node` 懒加载
（第一次点“开始识别”时才建 ONNX session），不需要装 PyTorch / ultralytics，
只需要 `onnxruntime`。

## 当前模型

| 项 | 值 |
|---|---|
| 文件 | `yolov8n.onnx`（约 12.7 MB） |
| 模型 | YOLOv8n，COCO 80 类检测 |
| 导出 | ultralytics 8.3.241，opset 12，`simplify=True`，固定输入 320×320 |
| 输入 | `images`，`float32[1, 3, 320, 320]`，RGB、`/255`、letterbox 灰边 |
| 输出 | `output0`，`float32[1, 84, 2100]`（4 个框参数 + 80 类分数，已含 sigmoid） |
| 类别名 | 模型 metadata `names`（附带 `labels.txt` 备份，每行一个类别） |
| 许可证 | AGPL-3.0（ultralytics 权重），来源见下 |

来源：Hugging Face `flightsnotights/yolov8n_onnx` 的 `yolov8n.onnx`
（ultralytics 官方导出格式）。**这是 AGPL-3.0 权重**，对外分发/商用前请自行确认
许可证要求；也可以换成你自己的模型。

## 换模型

1. 把 `.onnx` 放进本目录（例如 `yolov8n-640.onnx`）；
2. 需要时改运行配置 `edge.web.yolo.model`（相对文件名会先在本目录找）：
   ```yaml
   edge:
     web:
       yolo:
         model: "yolov8n-640.onnx"
   ```
3. 类别名优先读 ONNX metadata 的 `names`；没有时读同目录 `labels.txt`
   （每行一个，顺序 = class id）或 `labels.json`。

输入尺寸从 ONNX 模型读；动态输入模型可用 `edge.web.yolo.input_size` 指定。

导出示例（在有 torch 的机器上）：

```bash
pip install ultralytics
yolo export model=yolov8n.pt imgsz=320 format=onnx opset=12 simplify=True
```

树莓派 4B 实测（CPU、2 线程、320 输入）：约 **300–350 ms/帧**，所以网页侧默认
`fps: 1`、`threads: 2`（约多占半个核）；需要更高帧率就调大 `fps`（2 fps 约 0.9 个核），
或换更小的输入/模型。

## 离线安装 onnxruntime

树莓派通常没有外网。在有网的机器下载 aarch64 wheel（Python 3.10）：

```bash
pip download onnxruntime==1.19.2 --only-binary=:all: \
  --platform manylinux_2_28_aarch64 --python-version 310 \
  --abi cp310 --implementation cp --no-deps -d ./wheels
scp wheels/onnxruntime-*.whl ubuntu@<pi>:/tmp/
ssh ubuntu@<pi> 'sudo python3 -m pip install --no-deps /tmp/onnxruntime-*.whl'
```

`onnxruntime` 的 Python 依赖只有 numpy（Debian 自带的 1.21.5 就能跑）；metadata
里列的 `coloredlogs/sympy/...` 只用于量化等工具，推理不需要。
