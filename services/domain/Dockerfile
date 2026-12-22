FROM node:20-alpine
WORKDIR /app
COPY services/shared ./shared
COPY services/domain/package.json ./package.json
RUN npm install --omit=dev && cd shared && npm install --omit=dev
COPY services/domain/src ./src
ENV NODE_PATH=/app/shared/node_modules:/app/shared
EXPOSE 3002
CMD ["npm","start"]
