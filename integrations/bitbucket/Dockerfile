# The DiffCI pipe for Bitbucket Pipelines: the published CLI of the same version, git and pipe.sh.
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f

ARG DIFFCI_CLI_VERSION=0.3.105

LABEL org.opencontainers.image.title="DiffCI pipe" \
      org.opencontainers.image.description="Bitbucket Pipelines pipe that says which tests a change affects, and why." \
      org.opencontainers.image.url="https://diffci.com" \
      org.opencontainers.image.source="https://github.com/DiffCI/core" \
      org.opencontainers.image.licenses="MIT"

# Pipelines mounts the clone into this container owned by another user, and git refuses to read a
# repository it does not own unless told to trust it.
RUN apk add --no-cache bash git \
 && git config --system --add safe.directory '*'

RUN npm install --global --ignore-scripts --no-audit --no-fund --no-update-notifier "@diffci.com/diffci@${DIFFCI_CLI_VERSION}" \
 && npm cache clean --force

COPY --chmod=0755 pipe.sh /pipe.sh

# Not root. Pipelines checks out with umask 000, so the clone stays writable for the report and for a fetch.
USER node

ENTRYPOINT ["/pipe.sh"]
