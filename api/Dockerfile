FROM node:22-slim
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends poppler-utils tesseract-ocr \
  && rm -rf /var/lib/apt/lists/*

# install only the api workspace's dependencies (cached layer)
COPY package.json package-lock.json ./
COPY api/package.json api/
COPY web/package.json web/
RUN npm ci -w api

COPY api api
RUN npm run build -w api

WORKDIR /app/api
ENV NODE_ENV=production
EXPOSE 4000
CMD ["node", "dist/index.js"]
