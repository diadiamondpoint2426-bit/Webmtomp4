FROM node:20-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    libreoffice-writer \
    libreoffice-impress \
    libreoffice-calc \
    tesseract-ocr \
    tesseract-ocr-hin \
    tesseract-ocr-eng \
    poppler-utils \
    ghostscript \
    python3 \
    python3-pil \
    fonts-dejavu-core \
    fonts-lohit-deva \
    fonts-liberation \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY exact_compress.py ./
COPY server.js ./

ENV PORT=10000
EXPOSE 10000

CMD ["node", "server.js"]
