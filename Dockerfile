# 巡影 v2 · Go 单二进制多阶段极简镜像（实测约 35.5 MB）
# 兼容原 docker-compose.fork.yml 全部环境变量、端口 3000、/app/logs、/app/strm 与 healthcheck。

ARG DOCKER_MIRROR
ARG NODE_IMAGE=node:22-alpine
ARG GO_IMAGE=golang:1.25-alpine
ARG ALPINE_IMAGE=alpine:3.21

# 阶段 1：极速构建 Preact + Vite 嵌入式前端（约 33 kB gzip，< 1s）
FROM ${DOCKER_MIRROR:+${DOCKER_MIRROR}/library/}${NODE_IMAGE} AS web-builder
WORKDIR /src/v2/web
COPY v2/web/package.json v2/web/package-lock.json ./
RUN npm ci
COPY v2/web/ ./
RUN npm run build

# 阶段 2：编译零 CGO 静态 Go 单二进制（内嵌前端静态产物）
FROM ${DOCKER_MIRROR:+${DOCKER_MIRROR}/library/}${GO_IMAGE} AS go-builder
WORKDIR /src/v2
ARG GOPROXY=https://goproxy.cn,direct
ARG GIT_SHA=unknown
ARG VERSION=2.0.0
COPY v2/go.mod v2/go.sum ./
RUN go env -w GOPROXY="${GOPROXY}" && go mod download
COPY v2/ ./
COPY --from=web-builder /src/v2/internal/webui/dist ./internal/webui/dist
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o /out/xunying ./cmd/xunying \
 && echo "${GIT_SHA}" > /out/BUILD_COMMIT \
 && echo "${VERSION}" > /out/BUILD_VERSION

# 阶段 3：极简运行时镜像（实测约 35.5 MB，含 /usr/local/bin/node 多调用兼容垫片）
FROM ${DOCKER_MIRROR:+${DOCKER_MIRROR}/library/}${ALPINE_IMAGE} AS runner
ARG GIT_SHA=unknown
ARG VERSION=2.0.0
LABEL org.opencontainers.image.title="巡影 v2" \
      org.opencontainers.image.description="Mediary Scout v2: Go single-binary + in-memory engine + embedded Preact SPA" \
      org.opencontainers.image.source="https://github.com/pickarm/mediary-scout" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.version="${VERSION}"
RUN apk add --no-cache ca-certificates tzdata
WORKDIR /app
COPY --from=go-builder /out/xunying /app/xunying
COPY --from=go-builder /out/BUILD_COMMIT /app/BUILD_COMMIT
COPY --from=go-builder /out/BUILD_VERSION /app/BUILD_VERSION
# 软链 node 承接旧 docker-compose.fork.yml 的 healthcheck 与 scripts/reset-password.mjs 命令
RUN ln -s /app/xunying /usr/local/bin/node && mkdir -p /app/logs /app/strm
ENV PORT=3000 \
    HOSTNAME=0.0.0.0 \
    TZ=Asia/Shanghai \
    MEDIA_TRACK_LOG_DIR=/app/logs \
    MEDIA_TRACK_STRM_ROOT=/app/strm
EXPOSE 3000
ENTRYPOINT ["/app/xunying"]
CMD ["serve"]
