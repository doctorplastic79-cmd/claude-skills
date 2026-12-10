# Immagine del connettore MEGA MCP (Hugging Face Spaces, o qualunque host Docker).
# Segreti da impostare nell'host, mai qui: MEGA_EMAIL, MEGA_PASSWORD.
# Protezione dell'endpoint: AUTH_TOKEN (segreto) oppure AUTH_TOKEN_SHA256
# (impronta del token, può stare in chiaro, es. con ENV qui sotto).
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY server.js ./
RUN chown -R node:node /app
USER node
ENV NODE_ENV=production PORT=7860
EXPOSE 7860
CMD ["node", "server.js"]
