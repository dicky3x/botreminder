FROM node:20
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY . .
ENV PORT=3000
ENV TZ=Asia/Jakarta
EXPOSE 3000
CMD ["npm", "start"]
