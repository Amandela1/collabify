FROM node:20.11.0-alpine3.19

WORKDIR /app

RUN apk add --no-cache \
    postgresql-client=16.1-r0 \
    redis=7.2.4-r0 \
    python3=3.11.6-r1 \
    sqlite=3.44.2-r0

COPY package.json ./

RUN npm install --frozen-lockfile

COPY . .

RUN npm run build

EXPOSE 3000 3001

CMD ["node", "dist/index.js"]

# TODO: split builder/runtime stages to reduce final image from ~600MB to ~200MB
