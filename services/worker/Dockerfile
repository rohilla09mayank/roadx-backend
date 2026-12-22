FROM node:20-alpine
WORKDIR /app
COPY services/worker ./
RUN npm install --omit=dev
CMD ["npm","start"]
