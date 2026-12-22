FROM node:20-alpine
WORKDIR /app
COPY services/realtime ./
RUN npm install --omit=dev
EXPOSE 3003
CMD ["npm","start"]
