FROM node:24-alpine

WORKDIR /app
COPY package.json package-lock.json app-version.json Kashish-Night-Wear.apk ./
RUN npm ci --omit=dev
COPY src ./src
COPY public ./public

RUN mkdir -p /app/data
ENV PORT=3000
ENV HOST=0.0.0.0
ENV DB_PATH=/app/data/ledger.db

EXPOSE 3000
CMD ["node", "src/server.js"]
