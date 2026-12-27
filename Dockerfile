# The web API runs only the pinned standalone Linux release. No npm install,
# user cookies, browser profiles, local libraries or media in this image.
FROM node:24-bookworm-slim
WORKDIR /app
ADD --checksum=sha256:57fb976d662123be366065e364f0f4a8924007c2988c7b1ca3b309201333cc7a https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.12/yt-dlp_linux /app/yt-dlp/yt-dlp_linux
RUN chmod 0555 /app/yt-dlp/yt-dlp_linux
COPY scripts/cloud.mjs scripts/download.mjs scripts/public-tunnel.mjs ./scripts/
COPY src/mixer/providers.js ./src/mixer/
COPY yt-dlp/COPYING yt-dlp/LICENSE yt-dlp/THIRD_PARTY_LICENSES.txt ./yt-dlp/
COPY package.json ./
USER node
RUN test "$(./yt-dlp/yt-dlp_linux --ignore-config --version)" = 2026.12.12
EXPOSE 10000
CMD ["node", "scripts/cloud.mjs"]
