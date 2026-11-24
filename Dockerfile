FROM node:20-bookworm-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:20-bookworm-slim
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY package.json server.js backup.js ./
COPY lib ./lib
COPY public ./public
ENV DATA_DIR=/data HTTP_PORT=8380 HTTPS_PORT=8443
VOLUME /data
EXPOSE 8380 8443
CMD ["node", "server.js"]
