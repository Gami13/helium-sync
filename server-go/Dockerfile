FROM golang:1.24-alpine AS builder
WORKDIR /src
COPY go.mod main.go ./
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/helium-sync .

FROM alpine:3.21
WORKDIR /app
COPY --from=builder /out/helium-sync /app/helium-sync
ENTRYPOINT ["/app/helium-sync"]
