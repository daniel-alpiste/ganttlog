FROM node:22-alpine

WORKDIR /app

# Install deps first for layer caching
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY public ./public
COPY sql ./sql
COPY bin ./bin

ENV NODE_ENV=production
EXPOSE 3000

CMD ["node", "src/server.js"]
