# Disi Analytics core — event ingestion, stats API, console.
#
# CGO is required: DuckDB is a C++ library. That rules out a scratch/alpine
# final stage, so we build and run on Debian slim and keep the image lean by
# copying only the binary — and the built console — forward.

# The console SPA. Core serves it from DISI_DASHBOARD_DIR, so it has to be in
# the image: without it, every /dashboard/ path 404s.
FROM node:22-bookworm-slim AS dashboard

WORKDIR /dashboard

# Cache the dependency install separately from source changes.
COPY dashboard/package.json dashboard/package-lock.json ./
RUN npm ci

COPY dashboard/ ./
RUN npm run build

FROM golang:1.26-bookworm AS build

WORKDIR /src

# Cache module downloads separately from source changes.
COPY core/go.mod core/go.sum ./
RUN go mod download

COPY core/ ./

ENV CGO_ENABLED=1
RUN go build -ldflags="-s -w" -o /out/core ./cmd/core

FROM debian:bookworm-slim

RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates \
	&& rm -rf /var/lib/apt/lists/*

# Run unprivileged: nothing here needs root.
RUN useradd --system --uid 10001 --create-home disi

COPY --from=build /out/core /usr/local/bin/core

# The built console. DISI_DASHBOARD_DIR points core here; the default
# (./dashboard) is a dev-only relative path that does not exist in the image.
COPY --from=dashboard /dashboard/dist /usr/local/share/disi-analytics/dashboard
ENV DISI_DASHBOARD_DIR=/usr/local/share/disi-analytics/dashboard

# The compose volume mounts here.
RUN mkdir -p /data && chown disi:disi /data
VOLUME /data
ENV DISI_DATA_DIR=/data

USER disi
EXPOSE 8080

ENTRYPOINT ["/usr/local/bin/core"]
