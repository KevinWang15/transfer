FROM node:22-alpine

WORKDIR /app
COPY package.json package-lock.json ./
RUN apk add --no-cache libstdc++ \
    && apk add --no-cache --virtual .build-deps python3 make g++ \
    && npm ci --no-audit --no-fund \
    && apk del .build-deps \
    && npm cache clean --force

COPY . .
# The path to serve the app under, such as /secure-file-transfer; empty for the root.
ARG BASE_PATH=""
RUN PUBLIC_URL="$BASE_PATH" npm run build

ENV NODE_ENV=production
ENV BASE_PATH=$BASE_PATH
EXPOSE 6611
VOLUME ["/app/data"]
CMD ["node", "server/index.js"]
