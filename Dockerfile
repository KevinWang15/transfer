FROM node:22-alpine

WORKDIR /app
COPY package.json package-lock.json ./
RUN apk add --no-cache libstdc++ \
    && apk add --no-cache --virtual .build-deps python3 make g++ \
    && npm ci --no-audit --no-fund \
    && apk del .build-deps \
    && npm cache clean --force

COPY . .
RUN npm run build

ENV NODE_ENV=production
EXPOSE 6611
VOLUME ["/app/data"]
CMD ["node", "server/index.js"]
