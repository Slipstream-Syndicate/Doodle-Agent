# Uses Node's built-in node:sqlite (unflagged since v23.4) rather than a native module,
# so the image needs no C++ toolchain and stays portable across architectures.
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist
# The widget scripts are served as static assets at runtime.
COPY src/widget ./src/widget
# Instruction templates: read at runtime so they can be edited without a rebuild.
COPY prompts ./prompts

# Run as the unprivileged user the base image already provides, and give it ownership
# of the SQLite directory so the volume is writable.
RUN mkdir -p /app/data && chown -R node:node /app
USER node

VOLUME ["/app/data"]
ENV DB_PATH=/app/data/reviews.db
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/index.js"]
