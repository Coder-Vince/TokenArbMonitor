# Only needed for container hosts (Fly, Koyeb, Railway). Vercel ignores this and
# builds via Nitro's Vercel preset instead.

# Build stage — needs devDependencies (vite, nitro, tailwind) and postinstall
# scripts, since esbuild/lightningcss fetch platform binaries.
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

# Runtime stage — Nitro bundles everything into .output (only node: builtins are
# imported), so there is no node_modules and no install step here.
FROM node:22-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
COPY --from=build /app/.output ./.output
EXPOSE 3000
CMD ["node", ".output/server/index.mjs"]
