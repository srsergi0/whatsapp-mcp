# WhatsApp MCP remoto: puente de WhatsApp + servidor MCP con OAuth. Guía: docs/DOCKER.md
FROM golang:1.26-bookworm AS bridge
WORKDIR /src
COPY whatsapp-bridge/go.mod whatsapp-bridge/go.sum ./
RUN go mod download
COPY whatsapp-bridge/ ./
RUN CGO_ENABLED=1 go build -mod=readonly -trimpath -ldflags="-s -w" -o /whatsapp-bridge .

FROM oven/bun:1.4.5-debian
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates ffmpeg procps tzdata \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app/whatsapp-mcp-bun
COPY whatsapp-mcp-bun/package.json whatsapp-mcp-bun/bun.lock ./
RUN bun install --frozen-lockfile --production
COPY whatsapp-mcp-bun/ ./
COPY --from=bridge /whatsapp-bridge /app/whatsapp-bridge/whatsapp-bridge
COPY docker/entrypoint.sh docker/wa /usr/local/bin/
# El registro del puente va al volumen: el resto de la imagen puede ser de solo lectura.
RUN ln -s /data/bridge.log /app/whatsapp-bridge/bridge.log \
 && install -d -o bun -g bun -m 700 /data
ENV WHATSAPP_STORE_DIR=/data \
    WHATSAPP_REMOTE_HOST=0.0.0.0 \
    WHATSAPP_REMOTE_PORT=3940 \
    WHATSAPP_AUTO_UPDATE=0 \
    NODE_ENV=production
USER bun
VOLUME /data
EXPOSE 3940
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s CMD ["wa", "health"]
ENTRYPOINT ["entrypoint.sh"]
