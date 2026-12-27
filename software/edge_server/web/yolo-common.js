/* YOLO 识别页 / 手柄页共用的小工具：API 客户端 + 画框。
 *
 * 不依赖任何第三方库，离线可用（树莓派部署通常没有外网）。
 */
(function (global) {
    'use strict';

    const PALETTE = [
        '#4ecdc4', '#ffd166', '#ff8fab', '#8ecae6', '#b5e48c',
        '#c8b6ff', '#ffb4a2', '#90dbf4', '#f1c0e8', '#a3e635',
        '#fca311', '#7dd3fc', '#f4978e', '#caffbf', '#9bf6ff',
    ];

    async function request(path, options) {
        const response = await fetch(path, {
            cache: 'no-store',
            ...options,
        });
        let payload = null;
        try {
            payload = await response.json();
        } catch (error) {
            payload = null;
        }
        if (!response.ok) {
            const message = (payload && payload.error && payload.error.message)
                || `HTTP ${response.status}`;
            const failure = new Error(message);
            failure.status = response.status;
            failure.payload = payload;
            throw failure;
        }
        return payload || {};
    }

    const api = {
        status: () => request('/api/yolo'),
        detections: () => request('/api/yolo/detections'),
        detectionsStream: '/api/yolo/detections/stream',
        update: (fields) => request('/api/yolo', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(fields || {}),
        }),
    };

    function colorFor(label) {
        const text = String(label || '');
        let hash = 0;
        for (let index = 0; index < text.length; index += 1) {
            hash = ((hash << 5) - hash + text.charCodeAt(index)) | 0;
        }
        return PALETTE[Math.abs(hash) % PALETTE.length];
    }

    /** object-fit: contain 时，图片在容器里的实际矩形（画框必须用这个）。 */
    function fitRect(containerWidth, containerHeight, imageWidth, imageHeight) {
        const cw = Math.max(0, Number(containerWidth) || 0);
        const ch = Math.max(0, Number(containerHeight) || 0);
        const iw = Number(imageWidth) || 0;
        const ih = Number(imageHeight) || 0;
        if (!iw || !ih || !cw || !ch) {
            return { x: 0, y: 0, width: cw, height: ch };
        }
        const scale = Math.min(cw / iw, ch / ih);
        const width = iw * scale;
        const height = ih * scale;
        return {
            x: (cw - width) / 2,
            y: (ch - height) / 2,
            width,
            height,
        };
    }

    function prepareCanvas(canvas) {
        const dpr = Math.min(2, global.devicePixelRatio || 1);
        const width = Math.max(1, Math.round(canvas.clientWidth * dpr));
        const height = Math.max(1, Math.round(canvas.clientHeight * dpr));
        if (canvas.width !== width || canvas.height !== height) {
            canvas.width = width;
            canvas.height = height;
        }
        const ctx = canvas.getContext('2d');
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight);
        return ctx;
    }

    function roundedRect(ctx, x, y, width, height, radius) {
        if (typeof ctx.roundRect === 'function') {
            ctx.beginPath();
            ctx.roundRect(x, y, width, height, radius);
            return;
        }
        const r = Math.min(radius, width / 2, height / 2);
        ctx.beginPath();
        ctx.moveTo(x + r, y);
        ctx.arcTo(x + width, y, x + width, y + height, r);
        ctx.arcTo(x + width, y + height, x, y + height, r);
        ctx.arcTo(x, y + height, x, y, r);
        ctx.arcTo(x, y, x + width, y, r);
        ctx.closePath();
    }

    function clear(canvas) {
        if (!canvas) {
            return;
        }
        const ctx = prepareCanvas(canvas);
        ctx.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight);
    }

    /**
     * 在 canvas 上画检测框；坐标用归一化 norm（0~1），与分辨率/缩放解耦。
     * @param {HTMLCanvasElement} canvas
     * @param {HTMLImageElement|null} image 画面元素（用于计算 contain 后的矩形）
     * @param {Array} detections
     * @param {{lineWidth?: number}} [options]
     */
    function drawDetections(canvas, image, detections, options) {
        if (!canvas) {
            return null;
        }
        const ctx = prepareCanvas(canvas);
        const items = Array.isArray(detections) ? detections : [];
        if (!items.length) {
            return null;
        }
        const width = canvas.clientWidth;
        const height = canvas.clientHeight;
        const imageWidth = image ? (image.naturalWidth || image.width || width) : width;
        const imageHeight = image ? (image.naturalHeight || image.height || height) : height;
        const rect = fitRect(width, height, imageWidth, imageHeight);
        const lineWidth = (options && options.lineWidth) || 2;
        const fontSize = 12;
        const labelHeight = 19;

        for (const item of items) {
            const norm = Array.isArray(item.norm)
                ? item.norm
                : [0, 0, 0, 0];
            const x = rect.x + norm[0] * rect.width;
            const y = rect.y + norm[1] * rect.height;
            const boxWidth = norm[2] * rect.width;
            const boxHeight = norm[3] * rect.height;
            if (boxWidth <= 1 || boxHeight <= 1) {
                continue;
            }
            const color = colorFor(item.label);
            ctx.save();
            ctx.strokeStyle = color;
            ctx.lineWidth = lineWidth;
            ctx.shadowColor = 'rgba(0, 0, 0, 0.65)';
            ctx.shadowBlur = 4;
            ctx.strokeRect(x, y, boxWidth, boxHeight);
            ctx.restore();

            const text = `${item.label} ${Math.round((item.score || 0) * 100)}%`;
            ctx.font = `600 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
            const textWidth = ctx.measureText(text).width;
            const chipWidth = Math.min(rect.width, textWidth + 12);
            let chipX = Math.max(rect.x, Math.min(x, rect.x + rect.width - chipWidth));
            let chipY = y - labelHeight;
            if (chipY < rect.y) {
                chipY = y;
            }
            ctx.fillStyle = color;
            roundedRect(ctx, chipX, chipY, chipWidth, labelHeight, 4);
            ctx.fill();
            ctx.fillStyle = '#06110a';
            ctx.textBaseline = 'middle';
            ctx.fillText(text, chipX + 6, chipY + labelHeight / 2 + 0.5, chipWidth - 10);
        }
        return rect;
    }

    global.Yolo = {
        api,
        clear,
        colorFor,
        drawDetections,
        fitRect,
    };
})(window);
