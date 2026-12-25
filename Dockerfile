# WhatsApp MCP remoto: puente de WhatsApp + servidor MCP con OAuth. Guía: docs/DOCKER.md
# Cada etapa compila una parte; la imagen final solo recibe los resultados.
FROM golang:1.26-alpine3.24 AS bridge
RUN apk add --no-cache gcc musl-dev
WORKDIR /src
COPY whatsapp-bridge/go.mod whatsapp-bridge/go.sum ./
RUN go mod download
COPY whatsapp-bridge/ ./
RUN CGO_ENABLED=1 go build -mod=readonly -trimpath -ldflags="-s -w" -o /whatsapp-bridge .

# ffmpeg lee cualquier formato habitual, pero solo escribe lo que el puente necesita: notas de voz (Opus),
# stickers (WebP), GIF (H.264), PCM para las llamadas y MP3 para descargar notas de voz. Sin red ni listas de reproducción, un archivo no puede apuntar a otro sitio.
FROM alpine:3.24 AS ffmpeg
ARG FFMPEG_VERSION=8.1.4
ARG FFMPEG_SHA256=8155bdaf6640bfcec206d543a152832d1737a225eb64edf7d9e4f912f0f04bac
RUN apk add --no-cache build-base nasm pkgconf lame-dev opus-dev x264-dev libwebp-dev dav1d-dev zlib-dev
WORKDIR /src
RUN wget -q "https://ffmpeg.org/releases/ffmpeg-$FFMPEG_VERSION.tar.xz" -O ffmpeg.tar.xz \
 && echo "$FFMPEG_SHA256  ffmpeg.tar.xz" | sha256sum -c - \
 && tar xJf ffmpeg.tar.xz --strip-components=1 \
 && ./configure --prefix=/usr --disable-autodetect --disable-debug --disable-doc --disable-network \
      --disable-ffplay --disable-ffprobe --disable-avdevice \
      --enable-gpl --enable-zlib --enable-libopus --enable-libmp3lame --enable-libx264 --enable-libwebp --enable-libdav1d \
      --disable-encoders --enable-encoder=pcm_s16le,libopus,libmp3lame,libx264,libwebp,libwebp_anim \
      --disable-muxers --enable-muxer=pcm_s16le,ogg,mp3,mp4,webp \
      --disable-demuxer=hls,concat --disable-bsfs --enable-bsf=aac_adtstoasc,av1_frame_split,h264_mp4toannexb,hevc_mp4toannexb,vp9_superframe_split,null \
      --disable-protocols --enable-protocol=file \
      --disable-filters --enable-filter=scale,fps,format,pad,null,trim,setpts,transpose,hflip,vflip,rotate,aresample,aformat,anull,atrim,asetpts \
 && make -j"$(nproc)" ffmpeg \
 && strip ffmpeg

FROM oven/bun:1.4.5-alpine AS server
WORKDIR /src
COPY whatsapp-mcp-bun/package.json whatsapp-mcp-bun/bun.lock ./
RUN bun install --frozen-lockfile --production
COPY whatsapp-mcp-bun/ ./
# Un archivo por programa, con sus dependencias dentro: no hace falta node_modules.
RUN for program in index admin remote-grants read-media; do bun build --target=bun --minify-whitespace --minify-syntax "$program.ts" --outfile="/out/$program.js" || exit 1; done \
 && cp package.json node_modules/@hyzyla/pdfium/dist/pdfium.wasm /out/

FROM oven/bun:1.4.5-alpine
# procps-ng: el pgrep de Alpine no reconoce el puente y no se cerraría limpio al detener el contenedor.
RUN apk add --no-cache ca-certificates dav1d lame-libs libwebp libwebpmux opus procps-ng tzdata x264-libs zlib
WORKDIR /app/whatsapp-mcp-bun
COPY --from=ffmpeg /src/ffmpeg /usr/local/bin/ffmpeg
COPY --from=server /out/ ./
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
