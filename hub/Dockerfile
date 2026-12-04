# 构建上下文是仓库根目录：docker build -f hub/Dockerfile .
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app

COPY hub/requirements.txt /app/hub/requirements.txt
RUN pip install --no-cache-dir -r /app/hub/requirements.txt

COPY hub /app/hub
COPY web /app/web

WORKDIR /app/hub
EXPOSE 8080
CMD ["python", "-m", "growinghome", "--config", "/config/config.yaml"]
