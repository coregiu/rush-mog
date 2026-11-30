# Rush-MOG Center Server（SmolVLA HTTP 推理）镜像
#
# 基础 CPU 镜像（默认 INSTALL_VLA=0，只装 numpy/Pillow/PyYAML，可跑 stub）：
#   docker build -f deploy/Dockerfile -t rush-mog/center-server:0.2.0 .
#
# GPU 主机（安装 torch/lerobot；CUDA 版本按主机驱动选择基础镜像）：
#   docker build -f deploy/Dockerfile \
#     --build-arg BASE_IMAGE=nvidia/cuda:12.4.1-cudnn-runtime-ubuntu22.04 \
#     --build-arg INSTALL_VLA=1 \
#     -t rush-mog/center-server:0.2.0-gpu .
#
# 国内网络 / 私有镜像源：
#   --build-arg PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple
#
# 说明：
# - torch 的 CUDA wheel 约 2GB+，INSTALL_VLA=1 首次构建较慢；
# - 模型权重**不打进镜像**，运行时挂载到 /models（见 deploy/DEPLOY.md）；
# - 离线机器可先在联网机器 `docker save`，到现场 `docker load`。

ARG BASE_IMAGE=python:3.11-slim
FROM ${BASE_IMAGE}

ARG INSTALL_VLA=0
ARG PIP_INDEX_URL=

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    HF_HOME=/home/app/.cache/huggingface \
    CENTER_SERVER_CONFIG=/app/config.yaml

LABEL org.opencontainers.image.title="Rush-MOG Center Server" \
      org.opencontainers.image.description="SmolVLA HTTP inference service for Rush-MOG" \
      org.opencontainers.image.version="0.2.0"

# nvidia/cuda 基础镜像没有 pip，需要先装 python3/pip；python:slim 已有。
# PIP_INDEX_URL 非空时写成 pip.conf，后续所有 pip 层都会走该镜像源。
RUN if ! command -v pip3 >/dev/null 2>&1; then \
        apt-get update && \
        DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
            python3 python3-pip python3-venv curl && \
        rm -rf /var/lib/apt/lists/* && \
        ln -sf /usr/bin/python3 /usr/local/bin/python; \
    fi && \
    if [ -n "$PIP_INDEX_URL" ]; then \
        pip3 config set global.index-url "$PIP_INDEX_URL" && \
        pip3 config set global.trusted-host "$(echo "$PIP_INDEX_URL" | sed -E 's#^https?://([^/]+).*#\1#')"; \
    fi

# VLA 栈（lerobot/opencv/torchvision）运行期 + 编译依赖：
# - opencv 需要 libGL/libglib，torch 需要 libgomp；
# - lerobot 依赖 evdev，需要 linux/input.h（linux-libc-dev）和 Python.h/gcc；
# - PyAV/torchcodec 需要 ffmpeg 运行库，av 无 wheel 时还要 dev 头文件。
# CPU/stub 镜像不装，保持体积。
RUN if [ "$INSTALL_VLA" = "1" ]; then \
        apt-get update && \
        DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
            libgl1 libglib2.0-0 libgomp1 \
            build-essential python3-dev linux-libc-dev pkg-config \
            ffmpeg libsndfile1 \
            libavformat-dev libavcodec-dev libavutil-dev libswscale-dev && \
        rm -rf /var/lib/apt/lists/*; \
    fi

WORKDIR /app

# 依赖层单独缓存：只改代码时不重复装依赖
COPY requirements.txt requirements-vla.txt ./
RUN pip3 install --no-cache-dir -r requirements.txt
RUN if [ "$INSTALL_VLA" = "1" ]; then \
        pip3 install --no-cache-dir -r requirements-vla.txt; \
    else \
        echo "INSTALL_VLA=0: 只安装基础依赖（真实模型加 --build-arg INSTALL_VLA=1）"; \
    fi

COPY pyproject.toml README.md ./
COPY center_server ./center_server
COPY config.yaml config.stub.yaml ./
# 非 editable：Ubuntu 22.04 自带的 setuptools 59 没有 build_editable hook，
# CUDA 基础镜像上 `pip install -e .` 会直接报 PEP 660 错误。
RUN pip3 install --no-cache-dir --no-deps .

# 非 root 运行；模型目录/HF 缓存由 compose 或 -v 挂载
RUN useradd --create-home --shell /usr/sbin/nologin app && \
    mkdir -p /home/app/.cache/huggingface /models && \
    chown -R app:app /home/app /models
USER app

EXPOSE 8000

# /healthz 只表示进程存活；模型是否就绪看 /v1/ready（预热后 200）
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/healthz', timeout=2)"

ENTRYPOINT ["python", "-m", "center_server"]
# 不在这里写死 --config：否则 compose 的 CENTER_SERVER_CONFIG（如 config.stub.yaml）
# 会被 CMD 覆盖。镜像默认已 ENV CENTER_SERVER_CONFIG=/app/config.yaml。

