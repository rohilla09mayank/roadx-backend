FROM node:20-alpine
WORKDIR /app
COPY package.json ./package.json
COPY src ./src
RUN npm install --omit=dev
