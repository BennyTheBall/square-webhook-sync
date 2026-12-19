FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
COPY preview/package*.json ./preview/
RUN npm ci --omit=dev --ignore-scripts && npm ci --prefix preview --omit=dev --ignore-scripts
COPY src/config.js src/shopifyAuth.js ./src/
COPY preview/*.js ./preview/
USER node
CMD ["node","preview/monitor.js"]
