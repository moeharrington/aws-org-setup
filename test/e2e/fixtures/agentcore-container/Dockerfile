FROM --platform=$BUILDPLATFORM golang:1.27.3-alpine AS build
ARG TARGETOS
ARG TARGETARCH
WORKDIR /src
COPY main.go .
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -o /agent-probe main.go

FROM scratch
COPY --from=build /agent-probe /agent-probe
EXPOSE 8080
ENTRYPOINT ["/agent-probe"]
