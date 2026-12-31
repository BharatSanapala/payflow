FROM node:22-alpine3.24
WORKDIR /app
COPY package.json package-lock.json.json /app/
RUN npm ci
COPY src /app/src
CMD ["node","index.js"]
EXPOSE 4001