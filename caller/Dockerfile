FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npx aai build --skip-tests

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/.aai ./.aai
COPY server.mjs .env.example ./
# node:24-slim's `node` user, by number, so a runtime can see it isn't root.
USER 1000:1000
EXPOSE 8080
CMD ["node", "server.mjs"]
