
FROM node:22-slim

WORKDIR /app

# Install Python and C++ build tools
RUN apt-get update && apt-get install -y python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package*.json ./

RUN npm ci --omit=dev

COPY src ./src

ENV NODE_ENV=production PORT=3000 DB_PATH=/data/tomato.db

VOLUME /data

EXPOSE 3000

CMD ["node", "src/server.js"]
