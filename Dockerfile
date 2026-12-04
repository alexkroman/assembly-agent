# assembly-agent: the built agent behind server.mjs (sign-in, tenancy), one long-lived
# process. Every key comes from the environment (fly secrets), never from the image.

FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# Bundle the agent and the page. The specs run in CI (scripts/check.sh), not in the image.
RUN npx aai build --skip-tests

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/.aai ./.aai
COPY .env.example ./
COPY server/server.mjs server/auth.mjs server/assemblyai-keys.mjs server/service-db.mjs ./server/
# node:24-slim's `node` user, by number, so a runtime can see it isn't root.
USER 1000:1000
EXPOSE 8080
CMD ["node", "server/server.mjs"]
