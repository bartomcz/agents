ARG NODE_VERSION=26.3.1
ARG ALPINE_VERSION=3.24
ARG PI_VERSION=0.80.2

FROM node:${NODE_VERSION}-alpine${ALPINE_VERSION} AS build                                                                                                

WORKDIR /opt/pi

RUN npm init -y \
    && npm install --no-audit --no-fund --ignore-scripts --omit=optional --omit=dev @earendil-works/pi-coding-agent@${PI_VERSION} \
    && npm cache clean --force

FROM alpine:${ALPINE_VERSION}

RUN apk add --no-cache libstdc++

COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /opt/pi/node_modules /opt/pi/node_modules

RUN ln -s /usr/local/bin/node /usr/local/bin/nodejs \
    && ln -s /opt/pi/node_modules/@earendil-works/pi-coding-agent/dist/cli.js /usr/local/bin/pi

CMD ["/bin/sh"]
