FROM node:24-bookworm-slim AS ui
WORKDIR /work
COPY frontend/package*.json ./
RUN npm ci --ignore-scripts
COPY frontend/src ./src
COPY frontend/index.html frontend/tsconfig.json ./
RUN npm run build

FROM python:3.12-slim
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 SYSGUARD_DB=/app/var/sysguard.sqlite
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt && useradd -m runner && mkdir var && chown runner var
COPY sysguard.py ./
COPY core ./core
COPY collectors ./collectors
COPY backend ./backend
COPY world_model ./world_model
COPY prediction_agent ./prediction_agent
COPY security_foundation ./security_foundation
COPY meta_agent ./meta_agent
COPY red_blue ./red_blue
COPY examples/telemetry.json ./examples/telemetry.json
COPY --from=ui /work/dist ./frontend/dist
USER runner
CMD ["python","-m","uvicorn","backend.api:create_app","--factory","--host","0.0.0.0","--port","8765"]
