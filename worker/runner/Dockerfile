# Hackable's code runner: Python 3, Node, Java and C++ in one image.
# The CodeRunner Durable Object starts it with no network and runs runner.py.
FROM ubuntu:24.04

COPY --from=node:22-trixie-slim /usr/local/bin/node /usr/local/bin/node

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      python3 python3-sortedcontainers openjdk-21-jdk-headless g++ libc6-dev \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin runner

COPY runner.py /opt/runner/runner.py
COPY drivers /opt/runner/drivers

# Compile once at build time what every C++ and Java run would otherwise redo.
RUN python3 /opt/runner/runner.py --prepare && chmod -R a+rX /opt/runner

# Commands arrive through exec(); this only keeps the container up.
CMD ["sleep", "infinity"]
