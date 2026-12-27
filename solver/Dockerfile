FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    LD_LIBRARY_PATH=/opt/rocm/lib:/opt/qt/lib \
    QT_QPA_PLATFORM=offscreen \
    ROCM_PATH=/opt/rocm

# Minimal runtime shared libraries linked by the host-built GPUPokerSolver binary.
# ROCm (/opt/rocm), Qt6 (/opt/qt), the compiled binary (/app/build), and
# compairer resources (/app/resources) are bind-mounted read-only at runtime so
# the image stays small (~180 MB) and C++ rebuilds never require image rebuilds.
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        libatomic1 \
        libbrotli1 \
        libbz2-1.0 \
        libdbus-1-3 \
        libegl1 \
        libfontconfig1 \
        libfreetype6 \
        libgl1 \
        libglib2.0-0 \
        libgomp1 \
        libpng16-16t64 \
        libx11-6 \
        libxkbcommon0 \
        libzstd1 \
        zlib1g \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

EXPOSE 8765

ENTRYPOINT ["/app/build/GPUPokerSolver"]
CMD ["--server", "--bind", "0.0.0.0", "--port", "8765", "--resource-dir", "/app/resources"]
