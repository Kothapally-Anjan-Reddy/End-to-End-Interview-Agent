FROM python:3.11-slim

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PORT=3000

RUN apt-get update && apt-get install -y --no-install-recommends \
    libglib2.0-0 \
    libgomp1 \
    libgl1 \
    libegl1 \
    libgles2 \
    libxcb1 \
    libx11-6 \
    libxext6 \
    libxrender1 \
    libsm6 \
    libice6 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt .
RUN pip install --upgrade pip && pip install -r requirements.txt \
    && python -c "import cv2; from mediapipe.tasks.python import vision; print('VISION_LIBS_OK')"

COPY server.py schema.sql ./
COPY models ./models
COPY src ./src
COPY frontend ./frontend

RUN useradd --create-home --shell /bin/bash appuser \
    && mkdir -p api_logs email_logs identity_logs interview_traces media_recordings schedule_logs \
    && chown -R appuser:appuser /app

USER appuser

EXPOSE 3000

CMD ["sh", "-c", "uvicorn server:app --host 0.0.0.0 --port ${PORT:-3000} --proxy-headers --forwarded-allow-ips='*' --timeout-graceful-shutdown 1"]
