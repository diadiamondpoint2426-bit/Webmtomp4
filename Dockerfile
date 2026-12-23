FROM node:20-alpine

# Install native Linux FFmpeg (fast, reliable, zero WASM limits)
RUN apk add --no-cache ffmpeg

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY server.js ./

ENV PORT=10000
EXPOSE 10000

CMD ["node", "server.js"]
