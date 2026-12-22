FROM node:20-alpine
WORKDIR /app
COPY services/shared ./shared
COPY services/identity/package.json ./package.json
RUN npm install --omit=dev && cd shared && npm install --omit=dev
COPY services/identity/src ./src
ENV NODE_PATH=/app/shared/node_modules:/app/shared
COPY infra/db/migrations/001_initial.sql /app/migration.sql
EXPOSE 3001
CMD ["npm","start"]
