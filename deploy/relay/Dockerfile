FROM rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock LICENSE ./
COPY crates/ crates/
COPY runtime-assets/pi-extensions/ runtime-assets/pi-extensions/
# Without packages/web/dist/index.html, hitchd-bin selects its bundled placeholder.
ENV CARGO_BUILD_JOBS=2 RUST_TEST_THREADS=2
RUN cargo build --locked --release -p hitchd-bin --bin hitchd

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/target/release/hitchd /usr/local/bin/hitchd
USER 65532:65532
EXPOSE 8787
ENTRYPOINT ["hitchd", "relay"]
