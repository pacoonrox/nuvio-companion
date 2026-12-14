FROM node:24-alpine

RUN apk add --no-cache ffmpeg

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev

COPY providers.json ./
COPY src ./src
COPY public ./public

ENV NODE_ENV=production
ENV PORT=7080
ENV DATA_DIR=/data

VOLUME ["/data"]
EXPOSE 7080

CMD ["node", "src/server.js"]
