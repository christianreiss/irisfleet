# Pinned by multi-arch index digest; refreshed by scripts/update-base-images.sh.
ARG PYTHON_IMAGE=python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64
FROM ${PYTHON_IMAGE}
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /worker
COPY --chmod=0644 worker.py job_events.py .
# What is said in a file is understood by chat-voice; only its socket is mounted here.
ENV DATA_ROOT=/app/storage
USER 10001:10001
RUN python -c "import worker, job_events"
CMD ["python", "worker.py"]
