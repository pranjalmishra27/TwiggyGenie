FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --include=dev
COPY . .
RUN npm run build
# Run as the image's non-root "node" user (uid 1000). Hugging Face Spaces runs
# containers as uid 1000, so the SQLite directory must be writable by it.
RUN mkdir -p /data && chown node:node /data
USER node
ENV NODE_ENV=production PORT=8787 DATA_DIR=/data
EXPOSE 8787
CMD ["npx", "tsx", "src/main.ts"]
