FROM node:22-slim
WORKDIR /app

COPY package.json package-lock.json ./
COPY api/package.json api/
COPY web/package.json web/
RUN npm ci -w web

COPY web web

# Next.js bakes rewrites in at build time, so the API address is a build arg.
ARG API_URL=http://api:4000
ENV API_URL=$API_URL
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build -w web

ENV NODE_ENV=production
EXPOSE 3000
CMD ["npm", "run", "start", "-w", "web"]
