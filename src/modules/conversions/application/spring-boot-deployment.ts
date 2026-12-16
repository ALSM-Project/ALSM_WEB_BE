export const MAVEN_WRAPPER_PROPERTIES = `wrapperVersion=3.3.4
distributionType=only-script
distributionUrl=https://repo.maven.apache.org/maven2/org/apache/maven/apache-maven/3.9.12/apache-maven-3.9.12-bin.zip
distributionSha256Sum=305773a68d6ddfd413df58c82b3f8050e89778e777f3a745c8e5b8cbea4018ef
distributionTarSha256Sum=fa2c9948729296c23afd18fd01a90f62cdda09a46191b54a8bc3764c2eee812e
`;

export const MAVEN_WRAPPER_SH = [
  '#!/bin/sh',
  '# ----------------------------------------------------------------------------',
  '# Licensed to the Apache Software Foundation (ASF) under one',
  '# or more contributor license agreements.  See the NOTICE file',
  '# distributed with this work for additional information',
  '# regarding copyright ownership.  The ASF licenses this file',
  '# to you under the Apache License, Version 2.0 (the',
  '# "License"); you may not use this file except in compliance',
  '# with the License.  You may obtain a copy of the License at',
  '#',
  '#    http://www.apache.org/licenses/LICENSE-2.0',
  '#',
  '# Unless required by applicable law or agreed to in writing,',
  '# software distributed under the License is distributed on an',
  '# "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY',
  '# KIND, either express or implied.  See the License for the',
  '# specific language governing permissions and limitations',
  '# under the License.',
  '# ----------------------------------------------------------------------------',
  '# Apache Maven Wrapper startup batch script, version 3.3.4',
  'set -euf',
  '[ "${MVNW_VERBOSE-}" != debug ] || set -x',
  '',
  'native_path() { printf %s\\\\n "$1"; }',
  'case "$(uname)" in',
  'CYGWIN* | MINGW*)',
  '  [ -z "${JAVA_HOME-}" ] || JAVA_HOME="$(cygpath --unix "$JAVA_HOME")"',
  '  native_path() { cygpath --path --windows "$1"; }',
  '  ;;',
  'esac',
  '',
  'set_java_home() {',
  '  if [ -n "${JAVA_HOME-}" ]; then',
  '    if [ -x "$JAVA_HOME/jre/sh/java" ]; then',
  '      JAVACMD="$JAVA_HOME/jre/sh/java"',
  '      JAVACCMD="$JAVA_HOME/jre/sh/javac"',
  '    else',
  '      JAVACMD="$JAVA_HOME/bin/java"',
  '      JAVACCMD="$JAVA_HOME/bin/javac"',
  '      if [ ! -x "$JAVACMD" ] || [ ! -x "$JAVACCMD" ]; then',
  '        echo "The JAVA_HOME environment variable is not defined correctly, so mvnw cannot run." >&2',
  '        return 1',
  '      fi',
  '    fi',
  '  else',
  '    JAVACMD="$(\'set\' +e; \'unset\' -f command 2>/dev/null; \'command\' -v java)" || :',
  '    JAVACCMD="$(\'set\' +e; \'unset\' -f command 2>/dev/null; \'command\' -v javac)" || :',
  '    if [ ! -x "${JAVACMD-}" ] || [ ! -x "${JAVACCMD-}" ]; then',
  '      echo "The java/javac command does not exist in PATH nor is JAVA_HOME set, so mvnw cannot run." >&2',
  '      return 1',
  '    fi',
  '  fi',
  '}',
  '',
  'hash_string() {',
  '  str="${1:-}" h=0',
  '  while [ -n "$str" ]; do',
  '    char="${str%"${str#?}"}"',
  '    h=$(((h * 31 + $(LC_CTYPE=C printf %d "\'$char")) % 4294967296))',
  '    str="${str#?}"',
  '  done',
  '  printf %x\\\\n $h',
  '}',
  '',
  'verbose() { :; }',
  '[ "${MVNW_VERBOSE-}" != true ] || verbose() { printf %s\\\\n "${1-}"; }',
  'die() { printf %s\\\\n "$1" >&2; exit 1; }',
  'trim() { printf "%s" "${1}" | tr -d \'[:space:]\'; }',
  '',
  'scriptDir="$(dirname "$0")"',
  'scriptName="$(basename "$0")"',
  'while IFS="=" read -r key value; do',
  '  case "${key-}" in',
  '  distributionUrl) distributionUrl=$(trim "${value-}") ;;',
  '  distributionSha256Sum) distributionSha256Sum=$(trim "${value-}") ;;',
  '  distributionTarSha256Sum) distributionTarSha256Sum=$(trim "${value-}") ;;',
  '  esac',
  'done <"$scriptDir/.mvn/wrapper/maven-wrapper.properties"',
  '[ -n "${distributionUrl-}" ] || die "cannot read distributionUrl property in $scriptDir/.mvn/wrapper/maven-wrapper.properties"',
  '',
  'MVN_CMD="mvn${scriptName#mvnw}"',
  '_MVNW_REPO_PATTERN=/org/apache/maven/',
  '[ -z "${MVNW_REPOURL-}" ] || distributionUrl="$MVNW_REPOURL$_MVNW_REPO_PATTERN${distributionUrl#*"$_MVNW_REPO_PATTERN"}"',
  'distributionUrlName="${distributionUrl##*/}"',
  'distributionUrlNameMain="${distributionUrlName%.*}"',
  'distributionUrlNameMain="${distributionUrlNameMain%-bin}"',
  'MAVEN_USER_HOME="${MAVEN_USER_HOME:-${HOME}/.m2}"',
  'MAVEN_HOME="${MAVEN_USER_HOME}/wrapper/dists/${distributionUrlNameMain-}/$(hash_string "$distributionUrl")"',
  '',
  'exec_maven() {',
  '  unset MVNW_VERBOSE MVNW_USERNAME MVNW_PASSWORD MVNW_REPOURL || :',
  '  exec "$MAVEN_HOME/bin/$MVN_CMD" "$@" || die "cannot exec $MAVEN_HOME/bin/$MVN_CMD"',
  '}',
  '',
  'if [ -d "$MAVEN_HOME" ]; then',
  '  verbose "found existing MAVEN_HOME at $MAVEN_HOME"',
  '  exec_maven "$@"',
  'fi',
  '',
  'if TMP_DOWNLOAD_DIR="$(mktemp -d)" && [ -d "$TMP_DOWNLOAD_DIR" ]; then',
  '  clean() { rm -rf -- "$TMP_DOWNLOAD_DIR"; }',
  '  trap clean HUP INT TERM EXIT',
  'else',
  '  die "cannot create temp dir"',
  'fi',
  '',
  'mkdir -p -- "${MAVEN_HOME%/*}"',
  'if ! command -v unzip >/dev/null; then',
  '  distributionUrl="${distributionUrl%.zip}.tar.gz"',
  '  distributionUrlName="${distributionUrl##*/}"',
  '  distributionSha256Sum="${distributionTarSha256Sum-}"',
  'fi',
  '__MVNW_QUIET_WGET=--quiet __MVNW_QUIET_CURL=--silent __MVNW_QUIET_UNZIP=-q __MVNW_QUIET_TAR=\'\'',
  '[ "${MVNW_VERBOSE-}" != true ] || __MVNW_QUIET_WGET=\'\' __MVNW_QUIET_CURL=\'\' __MVNW_QUIET_UNZIP=\'\' __MVNW_QUIET_TAR=v',
  'case "${MVNW_PASSWORD:+has-password}" in',
  "'' ) MVNW_USERNAME='' MVNW_PASSWORD='' ;;",
  'has-password) [ -n "${MVNW_USERNAME-}" ] || MVNW_USERNAME=\'\' MVNW_PASSWORD=\'\' ;;',
  'esac',
  '',
  'if [ -z "${MVNW_USERNAME-}" ] && command -v wget >/dev/null; then',
  '  wget ${__MVNW_QUIET_WGET:+"$__MVNW_QUIET_WGET"} "$distributionUrl" -O "$TMP_DOWNLOAD_DIR/$distributionUrlName" || die "wget: Failed to fetch $distributionUrl"',
  'elif [ -z "${MVNW_USERNAME-}" ] && command -v curl >/dev/null; then',
  '  curl ${__MVNW_QUIET_CURL:+"$__MVNW_QUIET_CURL"} -f -L -o "$TMP_DOWNLOAD_DIR/$distributionUrlName" "$distributionUrl" || die "curl: Failed to fetch $distributionUrl"',
  'elif set_java_home; then',
  '  javaSource="$TMP_DOWNLOAD_DIR/Downloader.java"',
  '  targetZip="$TMP_DOWNLOAD_DIR/$distributionUrlName"',
  '  cat >"$javaSource" <<-END',
  '\tpublic class Downloader extends java.net.Authenticator {',
  '\t  protected java.net.PasswordAuthentication getPasswordAuthentication() {',
  '\t    return new java.net.PasswordAuthentication(System.getenv("MVNW_USERNAME"), System.getenv("MVNW_PASSWORD").toCharArray());',
  '\t  }',
  '\t  public static void main(String[] args) throws Exception {',
  '\t    setDefault(new Downloader());',
  '\t    java.nio.file.Files.copy(java.net.URI.create(args[0]).toURL().openStream(), java.nio.file.Paths.get(args[1]).toAbsolutePath().normalize());',
  '\t  }',
  '\t}',
  '\tEND',
  '  "$(native_path "$JAVACCMD")" "$(native_path "$javaSource")" || die "Failed to compile Downloader.java"',
  '  "$(native_path "$JAVACMD")" -cp "$(native_path "$TMP_DOWNLOAD_DIR")" Downloader "$distributionUrl" "$(native_path "$targetZip")"',
  'fi',
  '',
  'if [ -n "${distributionSha256Sum-}" ]; then',
  '  if command -v sha256sum >/dev/null; then',
  '    actualChecksum=$(sha256sum "$TMP_DOWNLOAD_DIR/$distributionUrlName") || die "cannot hash Maven distribution"',
  '  elif command -v shasum >/dev/null; then',
  '    actualChecksum=$(shasum -a 256 "$TMP_DOWNLOAD_DIR/$distributionUrlName") || die "cannot hash Maven distribution"',
  '  else',
  '    die "sha256sum or shasum is required to verify the Maven distribution"',
  '  fi',
  '  [ "${actualChecksum%% *}" = "$distributionSha256Sum" ] || die "Maven distribution SHA-256 mismatch"',
  'fi',
  '',
  'if command -v unzip >/dev/null; then',
  '  unzip ${__MVNW_QUIET_UNZIP:+"$__MVNW_QUIET_UNZIP"} "$TMP_DOWNLOAD_DIR/$distributionUrlName" -d "$TMP_DOWNLOAD_DIR" || die "failed to unzip"',
  'else',
  '  tar xzf${__MVNW_QUIET_TAR:+"$__MVNW_QUIET_TAR"} "$TMP_DOWNLOAD_DIR/$distributionUrlName" -C "$TMP_DOWNLOAD_DIR" || die "failed to untar"',
  'fi',
  '',
  'actualDistributionDir=""',
  'if [ -d "$TMP_DOWNLOAD_DIR/$distributionUrlNameMain" ] && [ -f "$TMP_DOWNLOAD_DIR/$distributionUrlNameMain/bin/$MVN_CMD" ]; then',
  '  actualDistributionDir="$distributionUrlNameMain"',
  'fi',
  'if [ -z "$actualDistributionDir" ]; then',
  '  set +f',
  '  for dir in "$TMP_DOWNLOAD_DIR"/*; do',
  '    if [ -d "$dir" ] && [ -f "$dir/bin/$MVN_CMD" ]; then',
  '      actualDistributionDir="$(basename "$dir")"',
  '      break',
  '    fi',
  '  done',
  '  set -f',
  'fi',
  '[ -n "$actualDistributionDir" ] || die "Could not find Maven distribution directory in extracted archive"',
  'mv -- "$TMP_DOWNLOAD_DIR/$actualDistributionDir" "$MAVEN_HOME" || [ -d "$MAVEN_HOME" ] || die "fail to move MAVEN_HOME"',
  'clean || :',
  'exec_maven "$@"',
  '',
].join('\n');

export const MAVEN_WRAPPER_CMD = `<# : batch portion
@REM ----------------------------------------------------------------------------
@REM Apache Maven Wrapper startup batch script, version 3.3.4
@REM ----------------------------------------------------------------------------
@IF "%__MVNW_ARG0_NAME__%"=="" (SET __MVNW_ARG0_NAME__=%~nx0)
@SET __MVNW_CMD__=
@SET __MVNW_ERROR__=
@SET __MVNW_PSMODULEP_SAVE=%PSModulePath%
@SET PSModulePath=
@FOR /F "usebackq tokens=1* delims==" %%A IN (\`powershell -noprofile "& {$scriptDir='%~dp0'; $script='%__MVNW_ARG0_NAME__%'; icm -ScriptBlock ([Scriptblock]::Create((Get-Content -Raw '%~f0'))) -NoNewScope}"\`) DO @(
  IF "%%A"=="MVN_CMD" (set __MVNW_CMD__=%%B) ELSE IF "%%B"=="" (echo %%A) ELSE (echo %%A=%%B)
)
@SET PSModulePath=%__MVNW_PSMODULEP_SAVE%
@SET __MVNW_PSMODULEP_SAVE=
@SET __MVNW_ARG0_NAME__=
@SET MVNW_USERNAME=
@SET MVNW_PASSWORD=
@IF NOT "%__MVNW_CMD__%"=="" ("%__MVNW_CMD__%" %*)
@echo Cannot start maven from wrapper >&2 && exit /b 1
@GOTO :EOF
: end batch / begin powershell #>
$ErrorActionPreference = "Stop"
$wrapperProperties = Get-Content -Raw "$scriptDir/.mvn/wrapper/maven-wrapper.properties" | ConvertFrom-StringData
$distributionUrl = $wrapperProperties.distributionUrl
if (!$distributionUrl) { Write-Error "cannot read distributionUrl property in $scriptDir/.mvn/wrapper/maven-wrapper.properties" }
$MVN_CMD = $script -replace '^mvnw','mvn'
if ($env:MVNW_REPOURL) {
  $distributionUrl = "$env:MVNW_REPOURL/org/apache/maven/$($distributionUrl -replace '^.*/org/apache/maven/','')"
}
$distributionUrlName = $distributionUrl -replace '^.*/',''
$distributionUrlNameMain = $distributionUrlName -replace '\\.[^.]*$','' -replace '-bin$',''
$MAVEN_M2_PATH = if ($env:MAVEN_USER_HOME) { "$env:MAVEN_USER_HOME" } else { "$HOME/.m2" }
if (-not (Test-Path -Path $MAVEN_M2_PATH)) { New-Item -Path $MAVEN_M2_PATH -ItemType Directory | Out-Null }
$MAVEN_WRAPPER_DISTS = "$MAVEN_M2_PATH/wrapper/dists"
$MAVEN_HOME_PARENT = "$MAVEN_WRAPPER_DISTS/$distributionUrlNameMain"
$MAVEN_HOME_NAME = ([System.Security.Cryptography.SHA256]::Create().ComputeHash([byte[]][char[]]$distributionUrl) | ForEach-Object {$_.ToString("x2")}) -join ''
$MAVEN_HOME = "$MAVEN_HOME_PARENT/$MAVEN_HOME_NAME"
if (Test-Path -Path "$MAVEN_HOME" -PathType Container) {
  Write-Output "MVN_CMD=$MAVEN_HOME/bin/$MVN_CMD"
  exit $?
}
$TMP_DOWNLOAD_DIR_HOLDER = New-TemporaryFile
$TMP_DOWNLOAD_DIR = New-Item -Itemtype Directory -Path "$TMP_DOWNLOAD_DIR_HOLDER.dir"
$TMP_DOWNLOAD_DIR_HOLDER.Delete() | Out-Null
New-Item -Itemtype Directory -Path "$MAVEN_HOME_PARENT" -Force | Out-Null
$webclient = New-Object System.Net.WebClient
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$webclient.DownloadFile($distributionUrl, "$TMP_DOWNLOAD_DIR/$distributionUrlName") | Out-Null
if ($wrapperProperties.distributionSha256Sum -and (Get-FileHash -Algorithm SHA256 -LiteralPath "$TMP_DOWNLOAD_DIR/$distributionUrlName").Hash -ne $wrapperProperties.distributionSha256Sum) {
  Remove-Item -LiteralPath "$TMP_DOWNLOAD_DIR/$distributionUrlName" -Force
  $TMP_DOWNLOAD_DIR.Delete()
  throw "Maven distribution SHA-256 mismatch"
}
Expand-Archive "$TMP_DOWNLOAD_DIR/$distributionUrlName" -DestinationPath "$TMP_DOWNLOAD_DIR" | Out-Null
$actualDistributionDir = ""
$expectedPath = Join-Path "$TMP_DOWNLOAD_DIR" "$distributionUrlNameMain"
if ((Test-Path -Path $expectedPath -PathType Container) -and (Test-Path -Path (Join-Path "$expectedPath" "bin/$MVN_CMD") -PathType Leaf)) {
  $actualDistributionDir = $distributionUrlNameMain
}
if (!$actualDistributionDir) {
  Get-ChildItem -Path "$TMP_DOWNLOAD_DIR" -Directory | ForEach-Object {
    if (Test-Path -Path (Join-Path $_.FullName "bin/$MVN_CMD") -PathType Leaf) { $actualDistributionDir = $_.Name }
  }
}
if (!$actualDistributionDir) { Write-Error "Could not find Maven distribution directory in extracted archive" }
Rename-Item -Path "$TMP_DOWNLOAD_DIR/$actualDistributionDir" -NewName $MAVEN_HOME_NAME | Out-Null
try { Move-Item -Path "$TMP_DOWNLOAD_DIR/$MAVEN_HOME_NAME" -Destination $MAVEN_HOME_PARENT | Out-Null } finally {
  if (Test-Path $TMP_DOWNLOAD_DIR) { Remove-Item $TMP_DOWNLOAD_DIR -Recurse -Force | Out-Null }
}
Write-Output "MVN_CMD=$MAVEN_HOME/bin/$MVN_CMD"
`;

export function defaultDatabaseNameFor(artifactId: string): string {
  const sanitized = artifactId.replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '').toLowerCase();
  return `${sanitized || 'alsm_app'}_db`;
}

export function envExampleContent(artifactId: string): string {
  const defaultDb = defaultDatabaseNameFor(artifactId);
  return `# Environment configuration template for ${artifactId}
# Copy this file to .env before running Docker Compose or local Maven:
#   cp .env.example .env
# Never commit your real .env file or production credentials to version control.

# Spring profile: local | prod
SPRING_PROFILES_ACTIVE=local

# HTTP server port (Web API mode)
SERVER_PORT=8080

# PostgreSQL connection settings
# Note: inside Docker Compose, app uses service host "postgres" automatically.
# For local Maven runs outside Docker, DB_HOST defaults to localhost.
DB_HOST=localhost
DB_PORT=5432
DB_NAME=${defaultDb}
DB_USER=alsm_app
DB_PASSWORD=change_me_strong_password
`;
}

export function gitignoreContent(): string {
  return `target/
.idea/
*.iml
.vscode/
.env
.env.*
!.env.example
*.log
`;
}

export function dockerignoreContent(): string {
  return `.git/
.idea/
.vscode/
target/
**/target/
tmp/
temp/
data/
*.log
.env
.env.*
`;
}

const TEMURIN_IMAGES = {
  '17': {
    jdk: 'sha256:c4ca466f9ff25bdb4d28ff87199655c027d37b00226469e61d53f5fa11aae873',
    jre: 'sha256:2b4113ae80e31f103b284dd3bc3e008add670cf8555417b5b289fa1128f2f0a3',
  },
  '21': {
    jdk: 'sha256:c07bb82e004a166b5d3d63b84ad70e2e822f228505e2e0c0b8dfdc2890d22f13',
    jre: 'sha256:5d7689f47d670aca766b9503a70bccc2d73b4eb9221ae8f714ae958313c4ce70',
  },
} as const;

export function dockerfileContent(artifactId: string, javaVersion: string, legacy: boolean): string {
  const images = javaVersion === '17' ? TEMURIN_IMAGES['17'] : TEMURIN_IMAGES['21'];
  const copyConfig = legacy ? '\nCOPY Config.properties ./' : '';
  const repository = `--mount=type=cache,id=${artifactId}-maven-java-${javaVersion},target=/root/.m2/repository,sharing=locked`;
  return `# syntax=docker/dockerfile:1
# Multi-stage build for ${artifactId} (Java ${javaVersion})
ARG JDK_IMAGE=eclipse-temurin:${javaVersion}-jdk-alpine@${images.jdk}
ARG JRE_IMAGE=eclipse-temurin:${javaVersion}-jre-alpine@${images.jre}
FROM \${JDK_IMAGE} AS build
WORKDIR /workspace

COPY .mvn .mvn
COPY mvnw ./
RUN chmod +x mvnw && ./mvnw -B --version
COPY pom.xml ./
RUN ${repository} ./mvnw -B -ntp dependency:resolve${copyConfig}
COPY src ./src
RUN ${repository} ./mvnw -B -ntp clean package

FROM \${JRE_IMAGE} AS runtime
WORKDIR /app

RUN addgroup -S app && adduser -S app -G app
COPY --from=build --chown=app:app /workspace/target/${artifactId}.jar /app/app.jar

USER app

ENV SERVER_PORT=8080
ENV SPRING_PROFILES_ACTIVE=prod
EXPOSE 8080

HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=5 \\
  CMD wget -qO- "http://127.0.0.1:\${SERVER_PORT:-8080}/actuator/health" >/dev/null 2>&1 || exit 1

ENTRYPOINT ["java", "-jar", "/app/app.jar"]
`;
}

export function composeYmlContent(artifactId: string, hasMigratedData = false): string {
  const seedService = hasMigratedData
    ? `
  data-seed:
    image: postgres:16-alpine
    depends_on:
      app:
        condition: service_healthy
    restart: "no"
    environment:
      DB_HOST: postgres
      DB_PORT: "5432"
      DB_NAME: \${DB_NAME:?Set DB_NAME in .env}
      DB_USER: \${DB_USER:?Set DB_USER in .env}
      DB_PASSWORD: \${DB_PASSWORD:?Set DB_PASSWORD in .env}
    volumes:
      - ./data:/workspace/data:ro
      - ./scripts:/workspace/scripts:ro
    entrypoint: ["/bin/sh", "-c"]
    command:
      - |
        sed 's/\\r$//' /workspace/scripts/import-data.sh > /tmp/import-data.sh && PROJECT_ROOT=/workspace sh /tmp/import-data.sh --if-empty
`
    : '';

  return `services:
  postgres:
    image: postgres:16-alpine
    restart: unless-stopped
    environment:
      POSTGRES_DB: \${DB_NAME:?Set DB_NAME in .env}
      POSTGRES_USER: \${DB_USER:?Set DB_USER in .env}
      POSTGRES_PASSWORD: \${DB_PASSWORD:?Set DB_PASSWORD in .env}
    # PostgreSQL is kept internal to the Compose network by default.
    # To inspect locally from your host machine, temporarily uncomment:
    # ports:
    #   - "127.0.0.1:5432:5432"
    volumes:
      - postgres_data:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U \\"\$\$POSTGRES_USER\\" -d \\"\$\$POSTGRES_DB\\""]
      interval: 5s
      timeout: 5s
      retries: 12

  app:
    build:
      context: .
      dockerfile: Dockerfile
    container_name: ${artifactId}
    depends_on:
      postgres:
        condition: service_healthy
    environment:
      SPRING_PROFILES_ACTIVE: \${SPRING_PROFILES_ACTIVE:-prod}
      SERVER_PORT: \${SERVER_PORT:-8080}
      SPRING_DATASOURCE_URL: jdbc:postgresql://postgres:5432/\${DB_NAME:?Set DB_NAME in .env}
      SPRING_DATASOURCE_USERNAME: \${DB_USER:?Set DB_USER in .env}
      SPRING_DATASOURCE_PASSWORD: \${DB_PASSWORD:?Set DB_PASSWORD in .env}
    ports:
      - "\${SERVER_PORT:-8080}:\${SERVER_PORT:-8080}"
    healthcheck:
      test: ["CMD-SHELL", "wget -qO- http://127.0.0.1:\${SERVER_PORT:-8080}/actuator/health >/dev/null 2>&1 || exit 1"]
      interval: 10s
      timeout: 5s
      retries: 10
      start_period: 25s
${seedService}
volumes:
  postgres_data:
`;
}

export function deploymentGuideContent(
  projectName: string,
  artifactId: string,
  javaVersion: string,
  hasDomainTables: boolean,
): string {
  const defaultDb = defaultDatabaseNameFor(artifactId);
  return `# ${projectName} - Deployment Guide

## 1. Security & Secrets Hygiene
- Never commit \`.env\` or real credentials to Git.
- Copy \`.env.example\` to \`.env\` and provide a strong password for \`DB_PASSWORD\`.
- In production, inject \`SPRING_DATASOURCE_URL\`, \`SPRING_DATASOURCE_USERNAME\`, \`SPRING_DATASOURCE_PASSWORD\`, \`SERVER_PORT\`, and \`SPRING_PROFILES_ACTIVE=prod\` via your secret manager or container orchestrator.

## 2. Database Permissions (Non-Superuser PostgreSQL Role)
The application does **not** require PostgreSQL \`SUPERUSER\` privileges. Create a dedicated application role and database:

\`\`\`sql
CREATE ROLE alsm_app WITH LOGIN PASSWORD '<strong_password>';
CREATE DATABASE ${defaultDb} OWNER alsm_app;
GRANT ALL PRIVILEGES ON DATABASE ${defaultDb} TO alsm_app;
\`\`\`

## 3. Schema Migration Strategy (Flyway)
- **Flyway** (\`src/main/resources/db/migration/\`) is the single source of truth for DDL:
  - \`V1__spring_batch_metadata.sql\` creates Spring Batch metadata tables and sequences.
  ${hasDomainTables ? '- `V2__vsam_domain_schema.sql` creates the project-specific VSAM-mapped PostgreSQL tables and indexes.' : '- No project-specific VSAM business tables were generated for this bundle.'}
- \`spring.batch.jdbc.initialize-schema\` is set to \`never\` and \`spring.sql.init.mode\` is \`never\` to avoid duplicate/conflicting DDL execution.
- \`spring.jpa.hibernate.ddl-auto\` is \`validate\` across both base and \`prod\` profiles, preventing destructive schema modifications.

## 4. Container Deployment (Docker Compose)
\`\`\`bash
cp .env.example .env
# Edit .env and set DB_PASSWORD
docker compose up --build -d
docker compose ps
docker compose logs -f app
\`\`\`

Verify health:
\`\`\`bash
curl http://localhost:8080/actuator/health
\`\`\`

## 5. Standalone JAR Deployment
Build on Java ${javaVersion} with Maven Wrapper:
\`\`\`bash
./mvnw clean package
\`\`\`

Run in **Web API mode**:
\`\`\`bash
SPRING_PROFILES_ACTIVE=prod \\
SPRING_DATASOURCE_URL=jdbc:postgresql://<db-host>:5432/${defaultDb} \\
SPRING_DATASOURCE_USERNAME=alsm_app \\
SPRING_DATASOURCE_PASSWORD='<strong_password>' \\
java -jar target/${artifactId}.jar
\`\`\`
`;
}
