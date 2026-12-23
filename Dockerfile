FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --chown=node src ./src
COPY --chown=node public ./public
USER node
CMD ["node", "src/main.ts"]
