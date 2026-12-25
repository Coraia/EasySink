FROM python:3.12-slim

WORKDIR /app
COPY pyproject.toml ./
COPY src ./src
COPY services/public_source_relay ./services/public_source_relay

RUN pip install --no-cache-dir fastapi uvicorn httpx certifi pydantic

ENV PYTHONPATH=/app/src:/app \
    EASYSINK_RELAY_DATA_DIR=/data

VOLUME ["/data"]
EXPOSE 8787

CMD ["uvicorn", "services.public_source_relay.app:app", "--host", "0.0.0.0", "--port", "8787"]
