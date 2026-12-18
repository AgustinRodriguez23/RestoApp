# Se construye desde la raíz del monorepo (ver "context" en docker-compose.yml), donde está el package-lock.json:
# npm ci instala exactamente las versiones que probó el CI. Solo hace falta el package.json de este servicio.

# ---- Etapa 1: build ----
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY services/tabs-service/package.json services/tabs-service/
RUN npm ci -w tabs-service
COPY services/tabs-service/tsconfig.json services/tabs-service/tsconfig.build.json services/tabs-service/nest-cli.json services/tabs-service/
COPY services/tabs-service/src services/tabs-service/src
RUN npm run build -w tabs-service

# ---- Etapa 2: imagen final (solo dependencias de producción) ----
FROM node:24-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY services/tabs-service/package.json services/tabs-service/
RUN npm ci -w tabs-service --omit=dev && npm cache clean --force
COPY --from=build /app/services/tabs-service/dist services/tabs-service/dist
WORKDIR /app/services/tabs-service
USER node
EXPOSE 3006
CMD ["node", "dist/main"]
