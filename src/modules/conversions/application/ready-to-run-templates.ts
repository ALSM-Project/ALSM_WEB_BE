const TEMURIN_JRE_IMAGES = {
  '17': 'eclipse-temurin:17-jre-alpine@sha256:2b4113ae80e31f103b284dd3bc3e008add670cf8555417b5b289fa1128f2f0a3',
  '21': 'eclipse-temurin:21-jre-alpine@sha256:5d7689f47d670aca766b9503a70bccc2d73b4eb9221ae8f714ae958313c4ce70',
} as const;

export function javaRuntimeDockerfileContent(javaVersion: string): string {
  const jreImage = javaVersion === '17' ? TEMURIN_JRE_IMAGES['17'] : TEMURIN_JRE_IMAGES['21'];
  return `# Ready-to-Run Runtime Dockerfile (Java ${javaVersion})
# Uses the pre-built executable JAR in artifacts/application.jar without running Maven package.
# To rebuild from source, use: docker build -f Dockerfile.source .
FROM ${jreImage}
WORKDIR /app

RUN addgroup -S app && adduser -S app -G app
COPY --chown=app:app artifacts/application.jar /app/app.jar

USER app

ENV SERVER_PORT=8080
ENV SPRING_PROFILES_ACTIVE=prod
EXPOSE 8080

HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=5 \\
  CMD wget -qO- "http://127.0.0.1:\${SERVER_PORT:-8080}/actuator/health" >/dev/null 2>&1 || exit 1

ENTRYPOINT ["java", "-jar", "/app/app.jar"]
`;
}

export function reactNginxConfContent(): string {
  return `server {
    listen 80;
    server_name _;
    root /usr/share/nginx/html;
    index index.html;

    gzip on;
    gzip_types text/plain text/css application/json application/javascript text/xml application/xml text/javascript image/svg+xml;

    add_header X-Content-Type-Options "nosniff" always;
    add_header X-Frame-Options "SAMEORIGIN" always;
    add_header Referrer-Policy "strict-origin-when-cross-origin" always;

    location /assets/ {
        expires 1y;
        add_header Cache-Control "public, immutable";
        try_files $uri =404;
    }

    location / {
        try_files $uri $uri/ /index.html;
    }
}
`;
}

export function reactRuntimeDockerfileContent(): string {
  return `# Ready-to-Run Runtime Dockerfile (Nginx static SPA)
# Serves the pre-built dist/ bundle without running npm install or npm run build.
# To rebuild from source, use: docker build -f Dockerfile.source .
FROM nginx:1.27-alpine

COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY dist/ /usr/share/nginx/html/

EXPOSE 80

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \\
  CMD wget -qO- "http://127.0.0.1:80/" >/dev/null 2>&1 || exit 1
`;
}

export function reactSourceDockerfileContent(): string {
  return `# Rebuild-from-source Dockerfile (React + Vite)
FROM node:22-alpine AS build
WORKDIR /workspace
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ARG VITE_API_BASE_URL=http://localhost:3000/api/v1
ENV VITE_API_BASE_URL=\${VITE_API_BASE_URL}
RUN npm run build

FROM nginx:1.27-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /workspace/dist /usr/share/nginx/html/
EXPOSE 80
`;
}

export function reactComposeYmlContent(serviceName: string): string {
  const safeName = serviceName.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '') || 'alsm-web-app';
  return `services:
  web:
    build:
      context: .
      dockerfile: Dockerfile
    container_name: ${safeName}
    ports:
      - "\${PORT:-8080}:80"
    restart: unless-stopped
`;
}

export function reactReadyToRunReadmeSection(publicApiBaseUrl?: string): string {
  return `
## Ready-to-Run Deployment (Pre-built \`dist/\`)

This package includes a pre-built production \`dist/\` bundle and an Nginx runtime configuration.
You can start the application immediately without running \`npm install\` or \`npm run build\`:

\`\`\`bash
docker compose up --build -d
\`\`\`

The application will be served at \`http://localhost:8080\` (with SPA fallback enabled in \`nginx.conf\`).
${publicApiBaseUrl ? `\nBuilt with public \`VITE_API_BASE_URL=${publicApiBaseUrl}\`.\n` : ''}
### Rebuilding from Source

If you modify any React components or need to change \`VITE_API_BASE_URL\`:

\`\`\`bash
# Option 1: Local Node.js rebuild
npm ci
npm run build

# Option 2: Docker rebuild from source
docker build -f Dockerfile.source --build-arg VITE_API_BASE_URL=http://localhost:3000/api/v1 -t alsm-app:custom .
\`\`\`
`;
}

export function javaReadyToRunReadmeSection(): string {
  return `
## Ready-to-Run Deployment (Pre-built \`artifacts/application.jar\`)

This package includes a pre-built executable Spring Boot JAR at \`artifacts/application.jar\`.
The default \`Dockerfile\` copies this JAR directly into a JRE image without re-running Maven:

\`\`\`bash
cp .env.example .env
# Edit .env with your database credentials
docker compose up --build -d
\`\`\`

### Rebuilding from Source

If you modify any Java source files or \`pom.xml\`:

\`\`\`bash
# Option 1: Local Maven rebuild
./mvnw -B clean package

# Option 2: Docker rebuild from source
docker build -f Dockerfile.source -t alsm-java-app:custom .
\`\`\`
`;
}
