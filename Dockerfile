FROM node:22-bookworm-slim AS dependencies
WORKDIR /app
COPY package*.json ./
RUN npm ci

FROM dependencies AS build
COPY . .
RUN npm run build

# JDK and Maven for Ready-to-Run Java builds; a JRE alone can only run the converter.
FROM maven:3.9-eclipse-temurin-21 AS java-toolchain

FROM node:22-bookworm-slim AS production
WORKDIR /app
ENV NODE_ENV=production \
    JAVA_HOME=/opt/java/openjdk \
    MAVEN_HOME=/usr/share/maven \
    PATH=/opt/java/openjdk/bin:/usr/share/maven/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

# Install Python 3 and Unicode TrueType fonts for PDF generation
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    ca-certificates \
    fonts-liberation \
    fonts-dejavu-core \
  && rm -rf /var/lib/apt/lists/*

COPY --from=java-toolchain /opt/java/openjdk /opt/java/openjdk
COPY --from=java-toolchain /usr/share/maven /usr/share/maven
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY --from=build /app/fonts ./fonts
RUN mkdir -p /app/storage /app/logs /home/node/.m2 /home/node/.npm \
  && chown -R node:node /app/storage /app/logs /home/node/.m2 /home/node/.npm
# Maven's default heap runs out while compiling about 300 converted programs; the build service filters the environment.
RUN echo 'MAVEN_OPTS="${MAVEN_OPTS:--Xmx3g}"' > /etc/mavenrc
USER node
EXPOSE 3000
CMD ["node", "dist/main"]
