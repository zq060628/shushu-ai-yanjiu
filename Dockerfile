FROM python:3.11-slim@sha256:07d4824036af339fa1b6ef769cc99d9c10a141769538b52b3b597c84f7a7b535 AS app
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
WORKDIR /app
COPY pyproject.toml uv.lock ./
COPY vendor ./vendor
COPY src ./src
COPY alembic.ini ./
COPY migrations ./migrations
RUN apt-get update && apt-get install -y --no-install-recommends fonts-wqy-zenhei \
    && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir uv==0.12.9 && uv sync --frozen --no-dev --no-editable
RUN useradd --create-home ledger && mkdir /app/data && chown -R ledger:ledger /app
USER ledger
ENV PATH="/app/.venv/bin:$PATH" LEDGER_HOST=0.0.0.0
EXPOSE 8765
CMD ["ledger", "serve"]

# Offline maintenance is opt-in; the API/worker image remains the default target.
FROM app AS maintenance
USER root
RUN apt-get update \
    && apt-get install -y --no-install-recommends postgresql-client-17 \
    && rm -rf /var/lib/apt/lists/*
COPY scripts/backup_assets.py /app/scripts/backup_assets.py
USER ledger
CMD ["python", "/app/scripts/backup_assets.py", "--help"]

FROM app AS runtime
