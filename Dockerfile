# Build stage — needs devDependencies (vite, tailwind, esbuild) and postinstall
# scripts, since esbuild/lightningcss fetch platform binaries.
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

# Runtime stage — the SSR bundle still imports react, @tanstack/*, h3-v2 and
# seroval at runtime, so node_modules is required; it is not a standalone file.
FROM node:22-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY serve.js ./
EXPOSE 3000
CMD ["node", "serve.js"]
